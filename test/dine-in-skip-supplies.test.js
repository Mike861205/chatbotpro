const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  expandProductRecipe,
  expandSaleItemsWithGraph,
} = require('../src/utils/recipes');
const {
  computeLiveCosts,
  liveCostFor,
  liveCostsJson,
  pickUnitCost,
  itemUnitCostSql,
} = require('../src/utils/liveCosts');

const root = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

// 50 = Papas con pollo: 1 plato chico (101, vajilla) + 0.4 kg pollo (102) + 0.3 kg papa (103)
// 51 = Boneles en plato: sólo 1 plato chico (101)
// 60 = Combo: 2 × papas con pollo (50) + 1 coca (20)
const graph = new Map([
  [50, [
    { componentId: 101, quantity: 1 },
    { componentId: 102, quantity: 0.4 },
    { componentId: 103, quantity: 0.3 },
  ]],
  [51, [{ componentId: 101, quantity: 1 }]],
  [60, [
    { componentId: 50, quantity: 2 },
    { componentId: 20, quantity: 1 },
  ]],
]);
const skip = new Set([101]);

test('al comer aquí la vajilla marcada no entra en el descuento, lo demás sí', () => {
  const normal = expandProductRecipe(50, graph);
  assert.deepEqual(normal.map((e) => e.productId).sort(), [101, 102, 103]);

  const dineIn = expandProductRecipe(50, graph, 8, skip);
  assert.deepEqual(dineIn.map((e) => e.productId).sort(), [102, 103]);
  assert.equal(dineIn.find((e) => e.productId === 102).quantity, 0.4);
});

test('la vajilla se omite también dentro de un combo con recetas anidadas', () => {
  const dineIn = expandProductRecipe(60, graph, 8, skip);
  const byId = Object.fromEntries(dineIn.map((e) => [e.productId, e.quantity]));
  assert.equal(byId[101], undefined, 'ningún plato');
  assert.equal(byId[102], 0.8, '2 papas con pollo × 0.4 kg');
  assert.equal(byId[20], 1, 'la coca sigue descontando');
});

test('un platillo que sólo lleva vajilla devuelve lista vacía (no null: no se descuenta a sí mismo)', () => {
  assert.deepEqual(expandProductRecipe(51, graph, 8, skip), []);
  assert.equal(expandProductRecipe(999, graph, 8, skip), null, 'sin receta sigue siendo null');
});

test('sin insumos marcados el descuento es idéntico al de siempre', () => {
  assert.deepEqual(expandProductRecipe(60, graph, 8, new Set()), expandProductRecipe(60, graph));
  assert.deepEqual(expandProductRecipe(60, graph, 8, null), expandProductRecipe(60, graph));
});

test('la foto de una venta "comer aquí" vacía se respeta: no re-expande la receta al vender ni al cancelar', () => {
  // Renglón con receta de sólo vajilla: la foto quedó vacía y el renglón lleva dineIn.
  const dineOnly = expandSaleItemsWithGraph(graph, [{ id: 51, qty: 3, dineIn: true, stockDeductions: [] }]);
  assert.equal(dineOnly.size, 0, 'no descuenta plato ni el platillo');

  // Sin la marca, una foto vacía sigue significando "no hay foto" (comportamiento anterior).
  const legacy = expandSaleItemsWithGraph(graph, [{ id: 51, qty: 3, stockDeductions: [] }]);
  assert.equal(legacy.get(101), 3);

  // Foto con contenido: manda la foto, aunque la receta viva cambie después.
  const snap = expandSaleItemsWithGraph(graph, [
    { id: 50, qty: 2, dineIn: true, stockDeductions: [{ id: 102, qty: 0.4 }, { id: 103, qty: 0.3 }] },
  ]);
  assert.equal(snap.get(102), 0.8);
  assert.equal(snap.get(103), 0.6);
  assert.equal(snap.has(101), false);
});

test('el costo de un platillo "comer aquí" no incluye la vajilla omitida', () => {
  const products = [
    { id: 101, unit_cost: 1.5 }, { id: 102, unit_cost: 100 }, { id: 103, unit_cost: 40 },
    { id: 50, unit_cost: 0 }, { id: 51, unit_cost: 0 }, { id: 60, unit_cost: 0 }, { id: 20, unit_cost: 10 },
  ];
  const edges = [
    { product_id: 50, component_id: 101, quantity: 1 },
    { product_id: 50, component_id: 102, quantity: 0.4 },
    { product_id: 50, component_id: 103, quantity: 0.3 },
    { product_id: 51, component_id: 101, quantity: 1 },
    { product_id: 60, component_id: 50, quantity: 2 },
    { product_id: 60, component_id: 20, quantity: 1 },
  ];
  const normal = computeLiveCosts({ products, edges });
  const dine = computeLiveCosts({ products, edges, zeroIds: new Set([101]) });
  assert.equal(normal.get(50), 53.5);
  assert.equal(dine.get(50), 52, 'sin el plato de $1.50');
  assert.equal(normal.get(51), 1.5);
  assert.equal(dine.get(51), 0, 'un platillo de sólo vajilla cuesta 0');
  assert.equal(normal.get(60), 117);
  assert.equal(dine.get(60), 114, 'combo: 2 platos menos');
});

