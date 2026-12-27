// API pública de la tienda web (sin sesión): la usa /tienda/:slug
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const config = require('../config');
const { q, tdb, getSetting } = require('../db');
const { createRateLimiter } = require('../middleware/security');
const { normalizeTimeZone } = require('../utils/regional');
const { invoicingPortalUrl } = require('../utils/invoicing');
const { createTtlCache } = require('../utils/ttlCache');
const { buildStorefront, loadStoreConfig, loadStoreContext, publicImage, storeStatus } = require('../utils/webStore');
const { PROVIDERS, webhookReference } = require('../utils/webStorePayments');
const { trackingCsp } = require('../utils/webStoreMarketing');
const { checkoutView, createCheckout, ensureCheckoutSchema, findMercadoPagoCheckout, quoteOrder, verifyCheckout } = require('../utils/webStoreCheckout');

const benefits = require('../utils/benefits');

const router = express.Router();
const readLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 120, message: 'Demasiadas consultas. Espera un momento.' });
const cardLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20, message: 'Hiciste varios intentos seguidos. Espera unos minutos.' });
const checkoutLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20, message: 'Hiciste varios intentos seguidos. Espera unos minutos.' });

// La vitrina se comparte unos segundos entre visitas; al comprar, precios y disponibilidad se vuelven a calcular.
const storeCache = createTtlCache({ ttlMs: 30 * 1000, maxEntries: 200 });
const clearStoreCache = () => storeCache.clear();

const unavailable = () => Object.assign(new Error('Esta tienda no está disponible por ahora'), { status: 404 });

async function findTenant(slug) {
  const found = await q(
    `SELECT id,slug,business_name,business_type,logo,primary_color,timezone,phone_enc,phone_country,phone_calling_code,
            account_status,billing_status,invoicing_enabled,product_code
     FROM tenants WHERE slug=$1 LIMIT 1`,
    [String(slug || '').toLowerCase()]
  );
  const tenant = found.rows[0];
  if (!tenant || tenant.account_status !== 'active' || tenant.billing_status === 'suspended') return null;
  return tenant;
}

function tenantDatabase(tenant) {
  const t = tdb(tenant.slug);
  t.timezone = normalizeTimeZone(tenant.timezone);
  return t;
}

const invoiceUrlFor = (req, tenant) => invoicingPortalUrl(req, config.INVOICING_PORTAL_ORIGIN, tenant.slug);

async function publishedStore(req) {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{3,40}$/.test(slug)) throw unavailable();
  const store = await storeCache.load(slug, async () => {
    const tenant = await findTenant(slug);
    if (!tenant) return null;
    const t = tenantDatabase(tenant);
    const storeConfig = await loadStoreConfig(t, tenant);
    if (!storeConfig.enabled) return null;
    return buildStorefront(t, tenant, storeConfig, { invoiceUrl: invoiceUrlFor(req, tenant) });
  });
  if (!store) throw unavailable();
  return store;
}

// Compras y consultas de pedido: siempre con datos frescos.
async function openStore(req, { requirePublished = true } = {}) {
  const tenant = await findTenant(req.params.slug);
  if (!tenant) throw unavailable();
  const t = tenantDatabase(tenant);
  const storeConfig = await loadStoreConfig(t, tenant);
  if (requirePublished && !storeConfig.enabled) throw unavailable();
  return { tenant, t, config: storeConfig };
}

function sendError(error, res, next) {
  if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message, errorCode: error.errorCode });
  return next(error);
}

router.get('/:slug', readLimiter, async (req, res, next) => {
  try { res.json(await publishedStore(req)); } catch (error) { sendError(error, res, next); }
});

router.post('/:slug/quote', readLimiter, async (req, res, next) => {
  try {
    const { tenant, t, config: storeConfig } = await openStore(req);
    const context = await loadStoreContext(t, tenant, storeConfig);
    const quote = await quoteOrder(t, context, req.body || {});
    res.json({
      subtotal: quote.subtotal, deliveryFee: quote.deliveryFee, total: quote.total,
      zone: quote.delivery?.pendingReview ? '' : quote.delivery?.zoneName || '',
      branchName: quote.delivery?.branchName || '',
      pendingReview: Boolean(quote.delivery?.pendingReview),
      lines: quote.items.map((item) => ({ total: item.lineTotal, discount: item.discountAmount, promo: item.promotion?.label || '' })),
      open: storeStatus(context).open,
      benefits: quote.benefit?.view || null,
    });
  } catch (error) { sendError(error, res, next); }
});

