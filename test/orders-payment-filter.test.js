const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ordersRouter = require('../src/routes/orders');
const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const ordersRouteJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'orders.js'), 'utf8');

test('parsePaymentMethodsFilter parses single and multi-select payment methods cleanly', () => {
  assert.deepEqual(ordersRouter.parsePaymentMethodsFilter({}), []);
  assert.deepEqual(ordersRouter.parsePaymentMethodsFilter({ paymentMethods: 'all' }), []);
  assert.deepEqual(ordersRouter.parsePaymentMethodsFilter({ paymentMethod: 'cash' }), ['cash']);
  assert.deepEqual(
    ordersRouter.parsePaymentMethodsFilter({ paymentMethods: 'cash, card, custom_uber_eats, cash, multiple' }),
    ['cash', 'card', 'custom_uber_eats', 'mixed']
  );
  assert.deepEqual(
    ordersRouter.parsePaymentMethodsFilter({ paymentMethods: 'cash,invalid;DROP TABLE,transfer' }),
    ['cash', 'transfer']
  );
});

test('expandPaymentMethodsForSql expands mixed to match legacy multiple payment_method rows', () => {
  assert.deepEqual(ordersRouter.expandPaymentMethodsForSql(['cash', 'card']), ['cash', 'card']);
  assert.deepEqual(ordersRouter.expandPaymentMethodsForSql(['cash', 'mixed']), ['cash', 'mixed', 'multiple']);
});

test('buildOrderPaymentMethodOptions includes core, active custom, credit, and historically observed methods', () => {
  const options = ordersRouter.buildOrderPaymentMethodOptions(
    [
      { id: 'custom_uber', label: 'Uber Eats', active: true },
      { id: 'custom_inactive_unused', label: 'No Usado', active: false },
      { id: 'custom_inactive_used', label: 'Didi Anterior', active: false },
    ],
    [
      { method: 'cash', sample_breakdown: null },
      { method: 'credit', sample_breakdown: null },
      { method: 'custom_inactive_used', sample_breakdown: null },
      { method: 'custom_oxxo', sample_breakdown: JSON.stringify({ customLabel: 'OXXO Pay' }) },
    ]
  );

  const ids = options.map((o) => o.id);
  assert.ok(ids.includes('cash'));
  assert.ok(ids.includes('card'));
  assert.ok(ids.includes('transfer'));
  assert.ok(ids.includes('platform'));
  assert.ok(ids.includes('mixed'));
  assert.ok(ids.includes('credit'));
  assert.ok(ids.includes('custom_uber'));
  assert.ok(ids.includes('custom_inactive_used'));
  assert.ok(ids.includes('custom_oxxo'));
  assert.ok(!ids.includes('custom_inactive_unused'), 'unused inactive custom methods should not clutter filter');
  assert.equal(options.find((o) => o.id === 'custom_oxxo')?.label, 'OXXO Pay');
  assert.equal(options.find((o) => o.id === 'custom_inactive_used')?.active, false);
});

test('Pedidos view includes multi-select payment method chips, summary, API query param, and PDF metadata', () => {
  assert.match(appHtml, /id="ordersPaymentFilterBar"/);
  assert.match(appHtml, /id="ordersPaymentChips"/);
  assert.match(appHtml, /id="ordersPaymentSummary"/);
  assert.match(appHtml, /id="ordersPaymentClear"/);
  assert.match(ordersRouteJs, /router\.get\('\/payment-methods'/);
  assert.match(ordersRouteJs, /LOWER\(TRIM\(COALESCE\(payment_method,\s*''\)\)\)\s*=\s*ANY\(\$\$\{params\.length\}::text\[\]\)/);
  assert.match(appJs, /params\.set\('paymentMethods',\s*orderPaymentMethods\.join\(','\)\)/);
  assert.match(appJs, /Medios de pago: \$\{activePayLabels\.length \? activePayLabels\.join\(', '\) : 'Todos'\}/);
});

test('Pedidos filtra por tienda web y por pago en línea sin sacarlo de Transferencia', () => {
  assert.equal(ordersRouter.buildOrderPaymentMethodOptions().find((o) => o.id === 'online_pay')?.label, 'Mercado Pago / Stripe / PayPal');
  assert.match(appHtml, /id="ordersSourceChips"/);
  assert.match(appJs, /params\.set\('source', orderSourceFilter\)/);
  assert.match(ordersRouteJs, /source_channel = 'web'/);
});
