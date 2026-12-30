/**
 * App del vendedor externo (/vendedor/:slug). Tiene su propia cookie y audiencia de sesión:
 * un vendedor no puede entrar a ninguna ruta del panel ni de la caja.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { q, tdb, getSetting } = require('../db');
const { createRateLimiter } = require('../middleware/security');
const { normalizeTimeZone } = require('../utils/regional');
const { notifyPosActivity } = require('../utils/posActivity');
const { emitFieldSales, sendTenantPush } = require('../notifications');
const fieldSales = require('../utils/fieldSales');
const fieldOrders = require('../utils/fieldOrders');
const { saleHelpers } = require('./pos');

const router = express.Router();
const COOKIE_NAME = 'cbp_vendor_token';
const AUDIENCE = 'cbp:vendor';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const loginLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 20, message: 'Demasiados intentos. Espera unos minutos.' });

const cookieOptions = () => ({
  httpOnly: true, sameSite: 'lax', path: '/api/vendor', secure: process.env.NODE_ENV === 'production', maxAge: SESSION_MS,
});

async function loadTenant(slug) {
  const found = await q('SELECT * FROM tenants WHERE slug=$1 LIMIT 1', [String(slug || '').trim().toLowerCase()]);
  return found.rows[0] || null;
}

async function tenantContext(tenant) {
  if (!tenant || tenant.account_status !== 'active' || tenant.billing_status === 'suspended') return null;
  const t = tdb(tenant.slug);
  const timeZone = normalizeTimeZone(tenant.timezone);
  t.timezone = timeZone;
  if (!fieldSales.isFieldSalesModel(await getSetting(t, 'business_type', 'restaurant'))) return null;
  return { t, timeZone };
}

function handle(handler) {
  return async (req, res, next) => {
    try { await handler(req, res); } catch (error) {
      if (error.statusCode >= 400 && error.statusCode < 500) return res.status(error.statusCode).json({ error: error.message });
      next(error);
    }
  };
}

router.get('/business/:slug', handle(async (req, res) => {
  const tenant = await loadTenant(req.params.slug);
  if (!await tenantContext(tenant)) return res.status(404).json({ error: 'Este negocio no tiene activa la venta en ruta' });
  res.json({ businessName: tenant.business_name, logo: tenant.logo || '', primaryColor: tenant.primary_color || '' });
}));

router.post('/login', loginLimiter, handle(async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const tenant = await loadTenant(req.body?.slug);
  const context = await tenantContext(tenant);
  if (!context) return res.status(404).json({ error: 'Este negocio no tiene activa la venta en ruta' });
  await fieldSales.ensureFieldSalesSchema(context.t);
  const seller = await context.t.get('SELECT id, password_hash, active, token_version FROM {s}.field_sellers WHERE lower(username)=$1', [username]);
  if (!seller || !await bcrypt.compare(password, seller.password_hash)) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  if (!Number(seller.active)) return res.status(403).json({ error: 'Tu acceso está desactivado' });
  const token = jwt.sign(
    { vid: Number(seller.id), tid: Number(tenant.id), slug: tenant.slug, tv: Number(seller.token_version), typ: 'vendor' },
    config.JWT_SECRET,
    { expiresIn: '30d', issuer: 'chatbotpro', audience: AUDIENCE }
  );
  res.cookie(COOKIE_NAME, token, cookieOptions());
  res.json({ ok: true });
}));

router.post('/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, { ...cookieOptions(), maxAge: undefined });
  res.json({ ok: true });
});

async function requireVendor(req, res, next) {
  try {
    let payload;
    try {
      payload = jwt.verify(req.cookies[COOKIE_NAME] || '', config.JWT_SECRET, { issuer: 'chatbotpro', audience: AUDIENCE });
    } catch {
      return res.status(401).json({ error: 'Inicia sesión' });
    }
    const tenant = await loadTenant(payload.slug);
    if (!tenant || Number(tenant.id) !== Number(payload.tid)) return res.status(401).json({ error: 'Inicia sesión' });
    const context = await tenantContext(tenant);
    if (!context) return res.status(403).json({ error: 'La venta en ruta no está disponible. Avisa al administrador.' });
    await fieldSales.prepareFieldSales(context.t, 'vendedor');
    const seller = await fieldSales.getSeller(context.t, payload.vid);
    if (!seller || !Number(seller.active) || Number(seller.token_version) !== Number(payload.tv)) {
      return res.status(401).json({ error: 'Tu sesión terminó. Vuelve a entrar.' });
    }
    req.tenant = tenant;
    req.tdb = context.t;
    req.timezone = context.timeZone;
    req.seller = seller;
    next();
  } catch (error) { next(error); }
}

router.use(requireVendor);

/** Todo lo que la app necesita para vender (también lo guarda el celular para trabajar sin señal). */
router.get('/bootstrap', handle(async (req, res) => {
  const { seller, tdb: t } = req;
  const day = (ago) => new Date(Date.now() - ago * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const recent = { startDate: day(7), endDate: day(-1) };
  const [catalog, clients, branch, currency, orders, habits, sales] = await Promise.all([
    fieldSales.loadSellerCatalog(t, seller, { timeZone: req.timezone }),
    fieldSales.listClients(t, seller.id),
    t.get('SELECT name FROM {s}.branches WHERE id=$1', [seller.branch_id]),
    getSetting(t, 'currency', 'MXN'),
    fieldOrders.listFieldOrders(t, { timeZone: req.timezone, sellerId: Number(seller.id), startDate: recent.startDate, endDate: recent.endDate }),
    fieldOrders.clientHabits(t, Number(seller.id), { timeZone: req.timezone }),
    fieldSales.listSales(t, { ...fieldSales.resolvePeriod({ period: 'today' }, req.timezone), timeZone: req.timezone, sellerId: Number(seller.id) }),
  ]);
  const summary = fieldSales.summarizeSales(sales);
  await t.run(`UPDATE {s}.field_sellers SET last_seen_at=now() WHERE id=$1 AND (last_seen_at IS NULL OR last_seen_at < now() - INTERVAL '5 minutes')`, [seller.id]);
  res.json({
    seller: {
      id: Number(seller.id), name: seller.name, username: seller.username, stockMode: seller.stock_mode, salesMode: seller.sales_mode,
      allowCredit: Boolean(Number(seller.allow_credit)), branchName: branch?.name || '',
    },
    business: { name: req.tenant.business_name, logo: req.tenant.logo || '', primaryColor: req.tenant.primary_color || '', currency },
    ...catalog,
    clients,
    orders,
    habits,
    today: { count: summary.count, total: summary.total },
    syncedAt: new Date().toISOString(),
  });
}));

router.post('/clients', handle(async (req, res) => {
  res.status(201).json(await fieldSales.saveClient(req.tdb, req.seller.id, req.body));
}));

router.put('/clients/:id', handle(async (req, res) => {
  res.json(await fieldSales.saveClient(req.tdb, req.seller.id, req.body, req.params.id));
}));

/** Total exacto (precios, impuestos y promociones) antes de cobrar; no guarda nada. */
router.post('/quote', handle(async (req, res) => {
  const items = await saleHelpers.normalizePosItems(req.tdb, await fieldSales.buildSaleInput(req.tdb, req.body?.items));
  const total = Number(items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0).toFixed(2));
  res.json({ total, items: items.map((item) => ({ name: item.name, qty: item.qty, price: item.price })) });
}));

