// Tienda web del negocio (/tienda/:slug): configuración, credenciales de cobro y lo que ve el cliente.
//
// Todo vive en la tabla settings del negocio (sin columnas ni tablas nuevas por negocio):
//   web_store_config_json  -> diseño, contenido, entrega, sucursales y formas de pago (nada secreto)
//   web_store_secrets_enc  -> llaves de Mercado Pago / Stripe / PayPal, cifradas; nunca salen al navegador
const { getSetting, setSetting } = require('../db');
const { getSettings } = require('./settings');
const { encrypt, decrypt } = require('./crypto');
const { normalizeInternationalPhone } = require('./phone');
const { parseCustomPaymentMethods } = require('./paymentMethods');
const { getActivePromotions, decorateCatalogProducts } = require('./promotions');
const {
  DAY_NAMES, businessDateKey, businessStatusAt, closedEntry, formatBusinessDate, formatBusinessDateTime,
  normalizeBusinessHours, normalizeClosedDays, scheduleSlots,
} = require('./businessHours');
const { isMexicoIdentity } = require('./invoicing');
const { normalizeWhatsappNumber, parseBankAccounts, parseDeliveryZones, parseDeliveryFeeRules } = require('../chatbot/engine');
const { parseDistancePlan, withActiveBranches } = require('./deliveryDistance');
const { normalizeTracking } = require('./webStoreMarketing');
const { buildCatalog } = require('../routes/selfService');
const { createTtlCache } = require('./ttlCache');
const { loadBenefits, publicBenefits } = require('./benefits');
const { PROVIDERS, providerSupportsCurrency, secretsConfigured } = require('./webStorePayments');

const CONFIG_KEY = 'web_store_config_json';
const SECRETS_KEY = 'web_store_secrets_enc';

const THEMES = Object.freeze(['mercado', 'antojo', 'boutique', 'noche']);
const BENEFIT_ICONS = Object.freeze(['moped', 'clock', 'shield-check', 'credit-card', 'leaf', 'heart', 'star', 'gift', 'package', 'storefront', 'whatsapp-logo', 'fire']);
const SOCIAL_HOSTS = Object.freeze({
  facebook: ['facebook.com', 'fb.com'],
  instagram: ['instagram.com'],
  tiktok: ['tiktok.com'],
  youtube: ['youtube.com', 'youtu.be'],
  x: ['x.com', 'twitter.com'],
});
const MAX_BANNERS = 6;
const MENU_STYLES = Object.freeze(['pills', 'solid', 'neon', 'glow', 'bubbles', 'underline']);
const PALETTES = Object.freeze(['brand', 'rainbow', 'neon', 'pastel', 'fire', 'ocean']);
const BACKGROUNDS = Object.freeze(['plain', 'aurora', 'dots']);
const UPSELL_MODES = Object.freeze(['auto', 'manual', 'both']);
const EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]{1,8}$/u;
// Icono sugerido según el nombre de la categoría; el negocio puede cambiarlo. El orden importa.
const EMOJI_RULES = [
  [/combo|paquete|familiar/, '🎁'], [/promo|oferta/, '🔥'], [/bake|empanada/, '🥖'], [/hamburg|burger/, '🍔'], [/papa|fritas/, '🍟'],
  [/alita|wing|pollo|boneless/, '🍗'], [/costilla|carne|asada|arrachera|parrilla/, '🍖'], [/pizza/, '🍕'], [/taco/, '🌮'], [/burrito/, '🌯'],
  [/hot ?dog/, '🌭'], [/sushi|rollo/, '🍣'], [/marisco|camaron|pescado|ceviche/, '🦐'], [/ensalada|saludable/, '🥗'], [/sopa|caldo|ramen/, '🍜'],
  [/desayuno|huevo/, '🍳'], [/cerveza|chela/, '🍺'], [/cafe/, '☕'], [/jugo|agua/, '🧃'], [/bebida|refresco|soda/, '🥤'], [/helado|nieve/, '🍨'],
  [/postre|pastel|dulce/, '🍰'], [/pan|reposter/, '🥐'], [/extra|salsa|aderezo|complemento/, '🥫'],
];
const plainText = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const suggestEmoji = (name) => EMOJI_RULES.find(([pattern]) => pattern.test(plainText(name)))?.[1] || '🛍️';
const MAX_BENEFITS = 4;

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const longText = (value, max) => String(value ?? '').replace(/\r\n/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const bool = (value, fallback = false) => (value === undefined || value === null ? fallback : value === true || value === 1 || value === '1');
const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const whole = (value, fallback, min, max) => {
  const number = Number(value);
  return value === '' || value === null || value === undefined || !Number.isFinite(number) ? fallback : Math.min(max, Math.max(min, Math.round(number)));
};
const amount = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(999999, Number(number.toFixed(2))) : 0;
};
const idList = (value, max) => [...new Set((Array.isArray(value) ? value : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, max);

function parseJson(raw) {
  try { return object(typeof raw === 'string' ? JSON.parse(raw || '{}') : raw); } catch { return {}; }
}

function safeHttpUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname.includes('.') ? url.toString().slice(0, 300) : '';
  } catch { return ''; }
}

