const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  PLATFORM_PROVIDERS,
  normalizePlatformProvider,
  platformProviderLabel,
  getEnabledPlatformProviders,
} = require('../src/utils/paymentMethods');
const { MODULES, MODULE_KEYS } = require('../src/utils/modules');
const ordersRouter = require('../src/routes/orders');
const salesRouter = require('../src/routes/sales');

const posSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'pos.js'), 'utf8');
const settingsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'settings.js'), 'utf8');
const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const platformsJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'platforms.js'), 'utf8');

test('platform provider helpers normalize Uber Eats, Didi Food and Rappi and enable all 3 when Plataforma is ON', () => {
  assert.equal(PLATFORM_PROVIDERS.length, 3);
  assert.equal(normalizePlatformProvider('uber'), 'uber');
  assert.equal(normalizePlatformProvider('Uber Eats'), 'uber');
  assert.equal(normalizePlatformProvider('didi_food'), 'didi');
  assert.equal(normalizePlatformProvider('Rappi'), 'rappi');
  assert.equal(normalizePlatformProvider('otro'), '');
  assert.equal(platformProviderLabel('uber'), 'Uber Eats');
  assert.equal(platformProviderLabel('didi'), 'Didi Food');
  assert.equal(platformProviderLabel('rappi'), 'Rappi');

  assert.deepEqual(getEnabledPlatformProviders({ chatbot_payment_pickup_platform: '0' }), []);
  assert.deepEqual(
    getEnabledPlatformProviders({ chatbot_payment_pickup_platform: '1' }).map((p) => p.id),
    ['uber', 'didi', 'rappi']
  );
  assert.deepEqual(
    getEnabledPlatformProviders({
      chatbot_payment_pickup_platform: '1',
      platform_provider_uber: '1',
      platform_provider_didi: '0',
      platform_provider_rappi: '1',
    }).map((p) => p.id),
    ['uber', 'rappi']
  );
});

test('POS normalizePayment persists platformProvider & platformLabel for platform and mixed payments', () => {
  const start = posSource.indexOf('function normalizePayment(');
  const end = posSource.indexOf('async function normalizeTenantPayment(', start);
  const money = (v) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(2)) : 0);
  const ctx = {
    n: money,
    sameMoney: (a, b) => Math.abs(money(a) - money(b)) < 0.01,
    badRequest: (msg) => new Error(msg),
    PAYMENT_METHODS: new Set(['cash', 'card', 'transfer', 'platform', 'mixed', 'credit']),
    isCustomPaymentMethod: (m) => String(m || '').startsWith('custom_'),
  };
  vm.runInNewContext(`${posSource.slice(start, end)}\nthis.normalizePayment = normalizePayment;`, ctx);

  const uberPay = ctx.normalizePayment('platform', { platformProvider: 'uber' }, 240, 0);
  assert.equal(uberPay.breakdown.platform, 240);
  assert.equal(uberPay.breakdown.platformProvider, 'uber');
  assert.equal(uberPay.breakdown.platformLabel, 'Uber Eats');

  const mixedDidi = ctx.normalizePayment('mixed', { cash: 50, platform: 150, platformProvider: 'didi' }, 200, 100);
  assert.equal(mixedDidi.breakdown.cash, 50);
  assert.equal(mixedDidi.breakdown.platform, 150);
  assert.equal(mixedDidi.breakdown.platformProvider, 'didi');
  assert.equal(mixedDidi.breakdown.platformLabel, 'Didi Food');
  assert.equal(mixedDidi.cashChange, 50);
});

test('buildPlatformsAnalytics computes global total, per-platform ranking, leader, timeline and branch breakdown', () => {
  const sampleOrders = [
    {
      id: 1, payment_method: 'cash', payment_breakdown: '{}', effective_total: 400,
      branch_id: 1, branch_name: 'Suc Centro', sale_date: '2026-12-15', sale_date_label: '15/12',
      created_at_label: '15/12/2026 10:00', status: 'entregado', items: '[{"qty":2,"name":"Alitas"}]',
    },
    {
      id: 2, payment_method: 'platform', payment_breakdown: JSON.stringify({ platform: 350, platformProvider: 'uber' }), effective_total: 350,
      branch_id: 1, branch_name: 'Suc Centro', sale_date: '2026-12-15', sale_date_label: '15/12',
      created_at_label: '15/12/2026 11:00', status: 'entregado', items: '[{"qty":1,"name":"Combo"}]',
    },
    {
      id: 3, payment_method: 'platform', payment_breakdown: JSON.stringify({ platform: 250, platformProvider: 'uber' }), effective_total: 250,
      branch_id: 2, branch_name: 'Suc Lomas', sale_date: '2026-12-15', sale_date_label: '15/12',
      created_at_label: '15/12/2026 12:00', status: 'entregado', items: '[{"qty":1,"name":"Papas"}]',
    },
    {
      id: 4, payment_method: 'mixed', payment_breakdown: JSON.stringify({ cash: 50, platform: 200, platformProvider: 'didi' }), effective_total: 250,
      branch_id: 1, branch_name: 'Suc Centro', sale_date: '2026-12-15', sale_date_label: '15/12',
      created_at_label: '15/12/2026 13:00', status: 'entregado', items: '[{"qty":1,"name":"Boneless"}]',
    },
    {
      id: 5, payment_method: 'platform', payment_breakdown: JSON.stringify({ platform: 200, platformProvider: 'rappi' }), effective_total: 200,
      branch_id: 2, branch_name: 'Suc Lomas', sale_date: '2026-12-16', sale_date_label: '16/12',
      created_at_label: '16/12/2026 14:00', status: 'entregado', items: '[{"qty":1,"name":"Burger"}]',
    },
  ];

  const report = salesRouter.buildPlatformsAnalytics(sampleOrders, 'all');
  assert.equal(report.summary.totalSales, 1000);
  assert.equal(report.summary.totalOrders, 4);
  assert.equal(report.summary.businessTotalSales, 1450);
  assert.equal(report.summary.leader.id, 'uber');
  assert.equal(report.summary.leader.sales, 600);
  assert.equal(report.summary.leader.sharePercent, 60);

  assert.equal(report.providers[0].id, 'uber');
  assert.equal(report.providers[0].sales, 600);
  assert.equal(report.providers[0].orders, 2);
  assert.equal(report.providers[0].isLeader, true);
  assert.equal(report.providers.find((p) => p.id === 'didi').sales, 200);
  assert.equal(report.providers.find((p) => p.id === 'rappi').sales, 200);

  assert.equal(report.timeline.length, 2);
  assert.equal(report.timeline[0].uber, 600);
  assert.equal(report.timeline[0].didi, 200);
  assert.equal(report.timeline[1].rappi, 200);

  assert.equal(report.branchBreakdown.length, 2);
  assert.equal(report.branchBreakdown[0].branchName, 'Suc Centro');
  assert.equal(report.branchBreakdown[0].total, 550);
  assert.equal(report.branchBreakdown[1].branchName, 'Suc Lomas');
  assert.equal(report.branchBreakdown[1].total, 450);

  const onlyDidi = salesRouter.buildPlatformsAnalytics(sampleOrders, 'didi');
  assert.equal(onlyDidi.summary.totalSales, 200);
  assert.equal(onlyDidi.summary.totalOrders, 1);
  assert.equal(onlyDidi.orders[0].mixed, true);
});

