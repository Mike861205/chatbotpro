// Reporte de pedidos de la tienda web: filtros, totales, páginas y descarga. Sólo se consulta al abrirlo.
const { decrypt } = require('./crypto');
const { SOURCES, sourceKey } = require('./webStoreMarketing');

// Fecha de hoy (AAAA-MM-DD) en la zona horaria del negocio.
const localIsoDateInTz = (timeZone, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

const MAX_ROWS = 5000;
const PAGE_SIZES = Object.freeze([20, 50, 100]);
const STATUSES = Object.freeze({ pendiente: 'Recibido', confirmado: 'Confirmado', preparando: 'En preparación', enviado: 'Enviado / listo', entregado: 'Entregado', cancelado: 'Cancelado' });
const PAYMENTS = Object.freeze({ cash: 'Efectivo', card: 'Tarjeta', transfer: 'Transferencia', online: 'Pagado en línea', other: 'Otro medio' });

const round = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const fold = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const shiftDays = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const parseJson = (raw, fallback) => { try { return JSON.parse(raw) ?? fallback; } catch { return fallback; } };

function parseFilters(query = {}, timezone) {
  const today = localIsoDateInTz(timezone);
  const range = ['today', 'yesterday', '7d', '30d', 'month', 'all', 'custom'].includes(query.range) ? query.range : '30d';
  let from = { today, yesterday: shiftDays(today, -1), '7d': shiftDays(today, -6), '30d': shiftDays(today, -29), month: `${today.slice(0, 7)}-01`, all: '2000-01-01' }[range];
  let to = range === 'yesterday' ? from : today;
  if (range === 'custom') {
    from = isDate(query.from) ? query.from : shiftDays(today, -29);
    to = isDate(query.to) ? query.to : today;
    if (from > to) [from, to] = [to, from];
  }
  const pick = (value, allowed) => (Object.hasOwn(allowed, value) ? value : '');
  const pageSize = PAGE_SIZES.includes(Number(query.pageSize)) ? Number(query.pageSize) : PAGE_SIZES[0];
  return {
    range, from, to, pageSize,
    page: Math.max(1, Math.min(100000, Math.trunc(Number(query.page)) || 1)),
    status: pick(query.status, STATUSES),
    payment: pick(query.payment, PAYMENTS),
    source: pick(query.source, SOURCES),
    mode: ['domicilio', 'recoger'].includes(query.mode) ? query.mode : '',
    branch: /^\d{1,9}$/.test(query.branch || '') ? Number(query.branch) : 0,
    campaign: String(query.campaign || '').slice(0, 80),
    q: String(query.q || '').trim().slice(0, 60),
  };
}

function paymentOf(row, payload) {
  const breakdown = parseJson(row.payment_breakdown, {});
  if (breakdown.online) return { kind: 'online', label: `Transferencia · ${breakdown.transferSource || 'en línea'}` };
  const method = String(row.payment_method || '');
  if (method === 'cash' || method === 'card' || method === 'transfer') return { kind: method, label: PAYMENTS[method] };
  if (method === 'mixed') return { kind: 'other', label: 'Mixto' };
  return { kind: 'other', label: breakdown.customLabel || payload.customer?.paymentMethodLabel || method || 'Sin definir' };
}

function toOrder(row) {
  const payload = row.payload_enc ? parseJson(decrypt(row.payload_enc), {}) : {};
  const customer = payload.customer || {};
  const payment = paymentOf(row, payload);
  const attribution = payload.attribution || null;
  return {
    id: Number(row.id),
    createdAt: row.created_at,
    customer: customer.name || '',
    phone: customer.phone || '',
    mode: row.delivery === 'domicilio' ? 'domicilio' : 'recoger',
    branchId: Number(row.service_branch_id || row.pickup_branch_id || 0),
    branch: row.service_branch_name || row.pickup_branch_name || '',
    address: [row.delivery_address, row.delivery_neighborhood].filter(Boolean).join(', '),
    zone: row.delivery === 'domicilio' ? row.delivery_zone_name || '' : '',
    status: row.status,
    statusLabel: STATUSES[row.status] || row.status,
    payment: payment.label,
    paymentKind: payment.kind,
    subtotal: Number(row.subtotal || 0),
    deliveryFee: Number(row.delivery_fee || 0),
    total: Number(row.total || 0),
    source: sourceKey(attribution),
    campaign: attribution?.campaign || '',
    items: parseJson(row.items, []).map((item) => ({ name: item.name, qty: Number(item.qty) })),
  };
}

function matches(order, filters, { ignoreSource = false } = {}) {
  if (filters.status && order.status !== filters.status) return false;
  if (filters.payment && order.paymentKind !== filters.payment) return false;
  if (filters.mode && order.mode !== filters.mode) return false;
  if (filters.branch && order.branchId !== filters.branch) return false;
  if (!ignoreSource && filters.source && order.source !== filters.source) return false;
  if (filters.campaign && order.campaign !== filters.campaign) return false;
  if (filters.q) {
    const q = fold(filters.q);
    const digits = q.replace(/\D/g, '');
    const byNumber = /^#?\d{1,7}$/.test(q) && String(order.id) === q.replace('#', '');
    const byPhone = digits.length >= 4 && order.phone.replace(/\D/g, '').includes(digits);
    if (!byNumber && !byPhone && !fold(order.customer).includes(q)) return false;
  }
  return true;
}

function summarize(orders, sourceScope) {
  const sold = orders.filter((order) => order.status !== 'cancelado');
  const sales = round(sold.reduce((sum, order) => sum + order.total, 0));
  const bySource = Object.entries(SOURCES).map(([key, name]) => {
    const own = sourceScope.filter((order) => order.source === key && order.status !== 'cancelado');
    return { key, name, orders: own.length, sales: round(own.reduce((sum, order) => sum + order.total, 0)) };
  }).filter((entry) => entry.orders);
  return {
    orders: sold.length,
    sales,
    average: sold.length ? round(sales / sold.length) : 0,
    delivery: round(sold.reduce((sum, order) => sum + order.deliveryFee, 0)),
    cancelled: orders.length - sold.length,
    bySource,
  };
}

async function loadStoreOrders(t, filters, timezone) {
  const rows = await t.all(
    `SELECT o.id,o.status,o.total,o.subtotal,o.delivery_fee,o.delivery,o.payment_method,o.payment_breakdown,o.items,
            o.service_branch_id,o.service_branch_name,o.pickup_branch_id,o.pickup_branch_name,o.delivery_zone_name,
            o.delivery_address,o.delivery_neighborhood,o.created_at,w.payload_enc
     FROM {s}.orders o
     LEFT JOIN {s}.web_checkouts w ON w.order_id=o.id AND w.order_token=o.invoice_token
     WHERE o.source_channel='web' AND (o.created_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
     ORDER BY o.id DESC LIMIT ${MAX_ROWS + 1}`,
    [timezone, filters.from, filters.to]
  );
  return { all: rows.slice(0, MAX_ROWS).map(toOrder), truncated: rows.length > MAX_ROWS };
}

async function storeOrdersReport(t, query, timezone) {
  const filters = parseFilters(query, timezone);
  const { all, truncated } = await loadStoreOrders(t, filters, timezone);
  const found = all.filter((order) => matches(order, filters));
  const pages = Math.max(1, Math.ceil(found.length / filters.pageSize));
  const page = Math.min(filters.page, pages);
  return {
    filters: { ...filters, page },
    total: found.length,
    pages,
    rows: found.slice((page - 1) * filters.pageSize, page * filters.pageSize),
    summary: summarize(found, all.filter((order) => matches(order, filters, { ignoreSource: true }))),
    campaigns: [...new Set(all.map((order) => order.campaign).filter(Boolean))].sort(),
    options: { statuses: STATUSES, payments: PAYMENTS, sources: SOURCES },
    truncated,
  };
}

// Excel ejecuta celdas que empiezan con = + - @; se les antepone un apóstrofo.
const csvCell = (value) => {
  const text = String(value ?? '');
  const safe = typeof value !== 'number' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};

async function storeOrdersCsv(t, query, timezone) {
  const filters = parseFilters(query, timezone);
  const { all } = await loadStoreOrders(t, filters, timezone);
  const when = new Intl.DateTimeFormat('es-MX', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' });
  const header = ['Pedido', 'Fecha', 'Cliente', 'Teléfono', 'Entrega', 'Sucursal', 'Dirección', 'Forma de pago', 'Estado', 'Subtotal', 'Envío', 'Total', 'Origen', 'Campaña', 'Productos'];
  const lines = all.filter((order) => matches(order, filters)).map((order) => [
    order.id, when.format(new Date(order.createdAt)), order.customer, order.phone.replace(/^\+/, ''), order.mode === 'domicilio' ? 'Domicilio' : 'Recoger',
    order.branch, order.address, order.payment, order.statusLabel, order.subtotal, order.deliveryFee, order.total, SOURCES[order.source], order.campaign,
    order.items.map((item) => `${item.qty} x ${item.name}`).join('; '),
  ]);
  return { filename: `pedidos-tienda-${filters.from}-a-${filters.to}.csv`, csv: `\ufeff${[header, ...lines].map((line) => line.map(csvCell).join(',')).join('\r\n')}` };
}

module.exports = { PAGE_SIZES, matches, parseFilters, storeOrdersCsv, storeOrdersReport, summarize, toOrder };
