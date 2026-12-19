const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ordersRouter = require('../src/routes/orders');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const appHtml = read('public/app.html');
const appJs = read('public/js/app.js');

test('parseDeliveryModeFilter sólo acepta domicilio o recoger; cualquier otra cosa es "todos"', () => {
  assert.equal(ordersRouter.parseDeliveryModeFilter({}), '');
  assert.equal(ordersRouter.parseDeliveryModeFilter({ deliveryMode: 'delivery' }), 'delivery');
  assert.equal(ordersRouter.parseDeliveryModeFilter({ deliveryMode: ' PICKUP ' }), 'pickup');
  assert.equal(ordersRouter.parseDeliveryModeFilter({ deliveryMode: 'all' }), '');
  assert.equal(ordersRouter.parseDeliveryModeFilter({ deliveryMode: "delivery'; DROP TABLE orders;--" }), '');
});

async function runOrdersRoute(query, user = { role: 'owner' }) {
  const layer = ordersRouter.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.get);
  const handler = layer.route.stack[0].handle;
  const captured = { sql: '', params: [] };
  const req = {
    query, user, timezone: 'America/Mexico_City',
    tdb: { all: async (sql, params) => { captured.sql = sql; captured.params = params; return []; } },
  };
  let body;
  await handler(req, { json: (value) => { body = value; } }, (error) => { throw error; });
  return { ...captured, body };
}

test('GET /api/orders filtra en el servidor: domicilio, recoger y sin filtro', async () => {
  const all = await runOrdersRoute({});
  assert.ok(!all.sql.includes('receiving_mode_behavior, \'\') = \'delivery\''), 'sin filtro no debe restringir por entrega');

  const delivery = await runOrdersRoute({ deliveryMode: 'delivery' });
  assert.ok(delivery.sql.includes(ordersRouter.DELIVERY_ORDER_SQL));
  assert.ok(!delivery.sql.includes(`NOT ${ordersRouter.DELIVERY_ORDER_SQL}`));

  const pickup = await runOrdersRoute({ deliveryMode: 'pickup' });
  assert.ok(pickup.sql.includes(`NOT ${ordersRouter.DELIVERY_ORDER_SQL}`));

  const bogus = await runOrdersRoute({ deliveryMode: 'x' });
  assert.ok(!bogus.sql.includes(ordersRouter.DELIVERY_ORDER_SQL));
});

test('el filtro de entrega se combina con medio de pago, estatus y sucursal en la misma consulta', async () => {
  const { sql, params } = await runOrdersRoute({ deliveryMode: 'delivery', status: 'confirmado', paymentMethods: 'cash', branchId: '3' });
  assert.ok(sql.includes(ordersRouter.DELIVERY_ORDER_SQL));
  assert.match(sql, /status = \$1/);
  assert.match(sql, /ANY\(\$2::text\[\]\)/);
  assert.deepEqual(params.slice(0, 3), ['confirmado', ['cash'], 3]);
});

test('la regla de domicilio del servidor coincide con la que pinta la tabla', () => {
  assert.match(ordersRouter.DELIVERY_ORDER_SQL, /receiving_mode_behavior, ''\) = 'delivery'/);
  assert.match(ordersRouter.DELIVERY_ORDER_SQL, /COALESCE\(delivery, ''\) = 'domicilio'/);
  assert.match(appJs, /function isDeliveryOrder\(order\) \{\s*return order\?\.receiving_mode_behavior === 'delivery' \|\| order\?\.delivery === 'domicilio';/);
});

test('Pedidos tiene la barra Tipo de entrega, manda deliveryMode a la API y la limpia con "Limpiar"', () => {
  assert.match(appHtml, /id="ordersDeliveryFilterBar"/);
  assert.match(appHtml, /id="ordersDeliveryChips"/);
  assert.match(appHtml, /id="ordersDeliverySummary"/);
  assert.match(appJs, /params\.set\('deliveryMode',\s*orderDeliveryMode\)/);
  assert.match(appJs, /data-delivery-mode/);
  const clear = appJs.slice(appJs.indexOf("$('#ordersClearDate')?.addEventListener"));
  assert.match(clear.slice(0, 400), /orderDeliveryMode = '';/);
  assert.match(appJs, /Entrega: \$\{orderDeliveryModeLabel\(\)\}/);
});