// Acepta una liga completa o sólo el usuario (@minegocio).
function socialUrl(network, value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const handle = raw.replace(/^@/, '');
  if (/^[\w.-]{2,60}$/.test(handle) && !/\.(com|be)$/i.test(handle)) {
    return `https://www.${SOCIAL_HOSTS[network][0]}/${['tiktok', 'youtube'].includes(network) ? '@' : ''}${handle}`;
  }
  const url = safeHttpUrl(raw);
  if (!url) return '';
  const host = new URL(url).hostname.toLowerCase();
  return SOCIAL_HOSTS[network].some((allowed) => host === allowed || host.endsWith(`.${allowed}`)) ? url : '';
}

// Sólo imágenes que este mismo negocio subió.
function ownImage(value, slug) {
  const raw = String(value || '').trim();
  const scope = String(slug || '').toLowerCase();
  if (!scope || raw.includes('..') || !/^\/(uploads|assets)\/[A-Za-z0-9/_.-]+$/.test(raw)) return '';
  return raw.startsWith(`/uploads/${scope}/`) || raw.startsWith(`/assets/${scope}/`) ? raw : '';
}

function whatsappNumber(value, country, label) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    return normalizeInternationalPhone(raw, country || 'MX').digits;
  } catch {
    const digits = raw.replace(/\D/g, '');
    // Un número con otra lada (o ya guardado con lada) también es válido.
    try { return normalizeInternationalPhone(`+${digits}`, countryOf(digits)).digits; } catch {}
    throw badRequest(`El WhatsApp de ${label} no es válido. Escríbelo con lada, por ejemplo +52 624 123 4567.`);
  }
}

function countryOf(digits) {
  const { parsePhoneNumberFromString } = require('libphonenumber-js/max');
  return parsePhoneNumberFromString(`+${digits}`)?.country || '';
}

/**
 * Deja la configuración en su forma completa y segura. `strict` se usa al guardar: un WhatsApp mal
 * escrito se rechaza con mensaje; al leer, un dato viejo inválido simplemente se omite.
 */