/** Pedido levantado en un negocio: llega al almacén para que lo surta. */
router.post('/orders', handle(async (req, res) => {
  const result = await fieldOrders.createFieldOrder(req.tdb, req.seller.id, req.body || {}, { normalizeItems: saleHelpers.normalizePosItems });
  if (!result.duplicate) {
    const { slug } = req.tenant;
    const alert = { folio: result.folio, clientName: result.clientName, sellerName: result.sellerName, total: result.total };
    emitFieldSales(slug, { sellerId: Number(req.seller.id), order: alert });
    sendTenantPush(slug, {
      title: `Pedido ${result.folio} de ${result.sellerName}`, body: `${result.clientName} · por surtir en almacén`,
      slug, orderId: result.folio, event: 'field_order', url: '/app#vendedores-externos',
    }, { ttl: 3600, urgency: 'high', kind: 'new_order' }).catch(() => {});
  }
  const [order] = await fieldOrders.listFieldOrders(req.tdb, { timeZone: req.timezone, sellerId: Number(req.seller.id), ids: [result.id] });
  res.json({ ok: true, duplicate: result.duplicate, order });
}));

router.post('/orders/:id/cancel', handle(async (req, res) => {
  const sellerId = Number(req.seller.id);
  await fieldOrders.cancelFieldOrder(req.tdb, req.params.id, { reason: req.body?.reason, actor: req.seller.username, sellerId });
  emitFieldSales(req.tenant.slug, { sellerId });
  res.json({ ok: true });
}));