test('Pedidos payment filter exposes Uber Eats, Didi Food and Rappi when Plataforma is enabled', () => {
  const options = ordersRouter.buildOrderPaymentMethodOptions([], [], { chatbot_payment_pickup_platform: '1' });
  const ids = options.map((o) => o.id);
  assert.ok(ids.includes('platform'));
  assert.ok(ids.includes('platform_uber'));
  assert.ok(ids.includes('platform_didi'));
  assert.ok(ids.includes('platform_rappi'));
  assert.deepEqual(ordersRouter.parsePaymentMethodsFilter({ paymentMethods: 'cash,platform_uber,platform_rappi' }), ['cash', 'platform_uber', 'platform_rappi']);
});

test('Detalle de pedidos de plataformas arranca cerrado y se filtra por día y sucursal bajo demanda', () => {
  // Cerrado de origen, con botón para abrirlo y sus propios filtros.
  assert.match(appHtml, /id="platOrdersBody" hidden/);
  assert.match(appHtml, /id="platOrdersToggle"[^>]*aria-expanded="false"/);
  assert.match(appHtml, /id="platOrdersDay"/);
  assert.match(appHtml, /id="platOrdersBranch"/);
  // La sucursal la fija el servidor para una caja: su selector sobra.
  assert.match(appHtml, /id="platOrdersBranchField"/);
  assert.match(appHtml, /class="field plat-select-field cashier-hidden" id="platOrdersBranchField"/);
  // Al entrar al módulo se cierra; sólo se arma la tabla abierto; los filtros piden sólo la lista al servidor.
  assert.match(platformsJs, /PLAT_ORDERS_OPEN = false;\s*return loadPlatformsReport\(\)/);
  assert.match(platformsJs, /if \(!PLAT_ORDERS_OPEN\) return;/);
  assert.match(platformsJs, /params\.set\('detail', '1'\)/);
  // El PDF y el Excel siguen llevando el detalle completo del reporte.
  assert.match(platformsJs, /const orders = PLAT_DATA\.orders \|\| \[\];/);
  assert.match(platformsJs, /\(PLAT_DATA\.orders \|\| \[\]\)\.map/);
});

test('el servidor devuelve sólo la lista de pedidos cuando se pide el detalle', () => {
  const salesSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'sales.js'), 'utf8');
  assert.match(salesSource, /req\.query\.detail \|\| ''\) === '1'\)\s*\{\s*return res\.json\(\{ orders: analytics\.orders, totalOrders: analytics\.summary\.totalOrders \}\)/);
});

test('Plataformas module is registered in permissions, sidebar, settings, POS and analytics UI', () => {
  assert.ok(MODULE_KEYS.has('plataformas'));
  assert.ok(MODULES.some(([key, label]) => key === 'plataformas' && label === 'Plataformas'));
  assert.match(settingsSource, /'platform_provider_uber'/);
  assert.match(settingsSource, /'platform_provider_didi'/);
  assert.match(settingsSource, /'platform_provider_rappi'/);
  assert.match(appHtml, /data-view="plataformas"/);
  assert.match(appHtml, /id="view-plataformas"/);
  assert.match(appHtml, /id="cfgPlatformProvidersBox"/);
  assert.match(appHtml, /id="cfgPlatformUber"/);
  assert.match(appHtml, /id="cfgPlatformDidi"/);
  assert.match(appHtml, /id="cfgPlatformRappi"/);
  assert.match(appHtml, /id="platShareChart"/);
  assert.match(appHtml, /id="platTrendChart"/);
  assert.match(appJs, /plataformas:\s*\['Plataformas'/);
  assert.match(appJs, /data-pos-platform-provider/);
  assert.match(platformsJs, /\/api\/sales\/platforms/);
  assert.match(platformsJs, /exportPlatformsPdf/);
  assert.match(platformsJs, /exportPlatformsExcel/);
});