test('liveCostFor, pickUnitCost y el JSON de SQL usan el costo "comer aquí" sólo en renglones marcados', () => {
  const costs = new Map([[50, 53.5], [51, 1.5]]);
  costs.dine = new Map([[50, 52], [51, 0]]);

  assert.equal(liveCostFor(costs, 50, { dineIn: true }), 52);
  assert.equal(liveCostFor(costs, 50, { dineIn: 'true' }), 52);
  assert.equal(liveCostFor(costs, 50, {}), 53.5);
  assert.equal(liveCostFor(costs, 50, null), 53.5);
  assert.equal(liveCostFor(costs, 7, { dineIn: true }), undefined, 'producto sin cambios usa el normal (aquí no existe)');

  // Un platillo de sólo vajilla ("comer aquí") cuesta 0: no cae al costo de catálogo.
  assert.equal(pickUnitCost(liveCostFor(costs, 51, { dineIn: true }), 0, 1.5), 0);
  assert.equal(pickUnitCost(liveCostFor(costs, 51, {}), 0, 1.5), 1.5);

  const json = JSON.parse(liveCostsJson(costs));
  assert.equal(json['50'], 53.5);
  assert.equal(json.d50, 52);
  assert.equal(json.d51, 0, 'el cero "comer aquí" sí viaja');
  assert.equal(json['7'], undefined);
});

test('el SQL de costo elige el costo "comer aquí" por renglón y conserva la prioridad de siempre', () => {
  const sql = itemUnitCostSql('$5');
  assert.match(sql, /item->>'dineIn'/);
  assert.match(sql, /\$5::jsonb ->> \('d' \|\| p\.id::text\)/);
  assert.match(sql, /NULLIF\(item->>'unitCost', ''\)::numeric/);
  assert.match(sql, /p\.unit_cost, 0\)/);
});

test('insumos: la bandera se agrega sola, se lee, se guarda y se ve en la tabla', () => {
  const recipes = read('src', 'utils', 'recipes.js');
  const supplies = read('src', 'routes', 'supplies.js');
  const insumos = read('public', 'js', 'insumos.js');
  const html = read('public', 'app.html');
  assert.match(recipes, /ADD COLUMN IF NOT EXISTS skip_stock_dine_in SMALLINT NOT NULL DEFAULT 0/);
  assert.match(supplies, /COALESCE\(skip_stock_dine_in, 0\) AS skip_stock_dine_in/);
  assert.match(supplies, /skipStockDineIn: Number\(row\.skip_stock_dine_in\) === 1/);
  assert.match(supplies, /skip_stock_dine_in = \$10/);
  assert.match(html, /id="supplySkipDineIn"/);
  assert.match(insumos, /skipStockDineIn: \$\('#supplySkipDineIn'\)\.checked/);
  assert.match(insumos, /insumo-dinein-pill/);
});

test('punto de venta: botón Comer aquí excluyente con domicilio, sólo con insumos marcados, y la venta lo registra', () => {
  const pos = read('src', 'routes', 'pos.js');
  const app = read('public', 'js', 'app.js');
  assert.match(pos, /const isDineIn = !isDelivery && Boolean\(req\.body\?\.isDineIn\)/);
  assert.match(pos, /isDelivery \? 'domicilio' : \(isDineIn \? 'comer_sucursal' : 'mostrador'\)/);
  assert.match(pos, /normalizePosItems\(tx, req\.body\?\.items, \{ dineIn: isDineIn \}\)/);
  assert.match(pos, /attachStockDeductionsToItems\(t, promoted, \{ dineIn \}\)/);
  assert.match(pos, /dineInSkipCount: dineInSkipIds\.size/);
  assert.match(app, /id="posDineInToggle"/);
  assert.match(app, /POS_OVERVIEW\?\.dineInSkipCount/);
  assert.match(app, /isDineIn: POS_IS_DINE_IN && !POS_IS_DELIVERY/);
  // Excluyentes en la pantalla: prender uno apaga el otro.
  assert.match(app, /if \(POS_IS_DELIVERY\) POS_IS_DINE_IN = false/);
  assert.match(app, /POS_IS_DELIVERY = false; \/\/ domicilio y comer aquí se excluyen/);
  // El ticket vuelve a su estado normal tras cada venta y se recupera al editar un crédito.
  assert.match(app, /POS_IS_DINE_IN = false;\r?\n  POS_DELIVERY_FEE = '';\r?\n  POS_CHECKOUT_IDEMPOTENCY_KEY/);
  assert.match(app, /POS_IS_DINE_IN = sale\.delivery === 'comer_sucursal'/);
});

test('los reportes de costo leen el costo "comer aquí" por renglón', () => {
  const sales = read('src', 'routes', 'sales.js');
  assert.match(sales, /liveCostFor\(liveCosts, productId, item\)/);
  assert.equal((sales.match(/liveCostFor\(liveCosts, productId, item\)/g) || []).length, 3);
  assert.match(read('src', 'routes', 'channelMix.js'), /itemUnitCostSql\('\$5'\)/);
});
