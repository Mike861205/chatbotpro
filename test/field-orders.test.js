const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { folioOf, orderKey, takenAtFrom, lineQuantities, createFieldOrder, cancelFieldOrder, summarizeHabits } = require('../src/utils/fieldOrders');
const { normalizeSellerInput } = require('../src/utils/fieldSales');
const { ordersPdf, pickingPdf, pickingLines } = require('../src/utils/fieldOrdersPdf');
const { wrapText, textWidth, encodable } = require('../src/utils/simplePdf');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const items = [{ name: 'Refresco', qty: 10, unit: 'pcs' }, { name: 'Frijol', qty: 2.5, unit: 'kg' }];
const cap = (item) => item.qty;
const tooMany = (item, max) => `máximo ${max} de ${item.name}`;

const order = (id, lines, extra = {}) => ({
  id, folio: folioOf(id), clientName: 'Abarrotes Ñandú', contact: '', phone: '6691112233', address: 'Centro', branchName: 'Almacén',
  sellerName: 'Juan', takenAt: '29/12/2026 10:00', deliveryDate: '2026-12-30', notes: '', units: 3, total: 100,
  lines: lines.map((line, index) => ({ line: index, variantId: null, unit: 'pcs', price: 10, picked: null, qty: line.picked ?? line.ordered, ...line })), ...extra,
});
/** Texto de todas las páginas de un PDF hecho con simplePdf. */
function pdfText(buffer) {
  const raw = buffer.toString('latin1');
  return [...raw.matchAll(/\/Length (\d+) \/Filter \/FlateDecode >>\nstream\n/g)]
    .map((match) => zlib.inflateSync(buffer.subarray(match.index + match[0].length, match.index + match[0].length + Number(match[1]))).toString('latin1')).join('\n');
}

test('modo de trabajo del vendedor: pedidos, o pedidos y venta directa (los de antes)', () => {
  const seller = { name: 'Juan', username: 'juan', branchId: 1, stockMode: 'assigned' };
  assert.equal(normalizeSellerInput({ ...seller, salesMode: 'orders' }).salesMode, 'orders');
  assert.equal(normalizeSellerInput(seller).salesMode, 'both');
});

test('surtir: cada renglón entre cero y lo pedido, piezas completas salvo a granel', () => {
  assert.deepEqual(lineQuantities(items, undefined, cap, tooMany), [10, 2.5]);
  assert.deepEqual(lineQuantities(items, [{ line: 0, qty: 4 }, { line: 1, qty: 1.25 }], cap, tooMany), [4, 1.25]);
  assert.throws(() => lineQuantities(items, [{ line: 0, qty: 11 }], cap, tooMany), /máximo 10 de Refresco/);
  assert.throws(() => lineQuantities(items, [{ line: 0, qty: -1 }], cap, tooMany), /cantidad/);
  assert.throws(() => lineQuantities(items, [{ line: 0, qty: 1.5 }], cap, tooMany), /pieza completa/);
  assert.throws(() => lineQuantities(items, [{ line: 0, qty: 'x' }], cap, tooMany), /cantidad/);
});

test('un pedido sin señal conserva su hora, pero no una futura ni de hace más de 30 días', () => {
  const now = Date.parse('2026-12-29T18:00:00Z');
  const ago = (days) => new Date(now - days * 86400e3).toISOString();
  assert.equal(takenAtFrom(ago(6), now).toISOString(), ago(6));
  assert.equal(takenAtFrom(ago(31), now), null);
  assert.equal(takenAtFrom(ago(-1), now), null);
  assert.equal(takenAtFrom('', now), null);
});

test('un pedido reenviado con la misma clave no se vuelve a guardar', async () => {
  assert.throws(() => orderKey('corta'), /seguridad/);
  const t = { get: async () => ({ id: 7 }), tx: () => assert.fail('no debe escribir') };
  assert.deepEqual(await createFieldOrder(t, 1, { idempotencyKey: 'abcdefghijklmnop' }, {}), { duplicate: true, id: 7 });
});

test('el vendedor no cancela lo que el almacén ya surtió ni pedidos de otro', async () => {
  const db = (row) => {
    const t = { get: async (sql) => (/field_sellers/.test(sql) ? { id: 1 } : row), run: () => assert.fail('no debe escribir'), tx: async (work) => work(t) };
    return t;
  };
  const row = { id: 3, seller_id: 1, items: '[]' };
  await assert.rejects(() => cancelFieldOrder(db({ ...row, status: 'ready' }), 3, { reason: 'no quiso', sellerId: 1 }), /ya surtió/);
  await assert.rejects(() => cancelFieldOrder(db({ ...row, status: 'pending' }), 3, { reason: 'no quiso', sellerId: 2 }), /no encontrado/);
});