// «Mi tarjeta»: con la llave guardada en el dispositivo o el número de un pedido anterior.
router.post('/:slug/benefits/card', cardLimiter, async (req, res, next) => {
  try {
    const { t } = await openStore(req);
    const config = await benefits.loadBenefits(t);
    if (!benefits.isActive(config, 'web')) return res.status(404).json({ error: 'Este negocio no tiene beneficios activos' });
    const phone = String(req.body?.phone || '').slice(0, 30);
    const member = (req.body?.card ? await benefits.trustedMember(t, config, { phone, card: req.body.card }) : null)
      || await benefits.proveMember(t, config, phone, req.body?.order);
    const { stamps, cashback, name } = await benefits.memberCard(t, config, member);
    res.set('Cache-Control', 'no-store');
    // Con el puro teléfono se ve cuánto lleva, pero ni su nombre ni la llave de su tarjeta.
    res.json({ stamps, cashback, ...(config.askProof ? { name, card: member.card_token } : { name: '', card: '' }) });
  } catch (error) { sendError(error, res, next); }
});

// Liga personal que va en el resumen de WhatsApp. Funciona aunque el negocio sólo use el chatbot.
async function cardFromLink(req) {
  const { tenant, t, config: storeConfig } = await openStore(req, { requirePublished: false });
  const currency = await getSetting(t, 'currency', 'MXN');
  const view = await benefits.linkedCard(t, tenant.slug, req.params.token, currency);
  if (!view) return null;
  const channels = (await benefits.loadBenefits(t)).channels;
  return {
    ...view,
    business: { name: (await getSetting(t, 'business_name', '')) || tenant.business_name, logo: publicImage(tenant.logo), currency },
    shopUrl: storeConfig.enabled && channels.web ? `/tienda/${tenant.slug}` : `/c/${tenant.slug}`,
  };
}
router.get('/:slug/benefits/link/:token', readLimiter, async (req, res, next) => {
  try {
    const view = await cardFromLink(req);
    res.set('Cache-Control', 'no-store');
    if (!view) return res.status(404).json({ error: 'No encontramos esta tarjeta' });
    res.json(view);
  } catch (error) { sendError(error, res, next); }
});

router.post('/:slug/checkout', checkoutLimiter, async (req, res, next) => {
  try {
    const { tenant, t, config: storeConfig } = await openStore(req);
    const context = await loadStoreContext(t, tenant, storeConfig);
    const origin = `${req.protocol}://${req.get('host')}`;
    res.status(201).json(await createCheckout(t, tenant, context, req.body || {}, { origin }));
  } catch (error) { sendError(error, res, next); }
});

// Estado del pedido. Si el pago en línea sigue pendiente, aquí mismo se pregunta al proveedor.
router.get('/:slug/checkout/:token', readLimiter, async (req, res, next) => {
  try {
    if (!/^[\w-]{32}$/.test(req.params.token)) return res.status(404).json({ error: 'Pedido no encontrado' });
    const { tenant, t } = await openStore(req, { requirePublished: false });
    const options = {
      invoiceUrl: Number(tenant.invoicing_enabled) ? invoiceUrlFor(req, tenant) : '',
      orderUrl: `${req.protocol}://${req.get('host')}/tienda/${tenant.slug}?pedido=${req.params.token}`,
      cardUrl: (orderId, phone) => benefits.cardUrl(`${req.protocol}://${req.get('host')}`, tenant.slug, orderId, phone),
    };
    let view = await checkoutView(t, req.params.token, options);
    if (!view) return res.status(404).json({ error: 'Pedido no encontrado' });
    if (view.state !== 'completed' && view.payment.online) {
      try {
        await verifyCheckout(t, tenant, view.id);
        view = await checkoutView(t, req.params.token, options);
      } catch (error) {
        console.error('[web-store][verify]', tenant.slug, view.id, error?.message || error);
      }
    }
    res.json(view);
  } catch (error) { sendError(error, res, next); }
});

