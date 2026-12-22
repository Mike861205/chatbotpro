// Costo ACTUAL de cada producto, calculado desde su receta.
//
// Las ventas guardan una foto del costo (`unitCost` en cada renglón y `cogs_total` en la
// orden). Esa foto sirve para saber qué costaba el día de la venta, pero un reporte de
// costo de ventas debe reflejar la receta de hoy: si cambia el precio de un insumo o se
// edita la receta, el costo de lo vendido se actualiza (unidades × costo vigente).
//
// Costo de un producto:
//   · con receta  -> Σ cantidad × costo vigente del componente (+ costo de compra si es
//                    reventa con insumos extra). Un componente que a su vez tiene receta
//                    (combos) se calcula también desde su receta, no con el valor guardado.
//   · sin receta  -> su costo guardado (insumo, reventa simple, captura manual, promedio
//                    de compras).
const { preciseCost } = require('./costing');
const { ensureSupplyRecipeSchema } = require('./recipes');
const { loadResaleRecipeInfo } = require('./recipeResale');

// `zeroIds`: insumos cuyo costo cuenta como 0 (vajilla que no se entrega al comer en el local).
function computeLiveCosts({ products = [], edges = [], resaleBase = new Map(), zeroIds = null } = {}) {
  const stored = new Map();
  for (const row of products) stored.set(Number(row.id), preciseCost(row.unit_cost ?? row.unitCost));

  const byParent = new Map();
  for (const edge of edges) {
    const parentId = Number(edge.product_id ?? edge.productId);
    const componentId = Number(edge.component_id ?? edge.componentId);
    const quantity = Number(edge.quantity);
    if (!parentId || !componentId || !Number.isFinite(quantity) || quantity <= 0) continue;
    if (!byParent.has(parentId)) byParent.set(parentId, []);
    byParent.get(parentId).push({ componentId, quantity });
  }

  const memo = new Map();
  const visiting = new Set();
  function costOf(id) {
    if (zeroIds && zeroIds.has(id)) return 0;
    if (memo.has(id)) return memo.get(id);
    const recipe = byParent.get(id);
    if (!recipe || !recipe.length) {
      const own = stored.get(id) || 0;
      memo.set(id, own);
      return own;
    }
    // Las recetas circulares se rechazan al guardar; por si acaso, se corta con el guardado.
    if (visiting.has(id)) return stored.get(id) || 0;
    visiting.add(id);
    let sum = 0;
    for (const edge of recipe) sum += edge.quantity * costOf(edge.componentId);
    visiting.delete(id);
    const purchase = resaleBase.get(id)?.baseCost || 0;
    const total = preciseCost(sum + purchase);
    memo.set(id, total);
    return total;
  }

  const costs = new Map();
  for (const id of stored.keys()) costs.set(id, costOf(id));
  return costs;
}

// product_id -> costo vigente. Tres lecturas baratas, sin escribir nada salvo el
// esquema de recetas que ya se asegura al primer uso.
async function loadLiveCosts(t) {
  await ensureSupplyRecipeSchema(t);
  const products = await t.all(
    `SELECT id, COALESCE(unit_cost, 0)::float AS unit_cost,
            CASE WHEN COALESCE(item_type, 'product') = 'supply' AND COALESCE(skip_stock_dine_in, 0) = 1 THEN 1 ELSE 0 END AS skip_dine_in
     FROM {s}.products`
  );
  const edges = await t.all('SELECT product_id, component_id, quantity::float AS quantity FROM {s}.product_recipe_items');
  const resaleBase = await loadResaleRecipeInfo(t);
  const costs = computeLiveCosts({ products, edges, resaleBase });
  // Costo de los renglones vendidos "comer aquí": igual, pero sin la vajilla marcada. Sólo se guardan
  // los productos que cambian (el resto usa el costo normal).
  const skipIds = new Set(products.filter((row) => Number(row.skip_dine_in) === 1).map((row) => Number(row.id)));
  const dine = new Map();
  if (skipIds.size) {
    const withoutSkipped = computeLiveCosts({ products, edges, resaleBase, zeroIds: skipIds });
    for (const [id, cost] of withoutSkipped) {
      if (Math.abs(cost - (costs.get(id) || 0)) > 1e-9) dine.set(id, cost);
    }
  }
  costs.dine = dine;
  return costs;
}

// Costo vigente de un renglón: si se vendió "comer aquí" y su receta lleva vajilla omitida, el
// costo sin ella. `costs` es el Map de loadLiveCosts.
function liveCostFor(costs, productId, item = null) {
  const id = Number(productId);
  if (item && (item.dineIn === true || item.dineIn === 'true') && costs?.dine?.has(id)) return costs.dine.get(id);
  return costs?.get(id);
}

// Para pasarlo a SQL como un solo parámetro jsonb: {"<id>": costo, "d<id>": costo "comer aquí"}.
// Sólo costos > 0 en el normal: un producto sin costo configurado cae a la foto de la venta. El
// costo "comer aquí" sí guarda ceros (un platillo que sólo llevaba vajilla cuesta 0).
function liveCostsJson(costs) {
  const out = {};
  for (const [id, cost] of costs) if (cost > 0) out[id] = cost;
  if (costs.dine) for (const [id, cost] of costs.dine) out[`d${id}`] = cost;
  return JSON.stringify(out);
}

// Costo unitario que usa un reporte: el vigente si existe; si no, la foto guardada en la
// venta; si tampoco, el costo del catálogo. (Un producto borrado sólo tiene la foto.)
function pickUnitCost(live, saved, catalog) {
  const current = Number(live);
  if (Number.isFinite(current) && current > 0) return current;
  if (saved !== undefined && saved !== null && saved !== '') {
    const snapshot = Number(saved);
    if (Number.isFinite(snapshot) && snapshot >= 0) return snapshot;
  }
  const fallback = Number(catalog);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
}

// Misma regla en SQL. `paramRef` es el parámetro con el jsonb de costos vigentes (por
// ejemplo '$3'); `p` es products y `item` el renglón del pedido.
function itemUnitCostSql(paramRef, productAlias = 'p', itemAlias = 'item') {
  return `COALESCE(
            NULLIF((CASE WHEN COALESCE(${itemAlias}->>'dineIn', '') = 'true'
                         THEN COALESCE(${paramRef}::jsonb ->> ('d' || ${productAlias}.id::text), ${paramRef}::jsonb ->> ${productAlias}.id::text)
                         ELSE ${paramRef}::jsonb ->> ${productAlias}.id::text END)::numeric, 0),
            NULLIF(${itemAlias}->>'unitCost', '')::numeric,
            ${productAlias}.unit_cost, 0)`;
}

module.exports = { computeLiveCosts, loadLiveCosts, liveCostFor, liveCostsJson, pickUnitCost, itemUnitCostSql };
