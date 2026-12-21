const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const root = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const { buildPosActivity, paymentLabel, saleChannelLabel } = require('../src/utils/posActivity');
const { requestTicketPrint, reprintAllowed } = require('../src/utils/ticketPrints');

// ── Armado de avisos ─────────────────────────────────────────────────────

test('el medio de pago se lee como en caja: tarjeta, plataforma, mixto, crédito y propios', () => {
  assert.equal(paymentLabel('cash', {}), 'Efectivo');
  assert.equal(paymentLabel('card', '{"cardType":"debit"}'), 'Tarjeta · Débito');
  assert.equal(paymentLabel('card', { cardType: 'credit' }), 'Tarjeta · Crédito');
  assert.equal(paymentLabel('platform', { platformProvider: 'uber' }), 'Plataforma · Uber Eats');
  assert.equal(paymentLabel('platform', {}), 'Plataforma');
  assert.equal(paymentLabel('mixed', { cash: 100, card: 200, transfer: 0 }), 'Mixto: Efectivo $100.00 + Tarjeta $200.00');
  assert.equal(paymentLabel('credit', { creditCustomerName: 'Luis' }), 'Crédito · Luis');
  assert.equal(paymentLabel('custom_vales', { customLabel: 'Vales' }), 'Vales');
  assert.equal(saleChannelLabel({ tableNumber: 4 }), 'Mesa 4');
  assert.equal(saleChannelLabel({ delivery: 'domicilio' }), 'Domicilio');
  assert.equal(saleChannelLabel({ selfService: true }), 'Autoservicio');
  assert.equal(saleChannelLabel({}), 'Mostrador');
});

