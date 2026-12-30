const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { aggregateByProduct, replayCostChain, revalueWithoutHistory } = require('../src/utils/purchaseCorrection');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const route = read('src/routes/purchases.js');
const appJs = read('public/js/app.js');
const appHtml = read('public/app.html');

const purchaseRow = (over) => ({
  id: 2, sourceType: 'purchase', previousStock: 110, previousCost: 91.8182, entryQuantity: 20, entryCost: 13, newCost: 79.6923, atMs: 2000, ...over,
});

test('corregir una compra rehace su promedio y el de las compras posteriores', () => {
  // Había 10 a $10; se capturaron 100 a $100 (eran 10 a $10) y después se compraron 20 a $13.
  const result = replayCostChain({
    start: { stock: 10, cost: 10 }, line: { quantity: 10, unitCost: 10 }, stockShift: -90, laterRows: [purchaseRow()],
  });
  assert.equal(result.own.newCost, 10);
  assert.equal(result.finalCost, 11.5);
  assert.equal(result.updates[0].previousStock, 20);
  assert.equal(result.overridden, false);
});

test('un costo editado a mano después de la compra detiene el arrastre', () => {
  const manual = { id: 3, sourceType: 'manual_edit', previousCost: 79.6923, newCost: 15, entryQuantity: 0, atMs: 3000 };
  const result = replayCostChain({
    start: { stock: 10, cost: 10 }, line: { quantity: 10, unitCost: 10 }, stockShift: -90, laterRows: [purchaseRow(), manual, purchaseRow({ id: 4 })],
  });
  assert.equal(result.overridden, true);
  assert.deepEqual(result.updates.map((row) => row.id), [2, 3]);
});

test('lo posterior a un conteo físico conserva la existencia contada', () => {
  const result = replayCostChain({
    start: { stock: 10, cost: 10 }, line: { quantity: 10, unitCost: 10 }, stockShift: -90, countedAtMs: 1500, laterRows: [purchaseRow()],
  });
  assert.equal(result.updates[0].previousStock, 110);
});

test('en reventa con receta los renglones de receta no cortan el promedio de compra', () => {
  const recipe = { id: 9, sourceType: 'recipe_recalc', previousCost: 12, newCost: 14, entryQuantity: 0, atMs: 1500 };
  const result = replayCostChain({
    start: { stock: 0, cost: 0 }, line: { quantity: 10, unitCost: 8 }, isResale: true, laterRows: [recipe],
  });
  assert.equal(result.finalCost, 8);
  assert.equal(result.overridden, false);
});

test('sin historial se quita lo mal capturado del promedio vigente', () => {
  const cost = revalueWithoutHistory({ stock: 110, cost: 91.8182, oldLine: { quantity: 100, unitCost: 100 }, newLine: { quantity: 10, unitCost: 10 } });
  assert.ok(Math.abs(cost - 10) < 0.001);
});

test('el mismo producto en dos renglones se junta con costo ponderado', () => {
  const row = aggregateByProduct([{ productId: 1, quantity: 2, unitCost: 10 }, { productId: 1, quantity: 2, unitCost: 20 }]).get(1);
  assert.equal(row.quantity, 4);
  assert.equal(row.unitCost, 15);
});

test('sólo la cuenta principal corrige una orden recibida, en el servidor y en la pantalla', () => {
  assert.match(route, /received && req\.user\.role !== 'owner'/);
  assert.match(appJs, /ME\?\.role==='owner'&&order\.status==='received'/);
  assert.match(appHtml, /id="purchaseOrderCorrectionNote"/);
});
