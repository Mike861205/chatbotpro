const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const { normalizePayment } = require('../src/routes/pos');

const rejects = (fn, pattern) => assert.throws(fn, (err) => err.statusCode === 400 && pattern.test(err.message));

test('un código de barras en "Efectivo recibido" se rechaza con mensaje claro, no con error 500', () => {
  // EAN-13 (rebasa la columna numeric(12,2)) y EAN-8 (cabría en la base, pero es incoherente).
  rejects(() => normalizePayment('cash', {}, 152, '7421000123456'), /excede el máximo/);
  rejects(() => normalizePayment('cash', {}, 152, '75012345'), /no es coherente.*código de barras/);
  rejects(() => normalizePayment('mixed', { cash: 100, card: 52, cardType: 'debit' }, 152, '75012345'), /no es coherente/);
  rejects(() => normalizePayment('mixed', { cash: 1e11, card: 1, cardType: 'debit' }, 1e11 + 1, 0), /excede el máximo/);
});

test('pagos reales con billetes grandes en cualquier moneda siguen pasando', () => {
  // MXN: refresco de 15 con billete de 1,000.
  assert.equal(normalizePayment('cash', {}, 15, 1000).cashChange, 985);
  // COP / PYG: compra de 1,500 con billete de 100,000.
  assert.equal(normalizePayment('cash', {}, 1500, 100000).cashChange, 98500);
  // Venta grande en VES/COP pagada justa.
  assert.equal(normalizePayment('cash', {}, 2500000, 3000000).cashChange, 500000);
  // Sin efectivo recibido se toma el total.
  assert.equal(normalizePayment('cash', {}, 120, '').cashReceived, 120);
  // Mixto normal.
  assert.equal(normalizePayment('mixed', { cash: 150, card: 250, cardType: 'credit' }, 400, 200).cashChange, 50);
});

test('el total, el envío y el precio capturado tienen tope; la base nunca devuelve 500 por un importe enorme', () => {
  rejects(() => normalizePayment('card', { cardType: 'debit' }, 1e10, 0), /total de la venta excede/);
  const pos = read('src/routes/pos.js');
  assert.match(pos, /const POS_MAX_AMOUNT = 99999999\.99;/);
  assert.equal((pos.match(/assertPosAmount\(deliveryFee, 'El costo de envío'\)/g) || []).length, 2);
  assert.match(pos, /requestedPrice > POS_MAX_AMOUNT/);
  const server = read('server.js');
  assert.match(server, /err\?\.code === '22003'[\s\S]{0,300}res\.status\(400\)/);
});

test('la caja detecta el escáner en los campos de cobro y revisa la coherencia antes de cobrar', () => {
  const app = read('public/js/app.js');
  assert.match(app, /const POS_PAYMENT_SCAN_FIELDS = \['#posCashReceived', '#posMixCash'/);
  assert.match(app, /POS_PAYMENT_SCAN_FIELDS\.forEach\(\(selector\) => watchPosScanField\(\$\(selector\)\)\)/);
  const watch = app.slice(app.indexOf('function watchPosScanField'), app.indexOf('function posCashCoherence'));
  // Enter del escáner: no envía el cobro, devuelve el importe anterior e intenta agregar el producto.
  assert.match(watch, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*input\.value = before;/);
  assert.match(watch, /addPosProductByBarcode\(code\)/);
  // Mismo tope y regla que el servidor.
  assert.match(app, /const POS_MAX_AMOUNT = 99999999\.99;/);
  assert.match(app, /received >= 1000000 && received > due \* 1000/);
  const submit = app.slice(app.indexOf("$('#posCheckoutForm')?.addEventListener('submit'"));
  const head = submit.slice(0, submit.indexOf('POS_CHECKOUT_IN_FLIGHT = true;'));
  assert.match(head, /const checkoutForm = e\.currentTarget;/);
  assert.match(head, /posCashCoherence\(\)/);
  assert.match(head, /askConfirm\(/);
  assert.doesNotMatch(submit.slice(0, 2500), /e\.currentTarget\.querySelector/);
});
