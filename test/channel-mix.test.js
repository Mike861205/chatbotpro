const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cm = require('../src/utils/channelMix');
const hs = require('../src/utils/hourlySales');
const { MODULES, MODULE_KEYS, CASHIER_GRANTABLE_KEYS } = require('../src/utils/modules');

const TODAY = '2026-12-18'; // viernes
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// Fila ya agrupada como la devuelve la consulta (día × sucursal × canal).
const row = (day, branch_id, channel, sales, tickets, extra = {}) => ({
  day, branch_id, channel, provider: '', sales, tickets, cogs: 0, delivery_fee: 0, cash: 0, card: 0, transfer: 0, platform: 0, other: 0, ...extra,
});

const RANGE = hs.resolveRange({ period: '7d' }, TODAY); // 12-12 … 12-18
const BRANCHES = [{ id: 1, name: 'Centro' }, { id: 2, name: 'Lomas' }];

// ───────────────────────── Clasificación ─────────────────────────

test('un pedido cae en un solo canal: plataforma, domicilio o local, en ese orden', () => {
  // Local: mostrador pagado con efectivo, tarjeta o transferencia.
  for (const payment_method of ['cash', 'card', 'transfer']) {
    assert.equal(cm.classifyOrder({ payment_method, delivery: 'mostrador' }), 'local', payment_method);
  }
  // Comer en sucursal y recoger también son local.
  assert.equal(cm.classifyOrder({ payment_method: 'cash', delivery: 'comer_sucursal' }), 'local');
  assert.equal(cm.classifyOrder({ payment_method: 'cash', delivery: 'recoger', receiving_mode_behavior: 'branch' }), 'local');
  // Un método propio del negocio sin entrega sigue siendo local.
  assert.equal(cm.classifyOrder({ payment_method: 'custom_vales', delivery: 'mostrador' }), 'local');

  // Domicilio: por el modo de recepción o por la entrega, con cualquier forma de pago.
  assert.equal(cm.classifyOrder({ payment_method: 'cash', delivery: 'domicilio' }), 'delivery');
  assert.equal(cm.classifyOrder({ payment_method: 'card', delivery: 'domicilio' }), 'delivery');
  assert.equal(cm.classifyOrder({ payment_method: 'transfer', delivery: 'mostrador', receiving_mode_behavior: 'delivery' }), 'delivery');
  assert.equal(cm.classifyOrder({ payment_method: 'custom_vales', delivery: 'domicilio' }), 'delivery');

  // Plataformas: pago por plataforma, o pago mixto con una parte de plataforma.
  assert.equal(cm.classifyOrder({ payment_method: 'platform' }), 'platform');
  assert.equal(cm.classifyOrder({ payment_method: 'mixed', payment_breakdown: '{"cash":50,"platform":150}' }), 'platform');
  assert.equal(cm.classifyOrder({ payment_method: 'mixed', payment_breakdown: { cash: 80, card: 20, platform: 0 } }), 'local');
  // La plataforma gana aunque el pedido también lleve entrega.
  assert.equal(cm.classifyOrder({ payment_method: 'platform', delivery: 'domicilio', receiving_mode_behavior: 'delivery' }), 'platform');
});

test('un desglose ilegible no rompe la clasificación', () => {
  assert.equal(cm.classifyOrder({ payment_method: 'cash', payment_breakdown: '{no es json' }), 'local');
  assert.equal(cm.classifyOrder({ payment_method: 'cash', delivery: 'domicilio', payment_breakdown: 'nada' }), 'delivery');
  assert.equal(cm.classifyOrder({}), 'local');
  assert.equal(cm.classifyOrder(), 'local');
});

test('la regla SQL sigue el mismo orden que la regla en JavaScript', () => {
  const sql = cm.CHANNEL_SQL('o', 'bd');
  const platform = sql.indexOf("'platform'");
  const delivery = sql.indexOf("'delivery'");
  const local = sql.indexOf("'local'");
  assert.ok(platform >= 0 && platform < delivery && delivery < local);
  assert.match(sql, /payment_method = 'platform'/);
  assert.match(sql, /\(bd ->> 'platform'\)::numeric, 0\) > 0/);
  assert.match(sql, /receiving_mode_behavior, ''\) = 'delivery'/);
  assert.match(sql, /delivery, ''\) = 'domicilio'/);
});

// ───────────────────────── Totales y porcentajes ─────────────────────────

