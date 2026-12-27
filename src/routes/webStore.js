// Módulo "Tienda web" del panel: configura la página pública /tienda/:slug
const express = require('express');
const QRCode = require('qrcode');
const config = require('../config');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { createImageUpload, deleteManagedUpload, optimizeUploadedImage, safeUnlink } = require('../utils/uploads');
const { invoicingPortalUrl } = require('../utils/invoicing');
const {
  BENEFIT_ICONS, MENU_STYLES, PALETTES, THEMES, buildStorefront, buildStoreCatalog, deliveryByLocation, identityOptions, loadStoreConfig, loadStoreContext, loadStoreSecrets,
  normalizeStoreConfig, salesPatterns, saveStoreConfig, saveStoreSecrets, storeChecklist, storeImages, welcomeDefaults, whatsappDefaults, posterData,
  availabilityFrom, availabilitySettings,
} = require('../utils/webStore');
const { PROVIDERS, providerSupportsCurrency, publicSecrets, testProvider } = require('../utils/webStorePayments');
const { WEB_CHANNEL, ensureCheckoutSchema, recentCheckouts, verifyCheckout } = require('../utils/webStoreCheckout');
const { clearStoreCache } = require('./storefront');
const { storeOrdersCsv, storeOrdersReport } = require('../utils/webStoreOrders');
const { normalizeTimeZone } = require('../utils/regional');
const { setSetting } = require('../db');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('tienda-web'));
router.use(requireOwner);

const upload = createImageUpload({
  scopeResolver: (req) => req.tenant.slug,
  allowedMimePattern: /^image\/(png|jpe?g|webp)$/,
  tempPrefix: 'web',
});

// Las llaves de cobro mueven dinero: sólo el dueño las cambia, no el personal con acceso al módulo.
function onlyOwner(req, res, next) {
  if (req.user.role !== 'owner') return res.status(403).json({ error: 'Solo el dueño puede cambiar las cuentas de cobro' });
  next();
}

function paymentsStatus(context) {
  return Object.values(PROVIDERS).map((provider) => ({
    id: provider.id,
    supported: providerSupportsCurrency(provider.id, context.currency),
    ...publicSecrets(provider.id, context.secrets[provider.id]),
  }));
}

async function moduleState(req) {
  const storeConfig = await loadStoreConfig(req.tdb, req.tenant);
  const context = await loadStoreContext(req.tdb, req.tenant, storeConfig);
  // Sin ocultos salen todos los productos y categorías, también los que el negocio apagó en la tienda.
  const [catalog, totals, patterns, webOrders] = await Promise.all([
    buildStoreCatalog(req.tdb, { ...storeConfig, hidden: [], categories: {} }),
    req.tdb.get(
      `SELECT COUNT(*)::int AS orders,COALESCE(SUM(total),0)::float AS sales FROM {s}.orders
       WHERE source_channel=$1 AND status<>'cancelado' AND created_at>=now()-interval '30 days'`,
      [WEB_CHANNEL]
    ),
    salesPatterns(req.tdb),
    req.tdb.all(
      `SELECT items FROM {s}.orders WHERE source_channel=$1 AND status<>'cancelado' AND created_at>=now()-interval '30 days'`,
      [WEB_CHANNEL]
    ),
  ]);
  const suggested = webOrders.reduce((sum, row) => {
    let items;
    try { items = JSON.parse(row.items || '[]'); } catch { return sum; }
    return sum + items.filter((item) => item.suggested).reduce((part, item) => part + Number(item.lineTotal ?? item.price * item.qty), 0);
  }, 0);
  const hidden = new Set(storeConfig.hidden);
  return {
    config: storeConfig,
    availability: availabilityFrom(context.settings),
    path: `/tienda/${req.tenant.slug}`,
    currency: context.currency,
    whatsapp: context.whatsapp,
    branches: context.branches,
    bankAccounts: context.bankAccounts.length,
    customMethods: context.customMethods.map((method) => method.label),
    deliveryByLocation: deliveryByLocation(context),
    deliveryByDistance: Boolean(context.distancePlan),
    zones: context.zones.length,
    hoursEnabled: context.settings.business_hours_enabled === '1',
    invoicing: Boolean(Number(req.tenant.invoicing_enabled)),
    categories: catalog.categories,
    products: catalog.products.map(({ id, name, image, categoryId, price }) => ({ id, name, image, categoryId, price })),
    providers: paymentsStatus(context),
    canEditPayments: req.user.role === 'owner',
    welcomeDefaults: welcomeDefaults(context),
    whatsappDefaults: whatsappDefaults(context),
    poster: posterData(context, req.tenant),
    checklist: storeChecklist(context, catalog.products.filter((product) => !hidden.has(product.id) && !storeConfig.categories[product.categoryId]?.hidden).length),
    stats: { orders: Number(totals?.orders || 0), sales: Number(totals?.sales || 0), suggested: Math.round(suggested * 100) / 100 },
    combos: patterns.top,
    options: { themes: THEMES, icons: BENEFIT_ICONS, menuStyles: MENU_STYLES, palettes: PALETTES },
  };
}

router.get('/', async (req, res, next) => {
  try { res.json(await moduleState(req)); } catch (error) { next(error); }
});

