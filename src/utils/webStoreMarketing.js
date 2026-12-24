// Publicidad de la tienda web: identificadores de píxel, permisos del navegador (CSP) y de qué anuncio llegó cada pedido.
//
// Sólo se aceptan identificadores, nunca código pegado por el negocio: la tienda comparte dominio con el panel
// y un script libre (por ejemplo vía Google Tag Manager) podría actuar contra otras cuentas.

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const FIELDS = Object.freeze({
  metaPixelId: { pattern: /^\d{8,20}$/, error: 'El ID del píxel de Meta son sólo números (normalmente 15 o 16).' },
  ga4Id: { pattern: /^G-[A-Z0-9]{6,14}$/, error: 'El ID de Google Analytics empieza con G-, por ejemplo G-AB12CD34EF.' },
  adsId: { pattern: /^AW-\d{6,14}$/, error: 'El ID de Google Ads empieza con AW-, por ejemplo AW-123456789.' },
  adsLabel: { pattern: /^[A-Za-z0-9_-]{6,40}$/, error: 'La etiqueta de conversión de Google Ads son las letras que van después de la diagonal en AW-…/etiqueta.' },
});

function normalizeTracking(raw, { strict = false } = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const tracking = {};
  for (const [key, field] of Object.entries(FIELDS)) {
    let value = String(input[key] ?? '').trim();
    if (key === 'ga4Id' || key === 'adsId') value = value.toUpperCase();
    if (value && !field.pattern.test(value)) {
      if (strict) throw badRequest(field.error);
      value = '';
    }
    tracking[key] = value;
  }
  tracking.askConsent = !(input.askConsent === false || input.askConsent === 0 || input.askConsent === '0');
  tracking.privacy = String(input.privacy ?? '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  return tracking;
}

const usesMeta = (tracking) => Boolean(tracking?.metaPixelId);
const usesGoogle = (tracking) => Boolean(tracking?.ga4Id || tracking?.adsId);

/** Agrega a la política de seguridad de la página los dominios de Meta y/o Google que el negocio activó. */
function trackingCsp(header, tracking) {
  const extra = {};
  const allow = (directive, ...sources) => { extra[directive] = [...(extra[directive] || []), ...sources]; };
  if (usesMeta(tracking)) {
    allow('script-src', 'https://connect.facebook.net');
    allow('connect-src', 'https://connect.facebook.net', 'https://www.facebook.com');
    allow('img-src', 'https://www.facebook.com');
    allow('form-action', 'https://www.facebook.com');
    allow('frame-src', 'https://www.facebook.com');
  }
  if (usesGoogle(tracking)) {
    const google = ['https://*.googletagmanager.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.g.doubleclick.net', 'https://*.google.com', 'https://www.google.com.mx', 'https://www.googleadservices.com', 'https://pagead2.googlesyndication.com'];
    allow('script-src', 'https://*.googletagmanager.com', 'https://www.googleadservices.com', 'https://www.google.com', 'https://googleads.g.doubleclick.net');
    allow('connect-src', ...google);
    allow('img-src', ...google);
    allow('frame-src', 'https://td.doubleclick.net', 'https://www.googletagmanager.com');
  }
  if (!Object.keys(extra).length) return String(header || '');
  const directives = String(header || '').split(';').map((part) => part.trim().split(/\s+/)).filter((part) => part[0]);
  for (const [name, sources] of Object.entries(extra)) {
    let directive = directives.find((part) => part[0] === name);
    // Sin la directiva mandaba default-src; al declararla hay que conservar 'self'.
    if (!directive) { directive = [name, "'self'"]; directives.push(directive); }
    for (const source of sources) if (!directive.includes(source)) directive.push(source);
  }
  return directives.map((part) => part.join(' ')).join(';');
}

// ───────────── Origen del pedido ─────────────
const SOURCES = Object.freeze({
  facebook: 'Facebook', instagram: 'Instagram', google: 'Google', tiktok: 'TikTok', whatsapp: 'WhatsApp', other: 'Otro', direct: 'Directo (sin anuncio)',
});

const label = (value, max) => String(value ?? '').replace(/[^\p{L}\p{N} _.|+-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Sólo nombres de campaña; nunca identificadores de la persona ni del clic. */
function normalizeAttribution(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const attribution = { source: label(raw.source, 40).toLowerCase(), medium: label(raw.medium, 40).toLowerCase(), campaign: label(raw.campaign, 80) };
  return attribution.source || attribution.medium || attribution.campaign ? attribution : null;
}

function sourceKey(attribution) {
  const source = String(attribution?.source || '').toLowerCase();
  if (!source) return attribution?.medium || attribution?.campaign ? 'other' : 'direct';
  if (/^(fb|facebook|meta)\b|facebook\./.test(source)) return 'facebook';
  if (/^(ig|insta|instagram)\b|instagram\./.test(source)) return 'instagram';
  if (/google|^adwords$|youtube/.test(source)) return 'google';
  if (/tiktok/.test(source)) return 'tiktok';
  if (/whatsapp|^wa$/.test(source)) return 'whatsapp';
  return 'other';
}

module.exports = { SOURCES, normalizeAttribution, normalizeTracking, sourceKey, trackingCsp, usesGoogle, usesMeta };
