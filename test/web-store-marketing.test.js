const test = require('node:test');
const assert = require('node:assert/strict');
const { encrypt } = require('../src/utils/crypto');
const { normalizeAttribution, normalizeTracking, sourceKey, trackingCsp } = require('../src/utils/webStoreMarketing');
const { normalizeStoreConfig } = require('../src/utils/webStore');
const { parseFilters, storeOrdersCsv, storeOrdersReport } = require('../src/utils/webStoreOrders');

const TZ = 'America/Mazatlan';

test('sólo se guardan identificadores válidos: nunca código pegado por el negocio', () => {
  const tracking = normalizeTracking({ metaPixelId: ' 123456789012345 ', ga4Id: 'g-ab12cd34ef', adsId: 'AW-123456789', adsLabel: 'AbC-d_12' }, { strict: true });
  assert.deepEqual([tracking.metaPixelId, tracking.ga4Id, tracking.adsId, tracking.askConsent], ['123456789012345', 'G-AB12CD34EF', 'AW-123456789', true]);
  assert.throws(() => normalizeTracking({ metaPixelId: '<script>alert(1)</script>' }, { strict: true }), /píxel/);
  assert.throws(() => normalizeTracking({ ga4Id: 'GTM-ABC123' }, { strict: true }), /G-/);
  assert.equal(normalizeTracking({ metaPixelId: 'x' }).metaPixelId, '');
  assert.equal(normalizeStoreConfig({ tracking: { askConsent: false } }).tracking.askConsent, false);
});

test('la política de seguridad sólo se abre para las herramientas activadas', () => {
  const base = "default-src 'self';script-src 'self' 'unsafe-inline';connect-src 'self';img-src 'self' data:;form-action 'self';frame-ancestors 'self'";
  assert.equal(trackingCsp(base, normalizeTracking({})), base);
  const meta = trackingCsp(base, normalizeTracking({ metaPixelId: '123456789012345' }));
  assert.match(meta, /script-src 'self' 'unsafe-inline' https:\/\/connect\.facebook\.net/);
  assert.doesNotMatch(meta, /google/);
  const google = trackingCsp(base, normalizeTracking({ ga4Id: 'G-AB12CD34EF' }));
  assert.match(google, /script-src [^;]*googletagmanager/);
  assert.match(google, /frame-src 'self' https:\/\/td\.doubleclick\.net/);
  assert.doesNotMatch(google, /facebook/);
});

test('el origen del pedido se agrupa por red y no guarda identificadores del clic', () => {
  assert.deepEqual(normalizeAttribution({ source: 'IG', medium: 'paid_social', campaign: 'Promo <viernes>', fbclid: 'abc' }), { source: 'ig', medium: 'paid_social', campaign: 'Promo viernes' });
  assert.equal(normalizeAttribution({}), null);
  assert.deepEqual(['ig', 'fb', 'google', 'tiktok', 'volante', ''].map((source) => sourceKey({ source })), ['instagram', 'facebook', 'google', 'tiktok', 'other', 'direct']);
});

const order = (id, extra = {}, attribution = null, name = 'Ana Ruiz') => ({
  id, status: 'pendiente', total: 100, subtotal: 80, delivery_fee: 20, delivery: 'domicilio', payment_method: 'cash', payment_breakdown: '{}',
  items: JSON.stringify([{ name: 'Alitas', qty: 2 }]), service_branch_id: 1, service_branch_name: 'Centro', delivery_address: 'Calle 1', created_at: '2026-12-23T20:00:00Z',
  payload_enc: encrypt(JSON.stringify({ customer: { name, phone: '+526241234567' }, attribution })), ...extra,
});
const fakeDb = (rows) => ({ schema: 't', all: async () => rows });
const rows = [
  order(5, {}, { source: 'ig', campaign: 'viernes' }),
  order(4, { status: 'cancelado' }),
  order(3, { payment_method: 'transfer', payment_breakdown: JSON.stringify({ online: true, transferSource: 'Stripe' }) }, { source: 'google' }),
  order(2, { delivery: 'recoger', delivery_fee: 0 }, null, '=HYPERLINK("x")'),
  ...Array.from({ length: 30 }, (_, index) => order(100 + index, {}, null, 'Beto Paz')),
];

test('el reporte filtra, suma sin cancelados y pagina', async () => {
  const all = await storeOrdersReport(fakeDb(rows), {}, TZ);
  assert.deepEqual([all.total, all.pages, all.rows.length, all.summary.orders, all.summary.cancelled, all.summary.sales], [34, 2, 20, 33, 1, 3300]);
  const last = await storeOrdersReport(fakeDb(rows), { page: '9' }, TZ);
  assert.deepEqual([last.filters.page, last.rows.length], [2, 14]);
  const instagram = await storeOrdersReport(fakeDb(rows), { source: 'instagram' }, TZ);
  assert.deepEqual([instagram.total, instagram.rows[0].campaign], [1, 'viernes']);
  assert.ok(instagram.summary.bySource.length >= 3, 'el reparto por origen no se reduce al filtrar por uno');
  const online = await storeOrdersReport(fakeDb(rows), { payment: 'online' }, TZ);
  assert.deepEqual([online.total, online.rows[0].payment], [1, 'Transferencia · Stripe']);
  assert.equal((await storeOrdersReport(fakeDb(rows), { q: 'ana', status: 'pendiente' }, TZ)).total, 2);
  assert.equal((await storeOrdersReport(fakeDb(rows), { q: '#3' }, TZ)).rows[0].id, 3);
  assert.equal((await storeOrdersReport(fakeDb(rows), { q: '4567', mode: 'recoger' }, TZ)).total, 1);
});

test('las fechas salen de la zona del negocio y los filtros raros se ignoran', () => {
  const filters = parseFilters({ range: 'custom', from: '2026-12-10', to: '2026-12-01', status: "x' OR 1=1", pageSize: '9999' }, TZ);
  assert.deepEqual([filters.from, filters.to, filters.status, filters.pageSize], ['2026-12-01', '2026-12-10', '', 20]);
});

test('la descarga respeta los filtros y no deja fórmulas vivas en Excel', async () => {
  const { csv, filename } = await storeOrdersCsv(fakeDb(rows), { mode: 'recoger' }, TZ);
  assert.match(filename, /^pedidos-tienda-\d{4}-\d{2}-\d{2}-a-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.equal(csv.split('\r\n').length, 2);
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
});