function clientHelpers() {
  const pick = (from, to) => appJs.slice(appJs.indexOf(from), appJs.indexOf(to));
  const code = pick('const ORDER_DELIVERY_MODES', 'function fallbackOrderPaymentOptions');
  const elements = { '#ordersDeliverySummary': { innerHTML: '' }, '#ordersDeliveryChips': { innerHTML: '' } };
  const context = {
    $: (selector) => elements[selector],
    fmtMoney: (n) => `$${Number(n || 0).toFixed(2)}`,
    esc: (s) => String(s ?? ''),
    elements,
  };
  vm.runInNewContext(
    `var orderStatusFilter = ''; var orderDeliveryMode = ''; var LAST_ORDERS = [];\n${code}\n`
    + 'this.ordersDeliveryStats = ordersDeliveryStats; this.updateOrdersDeliverySummary = updateOrdersDeliverySummary;'
    + 'this.renderOrdersDeliveryChips = renderOrdersDeliveryChips; this.orderDeliveryModeLabel = orderDeliveryModeLabel;',
    context,
  );
  return context;
}

const sample = [
  { id: 1, status: 'confirmado', delivery: 'domicilio', delivery_fee: 50, total: 299 },
  { id: 2, status: 'entregado', receiving_mode_behavior: 'delivery', delivery: '', delivery_fee: 40, total: 240 },
  { id: 3, status: 'cancelado', delivery: 'domicilio', delivery_fee: 50, total: 500 },
  { id: 4, status: 'confirmado', delivery: 'recoger', delivery_fee: 0, total: 164 },
  { id: 5, status: 'confirmado', delivery: 'comer_sucursal', delivery_fee: 0, total: 100 },
];

test('el resumen cuenta domicilios, suma ventas y envíos, e ignora cancelados', () => {
  const ctx = clientHelpers();
  const stats = ctx.ordersDeliveryStats(sample);
  assert.equal(stats.deliveryCount, 2);
  assert.equal(stats.deliverySales, 539);
  assert.equal(stats.deliveryFees, 90);
  assert.equal(stats.cancelledDelivery, 1);
  assert.equal(stats.otherCount, 2);
  assert.equal(stats.otherSales, 264);
  assert.equal(stats.counted, 4);
  assert.equal(stats.capped, false);
});

test('en la pestaña Cancelados los cancelados sí cuentan', () => {
  const ctx = clientHelpers();
  ctx.orderStatusFilter = 'cancelado';
  const stats = ctx.ordersDeliveryStats([sample[2]]);
  assert.equal(stats.deliveryCount, 1);
  assert.equal(stats.deliverySales, 500);
  assert.equal(stats.cancelledDelivery, 0);
});

test('el texto del resumen cambia según el modo y avisa cuando la lista llega al tope de 500', () => {
  const ctx = clientHelpers();
  const text = () => ctx.elements['#ordersDeliverySummary'].innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  ctx.updateOrdersDeliverySummary(sample);
  assert.match(text(), /2 de 4 pedidos son a domicilio/);
  assert.match(text(), /Ventas a domicilio \$539\.00/);
  assert.match(text(), /Envíos incluidos \$90\.00/);
  assert.match(text(), /1 cancelado no suma(?!n)/, 'el cancelado se avisa también en la vista Todos');

  ctx.updateOrdersDeliverySummary([sample[0]]);
  assert.match(text(), /1 de 1 pedido es a domicilio/);

  ctx.orderDeliveryMode = 'delivery';
  ctx.updateOrdersDeliverySummary(sample.filter((o) => o.delivery === 'domicilio' || o.receiving_mode_behavior === 'delivery'));
  assert.match(text(), /2 domicilios/);
  assert.match(text(), /Ventas \$539\.00/);
  assert.match(text(), /1 cancelado no suma(?!n)/);
  assert.ok(!/más recientes/.test(text()));

  ctx.orderDeliveryMode = 'pickup';
  ctx.updateOrdersDeliverySummary(sample.filter((o) => o.delivery === 'recoger' || o.delivery === 'comer_sucursal'));
  assert.match(text(), /2 pedidos para recoger \/ en sucursal/);
  assert.match(text(), /Ventas \$264\.00/);

  ctx.orderDeliveryMode = 'delivery';
  const many = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, status: 'confirmado', delivery: 'domicilio', delivery_fee: 10, total: 100 }));
  ctx.updateOrdersDeliverySummary(many);
  assert.match(text(), /500 domicilios/);
  assert.match(text(), /500 más recientes/);
});

test('los chips marcan el modo activo y exponen su id en data-delivery-mode', () => {
  const ctx = clientHelpers();
  ctx.orderDeliveryMode = 'delivery';
  ctx.renderOrdersDeliveryChips();
  const html = ctx.elements['#ordersDeliveryChips'].innerHTML;
  assert.match(html, /data-delivery-mode="delivery"/);
  assert.match(html, /data-delivery-mode="pickup"/);
  assert.match(html, /data-delivery-mode=""/);
  assert.match(html, /orders-pay-chip on" data-delivery-mode="delivery" aria-pressed="true"/);
  assert.match(html, /aria-pressed="false"/);
  assert.equal(ctx.orderDeliveryModeLabel('delivery'), 'Domicilio');
});
