const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildCostHistory, describeEvent } = require('../src/utils/costHistory');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const DAY = 86400000;
const T0 = Date.UTC(2026, 11, 1);
const range = { startMs: T0, endMs: T0 + 30 * DAY };

let seq = 0;
const ev = (productId, dayOffset, fields) => ({
  id: ++seq,
  product_id: productId,
  source_type: 'purchase',
  reference_label: '',
  branch_name: '',
  entry_quantity: 0,
  entry_cost: 0,
  notes: '',
  actor: 'ana',
  at_ms: T0 + dayOffset * DAY,
  at_label: `d${dayOffset}`,
  ...fields,
});
const item = (id, name, fields = {}) => ({ id, name, item_type: 'supply', unit_cost: 0, price: 0, category_name: '', unit: 'kg', ...fields });
const byId = (result) => Object.fromEntries(result.items.map((row) => [row.id, row]));

test('clasifica el origen de cada movimiento en lenguaje de negocio', () => {
  assert.deepEqual(describeEvent({ source_type: 'purchase', reference_label: 'OC-1 · Pollos SA' }),
    { group: 'purchase', kind: 'Compra', title: 'Compra OC-1 · Pollos SA' });
  assert.equal(describeEvent({ source_type: 'inventory_entry', reference_label: 'Entrada manual #4' }).group, 'purchase');
  assert.equal(describeEvent({ source_type: 'supply_edit' }).group, 'manual');
  assert.equal(describeEvent({ source_type: 'manual_edit' }).kind, 'Edición');
  assert.equal(describeEvent({ source_type: 'initial' }).kind, 'Alta');
  const recipe = (label, notes = '') => describeEvent({ source_type: 'recipe_recalc', reference_label: label, notes });
  assert.equal(recipe('Actualización de receta').title, 'Cambio en la receta');
  assert.equal(recipe('Costo insumo: Pollo').title, 'Cambió el costo de Pollo');
  assert.equal(recipe('OC-9 · Pollos SA', 'Costo recalculado al recibir compra OC-9').title, 'Compra de un componente · OC-9 · Pollos SA');
  assert.equal(recipe('Entrada manual #7').title, 'Entrada de un componente · Entrada manual #7');
  assert.equal(recipe('Reventa sin insumos extra').title, 'Reventa sin insumos extra');
  assert.equal(recipe('Actualización en Costo de ventas').title, 'Edición manual de un componente');
  assert.equal(recipe('Actualización de receta').group, 'recipe');
});

test('un insumo que sube: costo inicial, variación, mínimo/máximo y tendencia', () => {
  const result = buildCostHistory({
    items: [item(1, 'Pollo', { unit_cost: 36 })],
    events: [
      ev(1, 2, { previous_cost: 30, new_cost: 32, entry_quantity: 10, entry_cost: 32 }),
      ev(1, 9, { previous_cost: 32, new_cost: 34.5, entry_quantity: 10, entry_cost: 37 }),
      ev(1, 20, { source_type: 'supply_edit', previous_cost: 34.5, new_cost: 36, entry_cost: 36 }),
    ],
    range,
  });
  const pollo = byId(result)[1];
  assert.equal(pollo.startCost, 30);
  assert.equal(pollo.currentCost, 36);
  assert.equal(pollo.deltaAmount, 6);
  assert.equal(pollo.deltaPercent, 20);
  assert.equal(pollo.direction, 'up');
  assert.equal(pollo.events, 3);
  assert.equal(pollo.costChanges, 3);
  assert.equal(pollo.minCost, 30);
  assert.equal(pollo.maxCost, 36);
  assert.deepEqual(pollo.sources, { purchase: 2, recipe: 0, manual: 1 });
  assert.equal(pollo.trend.length, 5, 'inicio + 3 movimientos + hoy');
  assert.equal(pollo.trend[0].c, 30);
  assert.equal(pollo.trend.at(-1).c, 36);
  assert.ok(pollo.trend.every((p, i, all) => i === 0 || p.t >= all[i - 1].t), 'la tendencia va en orden de tiempo');
  assert.equal(pollo.last.title, 'Cambio de costo del insumo');
  assert.equal(result.events.length, 3);
  assert.ok(result.events[0].atMs >= result.events[1].atMs, 'movimientos del más reciente al más antiguo');
});

test('un insumo que baja se marca como bajó y un producto sin movimientos queda igual', () => {
  const result = buildCostHistory({
    items: [item(1, 'Aceite', { unit_cost: 18 }), item(2, 'Sal', { unit_cost: 5 })],
    events: [ev(1, 5, { source_type: 'supply_edit', previous_cost: 24, new_cost: 18 })],
    range,
  });
  const rows = byId(result);
  assert.equal(rows[1].direction, 'down');
  assert.equal(rows[1].deltaPercent, -25);
  assert.equal(rows[2].direction, 'flat');
  assert.equal(rows[2].events, 0);
  assert.equal(rows[2].startCost, 5);
  assert.deepEqual(rows[2].trend, []);
});

