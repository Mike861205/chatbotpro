/**
 * Exportación de cortes de caja para Bancos (FinControl Pro).
 *
 * ChatbotPro no cambia su forma de operar: sólo entrega, en modo lectura, los
 * cortes cerrados con las mismas cifras que el cajero ve al cerrar caja
 * (getSessionTotals). Bancos decide a qué cuenta y categoría va cada flujo.
 *
 * La clave de integración se guarda sólo como hash SHA-256 en los ajustes del
 * negocio; la clave en claro se muestra una única vez al generarla.
 */
const crypto = require('node:crypto');

const KEY_PREFIX = 'cbpb_';
const SETTINGS = {
  hash: 'bancos_api_key_hash',
  hint: 'bancos_api_key_hint',
  createdAt: 'bancos_api_key_created_at',
  lastUsedAt: 'bancos_api_last_used_at',
};
const PLATFORM_IDS = ['uber', 'didi', 'rappi', 'other'];
const NO_CATEGORY = 'Sin categoría';

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;

function generateKey() {
  return `${KEY_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
}

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key || ''), 'utf8').digest('hex');
}

function keyMatches(presented, storedHash) {
  const key = String(presented || '');
  if (!key.startsWith(KEY_PREFIX) || !/^[a-f0-9]{64}$/.test(String(storedHash || ''))) return false;
  const a = Buffer.from(hashKey(key), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function bearerToken(header) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(header || '').trim());
  return match ? match[1] : '';
}

function parseIds(raw, max = 30) {
  const ids = String(raw || '').split(',').map((part) => Number(part.trim()))
    .filter((id) => Number.isInteger(id) && id > 0);
  return [...new Set(ids)].slice(0, max);
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

// JSON con llaves ordenadas: el mismo corte siempre produce el mismo hash.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Convierte un corte cerrado a lo que Bancos necesita para registrar movimientos.
 * session: fila de pos_sessions con fechas locales ya calculadas.
 * totals: resultado de getSessionTotals.
 * expenseRows: gastos del corte agrupados por categoría.
 */
function buildCutExport(session, totals, expenseRows = [], expenseLineRows = []) {
  const platform = {};
  for (const id of PLATFORM_IDS) platform[id] = money(totals?.platformBreakdown?.[id]?.total);
  const custom = (totals?.customPayments || [])
    .filter((row) => money(row.total) !== 0)
    .map((row) => ({ id: String(row.id), label: String(row.label || 'Medio personalizado'), total: money(row.total), tickets: Number(row.tickets || 0) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const income = {
    cash: money(totals?.collected?.cash),
    card: money(totals?.collected?.card),
    transfer: money(totals?.collected?.transfer),
    platform,
    custom,
  };
  const expenses = expenseRows
    .map((row) => ({
      category: String(row.category || '').trim() || NO_CATEGORY,
      categoryId: Number(row.category_id) > 0 ? Number(row.category_id) : null,
      count: Number(row.count || 0),
      amount: money(row.amount),
    }))
    .filter((row) => row.amount !== 0)
    .sort((a, b) => a.category.localeCompare(b.category, 'es'));
  // Cada gasto tal como lo capturó la sucursal (concepto, monto, quién y cuándo).
  const expenseLines = expenseLineRows
    .map((row) => ({
      id: Number(row.id),
      category: String(row.category || '').trim() || NO_CATEGORY,
      categoryId: Number(row.category_id) > 0 ? Number(row.category_id) : null,
      amount: money(row.amount),
      note: String(row.note || '').trim().slice(0, 240),
      createdBy: String(row.created_by || ''),
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    }))
    .filter((row) => row.amount !== 0)
    .sort((a, b) => a.id - b.id);
  const movements = {
    cashIn: money(totals?.movements?.income),
    withdrawal: money(totals?.movements?.withdrawal),
    expense: money(totals?.movements?.expense),
  };
  const classified = income.cash + income.card + income.transfer
    + PLATFORM_IDS.reduce((sum, id) => sum + platform[id], 0)
    + custom.reduce((sum, row) => sum + row.total, 0);
  const cut = {
    id: Number(session.id),
    branchId: Number(session.branch_id) > 0 ? Number(session.branch_id) : null,
    branchName: String(session.branch_name || '').trim(),
    openedAt: session.opened_at ? new Date(session.opened_at).toISOString() : null,
    closedAt: session.closed_at ? new Date(session.closed_at).toISOString() : null,
    openedDate: session.opened_date || null,
    closedDate: session.closed_date || null,
    openedBy: String(session.opened_by || ''),
    closedBy: String(session.closed_by || ''),
    openingAmount: money(session.opening_amount),
    expectedAmount: money(session.expected_amount),
    closingAmount: money(session.closing_amount),
    differenceAmount: money(session.difference_amount),
    tickets: Number(totals?.tickets || 0),
    totalSales: money(totals?.totalSales),
    // Ventas cuyo medio no se reconoce (no deberían existir); Bancos lo avisa.
    unclassifiedSales: money((Number(totals?.totalSales) || 0) - classified),
    openCredit: money(totals?.openCredit?.total),
    income,
    movements,
    expenses,
    expenseLines,
  };
  cut.hash = crypto.createHash('sha256').update(stableStringify(cut)).digest('hex');
  return cut;
}

/** Un gasto del módulo Gastos (business_expenses): por sucursal y fecha, sin corte de por medio. */
function buildExpenseExport(row) {
  const expense = {
    id: Number(row.id),
    branchId: Number(row.branch_id) > 0 ? Number(row.branch_id) : null,
    branchName: String(row.branch_name || '').trim(),
    expenseDate: String(row.expense_date || ''),
    concept: String(row.concept || '').trim().slice(0, 240),
    notes: String(row.notes || '').trim().slice(0, 240),
    amount: money(row.amount),
    categoryId: Number(row.category_id) > 0 ? Number(row.category_id) : null,
    category: String(row.category_name || '').trim() || NO_CATEGORY,
    createdBy: String(row.created_by || ''),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
  expense.hash = crypto.createHash('sha256').update(stableStringify(expense)).digest('hex');
  return expense;
}

module.exports = {
  buildExpenseExport,
  KEY_PREFIX, SETTINGS, PLATFORM_IDS, NO_CATEGORY,
  generateKey, hashKey, keyMatches, bearerToken, parseIds, isIsoDate, buildCutExport, stableStringify, money,
};