test('cada aviso lleva monto, medio de pago, sucursal y quién lo hizo', () => {
  const sale = buildPosActivity({
    kind: 'pos_sale', orderId: 404, total: 568, branchName: 'Auroras', user: 'auroras',
    paymentMethod: 'card', paymentBreakdown: { cardType: 'debit' }, channelLabel: 'Mostrador',
    items: [{ qty: 1, name: 'SUPER ALITAS' }, { qty: 1, name: 'PAPAS CON POLLO JUMBO' }],
  });
  assert.equal(sale.key, 'sale:404');
  assert.equal(sale.title, '💵 Venta $568.00 · Auroras');
  assert.match(sale.body, /^Tarjeta · Débito · Ticket #404 · Mostrador · Cajero auroras · 1x SUPER ALITAS, 1x PAPAS/);

  const change = buildPosActivity({
    kind: 'pos_payment_change', orderId: 361, auditId: 24, total: 269, branchName: 'San José', user: 'sanjose',
    previousPaymentMethod: 'cash', paymentMethod: 'card', paymentBreakdown: { cardType: 'credit' }, authorizedBy: 'NIP del negocio',
  });
  assert.equal(change.key, 'audit:24');
  assert.equal(change.title, '🔁 Cambio de pago $269.00 · San José');
  assert.equal(change.body, 'Venta #361: Efectivo → Tarjeta · Crédito · por sanjose · con NIP');

  const cancel = buildPosActivity({
    kind: 'pos_cancel', orderId: 300, total: 150, branchName: 'Lomas del Sol', user: 'lomas',
    paymentMethod: 'cash', reason: 'Cliente se arrepintió',
  });
  assert.equal(cancel.title, '⛔ Venta cancelada $150.00 · Lomas del Sol');
  assert.equal(cancel.body, 'Ticket #300 · Efectivo · Motivo: Cliente se arrepintió · por lomas');

  const reprint = buildPosActivity({
    kind: 'pos_reprint', docType: 'sale', refId: 404, orderId: 404, total: 568, copy: 2,
    branchName: 'Auroras', user: 'auroras', authorizedBy: 'NIP del negocio', reason: 'Papel atorado',
  });
  assert.equal(reprint.title, '🖨 Reimpresión · Auroras');
  assert.equal(reprint.body, 'Ticket #404 $568.00 · copia 2 · por auroras · con NIP · Motivo: Papel atorado');
  assert.equal(buildPosActivity({ kind: 'pos_reprint', docType: 'round', refId: 9, roundNumber: 2, tableNumber: 5, copy: 1 }).documentLabel, 'Ronda 2 · Mesa 5');
  assert.equal(buildPosActivity({ kind: 'otro' }), null);
});

// ── Reimpresión con NIP aunque "Permitir reimprimir" esté apagado ─────────

const sale = {
  items: JSON.stringify([{ id: 1, name: 'Alitas 17 pza', qty: 1, price: 99 }]),
  total: 99, status: 'confirmado', payment_status: 'paid', created_at: '2026-12-16T16:01:00Z', branch_id: 3,
};

function fakePrintDb(settings = {}) {
  const prints = new Map();
  const audit = [];
  const db = {
    audit,
    run: async (sql, params) => {
      if (sql.includes('INSERT INTO {s}.sales_audit_log')) {
        audit.push(params);
        return { rows: [{ id: 70 + audit.length }] };
      }
      return { rows: [] };
    },
    all: async () => Object.entries(settings).map(([key, value]) => ({ key, value })),
    get: async (sql, params) => {
      if (sql.includes('FROM {s}.orders')) return sale;
      const key = params.slice(0, 3).join('|');
      if (sql.includes('INSERT INTO {s}.ticket_prints')) {
        if (prints.has(key)) return undefined;
        prints.set(key, 1);
        return { print_count: 1 };
      }
      if (sql.includes('UPDATE {s}.ticket_prints')) prints.set(key, prints.get(key) + 1);
      return { print_count: prints.get(key), first_printed_by: 'mike', first_printed_at: '16/12/2026 16:01' };
    },
    tx: async (callback) => callback(db),
  };
  return db;
}

test('con "Permitir reimprimir" apagado y NIP encendido, la copia sale sólo con el NIP y avisa al dueño', async () => {
  assert.equal(reprintAllowed({ enabled: false, requirePin: false }), false);
  assert.equal(reprintAllowed({ enabled: false, requirePin: true }), true);
  const db = fakePrintDb({ pos_reprint_enabled: '0', pos_reprint_require_pin: '1', pos_authorization_pin_hash: await bcrypt.hash('4321', 4) });
  const hooks = [];
  const print = (extra = {}) => requestTicketPrint(db, { username: 'sanjose', role: 'cashier' }, { docType: 'sale', refId: 361, source: 'historial', ...extra }, {
    onReprint: (detail) => hooks.push(detail),
  });

  assert.deepEqual(await print(), { reprint: false, copy: 0 });
  await assert.rejects(() => print(), (error) => error.code === 'REPRINT_CONFIRM' && error.details.requirePin === true);
  await assert.rejects(() => print({ confirmReprint: true, pin: '0000' }), { statusCode: 403 });
  assert.equal(db.audit.length, 0);
  assert.equal(hooks.length, 0);

  assert.deepEqual(await print({ confirmReprint: true, pin: '4321', reason: 'Cliente lo pidió' }), { reprint: true, copy: 1 });
  assert.equal(db.audit.length, 1);
  assert.equal(db.audit[0][9], 'NIP del negocio');
  assert.equal(hooks.length, 1);
  assert.deepEqual(hooks[0], {
    auditId: 71, docType: 'sale', refId: 361, orderId: 361, tableNumber: null, roundNumber: null, branchId: 3,
    total: 99, copy: 1, source: 'historial', reason: 'Cliente lo pidió', authorizedBy: 'NIP del negocio',
  });
});

test('sin ninguna de las dos opciones sigue siendo una sola impresión, y un aviso que falla no frena la copia', async () => {
  const off = fakePrintDb();
  await requestTicketPrint(off, { username: 'a' }, { docType: 'sale', refId: 1 });
  await assert.rejects(() => requestTicketPrint(off, { username: 'a' }, { docType: 'sale', refId: 1, confirmReprint: true }), { code: 'PRINT_LIMIT' });

  const free = fakePrintDb({ pos_reprint_enabled: '1' });
  await requestTicketPrint(free, { username: 'a' }, { docType: 'sale', refId: 1 });
  const grant = await requestTicketPrint(free, { username: 'a' }, { docType: 'sale', refId: 1, confirmReprint: true }, {
    onReprint: () => { throw new Error('push caído'); },
  });
  assert.deepEqual(grant, { reprint: true, copy: 1 });
});

// ── Push y socket: la actividad de caja sólo llega al dueño ───────────────

const notificationsPath = require.resolve('../src/notifications');
const configPath = require.resolve('../src/config');
const dbPath = require.resolve('../src/db');
const webpushPath = require.resolve('web-push');

function stubModule(id, exports) {
  return { id, filename: id, loaded: true, exports, children: [], paths: [] };
}

function loadNotifications({ columns = 2 } = {}) {
  const originals = new Map([configPath, dbPath, webpushPath].map((id) => [id, require.cache[id]]));
  const calls = { sends: [], queries: [], runs: [], emits: [] };
  require.cache[configPath] = stubModule(configPath, { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv', VAPID_SUBJECT: 'mailto:t@example.com' });
  require.cache[dbPath] = stubModule(dbPath, {
    tdb: () => ({
      schema: 't_demo',
      get: async (sql, params) => { calls.queries.push({ sql, params }); return { n: columns }; },
      all: async (sql, params) => {
        calls.queries.push({ sql, params });
        return [{ endpoint: 'https://push.example/owner', p256dh: 'k', auth: 'a' }];
      },
      run: async (sql, params) => { calls.runs.push({ sql, params }); },
    }),
  });
  require.cache[webpushPath] = stubModule(webpushPath, {
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload, options) => calls.sends.push({ payload: JSON.parse(payload), options }),
  });
  delete require.cache[notificationsPath];
  const notifications = require(notificationsPath);
  delete require.cache[notificationsPath];
  for (const [id, original] of originals) {
    if (original) require.cache[id] = original;
    else delete require.cache[id];
  }
  notifications.setIo({ to: (room) => ({ emit: (event, data) => calls.emits.push({ room, event, data }) }) });
  return { notifications, calls };
}

test('la actividad de caja viaja a la sala del dueño y su push filtra por rol y avisos silenciados', async () => {
  const { notifications, calls } = loadNotifications({ columns: 1 });
  const activity = buildPosActivity({ kind: 'pos_cancel', orderId: 361, auditId: 30, total: 269, branchName: 'San José', reason: 'Error' });
  const result = await notifications.emitOwnerActivity('daddypollo', activity);

  assert.deepEqual(calls.emits, [{ room: 'owner:daddypollo', event: 'pos_activity', data: activity }]);
  assert.match(calls.runs[0].sql, /ADD COLUMN IF NOT EXISTS user_role[\s\S]*ADD COLUMN IF NOT EXISTS muted_events/);
  const select = calls.queries.find((query) => /FROM \{s\}\.push_subscriptions/.test(query.sql));
  assert.match(select.sql, /NOT \(\$2 = ANY\(muted_events\)\)/);
  assert.match(select.sql, /\$3 = 'owners' AND user_role = 'owner'/);
  assert.deepEqual(select.params, [['orders', 'all'], 'pos_cancel', 'owners']);
  assert.equal(result.sent, 1);
  assert.equal(calls.sends[0].payload.event, 'pos_cancel');
  assert.equal(calls.sends[0].payload.tag, 'audit:30');
  assert.equal(calls.sends[0].options.urgency, 'high');

  // Una vez agregadas las columnas no se vuelven a tocar en ese negocio.
  await notifications.emitOwnerActivity('daddypollo', buildPosActivity({ kind: 'pos_sale', orderId: 1, total: 10 }));
  assert.equal(calls.runs.length, 1);
  assert.equal(calls.sends[1].options.urgency, 'normal');
});

test('los pedidos del chatbot respetan lo silenciado; el autoservicio va al resto y el dueño lo recibe como venta', async () => {
  const { notifications, calls } = loadNotifications();
  await notifications.emitNewOrder('demo', { id: 5, total: 100 });
  await notifications.emitNewOrder('demo', { id: 6, total: 100, selfService: true }, { audience: 'non_owners' });
  const selects = calls.queries.filter((query) => /FROM \{s\}\.push_subscriptions/.test(query.sql));
  assert.deepEqual(selects[0].params, [['orders', 'all'], 'new_order', 'all']);
  assert.deepEqual(selects[1].params, [['orders', 'all'], 'new_order', 'non_owners']);
  assert.equal(calls.runs.length, 0);
});

test('sólo las sesiones del dueño entran a la sala de actividad de caja', () => {
  const server = read('server.js');
  assert.match(server, /socket\.sessionRole = sessionRole;/);
  assert.match(server, /if \(socket\.sessionRole === 'owner'\) socket\.join\(ownerRoom\(socket\.tenantSlug\)\);/);
});

// ── Puntos de la caja que avisan ─────────────────────────────────────────

test('ventas, cobro de mesa, autoservicio, cancelación, cambio de pago y reimpresión avisan al dueño', () => {
  const pos = read('src', 'routes', 'pos.js');
  const block = (start, end) => pos.slice(pos.indexOf(start), pos.indexOf(end, pos.indexOf(start)));
  assert.match(block('async function createPosSale', "router.put('/sales/:id/credit'"), /notifyPosActivity\(req, \{\s*kind: 'pos_sale'/);
  assert.match(block("router.post('/table-accounts/:id/checkout'", "router.get('/overview'"), /notifyPosActivity\(req, \{\s*kind: 'pos_sale'[\s\S]*tableNumber: result\.account\.table_number/);
  const selfService = block("router.post('/self-service/:id/checkout'", "router.post('/self-service/:id/cancel'");
  assert.match(selfService, /\{ audience: 'non_owners' \}/);
  assert.match(selfService, /selfService: true \}\), items: result\.items/);
  assert.match(block("router.post('/sales/:id/cancel'", 'function stablePaymentJson'), /notifyPosActivity\(req, \{\s*kind: 'pos_cancel', orderId: id, auditId: sale\.auditId/);
  const payment = block("router.put('/sales/:id/payment'", "router.post('/sales', createPosSale)");
  assert.match(payment, /if \(outcome\.changed && !settlingCredit\) \{\s*notifyPosActivity\(req, \{\s*kind: 'pos_payment_change'/);
  assert.match(pos, /RETURNING id`,\s*\[event\.eventType/);
  assert.match(read('src', 'routes', 'printing.js'), /onReprint: \(detail\) => notifyPosActivity\(req, \{ kind: 'pos_reprint', \.\.\.detail \}\)/);
});

test('un aviso nunca rompe la venta: sin negocio o con error de base sólo se registra', async () => {
  const { notifyPosActivity } = require('../src/utils/posActivity');
  assert.equal(await notifyPosActivity({ tdb: { get: async () => ({}) } }, { kind: 'pos_sale' }), null);
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const result = await notifyPosActivity({ tenant: { slug: 'demo' }, user: { username: 'x' }, tdb: { get: async () => { throw new Error('sin conexión'); } } }, { kind: 'pos_sale', orderId: 1 });
    assert.equal(result, null);
  } finally {
    console.error = original;
  }
  assert.match(logged[0], /aviso no enviado: sin conexión/);
});

// ── Historial del día en Pedidos en vivo ─────────────────────────────────

function activityHandler() {
  const router = require('../src/routes/notifications');
  const layer = router.stack.find((item) => item.route?.path === '/activity');
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function fakeActivityDb() {
  const queries = [];
  return {
    queries,
    get: async () => ({ currency: 'MXN' }),
    all: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM {s}.branches WHERE active = 1')) return [{ id: 1, name: 'Auroras' }, { id: 3, name: 'San José' }];
      if (sql.includes('COUNT(*)::int AS sales_count')) return [{ branch_id: 3, sales_count: 2, sales_total: 838 }];
      if (sql.includes('AS cancellations')) return [{ branch_id: 3, cancellations: 1, payment_changes: 1, reprints: 0 }];
      if (sql.includes('FROM {s}.orders o')) {
        return [
          { id: 361, total: 269, status: 'confirmado', channel: 'pos', source_channel: 'pos', payment_method: 'card', payment_breakdown: '{"cardType":"debit"}', delivery: 'mostrador', items: '[{"qty":1,"name":"PAPAS"}]', created_at: new Date('2026-12-20T17:30:00Z'), opened_by: 'sanjose', branch_id: 3, branch_name: 'San José' },
          { id: 360, total: 569, status: 'cancelado', channel: 'pos', source_channel: 'pos', payment_method: 'cash', payment_breakdown: '{}', delivery: 'mostrador', items: '[]', created_at: new Date('2026-12-20T17:00:00Z'), opened_by: 'sanjose', branch_id: 3, branch_name: 'San José' },
          { id: 359, total: 199, status: 'pendiente', channel: 'chatbot', source_channel: 'chatbot', payment_method: 'cash', payment_breakdown: '{}', delivery: 'recoger', items: '[{"qty":2,"name":"Alitas"}]', created_at: new Date('2026-12-20T16:00:00Z'), branch_id: 1, branch_name: 'Auroras', name_enc: null, phone_enc: null },
        ];
      }
      if (sql.includes('FROM {s}.sales_audit_log a')) {
        return [
          { id: 24, event_type: 'sale_payment_edited', order_id: 361, amount: 269, actor_username: 'sanjose', authorized_by: '', before_data: '{"paymentMethod":"cash"}', after_data: '{"paymentMethod":"card","paymentBreakdown":{"cardType":"debit"}}', created_at: new Date('2026-12-20T17:31:00Z'), branch_id: 3, branch_name: 'San José' },
          { id: 25, event_type: 'sale_cancelled', order_id: 360, amount: 569, reason: 'Error de captura', actor_username: 'sanjose', authorized_by: 'NIP del negocio', before_data: '{"paymentMethod":"cash"}', after_data: '{}', created_at: new Date('2026-12-20T17:05:00Z'), branch_id: 3, branch_name: 'San José' },
        ];
      }
      return [];
    },
  };
}

async function callActivity(role, query = {}) {
  const tdb = fakeActivityDb();
  let body = null;
  const res = { set() { return this; }, json(data) { body = data; return this; } };
  await activityHandler()({ user: { role }, tdb, timezone: 'America/Mazatlan', query }, res, (error) => { throw error; });
  return { body, tdb };
}

test('al abrir la app, el dueño ve lo del día de todas las sucursales con su resumen', async () => {
  const { body, tdb } = await callActivity('owner');
  assert.equal(body.owner, true);
  assert.deepEqual(body.events.map((event) => event.key), ['order:359', 'sale:360', 'audit:25', 'sale:361', 'audit:24']);
  assert.equal(body.events.find((event) => event.key === 'sale:360').cancelled, true);
  assert.equal(body.events.find((event) => event.key === 'audit:24').body, 'Venta #361: Efectivo → Tarjeta · Débito · por sanjose');
  assert.equal(body.events.find((event) => event.key === 'order:359').branchName, 'Auroras');
  assert.deepEqual(body.summary.find((row) => row.id === 3), {
    id: 3, name: 'San José', salesCount: 2, salesTotal: 838, cancellations: 1, paymentChanges: 1, reprints: 0,
  });
  const orders = tdb.queries.find((query) => query.sql.includes('FROM {s}.orders o') && query.sql.includes('LIMIT'));
  assert.deepEqual(orders.params, ['America/Mazatlan', true]);
});

test('el personal sólo ve pedidos del chatbot y el resumen rápido no trae la lista', async () => {
  const staff = await callActivity('staff');
  assert.equal(staff.body.owner, false);
  assert.equal(staff.body.summary, null);
  assert.equal(staff.tdb.queries.some((query) => query.sql.includes('sales_audit_log')), false);
  const orders = staff.tdb.queries.find((query) => query.sql.includes('FROM {s}.orders o') && query.sql.includes('LIMIT'));
  assert.deepEqual(orders.params, ['America/Mazatlan', false]);

  const quick = await callActivity('owner', { summary: '1' });
  assert.deepEqual(quick.body.events, []);
  assert.equal(quick.body.summary.length, 2);
  assert.equal(quick.tdb.queries.some((query) => query.sql.includes('LIMIT')), false);
});

// ── Pantallas ────────────────────────────────────────────────────────────

test('Pedidos en vivo muestra la actividad de caja, filtra por sucursal y deja silenciar por dispositivo', () => {
  const html = read('public', 'notify.html');
  assert.match(html, /socket\.on\('pos_activity'/);
  assert.match(html, /fetch\('\/api\/notifications\/activity'/);
  assert.match(html, /\/api\/notifications\/activity\?summary=1/);
  assert.match(html, /\/api\/notifications\/preferences/);
  assert.match(html, /id="branchStrip"/);
  assert.match(html, /data-type="alerts"/);
  assert.match(html, /if \(OWNER && order\?\.selfService\) return;/);
  const worker = read('public', 'sw.js');
  assert.match(worker, /const isPos = \/\^pos_\/\.test/);
  assert.match(worker, /requireInteraction: !isSale/);
});

test('el NIP para reimprimir ya no depende de "Permitir reimprimir" y la copia dice REIMPRESIÓN en grande', () => {
  const html = read('public', 'app.html');
  assert.doesNotMatch(html, /data-depends-on="cfgReprintEnabled"/);
  assert.match(html, /aunque la opción de la izquierda esté apagada/);
  const app = read('public', 'js', 'app.js');
  assert.match(app, /function reprintBannerHtml\(copy, bottom = false\)/);
  assert.match(app, /<strong>REIMPRESIÓN<\/strong><span>COPIA \$\{esc\(String\(copy\)\)\} · NO ES EL ORIGINAL<\/span>/);
  assert.equal((app.match(/\$\{reprintBannerHtml\(ticket\.reprintCopy/g) || []).length, 2);
  assert.match(app, /\$\{reprintBannerHtml\(order\?\.reprintCopy\)\}/);
  assert.equal((app.match(/\$\{reprintBannerCss\(fontPx\)\}/g) || []).length, 2);
});