router.put('/', async (req, res, next) => {
  try {
    const previous = await loadStoreConfig(req.tdb, req.tenant);
    const storeConfig = normalizeStoreConfig(req.body?.config, { ...identityOptions(req.tenant), strict: true });
    const availability = availabilitySettings(req.body?.availability, { strict: true });
    if (storeConfig.enabled) {
      const context = await loadStoreContext(req.tdb, req.tenant, storeConfig);
      const catalog = await buildStoreCatalog(req.tdb, storeConfig);
      const missing = storeChecklist(context, catalog.products.length).filter((item) => item.blocking && !item.ok);
      if (missing.length) return res.status(409).json({ error: `Para tener la tienda publicada falta: ${missing.map((item) => item.label.toLowerCase()).join(', ')}.` });
    }
    await saveStoreConfig(req.tdb, storeConfig);
    for (const [key, value] of Object.entries(availability || {})) await setSetting(req.tdb, key, value);
    clearStoreCache();
    const kept = new Set(storeImages(storeConfig));
    for (const image of storeImages(previous)) if (!kept.has(image)) await deleteManagedUpload(image).catch(() => {});
    res.json(await moduleState(req));
  } catch (error) { next(error); }
});

// La vista previa pinta exactamente lo que verá el cliente, con los cambios sin guardar.
router.post('/preview', async (req, res, next) => {
  try {
    const draft = normalizeStoreConfig(req.body?.config, identityOptions(req.tenant));
    res.json(await buildStorefront(req.tdb, req.tenant, draft, {
      invoiceUrl: invoicingPortalUrl(req, config.INVOICING_PORTAL_ORIGIN, req.tenant.slug),
      overrides: availabilitySettings(req.body?.availability),
    }));
  } catch (error) { next(error); }
});

router.post('/images', upload.single('image'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Selecciona una imagen' });
    const image = await optimizeUploadedImage(req.file, { scope: req.tenant.slug, outputPrefix: 'web', maxWidth: 1920, quality: 82 });
    res.status(201).json({ image });
  } catch (error) {
    if (req.file) await safeUnlink(req.file.path).catch(() => {});
    if (!error.status) return res.status(400).json({ error: 'No se pudo leer la imagen. Usa un archivo PNG, JPG o WebP.' });
    next(error);
  }
});

// Conecta una cuenta de cobro: las llaves se prueban con el proveedor antes de guardarse (cifradas).
router.put('/payments/:provider', onlyOwner, async (req, res, next) => {
  try {
    const provider = Object.hasOwn(PROVIDERS, req.params.provider) ? PROVIDERS[req.params.provider] : null;
    if (!provider) return res.status(404).json({ error: 'Proveedor no disponible' });
    const context = await loadStoreContext(req.tdb, req.tenant, await loadStoreConfig(req.tdb, req.tenant));
    if (!providerSupportsCurrency(provider.id, context.currency)) {
      return res.status(409).json({ error: `${provider.label} no cobra en ${context.currency}, la moneda de tu negocio.` });
    }
    const secrets = {};
    for (const field of provider.fields) {
      secrets[field.key] = String(req.body?.[field.key] || '').trim();
      if (!field.pattern.test(secrets[field.key])) return res.status(400).json({ error: field.error });
    }
    if (provider.id === 'paypal') secrets.mode = req.body?.mode === 'sandbox' ? 'sandbox' : 'live';
    try {
      secrets.account = (await testProvider(provider.id, secrets, context.currency)).account;
    } catch (error) {
      return res.status(409).json({ error: error.provider ? error.message : 'No se pudo comprobar la cuenta. Intenta de nuevo.' });
    }
    await saveStoreSecrets(req.tdb, { ...(await loadStoreSecrets(req.tdb)), [provider.id]: secrets });
    clearStoreCache();
    res.json({ id: provider.id, supported: true, ...publicSecrets(provider.id, secrets) });
  } catch (error) { next(error); }
});

router.delete('/payments/:provider', onlyOwner, async (req, res, next) => {
  try {
    if (!Object.hasOwn(PROVIDERS, req.params.provider)) return res.status(404).json({ error: 'Proveedor no disponible' });
    const secrets = await loadStoreSecrets(req.tdb);
    delete secrets[req.params.provider];
    await saveStoreSecrets(req.tdb, secrets);
    clearStoreCache();
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.get('/qr.png', async (req, res, next) => {
  try {
    const width = req.query.size === '1000' ? 1000 : 264;
    const png = await QRCode.toBuffer(`${req.protocol}://${req.get('host')}/tienda/${req.tenant.slug}`, { width, margin: 2 });
    res.type('png').send(png);
  } catch (error) { next(error); }
});

// Reporte de pedidos de la tienda con filtros y páginas.
router.get('/orders', async (req, res, next) => {
  try {
    await ensureCheckoutSchema(req.tdb);
    res.set('Cache-Control', 'no-store');
    res.json(await storeOrdersReport(req.tdb, req.query, normalizeTimeZone(req.tenant.timezone)));
  } catch (error) { next(error); }
});

router.get('/orders.csv', async (req, res, next) => {
  try {
    await ensureCheckoutSchema(req.tdb);
    const { filename, csv } = await storeOrdersCsv(req.tdb, req.query, normalizeTimeZone(req.tenant.timezone));
    res.set('Cache-Control', 'no-store');
    res.attachment(filename).type('text/csv; charset=utf-8').send(csv);
  } catch (error) { next(error); }
});

router.get('/checkouts', async (req, res, next) => {
  try { res.json(await recentCheckouts(req.tdb)); } catch (error) { next(error); }
});

router.post('/checkouts/:id/verify', async (req, res, next) => {
  try {
    if (!/^\d{1,15}$/.test(req.params.id)) return res.status(400).json({ error: 'Pago inválido' });
    const row = await verifyCheckout(req.tdb, req.tenant, Number(req.params.id), { force: true });
    if (!row) return res.status(404).json({ error: 'Pago no encontrado' });
    res.json({ status: row.order_id ? 'completed' : row.status, orderId: row.order_id ? Number(row.order_id) : null });
  } catch (error) {
    if (error.provider) return res.status(409).json({ error: error.message });
    next(error);
  }
});

module.exports = router;