test('los tres canales suman el total y los porcentajes cuadran a 100', () => {
  const rows = [
    row('2026-12-17', 1, 'local', 6000, 60, { cogs: 2400, cash: 3000, card: 2000, transfer: 900, other: 100 }),
    row('2026-12-17', 1, 'delivery', 3000, 20, { cogs: 1200, delivery_fee: 300, cash: 1000, card: 1500, transfer: 500 }),
    row('2026-12-18', 1, 'platform', 1000, 10, { cogs: 450, platform: 1000, provider: 'uber' }),
  ];
  const out = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE, control: { sales: 10000, tickets: 90 }, scope: { branch: 'all' } });
  assert.equal(out.total.sales, 10000);
  assert.equal(out.total.tickets, 90);
  const [local, delivery, platform] = out.channels;
  assert.deepEqual([local.key, delivery.key, platform.key], ['local', 'delivery', 'platform']);
  assert.deepEqual([local.share, delivery.share, platform.share], [60, 30, 10]);
  assert.equal(local.share + delivery.share + platform.share, 100);
  assert.equal(local.avgTicket, 100);
  assert.equal(delivery.avgTicket, 150);
  assert.equal(platform.avgTicket, 100);
  assert.equal(out.total.avgTicket, 111.11);
  // Utilidad bruta y margen por canal y en total.
  assert.equal(local.grossProfit, 3600);
  assert.equal(local.margin, 60);
  assert.equal(out.total.grossProfit, 5950);
  assert.equal(out.total.margin, 59.5);
  assert.equal(delivery.deliveryFee, 300);
  assert.equal(out.reconciliation.ok, true);
});

test('el desglose por forma de pago suma el total de cada canal', () => {
  const rows = [
    row('2026-12-17', 1, 'local', 1000, 10, { cash: 600, card: 250, transfer: 100, other: 50 }),
    // Pago mixto con plataforma dentro de un canal que no es plataformas: se muestra como "otros".
    row('2026-12-17', 1, 'delivery', 500, 4, { cash: 300, platform: 0, other: 200 }),
  ];
  const out = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE });
  const [local, delivery] = out.channels;
  assert.equal(local.methods.reduce((sum, method) => sum + method.sales, 0), 1000);
  assert.equal(delivery.methods.reduce((sum, method) => sum + method.sales, 0), 500);
  assert.deepEqual(local.methods.map((method) => method.key), ['cash', 'card', 'transfer', 'other']);
  assert.equal(local.methods[0].share, 60);
  assert.equal(out.channels[2].methods.length, 0, 'las plataformas se desglosan por proveedor, no por forma de pago');
});

test('las plataformas se reparten por proveedor y lo no identificado va aparte', () => {
  const rows = [
    row('2026-12-15', 1, 'platform', 600, 6, { provider: 'uber' }),
    row('2026-12-16', 1, 'platform', 200, 2, { provider: 'ubereats' }),
    row('2026-12-16', 1, 'platform', 150, 3, { provider: 'didi' }),
    row('2026-12-17', 1, 'platform', 50, 1, { provider: '' }),
    row('2026-12-17', 1, 'platform', 25, 1, { provider: 'otra-cosa' }),
  ];
  const out = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE });
  assert.deepEqual(out.providers.map((p) => [p.key, p.sales, p.tickets]), [['uber', 800, 8], ['didi', 150, 3], ['other', 75, 2]]);
  assert.equal(out.providers[0].share, 78.0);
  assert.equal(out.providers[0].label, 'Uber Eats');
  assert.equal(out.providers.reduce((sum, p) => sum + p.sales, 0), out.channels[2].sales);
});

// ───────────────────────── Comparativo ─────────────────────────

test('compara cada canal contra el periodo anterior sin dividir entre cero', () => {
  const rows = [row('2026-12-17', 1, 'local', 1200, 12), row('2026-12-17', 1, 'delivery', 800, 8), row('2026-12-17', 1, 'platform', 100, 1)];
  const prevRows = [row('2026-12-10', 1, 'local', 1000, 10), row('2026-12-10', 1, 'delivery', 1000, 10)];
  const compare = hs.compareRange(RANGE);
  const out = cm.buildChannelMix({ rows, prevRows, branches: BRANCHES, range: RANGE, compare });
  const [local, delivery, platform] = out.channels;
  assert.equal(local.delta.sales, 20);
  assert.equal(delivery.delta.sales, -20);
  assert.equal(platform.delta.sales, null, 'sin ventas antes no hay variación porcentual');
  assert.equal(platform.previous.sales, 0);
  assert.equal(out.total.delta.sales, 5);
  // Participación: local pasa de 50% a 57.1% (+7.1 puntos).
  assert.equal(local.previous.share, 50);
  assert.equal(local.delta.sharePoints, 7.1);
  assert.ok(out.insights.some((item) => item.id === 'growth' && /Local/.test(item.title)));
  assert.ok(out.insights.some((item) => item.id === 'decline' && /Domicilio/.test(item.title)));
});

