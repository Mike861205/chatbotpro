const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { planElaboratedRecipes, recipeCapacity, branchRecipePanorama } = require('../src/utils/stockPanorama');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

// Grafo como lo arma loadRecipeGraph: product -> [{ componentId, quantity (lo que se descuenta) }]
const edge = (componentId, quantity, extra = {}) => ({ componentId, quantity, notes: '', ...extra });
const POLLO = 1, PAPA = 2, PLATO = 3, COCA = 4, PAPAS = 10, ALITAS = 11, COMBO = 12, COCA_CON_VASO = 13, VASO = 5;
const graph = new Map([
  [PAPAS, [edge(POLLO, 150), edge(PAPA, 200), edge(PLATO, 1)]],
  [ALITAS, [edge(POLLO, 300)]],
  // combo = papas (receta anidada) + una coca
  [COMBO, [edge(PAPAS, 1), edge(COCA, 1)]],
  // reventa con receta: descuenta el propio artículo + el extra
  [COCA_CON_VASO, [edge(COCA_CON_VASO, 1, { self: true }), edge(VASO, 1)]],
]);
const names = new Map([[POLLO, 'POLLO'], [PAPA, 'PAPA'], [PLATO, 'PLATO'], [COCA, 'COCA'], [VASO, 'VASO']]);

test('solo las recetas elaboradas cuentan; la reventa con receta ya se valúa como stock directo', () => {
  const plans = planElaboratedRecipes(graph, [PAPAS, ALITAS, COMBO, COCA_CON_VASO, COCA]);
  assert.deepEqual([...plans.keys()].sort((a, b) => a - b), [PAPAS, ALITAS, COMBO]);
  // el combo se expande hasta los insumos hoja, igual que al vender
  const combo = Object.fromEntries(plans.get(COMBO).map((leaf) => [leaf.id, leaf.quantity]));
  assert.deepEqual(combo, { [POLLO]: 150, [PAPA]: 200, [PLATO]: 1, [COCA]: 1 });
});

test('las porciones las limita el insumo más escaso', () => {
  const leaves = planElaboratedRecipes(graph, [PAPAS]).get(PAPAS);
  const stock = new Map([[POLLO, 3000], [PAPA, 400], [PLATO, 10]]);
  const capacity = recipeCapacity(leaves, (id) => stock.get(id) || 0);
  assert.equal(capacity.portions, 2);          // 400 g de papa / 200 g
  assert.equal(capacity.limitingId, PAPA);
  assert.deepEqual(capacity.shortIds, []);
});

test('un insumo sin renglón o negativo bloquea la receta y se reporta como faltante', () => {
  const leaves = planElaboratedRecipes(graph, [PAPAS]).get(PAPAS);
  const capacity = recipeCapacity(leaves, (id) => ({ [POLLO]: 3000, [PAPA]: -50 }[id] || 0));
  assert.equal(capacity.portions, 0);
  assert.deepEqual(capacity.shortIds.sort((a, b) => a - b), [PAPA, PLATO]);
});

test('el panorama de la sucursal cuenta recetas listas y los insumos que más bloquean', () => {
  const plans = planElaboratedRecipes(graph, [PAPAS, ALITAS, COMBO]);
  // Sin stock cargado: todo bloqueado; POLLO bloquea 3 recetas (papas, alitas, combo)
  const empty = branchRecipePanorama(plans, names, () => 0);
  assert.equal(empty.total, 3);
  assert.equal(empty.ready, 0);
  assert.equal(empty.blocked, 3);
  assert.equal(empty.blockers[0].name, 'POLLO');
  assert.equal(empty.blockers[0].blocks, 3);
  // Con pollo y papa pero sin platos ni coca: alitas listas, papas y combo bloqueadas
  const partial = branchRecipePanorama(plans, names, (id) => ({ [POLLO]: 3000, [PAPA]: 2000 }[id] || 0));
  assert.equal(partial.ready, 1);
  assert.equal(partial.capacities.get(ALITAS).portions, 10);
  assert.equal(partial.capacities.get(PAPAS).portions, 0);
  assert.ok(partial.blockers.some((item) => item.name === 'PLATO'));
});

test('no se inventa una venta potencial global de recetas (los insumos se comparten)', () => {
  const panorama = branchRecipePanorama(planElaboratedRecipes(graph, [PAPAS, ALITAS]), names, () => 1000);
  assert.deepEqual(Object.keys(panorama).sort(), ['blocked', 'blockers', 'capacities', 'ready', 'total']);
});

test('el endpoint y el panel exponen el panorama de recetas, el inventario total y las alertas', () => {
  const route = read('src', 'routes', 'branchStock.js');
  assert.match(route, /loadRecipeGraph\(req\.tdb\)/);
  assert.match(route, /planElaboratedRecipes/);
  assert.match(route, /inventoryCostValue: money\(valuation\.costValue \+ suppliesCostValue\)/);
  assert.match(route, /negativeCount/);
  assert.match(route, /belowMinCount/);
  assert.match(route, /recipePortions/);
  const app = read('public', 'js', 'app.js');
  assert.match(app, /Recetas con insumos suficientes/);
  assert.match(app, /Inventario total \(costo\)/);
  assert.match(app, /branchStockRecipeCapacity/);
  assert.match(app, /con existencia negativa/);
});

test('las cifras de valuación existentes no cambian de significado', () => {
  const route = read('src', 'routes', 'branchStock.js');
  assert.match(route, /stockValue: valuation\.salesValue,\s*\.\.\.valuation,/);
  assert.match(route, /item\.row\.itemType !== 'supply'/);
});