test('compras: compara el precio pagado con la compra anterior, incluso la de antes del periodo', () => {
  const result = buildCostHistory({
    items: [item(1, 'Queso', { unit_cost: 61.5 })],
    priorPaid: new Map([[1, 50]]),
    events: [
      ev(1, 3, { previous_cost: 50, new_cost: 55, entry_quantity: 10, entry_cost: 60 }),   // +20% vs 50
      ev(1, 10, { previous_cost: 55, new_cost: 58, entry_quantity: 10, entry_cost: 63 }),  // +5% vs 60
      ev(1, 18, { previous_cost: 58, new_cost: 56, entry_quantity: 10, entry_cost: 54 }),  // -14.29% vs 63
      ev(1, 24, { previous_cost: 56, new_cost: 56, entry_quantity: 10, entry_cost: 54.1 }), // ruido (+0.18%)
    ],
    range,
  });
  const queso = byId(result)[1];
  const paid = result.events.filter((e) => e.isPaid).sort((a, b) => a.atMs - b.atMs).map((e) => e.paidChangePercent);
  assert.deepEqual(paid, [20, 5, -14.29, 0.19]);
  assert.equal(queso.purchases.count, 4);
  assert.equal(queso.purchases.higher, 2);
  assert.equal(queso.purchases.lower, 1);
  assert.equal(queso.purchases.minPaid, 54);
  assert.equal(queso.purchases.maxPaid, 63);
  assert.equal(queso.purchases.lastPaid, 54.1);
  // promedio ponderado por cantidad
  assert.equal(queso.purchases.avgPaid, Number(((60 + 63 + 54 + 54.1) / 4).toFixed(4)));
});

test('la primera compra del periodo no inventa una comparación si no hay compra previa', () => {
  const result = buildCostHistory({
    items: [item(1, 'Salsa', { unit_cost: 10 })],
    events: [ev(1, 1, { previous_cost: 0, new_cost: 10, entry_quantity: 5, entry_cost: 10 })],
    range,
  });
  assert.equal(result.events[0].paidChangePercent, null);
  assert.equal(byId(result)[1].purchases.higher, 0);
});

test('un costo dado de alta en el periodo es "nuevo" y no cuenta como aumento', () => {
  const result = buildCostHistory({
    items: [item(1, 'Insumo nuevo', { unit_cost: 12 })],
    events: [ev(1, 4, { source_type: 'initial', previous_cost: 0, new_cost: 12 })],
    range,
  });
  const row = byId(result)[1];
  assert.equal(row.direction, 'new');
  assert.equal(row.deltaPercent, null);
  assert.equal(row.startCost, 0);
});

test('producto con receta: reparte el cambio entre los componentes y deja el resto como cambio de receta', () => {
  const result = buildCostHistory({
    items: [
      item(10, 'PAPAS CON POLLO GRANDE', { item_type: 'product', unit_cost: 57.3, price: 249 }),
      item(101, 'Pollo', { unit_cost: 40 }),
      item(102, 'Papas', { unit_cost: 12 }),
      item(103, 'Salsa', { unit_cost: 13.3 }),
    ],
    edges: [
      { product_id: 10, component_id: 101, quantity: 0.5 },
      { product_id: 10, component_id: 102, quantity: 2 },
      { product_id: 10, component_id: 103, quantity: 1 },
    ],
    liveCosts: new Map([[10, 57.3], [101, 40], [102, 12], [103, 13.3]]),
    events: [
      ev(101, 6, { source_type: 'supply_edit', previous_cost: 30, new_cost: 40 }),
      ev(10, 6, { source_type: 'recipe_recalc', reference_label: 'Costo insumo: Pollo', previous_cost: 52.3, new_cost: 57.3 }),
    ],
    range,
  });
  const papas = byId(result)[10];
  assert.equal(papas.startCost, 52.3);
  assert.equal(papas.currentCost, 57.3);
  assert.equal(papas.deltaAmount, 5);
  assert.equal(papas.hasRecipe, true);
  assert.equal(papas.last.title, 'Cambió el costo de Pollo');
  assert.equal(papas.last.group, 'recipe');
  const pollo = papas.recipe.components.find((c) => c.componentId === 101);
  assert.equal(pollo.impact, 5, '0.5 × (40 − 30)');
  assert.equal(pollo.startCost, 30);
  assert.equal(papas.recipe.components[0].componentId, 101, 'el componente que más pesó va primero');
  assert.equal(papas.recipe.explained, 5);
  assert.equal(papas.recipe.residual, 0, 'todo el cambio se explica por el precio del pollo');
  assert.equal(papas.marginStart, Number((((249 - 52.3) / 249) * 100).toFixed(1)));
  assert.equal(papas.marginNow, Number((((249 - 57.3) / 249) * 100).toFixed(1)));
});

