// Quién pidió el timbrado y de dónde salió la venta de cada CFDI.
//
// «Facturado por» se deduce de lo que ya se guardaba en `issued_by`, así que
// también sirve para las facturas emitidas antes de existir este dato.
const PORTAL_ACTORS = ['autofacturación', 'autofacturación pública'];

const ISSUED_VIA = {
  portal: 'Cliente en el portal',
  pos: 'Caja (punto de venta)',
  panel: 'Panel de facturación',
};

// Regla única: la usan el filtro y la etiqueta. Las facturas por ticket y las
// globales automáticas se timbran desde el punto de venta; lo demás, a mano
// desde el panel de facturación.
const ISSUED_VIA_SQL = `CASE
  WHEN issued_by IN (${PORTAL_ACTORS.map((actor) => `'${actor}'`).join(',')}) THEN 'portal'
  WHEN document_type IN ('individual','global') THEN 'pos'
  ELSE 'panel' END`;

const CHATBOT_SOURCES = new Set(['chatbot', 'whatsapp', 'whatsapp_bot']);

function parseBreakdown(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

function saleOriginLabel(row = {}) {
  const source = String(row.sale_source || '').toLowerCase();
  const channel = String(row.sale_channel || '').toLowerCase();
  if (source === 'vendedor') return 'Vendedor externo';
  if (source === 'web') return 'Tienda web';
  if (CHATBOT_SOURCES.has(source) || CHATBOT_SOURCES.has(channel)) return 'Chatbot';
  const breakdown = parseBreakdown(row.sale_payment_breakdown);
  if (row.sale_payment_method === 'platform' || Number(breakdown.platform || 0) > 0) {
    return String(breakdown.platformLabel || '').trim().slice(0, 40) || 'Plataforma';
  }
  if (source === 'kiosk' || row.sale_self_service) return 'Autoservicio';
  if (String(row.sale_table || '').trim()) return 'Mesa';
  return 'Mostrador';
}

function normalizeBranchFilter(value) {
  const text = String(value || '').trim();
  if (text === 'none') return 'none';
  const id = Number(text);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function normalizeViaFilter(value) {
  return Object.prototype.hasOwnProperty.call(ISSUED_VIA, String(value || '')) ? String(value) : null;
}

module.exports = { PORTAL_ACTORS, ISSUED_VIA, ISSUED_VIA_SQL, saleOriginLabel, normalizeBranchFilter, normalizeViaFilter };