router.post('/orders/:id/fail', handle(async (req, res) => {
  const sellerId = Number(req.seller.id);
  await fieldOrders.markOrderFailed(req.tdb, req.params.id, { reason: req.body?.reason, sellerId });
  emitFieldSales(req.tenant.slug, { sellerId });
  res.json({ ok: true });
}));

/** Venta directa o, con `orderId`, la entrega y el cobro de un pedido. */
router.post('/sales', handle(async (req, res) => {
  const result = await fieldSales.createFieldSale(req.tdb, req.seller.id, req.body || {}, {
    normalizeItems: saleHelpers.normalizePosItems,
    normalizePayment: saleHelpers.normalizeTenantPayment,
    order: req.body?.orderId ? fieldOrders.deliveryHook(req.body.orderId, req.body.lines) : null,
  });
  if (!result.duplicate) {
    // Aviso en vivo al dueño, igual que una venta de caja.
    notifyPosActivity({ tenant: req.tenant, tdb: req.tdb, user: { username: result.sellerName } }, {
      kind: 'pos_sale', orderId: result.orderId, total: result.total, branchId: result.branchId, branchName: result.branchName,
      paymentMethod: result.paymentMethod, paymentBreakdown: result.paymentBreakdown,
      channelLabel: `Vendedor externo${result.clientName ? ` · ${result.clientName}` : ''}`, items: result.items,
    });
    emitFieldSales(req.tenant.slug, { sellerId: Number(req.seller.id) });
  }
  res.json({ ok: true, duplicate: result.duplicate, sale: await fieldSales.getSale(req.tdb, result.orderId, { timeZone: req.timezone }) });
}));

/** Lo vendido por este vendedor, su inventario vendido y lo que debe entregar. */
router.get('/sales', handle(async (req, res) => {
  const sellerId = Number(req.seller.id);
  const period = fieldSales.resolvePeriod(req.query, req.timezone);
  const [sales, credits, pending] = await Promise.all([
    fieldSales.listSales(req.tdb, { ...period, timeZone: req.timezone, sellerId }),
    fieldSales.listPendingCredits(req.tdb, { timeZone: req.timezone, sellerId }),
    fieldSales.pendingCashBySeller(req.tdb),
  ]);
  res.json({
    period, sales, credits, summary: fieldSales.summarizeSales(sales),
    pendingCash: pending.get(sellerId)?.cash || 0,
  });
}));

router.post('/sales/:id/collect', handle(async (req, res) => {
  const result = await fieldSales.collectFieldCredit(req.tdb, req.params.id, {
    method: String(req.body?.method || ''), actor: req.seller.username, sellerId: Number(req.seller.id),
  });
  emitFieldSales(req.tenant.slug, { sellerId: Number(req.seller.id) });
  res.json({ ok: true, ...result });
}));

module.exports = router;