test('si se cambió la receta (no el precio de un insumo) el resto aparece como residual', () => {
  const result = buildCostHistory({
    items: [item(10, 'Combo', { item_type: 'product', unit_cost: 70, price: 150 }), item(101, 'Pollo', { unit_cost: 30 })],
    edges: [{ product_id: 10, component_id: 101, quantity: 2 }],   // 2 × 30 = 60; antes costaba 50
    liveCosts: new Map([[10, 60], [101, 30]]),
    events: [ev(10, 8, { source_type: 'recipe_recalc', reference_label: 'Actualización de receta', previous_cost: 50, new_cost: 60 })],
    range,
  });
  const combo = byId(result)[10];
  assert.equal(combo.deltaAmount, 10);
  assert.equal(combo.recipe.explained, 0);
  assert.equal(combo.recipe.residual, 10);
  assert.equal(combo.last.title, 'Cambio en la receta');
});

test('reventa con insumos extra: las compras se muestran sumando los extras de hoy', () => {
  const result = buildCostHistory({
    items: [item(7, 'Refresco con vaso', { item_type: 'product', unit_cost: 20, price: 40 })],
    liveCosts: new Map([[7, 20]]),
    resaleMarks: new Map([[7, { withRecipe: true, baseCost: 18 }]]),
    events: [ev(7, 5, { previous_cost: 15, new_cost: 18, entry_quantity: 12, entry_cost: 18 })],
    range,
  });
  const row = byId(result)[7];
  assert.equal(row.isResale, true);
  assert.equal(row.startCost, 17, '15 de compra + 2 de extras');
  assert.equal(row.currentCost, 20);
  assert.equal(row.deltaAmount, 3, 'consistente con el costo que usa el reporte de ventas');
  assert.equal(result.events[0].newCost, 20);
  assert.equal(result.events[0].entryCost, 18, 'el precio pagado no se altera');
});

test('el costo actual sigue la receta aunque el guardado esté viejo', () => {
  const result = buildCostHistory({
    items: [item(10, 'Papas', { item_type: 'product', unit_cost: 41.05, price: 100 })],
    liveCosts: new Map([[10, 52.3]]),
    range,
  });
  assert.equal(byId(result)[10].currentCost, 52.3);
});

test('muchos movimientos se resumen en una tendencia corta', () => {
  const events = [];
  for (let i = 0; i < 120; i += 1) events.push(ev(1, i % 30, { previous_cost: 10 + i, new_cost: 11 + i }));
  const row = byId(buildCostHistory({ items: [item(1, 'Cambiante', { unit_cost: 131 })], events, range }))[1];
  assert.ok(row.trend.length <= 40);
  assert.equal(row.events, 120);
});

test('el endpoint, la pantalla y los permisos del historial de costos', () => {
  const sales = read('src', 'routes', 'sales.js');
  assert.match(sales, /router\.get\('\/cost-history', requireModules\('ventas-productos'\)/);
  assert.match(sales, /FROM \{s\}\.product_cost_ledger l/);
  // una caja no entra: la ruta no está en el mapa de módulos de caja
  const map = sales.match(/const CASHIER_SALES_MODULE = (\{[^}]*\})/)[1];
  assert.doesNotMatch(map, /cost-history/);

  const html = read('public', 'app.html');
  assert.match(html, /id="sbpTabs"/);
  assert.match(html, /data-sbp-tab="costs"[^>]*id="sbpTabCosts"|id="sbpTabCosts"/);
  assert.match(html, /id="sbpSalesPane"/);
  assert.match(html, /id="sbpCostPane"/);
  assert.match(html, /\/static\/js\/cost-history\.js/);
  assert.match(html, /\/static\/css\/cost-history\.css/);
  assert.ok(html.indexOf('<script src="/static/js/sales-products.js') < html.indexOf('<script src="/static/js/cost-history.js'),
    'cost-history.js envuelve loadSalesByProduct, así que va después');

  const js = read('public', 'js', 'cost-history.js');
  assert.match(js, /\/api\/sales\/cost-history/);
  assert.match(js, /isCashierUser/);
  assert.match(js, /function exportExcel/);
  assert.match(js, /function exportPdf/);
  assert.match(js, /Qué movió el costo de la receta/);
  assert.match(js, /Precios pagados en compras/);
  assert.match(js, /Línea de tiempo/);
});