function normalizeStoreConfig(raw, { slug = '', country = 'MX', strict = false } = {}) {
  const input = parseJson(raw);
  const hero = object(input.hero);
  const about = object(input.about);
  const contact = object(input.contact);
  const sections = object(input.sections);
  const whatsapp = object(input.whatsapp);
  const delivery = object(input.delivery);
  const payments = object(input.payments);
  const announcement = object(input.announcement);
  const menu = object(input.menu);
  const effects = object(input.effects);
  const upsell = object(input.upsell);
  const welcome = object(input.welcome);
  const categories = {};
  for (const [id, value] of Object.entries(object(input.categories))) {
    if (!/^\d{1,9}$/.test(id) || Number(id) <= 0) continue;
    const category = object(value);
    const emoji = String(category.emoji || '').trim();
    const entry = { hidden: bool(category.hidden), emoji: EMOJI.test(emoji) ? emoji : '' };
    if (entry.hidden || entry.emoji) categories[id] = entry;
  }
  const phone = (value, label) => {
    try { return whatsappNumber(value, country, label); } catch (error) { if (strict) throw error; return ''; }
  };

  const branches = {};
  for (const [id, value] of Object.entries(object(input.branches))) {
    if (!/^\d{1,9}$/.test(id) || Number(id) <= 0) continue;
    const branch = object(value);
    branches[id] = { whatsapp: phone(branch.whatsapp, 'una sucursal'), pickup: bool(branch.pickup, true) };
  }

  return {
    enabled: bool(input.enabled),
    theme: THEMES.includes(input.theme) ? input.theme : 'mercado',
    color: /^#[0-9a-f]{6}$/i.test(String(input.color || '')) ? String(input.color).toLowerCase() : '',
    layout: input.layout === 'list' ? 'list' : 'grid',
    menu: {
      style: MENU_STYLES.includes(menu.style) ? menu.style : 'pills',
      palette: PALETTES.includes(menu.palette) ? menu.palette : 'brand',
      emojis: bool(menu.emojis, true),
    },
    effects: {
      glow: bool(effects.glow),
      background: BACKGROUNDS.includes(effects.background) ? effects.background : 'plain',
      banner: effects.banner === 'full' ? 'full' : 'crop',
    },
    categories,
    categoryOrder: idList(input.categoryOrder, 200),
    upsell: {
      enabled: bool(upsell.enabled, true),
      mode: UPSELL_MODES.includes(upsell.mode) ? upsell.mode : 'auto',
      title: text(upsell.title, 60),
      products: idList(upsell.products, 24),
      inProduct: bool(upsell.inProduct, true),
      goal: bool(upsell.goal, true),
      limit: [3, 6, 9].includes(Number(upsell.limit)) ? Number(upsell.limit) : 6,
    },
    announcement: { enabled: bool(announcement.enabled), text: text(announcement.text, 140) },
    welcome: {
      enabled: bool(welcome.enabled, true),
      title: text(welcome.title, 60),
      step1: text(welcome.step1, 120),
      step2: text(welcome.step2, 120),
      step3: text(welcome.step3, 120),
      button: text(welcome.button, 28),
    },
    hero: { title: text(hero.title, 90), subtitle: text(hero.subtitle, 180), button: text(hero.button, 28) },
    banners: (Array.isArray(input.banners) ? input.banners : []).map(object).map((banner) => ({
      image: ownImage(banner.image, slug),
      title: text(banner.title, 80),
      subtitle: text(banner.subtitle, 140),
      button: text(banner.button, 28),
      link: /^(category|product):\d{1,9}$/.test(String(banner.link || '')) ? String(banner.link) : '',
      plain: bool(banner.plain),
    })).filter((banner) => banner.image).slice(0, MAX_BANNERS),
    benefits: (Array.isArray(input.benefits) ? input.benefits : []).map(object).map((benefit) => ({
      icon: BENEFIT_ICONS.includes(benefit.icon) ? benefit.icon : 'star',
      title: text(benefit.title, 40),
      text: text(benefit.text, 90),
    })).filter((benefit) => benefit.title).slice(0, MAX_BENEFITS),
    about: { title: text(about.title, 80), text: longText(about.text, 1200), image: ownImage(about.image, slug) },
    contact: {
      phone: text(contact.phone, 30),
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(contact.email || '').trim()) ? text(contact.email, 120) : '',
      facebook: socialUrl('facebook', contact.facebook),
      instagram: socialUrl('instagram', contact.instagram),
      tiktok: socialUrl('tiktok', contact.tiktok),
      youtube: socialUrl('youtube', contact.youtube),
      x: socialUrl('x', contact.x),
    },
    sections: {
      featured: bool(sections.featured, true),
      branches: bool(sections.branches, true),
      hours: bool(sections.hours, true),
      invoice: bool(sections.invoice, true),
    },
    policies: longText(input.policies, 3000),
    seo: { title: text(object(input.seo).title, 70), description: text(object(input.seo).description, 160) },
    whatsapp: {
      mode: whatsapp.mode === 'branch' ? 'branch' : 'general',
      number: phone(whatsapp.number, 'la tienda'),
      bubble: bool(whatsapp.bubble, true),
      greeting: text(whatsapp.greeting, 200),
      message: text(whatsapp.message, 160),
      autoOpen: bool(whatsapp.autoOpen, true),
    },
    branches,
    preorder: {
      leadMinutes: whole(object(input.preorder).leadMinutes, 30, 0, 1440),
      daysAhead: whole(object(input.preorder).daysAhead, 14, 0, 60),
    },
    delivery: {
      enabled: bool(delivery.enabled, true),
      pickup: bool(delivery.pickup, true),
      minOrder: amount(delivery.minOrder),
      freeFrom: amount(delivery.freeFrom),
      flatFee: amount(delivery.flatFee),
      note: text(delivery.note, 160),
    },
    payments: {
      cash: bool(payments.cash, true),
      transfer: bool(payments.transfer),
      card: bool(payments.card),
      custom: bool(payments.custom),
      mercadopago: bool(payments.mercadopago),
      stripe: bool(payments.stripe),
      paypal: bool(payments.paypal),
    },
    featured: idList(input.featured, 24),
    hidden: idList(input.hidden, 2000),
    tracking: normalizeTracking(input.tracking, { strict }),
  };
}

const identityOptions = (tenant) => ({ slug: tenant?.slug || '', country: tenant?.phone_country || 'MX' });