test('la lista de surtido suma cada producto y omite lo no surtido', () => {
  const lines = pickingLines([
    order(1, [{ productId: 5, name: 'Refresco', ordered: 12 }, { productId: 6, name: 'Agua', ordered: 2, picked: 0 }]),
    order(2, [{ productId: 5, name: 'Refresco', ordered: 6, picked: 4 }]),
  ]);
  assert.deepEqual(lines.map((line) => [line.name, line.qty, line.orders]), [['Refresco', 16, ['P-0001 ×12', 'P-0002 ×4']]]);
});

test('el PDF trae acentos, una hoja por pedido y corta los pedidos largos en varias', () => {
  const business = { name: 'Distribuidora', primaryColor: '#ff6b35', currency: 'MXN' };
  const pages = (buffer) => (buffer.toString('latin1').match(/\/Type \/Page /g) || []).length;
  const short = order(1, [{ productId: 5, name: 'Café (molido)', ordered: 3 }]);
  const file = ordersPdf([short, order(2, short.lines)], business);
  assert.equal(file.subarray(0, 5).toString(), '%PDF-');
  assert.equal(pages(file), 2);
  const text = pdfText(file);
  assert.match(text, /Abarrotes \\321and\\372/);
  assert.match(text, /Caf\\351 \\\(molido\\\)/);
  const long = order(3, Array.from({ length: 70 }, (_, index) => ({ productId: index + 1, name: `Producto ${index + 1}`, ordered: 1 })));
  assert.ok(pages(ordersPdf([long], business)) >= 3);
  assert.match(pdfText(ordersPdf([long], business)), /Hoja 1 de [3-9]/);
  assert.equal(pages(pickingPdf([short], business, 'hoy')), 1);
});

test('el texto del PDF se parte al ancho y no truena con emojis', () => {
  assert.equal(encodable('Agua 💧 1 L'), 'Agua  1 L');
  for (const line of wrapText(`${'palabra '.repeat(30)}${'x'.repeat(200)}`, 120, 10)) assert.ok(textWidth(line, 10) <= 120, line);
});

test('la app guarda antes de enviar y manda negocios, pedidos y entregas en orden', () => {
  const app = read('public/js/vendor-app.js');
  assert.match(app, /STATE\.queue\.push\(entry\);\n    if \(saveQueue\(\)\) return entry;/);
  for (const type of ['client', 'order', 'sale', 'fail']) assert.match(app, new RegExp(`\\n    ${type}: \\(entry\\) =>`));
  assert.match(read('public/sw.js'), /vendorPage \|\| url\.pathname\.includes\('\/vendor-app\.'\)/);
});

test('reiniciar la operación de un negocio también borra sus pedidos de ruta', () => {
  assert.match(read('src/utils/tenantOperationReset.js'), /DELETE FROM \{s\}\.field_orders/);
});

test('lo que suele pedir: última visita, cantidad de costumbre y lo más repetido primero', () => {
  const line = (id, qty, extra = {}) => ({ id, qty, price: 10, ...extra });
  const row = (day, total, lines) => ({ client_id: 7, day, total, items: JSON.stringify(lines) });
  const habit = summarizeHabits([
    row('2026-12-28', 90, [line(1, 6), line(2, 1.5)]),
    row('2026-12-20', 130, [line(1, 9), line(3, 2, { variantId: 4 }), line(2, 2)]),
    row('2026-12-10', 0, []),
    row('2026-12-01', 10, [line(1, 12)]),
  ])[7];
  assert.equal(habit.lastDay, '2026-12-28');
  assert.equal(habit.lastTotal, 90);
  assert.deepEqual(habit.last, [{ productId: 1, variantId: null, qty: 6 }, { productId: 2, variantId: null, qty: 1.5 }]);
  assert.deepEqual(habit.usual, [{ productId: 1, variantId: null, qty: 9 }, { productId: 2, variantId: null, qty: 1.8 }, { productId: 3, variantId: 4, qty: 2 }]);
});

test('otro día de entrega: calendario de la app, no el control del navegador (en computadora no abría)', () => {
  const app = read('public/js/vendor-app.js');
  assert.doesNotMatch(app, /type="date"/);
  assert.match(app, /data-calendar/);
  assert.match(app, /data-day="\$\{day\}"/);
  assert.match(read('public/sw.js'), /vendor-app/);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'public/fonts/vendor-app.woff2')));
});

