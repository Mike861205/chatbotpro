const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildCustomerReport, levelFor, phoneKey, resolveCustomerPeriod } = require('../src/utils/customerReport');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const TODAY = '2026-12-26';

const row = (over) => ({
  id: 1, name: 'Ana', phone: '6241281869', total_orders: 1, total_amount: 100,
  first_at: '2026-12-26 10:00', last_at: '2026-12-26 10:00', orders: 1, amount: 100, web_orders: 0, ...over,
});
const report = (rows, query = {}) => buildCustomerReport(rows, { period: resolveCustomerPeriod(query, TODAY), today: TODAY });

test('el mismo teléfono escrito distinto es la misma persona', () => {
  for (const phone of ['+526241281869', '5216241281869', '624 128 1869', '(624) 128-1869', '00526241281869']) {
    assert.equal(phoneKey(phone), '6241281869', phone);
  }
  assert.equal(phoneKey('+504 9999-8888'), phoneKey('99998888'));
  assert.equal(phoneKey('04142920974'), phoneKey('+58 414 2920974'));
  assert.equal(phoneKey(''), '');
  assert.equal(phoneKey('123'), '');
});

test('une las fichas del mismo teléfono: suma pedidos y conserva primer y último pedido', () => {
  const result = report([
    row({ id: 1, name: 'Ana vieja', total_orders: 3, total_amount: 300, orders: 3, amount: 300, first_at: '2026-10-01 09:00', last_at: '2026-11-01 09:00' }),
    row({ id: 2, name: 'Ana López', phone: '+526241281869', web_orders: 1 }),
  ]);
  assert.equal(result.customers.length, 1);
  const [ana] = result.customers;
  assert.equal(ana.name, 'Ana López');
  assert.equal(ana.total_orders, 4);
  assert.equal(ana.amount, 400);
  assert.equal(ana.web_orders, 1);
  assert.equal(ana.chat_orders, 3);
  assert.equal(ana.first_at, '2026-10-01 09:00');
  assert.equal(ana.level, 'frequent');
  assert.equal(ana.is_new, false);
});

test('las fichas sin teléfono no se juntan entre sí', () => {
  assert.equal(report([row({ id: 1, phone: '' }), row({ id: 2, phone: '' })]).customers.length, 2);
});

test('nuevo es quien hizo su primer pedido dentro del periodo; hoy no incluye a quien no pidió hoy', () => {
  const result = report([
    row({ id: 1, phone: '6240000001' }),
    row({ id: 2, phone: '6240000002', total_orders: 2, total_amount: 500, first_at: '2026-12-01 12:00' }),
    row({ id: 3, phone: '6240000003', orders: 0, amount: 0, first_at: '2026-12-01 12:00', last_at: '2026-12-01 12:00' }),
  ], { period: 'today' });
  assert.deepEqual(result.customers.map((c) => [c.id, c.is_new]), [[1, true], [2, false]]);
  assert.equal(result.summary.customers, 2);
  assert.equal(result.summary.newCustomers, 1);
  assert.equal(result.summary.repeatCustomers, 1);
  assert.equal(result.summary.amount, 200);
  assert.equal(result.summary.avgTicket, 100);
});

test('sin periodo, nuevo significa primer pedido en los últimos 30 días', () => {
  const result = report([
    row({ id: 1, phone: '6240000001', first_at: '2026-11-27 08:00' }),
    row({ id: 2, phone: '6240000002', first_at: '2026-11-26 23:00' }),
  ]);
  assert.deepEqual(result.customers.map((c) => c.is_new), [true, false]);
});

test('periodos, niveles y frecuencia', () => {
  assert.deepEqual(resolveCustomerPeriod({ period: '7d' }, TODAY), { key: '7d', start: '2026-12-20', end: TODAY });
  assert.deepEqual(resolveCustomerPeriod({ period: 'month' }, TODAY), { key: 'month', start: '2026-12-01', end: TODAY });
  assert.deepEqual(resolveCustomerPeriod({ period: 'custom', startDate: '2026-12-05', endDate: 'x' }, TODAY), { key: 'custom', start: '2026-12-05', end: null });
  assert.deepEqual(resolveCustomerPeriod({}, TODAY), { key: 'all', start: null, end: null });
  assert.deepEqual([1, 2, 3, 4, 9, 10].map(levelFor), ['new', 'repeat', 'repeat', 'frequent', 'frequent', 'vip']);
  const [customer] = report([row({ total_orders: 3, first_at: '2026-12-01 10:00', last_at: '2026-12-21 10:00' })]).customers;
  assert.equal(customer.every_days, 10);
  assert.equal(customer.days_since_last, 5);
});

test('la consulta cuenta lo cobrado en caja y deja fuera lo cancelado', () => {
  const route = read('src/routes/customers.js');
  assert.match(route, /source_channel IN \('chatbot', 'whatsapp', 'whatsapp_bot', 'web'\)/);
  assert.match(route, /<> 'cancelado'/);
  assert.match(route, /router\.use\(requireOwner\)/);
  // Un pedido web que se abre en mesa sigue siendo de la tienda web.
  assert.match(read('src/routes/pos.js'), /'table_account', source_channel = CASE WHEN source_channel = 'web' THEN 'web' ELSE 'chatbot' END/);
});

test('la pantalla tiene las tres subpestañas y los filtros de hoy y sucursal', () => {
  const html = read('public/app.html');
  for (const marker of ['data-tab="top"', 'data-tab="new"', 'data-tab="loyal"', 'data-period="today"', 'id="cuBranch"', 'customers.js', 'customers.css']) {
    assert.ok(html.includes(marker), marker);
  }
  assert.match(read('public/js/app.js'), /clientes: \(\) => window\.loadCustomers\?\.\(\)/);
});