async function loadStoreConfig(t, tenant) {
  return normalizeStoreConfig(await getSetting(t, CONFIG_KEY, '{}'), identityOptions(tenant));
}

async function saveStoreConfig(t, config) {
  await setSetting(t, CONFIG_KEY, JSON.stringify(config));
}

function storeImages(config) {
  return [...(config?.banners || []).map((banner) => banner.image), config?.about?.image].filter(Boolean);
}

async function loadStoreSecrets(t) {
  return parseJson(decrypt(await getSetting(t, SECRETS_KEY, '')) || '{}');
}

async function saveStoreSecrets(t, secrets) {
  await setSetting(t, SECRETS_KEY, Object.keys(secrets).length ? encrypt(JSON.stringify(secrets)) : '');
}

const STORE_SETTINGS = Object.freeze({
  business_name: '',
  business_type: 'restaurant',
  currency: 'MXN',
  whatsapp: '',
  address: '',
  hours: '',
  business_hours_enabled: '0',
  business_hours_json: '[]',
  chatbot_preorders_enabled: '0',
  business_closed_days_json: '[]',
  delivery_zones_geojson: '[]',
  delivery_mode: 'zones',
  delivery_distance_json: '',
  delivery_fee_rules: '',
  custom_payment_methods_json: '[]',
  chatbot_bank_accounts_json: '[]',
});

/** Reúne lo que la tienda necesita saber del negocio, siempre leído del sistema (no se duplica). */
async function loadStoreContext(t, tenant, config, overrides = null) {
  const [settings, secrets, branches] = await Promise.all([
    getSettings(t, STORE_SETTINGS),
    loadStoreSecrets(t),
    t.all('SELECT id,name,address,reference FROM {s}.branches WHERE active=1 ORDER BY name'),
  ]);
  // La vista previa del panel enseña el horario que aún no se guarda.
  if (overrides) Object.assign(settings, overrides);
  const zones = parseDeliveryZones(settings.delivery_zones_geojson).filter((zone) => zone.active && zone.points.length >= 3);
  return {
    config,
    secrets,
    settings,
    businessName: settings.business_name || tenant.business_name || tenant.slug,
    currency: String(settings.currency || 'MXN').toUpperCase(),
    timezone: t.timezone || tenant.timezone || 'America/Mexico_City',
    zones,
    distancePlan: withActiveBranches(parseDistancePlan(settings.delivery_mode, settings.delivery_distance_json), branches),
    feeRules: parseDeliveryFeeRules(settings.delivery_fee_rules),
    bankAccounts: parseBankAccounts(settings.chatbot_bank_accounts_json),
    customMethods: parseCustomPaymentMethods(settings.custom_payment_methods_json).filter((method) => method.active),
    whatsapp: generalWhatsapp(config, settings, tenant),
    branches: branches.map((branch) => {
      const own = config.branches[String(branch.id)] || { whatsapp: '', pickup: true };
      return {
        id: Number(branch.id), name: branch.name || '', address: branch.address || '', reference: branch.reference || '',
        whatsapp: own.whatsapp, pickup: own.pickup,
      };
    }),
  };
}

/** ¿El costo del envío depende de dónde está el cliente? Si no, la tienda cobra su costo fijo. */
function deliveryByLocation(context) {
  return Boolean(context.distancePlan) || context.zones.length > 0 || context.feeRules.length > 0;
}

// WhatsApp de la tienda: el que se capturó aquí; si no, el de Mi negocio; si no, el del registro.
function generalWhatsapp(config, settings, tenant) {
  return config.whatsapp.number
    || normalizeWhatsappNumber(settings.whatsapp)
    || normalizeWhatsappNumber(decrypt(tenant.phone_enc || '') || '');
}

/** A qué WhatsApp llega un pedido: al de su sucursal si el negocio lo configuró así y existe; si no, al general. */
function whatsappForBranch(context, branchId) {
  if (context.config.whatsapp.mode !== 'branch') return context.whatsapp;
  return context.branches.find((branch) => branch.id === Number(branchId))?.whatsapp || context.whatsapp;
}