test('sin comparación no hay deltas ni lecturas de crecimiento', () => {
  const out = cm.buildChannelMix({ rows: [row('2026-12-17', 1, 'local', 500, 5)], branches: BRANCHES, range: RANGE });
  assert.equal(out.channels[0].delta, undefined);
  assert.equal(out.total.delta, undefined);
  assert.ok(!out.insights.some((item) => item.id === 'growth' || item.id === 'decline'));
});

// ───────────────────────── Sucursales ─────────────────────────

test('cada sucursal muestra su mezcla, su canal fuerte y cuánto aporta a cada canal', () => {
  const rows = [
    row('2026-12-17', 1, 'local', 8000, 80), row('2026-12-17', 1, 'delivery', 1000, 10), row('2026-12-17', 1, 'platform', 1000, 10),
    row('2026-12-17', 2, 'local', 2000, 20), row('2026-12-17', 2, 'delivery', 3000, 30), row('2026-12-17', 2, 'platform', 3000, 30),
    row('2026-12-17', 0, 'local', 400, 4),
  ];
  const out = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE, scope: { branch: 'all' } });
  assert.deepEqual(out.branches.map((b) => b.name), ['Centro', 'Lomas', 'Sin sucursal asignada']);
  const [centro, lomas, general] = out.branches;
  assert.equal(centro.sales, 10000);
  assert.deepEqual([centro.mix.local.share, centro.mix.delivery.share, centro.mix.platform.share], [80, 10, 10]);
  assert.equal(centro.dominant, 'local');
  assert.equal(centro.balanced, false);
  // Lomas no tiene un canal con la mitad de la venta: queda equilibrada (37.5% / 37.5% / 25%).
  assert.equal(lomas.dominant, 'delivery');
  assert.equal(lomas.balanced, true);
  // Centro aporta 8,000 de los 10,400 de venta local.
  assert.equal(centro.mix.local.contribution, 76.9);
  assert.equal(lomas.mix.platform.contribution, 75);
  assert.equal(general.dominant, 'local');
  // Lo que suman las sucursales es el total.
  assert.equal(out.branches.reduce((sum, b) => sum + b.sales, 0), out.total.sales);
  assert.ok(out.insights.some((item) => item.id === 'branch-platform' && /Lomas/.test(item.title)));
});

// ───────────────────────── Serie diaria ─────────────────────────

test('la serie diaria cubre todos los días del periodo, también los sin ventas', () => {
  const rows = [row('2026-12-12', 1, 'local', 100, 1), row('2026-12-12', 2, 'local', 50, 1), row('2026-12-18', 1, 'delivery', 70, 1)];
  const out = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE });
  assert.equal(out.daily.days.length, 7);
  assert.equal(out.daily.days[0], '2026-12-12');
  assert.equal(out.daily.days[6], '2026-12-18');
  assert.equal(out.daily.sales.local[0], 150, 'suma las sucursales del mismo día');
  assert.equal(out.daily.sales.local[3], 0);
  assert.equal(out.daily.sales.delivery[6], 70);
  assert.equal(out.daily.tickets.local[0], 2);
});

// ───────────────────────── Conciliación ─────────────────────────

test('si los canales no suman el total de control, el reporte se marca descuadrado', () => {
  const rows = [row('2026-12-17', 1, 'local', 1000, 10), row('2026-12-17', 1, 'delivery', 500, 5)];
  const ok = cm.reconcile({ sales: 1500, tickets: 15 }, { sales: 1500, tickets: 15 });
  assert.equal(ok.ok, true);
  const off = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE, control: { sales: 1650.5, tickets: 16 } });
  assert.equal(off.reconciliation.ok, false);
  assert.equal(off.reconciliation.diff, -150.5);
  assert.equal(off.reconciliation.diffTickets, -1);
  // Un centavo de diferencia de redondeo no es descuadre.
  assert.equal(cm.reconcile({ sales: 100.004, tickets: 3 }, { sales: 100, tickets: 3 }).ok, true);
  assert.equal(cm.reconcile({ sales: 100.02, tickets: 3 }, { sales: 100, tickets: 3 }).ok, false);
});

