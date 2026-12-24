/**
 * Actividad del punto de venta para "Pedidos en vivo" (sólo el dueño): cada venta, cambio de
 * pago, cancelación y reimpresión de todas las sucursales, con monto, medio de pago y sucursal.
 *
 * buildPosActivity es pura (se prueba sin base de datos) y también arma los eventos del historial
 * del día, así el aviso en vivo y el que se carga al abrir la app se ven igual.
 * notifyPosActivity completa sucursal y moneda y lo envía sin frenar a la caja: si el aviso
 * falla, la venta ya quedó guardada.
 */
const { emitOwnerActivity } = require('../notifications');
const { formatCurrencyAmount } = require('./currencyConversion');
const { platformProviderLabel } = require('./paymentMethods');

const POS_ACTIVITY_KINDS = Object.freeze(['pos_sale', 'pos_payment_change', 'pos_cancel', 'pos_reprint']);
const METHOD_LABELS = Object.freeze({
  cash: 'Efectivo', card: 'Tarjeta', transfer: 'Transferencia', platform: 'Plataforma',
  mixed: 'Pago mixto', multiple: 'Pago mixto', credit: 'Crédito',
});
const MIXED_PARTS = Object.freeze([['cash', 'Efectivo'], ['card', 'Tarjeta'], ['transfer', 'Transferencia'], ['platform', 'Plataforma']]);
const DOC_LABELS = Object.freeze({ sale: 'Ticket', comanda: 'Comanda', round: 'Ronda' });

function parseObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseArray(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function moneyLabel(amount, currency = 'MXN') {
  const value = Number(amount) || 0;
  try {
    return formatCurrencyAmount(value, currency || 'MXN');
  } catch {
    return `$${value.toFixed(2)}`;
  }
}

/** "Tarjeta · Débito", "Plataforma · Uber Eats", "Mixto: Efectivo $100.00 + Tarjeta $200.00"… */
function paymentLabel(method, breakdown, currency = 'MXN') {
  const key = String(method || '').trim();
  const bd = parseObject(breakdown);
  if (key === 'card') {
    if (bd.cardType === 'debit') return 'Tarjeta · Débito';
    if (bd.cardType === 'credit') return 'Tarjeta · Crédito';
    return 'Tarjeta';
  }
  if (key === 'platform') {
    const provider = bd.platformLabel || platformProviderLabel(bd.platformProvider);
    return provider ? `Plataforma · ${provider}` : 'Plataforma';
  }
  if (key === 'mixed' || key === 'multiple') {
    const parts = MIXED_PARTS
      .filter(([part]) => Number(bd[part]) > 0)
      .map(([part, label]) => `${label} ${moneyLabel(bd[part], currency)}`);
    return parts.length ? `Mixto: ${parts.join(' + ')}` : 'Pago mixto';
  }
  if (key === 'transfer' && bd.transferSource) return `Transferencia · ${bd.transferSource}`;
  if (key === 'credit') return bd.creditCustomerName ? `Crédito · ${bd.creditCustomerName}` : 'Crédito';
  return METHOD_LABELS[key] || String(bd.customLabel || '').trim() || key || 'Sin medio de pago';
}

function itemsSummary(items, max = 90) {
  const text = parseArray(items)
    .map((item) => `${Number(item?.qty ?? item?.quantity ?? 1)}x ${String(item?.name || 'Producto').trim()}`)
    .join(', ');
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function shortText(value, max = 140) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Arma un aviso de caja. `input.kind` es uno de POS_ACTIVITY_KINDS; devuelve null si no lo es.
 * `key` identifica el evento (venta, o renglón de auditoría) para no mostrarlo dos veces.
 */
function buildPosActivity(input = {}, { currency = 'MXN', now = new Date() } = {}) {
  const kind = POS_ACTIVITY_KINDS.includes(input.kind) ? input.kind : null;
  if (!kind) return null;
  const orderId = Number(input.orderId) > 0 ? Number(input.orderId) : null;
  const total = Number(input.total) || 0;
  const totalLabel = moneyLabel(total, currency);
  const branchName = String(input.branchName || '').trim() || 'Sin sucursal';
  const user = String(input.user || '').trim();
  const authorizedBy = String(input.authorizedBy || '').trim();
  const reason = shortText(input.reason);
  const payment = input.paymentMethod ? paymentLabel(input.paymentMethod, input.paymentBreakdown, currency) : '';
  const stamp = input.ts ? new Date(input.ts) : now;
  const auditKey = Number(input.auditId) > 0 ? `audit:${Number(input.auditId)}` : '';
  const byUser = user ? ` · por ${user}` : '';
  const withPin = authorizedBy ? ' · con NIP' : '';
  const base = {
    kind,
    orderId,
    branchId: Number(input.branchId) > 0 ? Number(input.branchId) : null,
    branchName,
    total,
    totalLabel,
    paymentMethod: String(input.paymentMethod || ''),
    user,
    ts: Number.isNaN(stamp.getTime()) ? now.toISOString() : stamp.toISOString(),
  };

  if (kind === 'pos_sale') {
    const channelLabel = String(input.channelLabel || '').trim();
    const items = itemsSummary(input.items);
    return {
      ...base,
      key: `sale:${orderId}`,
      paymentLabel: payment,
      channelLabel,
      items,
      credit: input.paymentMethod === 'credit',
      title: `💵 Venta ${totalLabel} · ${branchName}`,
      body: [payment, orderId ? `Ticket #${orderId}` : '', channelLabel, user ? `Cajero ${user}` : '', items].filter(Boolean).join(' · '),
    };
  }

  if (kind === 'pos_payment_change') {
    const previous = input.previousPaymentMethod
      ? paymentLabel(input.previousPaymentMethod, input.previousBreakdown, currency)
      : 'Sin pago';
    return {
      ...base,
      key: auditKey || `pay:${orderId}:${base.ts}`,
      paymentLabel: payment,
      previousPaymentLabel: previous,
      authorizedBy,
      title: `🔁 Cambio de pago ${totalLabel} · ${branchName}`,
      body: `Venta #${orderId}: ${previous} → ${payment}${byUser}${withPin}`,
    };
  }

  if (kind === 'pos_cancel') {
    return {
      ...base,
      key: auditKey || `cancel:${orderId}`,
      paymentLabel: payment,
      reason,
      authorizedBy,
      title: `⛔ Venta cancelada ${totalLabel} · ${branchName}`,
      body: `Ticket #${orderId}${payment ? ` · ${payment}` : ''} · Motivo: ${reason || 'sin motivo'}${byUser}${withPin}`,
    };
  }

  const docType = DOC_LABELS[input.docType] ? input.docType : 'sale';
  const copy = Number(input.copy) || 1;
  const documentLabel = docType === 'round'
    ? `Ronda ${input.roundNumber || ''}${input.tableNumber ? ` · Mesa ${input.tableNumber}` : ''}`.trim()
    : `${DOC_LABELS[docType]} #${orderId || input.refId || ''}`;
  return {
    ...base,
    key: auditKey || `reprint:${docType}:${input.refId || orderId}:${copy}`,
    docType,
    documentLabel,
    copy,
    reason,
    authorizedBy,
    title: `🖨 Reimpresión · ${branchName}`,
    body: `${documentLabel} ${totalLabel} · copia ${copy}${byUser}${withPin}${reason ? ` · Motivo: ${reason}` : ''}`,
  };
}

/** Etiqueta del canal de una venta de caja: Mostrador, Domicilio, Mesa 4, Autoservicio… */
function saleChannelLabel({ delivery, tableNumber, selfService } = {}) {
  if (selfService) return 'Autoservicio';
  if (tableNumber) return `Mesa ${tableNumber}`;
  if (delivery === 'domicilio') return 'Domicilio';
  if (delivery === 'comer_sucursal') return 'Comer aquí';
  return 'Mostrador';
}

/**
 * Manda el aviso al dueño sin esperar: nunca lanza ni retrasa la respuesta de la caja.
 * Devuelve la promesa (útil en pruebas); quien llama no necesita esperarla.
 */
function notifyPosActivity(req, input = {}) {
  const slug = req?.tenant?.slug;
  const t = req?.tdb;
  if (!slug || !t || typeof t.get !== 'function') return Promise.resolve(null);
  return (async () => {
    const info = await t.get(
      `SELECT (SELECT value FROM {s}.settings WHERE key = 'currency') AS currency,
              (SELECT name FROM {s}.branches WHERE id = $1) AS branch_name`,
      [Number(input.branchId) || 0]
    );
    const activity = buildPosActivity({
      ...input,
      user: input.user ?? (req.user?.username || ''),
      branchName: input.branchName || info?.branch_name || '',
    }, { currency: info?.currency || 'MXN' });
    if (!activity) return null;
    await emitOwnerActivity(slug, activity);
    return activity;
  })().catch((error) => {
    console.error('[pos][activity] aviso no enviado:', error?.message || error);
    return null;
  });
}

module.exports = {
  POS_ACTIVITY_KINDS,
  buildPosActivity,
  itemsSummary,
  moneyLabel,
  notifyPosActivity,
  parseArray,
  parseObject,
  paymentLabel,
  saleChannelLabel,
};