/** Formas de pago que el cliente puede elegir de verdad (activas y completas). */
function availablePayments(context) {
  const { config, secrets, currency, bankAccounts, customMethods } = context;
  const list = [];
  for (const provider of Object.values(PROVIDERS)) {
    if (config.payments[provider.id] && secretsConfigured(provider.id, secrets[provider.id]) && providerSupportsCurrency(provider.id, currency)) {
      list.push({ id: provider.id, label: provider.storeLabel || provider.label, online: true, hint: provider.hint });
    }
  }
  if (config.payments.cash) list.push({ id: 'cash', label: 'Efectivo', online: false, hint: 'Pagas al recibir tu pedido' });
  if (config.payments.card) list.push({ id: 'card', label: 'Tarjeta al recibir', online: false, hint: 'Pagas con terminal al recibir tu pedido' });
  if (config.payments.transfer) {
    list.push({ id: 'transfer', label: 'Transferencia', online: false, hint: bankAccounts.length ? 'Copia la cuenta y haz tu transferencia' : 'El negocio te comparte la cuenta', accounts: bankAccounts });
  }
  if (config.payments.custom) {
    for (const method of customMethods) list.push({ id: method.id, label: method.label, online: false, hint: '', accounts: method.accountDetailsEnabled ? method.accounts : [] });
  }
  return list;
}

const dayStart = (dateKey) => new Date(`${dateKey}T12:00:00Z`);
const nextDay = (dateKey) => new Date(dayStart(dateKey).getTime() + 86400000).toISOString().slice(0, 10);

/** Cierres de los próximos días, para avisarlos en la tienda antes de que el cliente lo intente. */
function upcomingClosures(closedDays, todayKey, branches, days = 61) {
  const list = [];
  for (let date = todayKey, offset = 0; offset <= days; offset += 1, date = nextDay(date)) {
    for (const branchId of [0, ...branches.map((branch) => Number(branch.id))]) {
      const entry = closedEntry(closedDays, date, branchId);
      if (!entry || (branchId && !entry.branchId)) continue;
      list.push({
        date,
        label: formatBusinessDate(dayStart(date), 'UTC').replace(/ de \d{4}$/, ''),
        reason: entry.label,
        branchId,
        branchName: branches.find((branch) => Number(branch.id) === branchId)?.name || '',
      });
    }
  }
  return list;
}

function storeStatus(context, now = new Date()) {
  const { settings, timezone, config, branches = [] } = context;
  const hoursEnabled = settings.business_hours_enabled === '1';
  const preorders = hoursEnabled && settings.chatbot_preorders_enabled === '1';
  const schedule = normalizeBusinessHours(settings.business_hours_json);
  const closedDays = normalizeClosedDays(settings.business_closed_days_json);
  const todayKey = businessDateKey(now, timezone);
  const closedToday = closedEntry(closedDays, todayKey);
  const closures = upcomingClosures(closedDays, todayKey, branches);
  const common = { hoursEnabled, preorders, closedToday: Boolean(closedToday), closedReason: closedToday?.label || '', closures, todayKey, hoursText: settings.hours || '' };
  if (!hoursEnabled) {
    let reopen = '';
    if (closedToday) {
      let date = todayKey;
      for (let offset = 0; offset < 90 && closedEntry(closedDays, date); offset += 1) date = nextDay(date);
      reopen = formatBusinessDate(dayStart(date), 'UTC').replace(/ de \d{4}$/, '');
    }
    return { ...common, open: !closedToday, nextOpening: reopen, schedule: [], slots: [] };
  }
  const status = businessStatusAt(schedule, now, timezone, closedDays);
  return {
    ...common,
    open: status.open,
    nextOpening: !status.open && status.nextOpening ? formatBusinessDateTime(status.nextOpening, timezone) : '',
    schedule: schedule.map((entry) => ({ day: DAY_NAMES[entry.day], enabled: entry.enabled, open: entry.open, close: entry.close })),
    today: status.local.weekday,
    slots: preorders ? scheduleSlots(schedule, now, timezone, { closedDays, leadMinutes: config?.preorder?.leadMinutes, daysAhead: config?.preorder?.daysAhead }) : [],
  };
}

function publicImage(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const pathValue = raw.startsWith('/') ? raw : `/${raw}`;
  return /^\/(uploads|assets|static)\/[^\\]*$/.test(pathValue) && !pathValue.includes('..') ? pathValue : '';
}