// Aviso de Mercado Pago, Stripe o PayPal. No se confía en su contenido: sólo indica qué cobro revisar
// y la revisión consulta al proveedor con la llave del negocio. Si la consulta falla se responde 5xx
// para que el proveedor vuelva a avisar.
router.post('/:slug/webhook/:provider', readLimiter, async (req, res, next) => {
  try {
    const provider = req.params.provider;
    if (!Object.hasOwn(PROVIDERS, provider)) return res.sendStatus(404);
    const { tenant, t } = await openStore(req, { requirePublished: false });
    await ensureCheckoutSchema(t);
    const token = String(req.query?.checkout || '');
    const reference = webhookReference(provider, req.body, req.query);
    let row = null;
    if (token) row = await t.get('SELECT id FROM {s}.web_checkouts WHERE token=$1 AND payment=$2', [token, provider]);
    else if (reference && provider === 'mercadopago') row = await findMercadoPagoCheckout(t, tenant, reference);
    else if (reference) row = await t.get('SELECT id FROM {s}.web_checkouts WHERE provider_ref=$1 AND payment=$2', [reference, provider]);
    if (row) await verifyCheckout(t, tenant, row.id, { force: true });
    res.sendStatus(200);
  } catch (error) {
    if (error.status === 404) return res.sendStatus(404);
    console.error('[web-store][webhook]', req.params.slug, error?.message || error);
    res.sendStatus(503);
  }
});

// ───────────── Página ─────────────
const template = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'store.html'), 'utf8');
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const cardTemplate = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'benefit-page.html'), 'utf8');

function renderTemplate(meta, source = template) {
  return source.replace(/\{\{(\w+)\}\}/g, (_, key) => escapeHtml(meta[key] ?? ''));
}

// Título, descripción e imagen van en el HTML para que la liga se vea bien al compartirla y en buscadores.
async function storePage(req, res, next) {
  try {
    const preview = req.query.preview === '1';
    let store = null;
    if (!preview) {
      try { store = await publishedStore(req); } catch (error) { if (error.status !== 404) throw error; }
    }
    const origin = `${req.protocol}://${req.get('host')}`;
    const name = store?.business.name || 'Tienda en línea';
    const image = store ? store.banners[0]?.image || store.business.logo : '';
    res.status(store || preview ? 200 : 404);
    // Sólo la tienda que activó píxeles permite los dominios de Meta o Google (nunca la vista previa).
    if (store?.tracking) res.setHeader('Content-Security-Policy', trackingCsp(res.getHeader('Content-Security-Policy'), store.tracking));
    res.setHeader('Cache-Control', 'no-cache');
    const orderPage = Boolean(req.query.pedido || req.query.compra);
    if (preview || orderPage) res.setHeader('Referrer-Policy', 'no-referrer');
    res.type('html').send(renderTemplate({
      title: store?.seo.title || (store ? `${name}: compra en línea` : name),
      description: store?.seo.description || (store ? `Haz tu pedido en línea en ${name}. Envío a domicilio o recoge en sucursal.` : 'Esta tienda no está disponible por ahora.'),
      image: image ? `${origin}${image}` : '',
      url: `${origin}/tienda/${String(req.params.slug || '').toLowerCase()}`,
      color: store?.business.color || '#1f2937',
      icon: store?.business.logo || '/static/favicon.svg',
      robots: store && !orderPage ? 'index,follow' : 'noindex',
    }));
  } catch (error) { next(error); }
}

// La vista previa de WhatsApp muestra el logo y el nombre del negocio, sin datos del cliente.
async function cardPage(req, res, next) {
  try {
    const tenant = await findTenant(req.params.slug);
    const name = tenant ? (await getSetting(tenantDatabase(tenant), 'business_name', '')) || tenant.business_name : 'Tus beneficios';
    const logo = tenant ? publicImage(tenant.logo) : '';
    res.status(tenant ? 200 : 404).setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.type('html').send(renderTemplate({
      title: tenant ? `Tus beneficios en ${name}` : name, description: 'Mira tus sellos, tu saldo y tus premios.',
      image: logo ? `${req.protocol}://${req.get('host')}${logo}` : '', icon: logo || '/static/favicon.svg',
    }, cardTemplate));
  } catch (error) { next(error); }
}

module.exports = router;
module.exports.storePage = storePage;
module.exports.cardPage = cardPage;
module.exports.clearStoreCache = clearStoreCache;
