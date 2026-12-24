'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { availablePayments } = require('../src/utils/webStore');

const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8').replace(/\r\n/g, '\n');

test('en la tienda, Mercado Pago se ofrece como pago seguro con tarjeta y sigue contando como Mercado Pago', () => {
  const [option] = availablePayments({
    config: { payments: { mercadopago: true } }, secrets: { mercadopago: { accessToken: `TEST-${'a'.repeat(30)}` } },
    currency: 'MXN', bankAccounts: [], customMethods: [],
  });
  assert.equal(option.label, 'Pago seguro con tarjeta de débito y crédito');
  assert.equal(option.id, 'mercadopago');
});

// Un renglón que no cabe hace que la impresora encoja todo el ticket (pasó con «Transferencia · Mercado Pago»).
test('el nombre del medio de pago puede partirse en el ticket; los importes no', () => {
  assert.match(app, /td\.r \{ text-align: right; white-space: nowrap; \}\n\s*td\.r\.wrap, td\.r small \{ white-space: normal; \}/);
  assert.match(app, /<td>Método<\/td><td class="r wrap">\$\{methodCell\}<\/td>/);
  assert.match(app, /<td>Pago indicado<\/td><td class="r wrap">\$\{methodCell\}<\/td>/);
  assert.match(app, /const methodCell = onlineSource \? `Transferencia<br>\$\{esc\(onlineSource\)\}`/);
  assert.match(app, /Number\(breakdownObj\[method\]\) > 0 && !onlineSource/);
});