async function buildStoreCatalog(t, config, { grocery = false } = {}) {
  const [catalog, promotions, extras] = await Promise.all([
    buildCatalog(t),
    getActivePromotions(t, 'chatbot'),
    grocery ? t.all('SELECT id,grocery_brand,grocery_presentation,grocery_unit FROM {s}.products WHERE active=1') : [],
  ]);
  const hidden = new Set(config.hidden);
  const chosen = config.categories || {};
  const hiddenCategories = new Set(Object.keys(chosen).filter((id) => chosen[id].hidden).map(Number));
  const rank = new Map((config.categoryOrder || []).map((id, index) => [id, index]));
  const extraById = new Map(extras.map((row) => [Number(row.id), row]));
  const products = decorateCatalogProducts(catalog.products.filter((product) => !hidden.has(Number(product.id)) && !hiddenCategories.has(Number(product.category_id || 0))), promotions).map((product) => {
    const extra = extraById.get(Number(product.id)) || {};
    const variants = product.variants || [];
    return {
      id: Number(product.id),
      categoryId: Number(product.category_id || 0),
      name: product.name,
      description: product.description || '',
      detail: [extra.grocery_brand, extra.grocery_presentation].filter(Boolean).join(', '),
      unit: extra.grocery_unit === 'kg' ? 'kg' : extra.grocery_unit === 'liter' ? 'litro' : '',
      image: publicImage(product.image),
      price: product.price,
      promoPrice: product.promotionalPrice < product.price ? product.promotionalPrice : null,
      promo: product.activePromotion?.label || '',
      variants: variants.length > 1 ? variants.map((variant) => ({ id: Number(variant.id), name: variant.name, price: variant.price })) : [],
      groups: (product.modifierGroups || []).filter((group) => group.options.length).map((group) => ({
        id: Number(group.id), name: group.name, min: Number(group.min_selections || 0), max: Number(group.max_selections || 0),
        options: group.options.map((option) => ({ id: Number(option.id), name: option.name, price: option.extra_price })),
      })),
    };
  });
  const used = new Set(products.map((product) => product.categoryId));
  return {
    products,
    categories: [
      ...catalog.categories.filter((category) => used.has(Number(category.id)))
        .map((category, index) => ({ id: Number(category.id), name: category.name, position: rank.get(Number(category.id)) ?? rank.size + index }))
        .sort((a, b) => a.position - b.position)
        .map(({ id, name }) => ({
          id, name,
          emoji: chosen[id]?.emoji || suggestEmoji(name),
          image: products.find((product) => product.categoryId === id && product.image)?.image || '',
        })),
      ...(products.some((product) => !catalog.categories.some((category) => Number(category.id) === product.categoryId)) ? [{ id: 0, name: 'Más productos', emoji: '🛍️', image: '' }] : []),
    ],
  };
}

