const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { computeLiveCosts, liveCostsJson, pickUnitCost, itemUnitCostSql } = require('../src/utils/liveCosts');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('producto con receta: suma cantidad × costo vigente de cada componente', () => {
  const costs = computeLiveCosts({
    products: [
      { id: 1, unit_cost: 41.05 }, // costo guardado viejo del producto terminado
      { id: 10, unit_cost: 30 },
      { id: 11, unit_cost: 12 },
      { id: 12, unit_cost: 0.5 },
    ],
    edges: [
      { product_id: 1, component_id: 10, quantity: 0.5 },
      { product_id: 1, component_id: 11, quantity: 2 },
      { product_id: 1, component_id: 12, quantity: 20 },
    ],
  });
  // 0.5×30 + 2×12 + 20×0.5 = 49. Ignora el 41.05 guardado.
  assert.equal(costs.get(1), 49);
  assert.equal(costs.get(10), 30);
});

test('un insumo sin receta usa su costo guardado; una captura manual también', () => {
  const costs = computeLiveCosts({ products: [{ id: 5, unit_cost: 18.5 }, { id: 6, unit_cost: 0 }] });
  assert.equal(costs.get(5), 18.5);
  assert.equal(costs.get(6), 0);
});

test('un combo cuyo componente también tiene receta se calcula desde esa receta, no con su costo guardado', () => {
  const costs = computeLiveCosts({
    products: [
      { id: 100, unit_cost: 0 },   // combo
      { id: 1, unit_cost: 10 },    // papas: costo guardado desactualizado
      { id: 2, unit_cost: 20 },    // coca
      { id: 50, unit_cost: 4 },    // insumo de las papas
    ],
    edges: [
      { product_id: 1, component_id: 50, quantity: 5 },   // papas = 5 × 4 = 20 hoy
      { product_id: 100, component_id: 1, quantity: 2 },
      { product_id: 100, component_id: 2, quantity: 1 },
    ],
  });
  assert.equal(costs.get(1), 20);
  assert.equal(costs.get(100), 2 * 20 + 20);
});

test('reventa con insumos extra suma el costo de compra del artículo', () => {
  const costs = computeLiveCosts({
    products: [{ id: 7, unit_cost: 0 }, { id: 70, unit_cost: 2.5 }, { id: 71, unit_cost: 1 }],
    edges: [
      { product_id: 7, component_id: 70, quantity: 1 },
      { product_id: 7, component_id: 71, quantity: 2 },
    ],
    resaleBase: new Map([[7, { baseCost: 18 }]]),
  });
  assert.equal(costs.get(7), 18 + 2.5 + 2);
});

test('una receta circular no cuelga el cálculo', () => {
  const costs = computeLiveCosts({
    products: [{ id: 1, unit_cost: 3 }, { id: 2, unit_cost: 4 }],
    edges: [
      { product_id: 1, component_id: 2, quantity: 1 },
      { product_id: 2, component_id: 1, quantity: 1 },
    ],
  });
  assert.ok(Number.isFinite(costs.get(1)));
  assert.ok(Number.isFinite(costs.get(2)));
});

test('componentes con cantidad inválida o cero no entran al costo', () => {
  const costs = computeLiveCosts({
    products: [{ id: 1, unit_cost: 9 }, { id: 2, unit_cost: 10 }],
    edges: [{ product_id: 1, component_id: 2, quantity: 0 }, { product_id: 1, component_id: 2, quantity: 'x' }],
  });
  // sin renglones válidos se queda con su costo guardado
  assert.equal(costs.get(1), 9);
});

test('pickUnitCost: costo vigente > foto de la venta > costo del catálogo', () => {
  assert.equal(pickUnitCost(52.3, 41.05, 40), 52.3);
  assert.equal(pickUnitCost(0, 41.05, 40), 41.05);       // sin costo vigente usa la foto de la venta
  assert.equal(pickUnitCost(undefined, undefined, 40), 40);
  assert.equal(pickUnitCost(undefined, null, 40), 40);
  assert.equal(pickUnitCost(undefined, '', 40), 40);
  assert.equal(pickUnitCost(undefined, 0, 40), 0);       // una foto en $0 se respeta
  assert.equal(pickUnitCost(undefined, undefined, undefined), 0);
  assert.equal(pickUnitCost(NaN, 'abc', -3), 0);
});

test('el ejemplo del reporte: 9 unidades × $52.30 ya no sale con la foto vieja de $41.05', () => {
  const live = computeLiveCosts({
    products: [{ id: 1, unit_cost: 41.05 }, { id: 10, unit_cost: 52.3 }],
    edges: [{ product_id: 1, component_id: 10, quantity: 1 }],
  });
  const cogs = 9 * pickUnitCost(live.get(1), 41.05, 41.05);
  assert.equal(Number(cogs.toFixed(2)), 470.7);
});

test('liveCostsJson sólo lleva costos mayores a cero', () => {
  const json = JSON.parse(liveCostsJson(new Map([[1, 52.3], [2, 0], [3, 4]])));
  assert.deepEqual(json, { 1: 52.3, 3: 4 });
});

test('el SQL del costo prefiere el vigente y cae a la foto de la venta', () => {
  const sql = itemUnitCostSql('$4');
  assert.match(sql, /\$4::jsonb ->> p\.id::text/);
  assert.ok(sql.indexOf("$4::jsonb") < sql.indexOf("item->>'unitCost'"));
  assert.match(sql, /p\.unit_cost/);
});

test('los tres reportes de ventas usan el costo vigente de la receta', () => {
  const sales = read('src', 'routes', 'sales.js');
  assert.match(sales, /require\('\.\.\/utils\/liveCosts'\)/);
  // /report y /detail: SQL con el jsonb de costos vigentes
  assert.equal((sales.match(/itemUnitCostSql\(liveCostRef\)/g) || []).length, 2);
  assert.match(sales, /req\.tdb\.all\(dailySql, costParams\)/);
  assert.match(sales, /req\.tdb\.all\(monthlySql, costParams\)/);
  assert.match(sales, /req\.tdb\.all\(branchBreakdownSql, costParams\)/);
  assert.match(sales, /req\.tdb\.all\(ordersSql, orderParams\)/);
  // /by-product y producto del detalle: mismo criterio en JS
  assert.equal((sales.match(/pickUnitCost\(liveCostFor\(liveCosts, productId, item\)/g) || []).length, 2);
  // ya no se prefiere el cogs_total guardado en la orden cuando hay renglones
  assert.doesNotMatch(sales, /COALESCE\(o\.cogs_total, item_cost\.cogs, 0\)/);
});

test('el catálogo marca los productos de reventa configurados', () => {
  const products = read('src', 'routes', 'products.js');
  const resale = read('src', 'utils', 'recipeResale.js');
  const appJs = read('public', 'js', 'app.js');
  const css = read('public', 'css', 'styles.css');
  assert.match(resale, /async function loadResaleMarks/);
  assert.match(products, /loadResaleMarks\(req\.tdb\)/);
  assert.match(products, /isResale: Boolean\(resale\)/);
  assert.match(products, /resaleWithRecipe/);
  assert.match(appJs, /const resaleBadgeHTML = \(product, compact = false\)/);
  assert.match(appJs, /prod-badge prod-badge-resale/);
  // tarjetas, detalle e íconos
  assert.equal((appJs.match(/resaleBadgeHTML\(p/g) || []).length, 3);
  assert.match(css, /\.prod-badge-resale\s*\{/);
});
