const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8').replace(/\r\n/g, '\n');
const app = read('public', 'js', 'app.js');
const context = vm.createContext({ esc: (value) => String(value) });
vm.runInContext(app.slice(app.indexOf('function webPaymentStamp('), app.indexOf('function buildThermalTicketDocument(')), context);
const stamp = (...args) => context.webPaymentStamp(...args);

test('lo pagado en línea dice que ya pagó; la transferencia de la tienda queda pendiente de foto', () => {
  const paid = stamp('web', 'transfer', { online: true, transferSource: 'Mercado Pago' });
  assert.equal(paid.title, 'CLIENTE YA PAGÓ');
  assert.match(paid.detail, /Mercado Pago/);
  const pending = stamp('web', 'transfer', {});
  assert.equal(pending.paid, false);
  assert.match(pending.detail, /FOTO DE LA TRANSFERENCIA/);
});

test('no toca transferencias de mostrador o chatbot, ni efectivo o tarjeta', () => {
  assert.equal(stamp('', 'transfer', {}), null);
  assert.equal(stamp('chatbot', 'transfer', null), null);
  assert.equal(stamp('web', 'cash', {}), null);
  assert.equal(stamp('web', 'card', {}), null);
  assert.equal(context.webPaymentStampHtml(null, 14, 80), '');
});

test('el recuadro y la etiqueta de la lista muestran el estado', () => {
  assert.match(context.webPaymentStampHtml(stamp('web', 'transfer', {}), 14, 80), /font-size:22px">PENDIENTE DE PAGO/);
  assert.match(context.webPaymentBadge({ source_channel: 'web', payment_method: 'transfer', payment_breakdown: {} }), /PENDIENTE DE FOTO/);
  assert.match(context.webPaymentBadge({ source_channel: 'web', payment_method: 'transfer', payment_breakdown: { online: true } }), /YA PAGÓ/);
});

test('el origen del pedido llega al cobro, al historial y a las ventas recientes', () => {
  const pos = read('src', 'routes', 'pos.js');
  assert.equal((pos.match(/service_branch_id, service_branch_name, source_channel,\n/g) || []).length, 2);
  assert.match(pos, /delivery_address, delivery_neighborhood, delivery_reference, source_channel,/);
});