// Qué se vende junto, según los pedidos reales de los últimos 90 días (se recalcula cada media hora).
const patternsCache = createTtlCache({ ttlMs: 30 * 60 * 1000, maxEntries: 200 });
function salesPatterns(t) {
  return patternsCache.load(t.schema, async () => {
    const rows = await t.all(`SELECT items FROM {s}.orders WHERE status<>'cancelado' AND created_at>=now()-interval '90 days' ORDER BY id DESC LIMIT 600`);
    const counts = new Map();
    const together = new Map();
    for (const row of rows) {
      let items;
      try { items = JSON.parse(row.items || '[]'); } catch { continue; }
      if (!Array.isArray(items)) continue;
      const ids = [...new Set(items.map((item) => Number(item.productId || item.id)).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 20);
      for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
      for (const a of ids) {
        for (const b of ids) {
          if (a === b) continue;
          if (!together.has(a)) together.set(a, new Map());
          together.get(a).set(b, (together.get(a).get(b) || 0) + 1);
        }
      }
    }
    const byCount = (entries) => [...entries].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const pairs = {};
    const top = [];
    for (const [id, others] of together) {
      const usual = byCount(others).filter(([, count]) => count >= 2).slice(0, 6);
      if (usual.length) pairs[id] = usual.map(([other]) => other);
      for (const [other, count] of usual) if (id < other) top.push([id, other, count]);
    }
    return { popular: byCount(counts).slice(0, 16).map(([id]) => id), pairs, top: top.sort((x, y) => y[2] - x[2]).slice(0, 8) };
  });
}

/** Lo que la tienda necesita para sugerir; las cantidades vendidas nunca salen al público. */
async function storeUpsell(t, config, products) {
  const { upsell } = config;
  if (!upsell.enabled) return null;
  const visible = new Set(products.map((product) => product.id));
  const keep = (ids) => ids.filter((id) => visible.has(id));
  const automatic = upsell.mode !== 'manual';
  const patterns = automatic ? await salesPatterns(t) : { popular: [], pairs: {} };
  return {
    title: upsell.title, auto: automatic, inProduct: upsell.inProduct, goal: upsell.goal, limit: upsell.limit,
    manual: upsell.mode === 'auto' ? [] : keep(upsell.products),
    popular: keep(patterns.popular),
    pairs: Object.fromEntries(Object.entries(patterns.pairs).filter(([id]) => visible.has(Number(id))).map(([id, ids]) => [id, keep(ids)])),
  };
}

/** Textos del aviso «cómo pedir» cuando el negocio no escribe los suyos. */
function welcomeDefaults(context) {
  const { config, branches } = context;
  const whatsapp = Boolean(context.whatsapp) || (config.whatsapp.mode === 'branch' && branches.some((branch) => branch.whatsapp));
  return {
    title: 'Pide en 3 pasos',
    step1: 'Elige lo que quieras y toca «Agregar».',
    step2: config.delivery.enabled ? 'Abre «Mi pedido», pon tu nombre y marca tu ubicación.' : 'Abre «Mi pedido» y pon tu nombre y teléfono.',
    step3: whatsapp ? 'Al terminar, toca «Enviar pedido por WhatsApp» y dale «Enviar».' : 'Confirma tu pedido y el negocio te contactará.',
    button: 'Empezar a pedir',
  };
}

/**
 * Textos del botón flotante: el saludo lo muestra la tienda; el mensaje es el que el cliente lleva
 * ya escrito, porque una liga de WhatsApp no puede mandar nada a nombre del negocio.
 */
function whatsappDefaults(context) {
  return {
    greeting: `¡Hola! 👋 Te damos la bienvenida a la tienda virtual de ${context.businessName}. ¿Cómo te podemos ayudar?`,
    message: `¡Hola! 👋 Estoy en la tienda virtual de ${context.businessName} y necesito ayuda.`,
  };
}

function whatsappTexts(context) {
  const { greeting, message } = context.config.whatsapp;
  const defaults = whatsappDefaults(context);
  return { greeting: greeting || defaults.greeting, message: message || defaults.message };
}

// Cada campo vacío usa el texto de fábrica; apagado no se manda nada.
function welcomeContent(context) {
  const { welcome } = context.config;
  if (!welcome.enabled) return null;
  const defaults = welcomeDefaults(context);
  const pick = (key) => welcome[key] || defaults[key];
  return { title: pick('title'), steps: ['step1', 'step2', 'step3'].map(pick), button: pick('button') };
}

/**
 * Horario, pedidos programados y días cerrados son ajustes del negocio (también los usa el chatbot);
 * la tienda los edita en su pestaña «Horario».
 */
function availabilityFrom(settings) {
  return {
    hoursEnabled: settings.business_hours_enabled === '1',
    preorders: settings.chatbot_preorders_enabled === '1',
    schedule: normalizeBusinessHours(settings.business_hours_json),
    closedDays: normalizeClosedDays(settings.business_closed_days_json),
  };
}

/** Lo que manda el panel, convertido a los ajustes del negocio. */
function availabilitySettings(input, { strict = false } = {}) {
  if (!input || typeof input !== 'object') return null;
  const schedule = normalizeBusinessHours(input.schedule);
  if (strict && input.hoursEnabled === true) {
    if (!schedule.some((entry) => entry.enabled)) throw Object.assign(new Error('Activa al menos un día de atención'), { statusCode: 400 });
    if (schedule.some((entry) => entry.enabled && entry.open === entry.close)) throw Object.assign(new Error('La hora de apertura y cierre no pueden ser iguales'), { statusCode: 400 });
  }
  return {
    business_hours_enabled: input.hoursEnabled === true ? '1' : '0',
    chatbot_preorders_enabled: input.preorders === true ? '1' : '0',
    business_hours_json: JSON.stringify(schedule),
    business_closed_days_json: JSON.stringify(normalizeClosedDays(input.closedDays)),
  };
}

/** Datos del negocio para el cartel imprimible con el QR de la tienda. */
function posterData(context, tenant) {
  const { config, branches } = context;
  return {
    slug: tenant.slug,
    name: context.businessName,
    logo: publicImage(tenant.logo),
    color: config.color || tenant.primary_color || '#ff6b35',
    grocery: context.settings.business_type === 'grocery',
    whatsapp: context.whatsapp,
    phone: config.contact.phone,
    address: branches.length <= 1 ? context.settings.address || '' : '',
    branches: config.whatsapp.mode === 'branch'
      ? branches.filter((branch) => branch.whatsapp).map(({ name, whatsapp }) => ({ name, whatsapp }))
      : [],
  };
}

/** Todo lo que pinta la página pública. Nunca incluye credenciales ni datos de clientes. */
async function buildStorefront(t, tenant, config, { invoiceUrl = '', overrides = null } = {}) {
  const context = await loadStoreContext(t, tenant, config, overrides);
  const grocery = context.settings.business_type === 'grocery';
  const catalog = await buildStoreCatalog(t, config, { grocery });
  const known = new Set(catalog.categories.map((category) => category.id));
  const canInvoice = Boolean(Number(tenant.invoicing_enabled)) && isMexicoIdentity(tenant);
  return {
    slug: tenant.slug,
    business: {
      name: context.businessName,
      type: context.settings.business_type,
      logo: publicImage(tenant.logo),
      color: config.color || tenant.primary_color || '#ff6b35',
      currency: context.currency,
      country: tenant.phone_country || 'MX',
      address: context.settings.address || '',
    },
    status: storeStatus(context),
    theme: config.theme,
    layout: config.layout,
    menu: config.menu,
    effects: config.effects,
    upsell: await storeUpsell(t, config, catalog.products),
    announcement: config.announcement.enabled ? config.announcement.text : '',
    welcome: welcomeContent(context),
    hero: config.hero,
    banners: config.banners,
    benefits: config.benefits,
    rewards: await publicBenefits(t, await loadBenefits(t), context.currency, 'web'),
    about: config.about,
    contact: config.contact,
    sections: config.sections,
    policies: config.policies,
    seo: config.seo,
    tracking: config.tracking,
    whatsapp: {
      number: context.whatsapp,
      bubble: config.whatsapp.bubble,
      ...whatsappTexts(context),
      autoOpen: config.whatsapp.autoOpen,
      byBranch: config.whatsapp.mode === 'branch',
    },
    branches: context.branches.map((branch) => ({ ...branch, whatsapp: config.whatsapp.mode === 'branch' ? branch.whatsapp : '' })),
    delivery: {
      enabled: config.delivery.enabled,
      pickup: config.delivery.pickup && context.branches.some((branch) => branch.pickup),
      minOrder: config.delivery.minOrder,
      freeFrom: config.delivery.freeFrom,
      flatFee: deliveryByLocation(context) ? 0 : config.delivery.flatFee,
      byLocation: deliveryByLocation(context),
      note: config.delivery.note,
      // Para abrir el mapa cerca del negocio cuando el cliente no comparte su ubicación.
      center: context.distancePlan?.branches[0] ? [context.distancePlan.branches[0].lat, context.distancePlan.branches[0].lng] : context.zones[0]?.points[0] || null,
    },
    payments: availablePayments(context),
    invoiceUrl: canInvoice && config.sections.invoice ? invoiceUrl : '',
    categories: catalog.categories,
    products: catalog.products.map((product) => (known.has(product.categoryId) ? product : { ...product, categoryId: 0 })),
    featured: config.featured.filter((id) => catalog.products.some((product) => product.id === id)),
  };
}

/** Lo que falta para poder vender. `blocking` impide publicar; lo demás son recomendaciones. */
function storeChecklist(context, productCount) {
  const { config } = context;
  const canPickup = config.delivery.pickup && context.branches.some((branch) => branch.pickup);
  return [
    { id: 'products', ok: productCount > 0, blocking: true, label: 'Productos visibles', help: 'Agrega o muestra al menos un producto.' },
    { id: 'receiving', ok: config.delivery.enabled || canPickup, blocking: true, label: 'Forma de entrega', help: 'Activa envío a domicilio o recoger en una sucursal activa.' },
    { id: 'payments', ok: availablePayments(context).length > 0, blocking: true, label: 'Forma de pago', help: 'Activa al menos una forma de pago.' },
    { id: 'whatsapp', ok: Boolean(context.whatsapp), blocking: false, label: 'WhatsApp para recibir pedidos', help: 'Sin WhatsApp los pedidos sólo llegan a Pedidos.' },
    { id: 'banner', ok: config.banners.length > 0, blocking: false, label: 'Banner de portada', help: 'Una foto propia vende más que un fondo de color.' },
  ];
}

module.exports = {
  publicImage,
  deliveryByLocation,
  BENEFIT_ICONS,
  CONFIG_KEY,
  MENU_STYLES,
  PALETTES,
  THEMES,
  availablePayments,
  buildStoreCatalog,
  buildStorefront,
  identityOptions,
  loadStoreConfig,
  loadStoreContext,
  loadStoreSecrets,
  normalizeStoreConfig,
  ownImage,
  saveStoreConfig,
  salesPatterns,
  saveStoreSecrets,
  socialUrl,
  availabilityFrom,
  availabilitySettings,
  storeChecklist,
  storeImages,
  storeStatus,
  storeUpsell,
  suggestEmoji,
  welcomeContent,
  posterData,
  welcomeDefaults,
  whatsappDefaults,
  whatsappForBranch,
  whatsappTexts,
};