// ───────────────────────── Lecturas ─────────────────────────

test('avisa cuando las plataformas pesan demasiado y explica el margen sin inventar comisiones', () => {
  const rows = [
    row('2026-12-17', 1, 'local', 5000, 50, { cogs: 1500 }),
    row('2026-12-17', 1, 'platform', 5000, 50, { cogs: 2750, provider: 'uber' }),
    row('2026-12-17', 1, 'delivery', 100, 1),
  ];
  const out = cm.buildChannelMix({ rows, branches: BRANCHES, range: RANGE });
  const alert = out.insights.find((item) => item.id === 'platform-dependency');
  assert.ok(alert);
  assert.equal(alert.tone, 'warn');
  const margin = out.insights.find((item) => item.id === 'margin');
  assert.ok(margin);
  assert.match(margin.text, /no descuenta comisiones/);
  // Los montos viajan como marca para pintarse con la moneda del negocio.
  assert.match(out.insights[0].text, /\{money:\d+(\.\d+)?\}/);
});

test('un periodo sin ventas no inventa nada', () => {
  const out = cm.buildChannelMix({ rows: [], branches: BRANCHES, range: RANGE });
  assert.equal(out.hasData, false);
  assert.equal(out.total.sales, 0);
  assert.deepEqual(out.channels.map((c) => c.share), [0, 0, 0]);
  assert.deepEqual(out.insights, []);
  assert.deepEqual(out.branches, []);
  assert.equal(out.reconciliation.ok, true);
});

// ───────────────────────── Cableado del módulo ─────────────────────────

test('el módulo está registrado para dueño y personal, y no se abre a las cajas', () => {
  assert.ok(MODULE_KEYS.has('canales-venta'));
  assert.ok(MODULES.some(([key, label]) => key === 'canales-venta' && label === 'Canales de venta'));
  assert.ok(!CASHIER_GRANTABLE_KEYS.has('canales-venta'), 'compara sucursales: no se ofrece a las cajas');
  assert.match(read('src/routes/auth.js'), /'canales-venta',/);
  assert.match(read('server.js'), /app\.use\('\/api\/channel-mix', require\('\.\/src\/routes\/channelMix'\)\);/);
});

test('la ruta exige sesión, módulo y propietario/personal, y sólo lee', () => {
  const route = read('src/routes/channelMix.js');
  assert.match(route, /router\.use\(requireAuth\);\s*router\.use\(requireModules\('canales-venta'\)\);\s*router\.use\(requireOwner\);/);
  assert.doesNotMatch(route, /allowCashierModules/);
  assert.doesNotMatch(route, /\b(INSERT|UPDATE|DELETE)\b/);
  // La zona horaria viaja como parámetro, no pegada al SQL.
  assert.doesNotMatch(route, /AT TIME ZONE '\$\{/);
  // Mismos filtros que el reporte de ventas, para que las cifras cuadren.
  assert.match(route, /status != 'cancelado'/);
  assert.match(route, /channel <> 'table_account'/);
  assert.match(route, /COALESCE\(o\.payment_status, 'paid'\) = 'paid'/);
  assert.match(route, /COALESCE\(o\.credit_paid_at, o\.created_at\)/);
});

test('la pantalla está conectada en menú, vista, cargador y recursos', () => {
  const html = read('public/app.html');
  assert.match(html, /<a href="#canales-venta" data-view="canales-venta"/);
  assert.match(html, /<section class="section" id="view-canales-venta">/);
  assert.match(html, /\/static\/css\/channel-mix\.css\?v=/);
  assert.match(html, /\/static\/js\/channel-mix\.js\?v=/);
  const app = read('public/js/app.js');
  assert.match(app, /'canales-venta': \['Canales de venta'/);
  assert.match(app, /'canales-venta': \(\) => window\.loadChannelMix\?\.\(\)/);
  assert.match(read('public/css/styles.css'), /body\.cashier-mode #view-canales-venta,/);
  // Todo id que usa el script existe en la vista.
  const script = read('public/js/channel-mix.js');
  const ids = [...new Set([...script.matchAll(/el\('(cv[A-Za-z]+)'\)/g)].map((match) => match[1]))];
  assert.ok(ids.length > 15);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `falta #${id} en app.html`);
});
