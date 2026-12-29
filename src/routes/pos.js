const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../config');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { getSetting, q, tdb } = require('../db');
const { createRateLimiter } = require('../middleware/security');
const { encrypt, decrypt } = require('../utils/crypto');
const { validRtn, exonerateSarItems, calculateSarTotals } = require('../utils/sar');
const { operationalOrderNote } = require('../utils/orderNotes');
const { ensureCostingSchema, itemsCost, preciseCost } = require('../utils/costing');
const { ensurePurchasingSchema } = require('../utils/purchasing');
const { isPayrollCategoryName, listAdvanceEmployees, resolveAdvanceEmployee, advanceConcept, recordAdvance, releaseAdvance } = require('../utils/payrollAdvances');
const { ensureBranchStockSchema, initializeBranchStock, applyBranchSaleStock, restoreBranchSaleStock } = require('../utils/branchStock');
const { attachStockDeductionsToItems, loadDineInSkipIds } = require('../utils/recipes');
const { loadLiveCosts } = require('../utils/liveCosts');
const { DUPLICATE_WINDOW_SECONDS, cleanRequestId, lockSubmission, duplicateMessage } = require('../utils/submissionGuard');
const { PAST_EXPENSE_DELETE_KEY, PAST_EXPENSE_DELETE_MESSAGE, pastExpenseDeleteAllowed } = require('../utils/expenseDeletePolicy');
const { ensureHandoverSchema, loadHandoverReference, readHandover, saveHandover } = require('../utils/cashHandover');
const { emitNewOrder, emitSelfServiceStatus, sendTenantPush } = require('../notifications');
const {
  ensureAdvanceAuthSchema, gateAdvance, markAuthorizationMovement, loadPolicy: loadAdvancePolicy, loadClockConfig,
  advanceStanding, evaluateAdvance, createAuthorizationRequest, visibleStatus: advanceAuthStatus,
} = require('../utils/advancePolicy');
const { notifyPosActivity, saleChannelLabel } = require('../utils/posActivity');
const {
  PLATFORM_PROVIDERS,
  parseCustomPaymentMethods,
  isCustomPaymentMethod,
  normalizePlatformProvider,
  platformProviderLabel,
} = require('../utils/paymentMethods');
const { loadProductTaxConfig, effectiveProductPrice, productTaxLineSnapshot, applyProductTaxToCatalogProduct } = require('../utils/productTax');
const { applyPromotionsToItems, getActivePromotions, decorateCatalogProducts } = require('../utils/promotions');
const { isProductAvailableToday } = require('../utils/productAvailability');
const { salesRankingRead: readSalesRanking } = require('../utils/salesRanking');
const {
  CUTS_CHAIN_CTE,
  CUTS_SUMMARY_SELECT,
  FOCUS_SQL: CUTS_FOCUS_SQL,
  normalizeFocus: normalizeCutsFocus,
  normalizePeriod: normalizeCutsPeriod,
  openingCheck: cutOpeningCheck,
  cleanSummary: cleanCutsSummary,
} = require('../utils/cutsKardex');

const router = express.Router();
const closeApprovalLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 12, message: 'Demasiados intentos. Espera unos minutos.' });
const movementDeleteLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 12, message: 'Demasiados intentos. Espera unos minutos.' });
const paymentPinLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30, message: 'Demasiados intentos. Espera unos minutos.' });
const closeTokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const validCloseLink = (req) => /^[a-z0-9-]{3,40}$/.test(req.params.slug) && /^[a-f0-9]{64}$/.test(req.params.token);

async function publicCloseRequest(req) {
  if (!validCloseLink(req)) return null;
  const tenant = (await q("SELECT slug, business_name, timezone FROM tenants WHERE slug=$1 AND account_status='active' AND billing_status<>'suspended' LIMIT 1", [req.params.slug])).rows[0];
  if (!tenant) return null;
  const db = tdb(tenant.slug);
  db.timezone = tenant.timezone;
  const approval = await db.get(
    `SELECT a.*, s.status AS session_status, s.branch_name FROM {s}.pos_close_approvals a
     JOIN {s}.pos_sessions s ON s.id=a.session_id WHERE a.token_hash=$1 LIMIT 1`,
    [closeTokenHash(req.params.token)]
  );
  return approval ? { tenant, db, approval } : null;
}

router.get('/close-approval/:slug/:token', closeApprovalLimiter, async (req, res, next) => {
  try {
    const found = await publicCloseRequest(req);
    if (!found) return res.status(404).json({ error: 'Solicitud no encontrada' });
    const { tenant, approval } = found;
    const expired = new Date(approval.expires_at).getTime() <= Date.now();
    const snapshot = JSON.parse(approval.snapshot_json);
    res.json({ businessName: tenant.business_name, currency: await getSetting(found.db, 'currency', 'MXN'), branchName: approval.branch_name || '', requestedBy: approval.requested_by,
      closingAmount: Number(approval.closing_amount), notes: approval.notes, expectedAmount: snapshot.expectedAmount,
      openingAmount: snapshot.openingAmount, totals: snapshot.totals,
      status: approval.session_status === 'open' && !expired ? approval.status : 'expired', expiresAt: approval.expires_at });
  } catch (e) { next(e); }
});

router.post('/close-approval/:slug/:token/approve', closeApprovalLimiter, async (req, res, next) => {
  try {
    const found = await publicCloseRequest(req);
    if (!found) return res.status(404).json({ error: 'Solicitud no encontrada' });
    const { db, approval } = found;
    if (approval.status !== 'pending' || approval.session_status !== 'open' || new Date(approval.expires_at).getTime() <= Date.now()) {
      return res.status(409).json({ error: 'La solicitud ya no está pendiente. Pide al cajero un enlace nuevo.' });
    }
    if (approval.attempts >= 5) return res.status(429).json({ error: 'Se agotaron los intentos. Pide al cajero un enlace nuevo.' });
    const pinHash = await getSetting(db, 'pos_authorization_pin_hash', '');
    if (!pinHash || !(await bcrypt.compare(String(req.body?.pin || ''), pinHash))) {
      await db.run("UPDATE {s}.pos_close_approvals SET attempts=attempts+1 WHERE id=$1 AND status='pending'", [approval.id]);
      return res.status(403).json({ error: 'NIP incorrecto' });
    }
    const session = await db.get('SELECT opening_amount::float AS opening_amount FROM {s}.pos_sessions WHERE id=$1 AND status=$2', [approval.session_id, 'open']);
    const totals = await getSessionTotals(db, approval.session_id);
    if (!session || JSON.stringify({ openingAmount: session.opening_amount, expectedAmount: expectedCashForSession(session, totals), totals }) !== approval.snapshot_json) {
      await db.run("UPDATE {s}.pos_close_approvals SET status='stale' WHERE id=$1", [approval.id]);
      return res.status(409).json({ error: 'El corte cambió. Pide al cajero una solicitud nueva.' });
    }
    const updated = await db.run("UPDATE {s}.pos_close_approvals SET status='approved', approved_at=now() WHERE id=$1 AND status='pending' AND attempts<5", [approval.id]);
    if (!updated.rowCount) return res.status(409).json({ error: 'La solicitud ya cambió' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

router.use(requireAuth);
router.use(requireModules('pos', 'cortes', 'cancelaciones'));
router.use(async (req, res, next) => {
  try {
    await ensureCostingSchema(req.tdb);
    await ensurePurchasingSchema(req.tdb);
    await ensureBranchStockSchema(req.tdb);
    await initializeBranchStock(req.tdb, req.user?.username || 'system');
    next();
  } catch (error) {
    next(error);
  }
});

const PAYMENT_METHODS = new Set(['cash', 'card', 'transfer', 'platform', 'mixed', 'credit']);
const MOVEMENT_KINDS = new Set(['income', 'withdrawal', 'expense']);
const tenantTimeZone = (tenantDb) => tenantDb?.timezone || 'America/Mexico_City';
const SALES_HISTORY_FILTERS = new Set(['today', 'week', 'month', 'custom']);
const CHATBOT_IMPORTABLE_STATUSES = new Set(['pendiente', 'confirmado', 'preparando', 'enviado']);

async function getPosPolicy(t) {
  const keys = ['pos_round_edit_enabled', 'pos_round_edit_require_pin', 'pos_same_day_cancel_enabled', 'pos_cancel_require_pin', 'pos_authorization_pin_hash', 'pos_cashier_cards_json', 'pos_close_require_approval', 'pos_movement_delete_require_pin', 'pos_reprint_enabled', 'pos_reprint_require_pin', 'pos_payment_change_require_pin', PAST_EXPENSE_DELETE_KEY];
  const rows = await t.all('SELECT key, value FROM {s}.settings WHERE key = ANY($1::text[])', [keys]);
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  return {
    roundEditEnabled: values.pos_round_edit_enabled === '1',
    roundEditRequirePin: values.pos_round_edit_require_pin === '1',
    sameDayCancelEnabled: values.pos_same_day_cancel_enabled !== '0',
    cancelRequirePin: values.pos_cancel_require_pin === '1',
    pinHash: values.pos_authorization_pin_hash || '',
    cashierCards: (() => { try { const cards = JSON.parse(values.pos_cashier_cards_json || 'null'); return Array.isArray(cards) ? cards : null; } catch { return null; } })(),
    closeRequireApproval: values.pos_close_require_approval === '1',
    movementDeleteRequirePin: values.pos_movement_delete_require_pin === '1',
    cashierDeletePastExpenses: pastExpenseDeleteAllowed(values[PAST_EXPENSE_DELETE_KEY]),
    reprintEnabled: values.pos_reprint_enabled === '1',
    reprintRequirePin: values.pos_reprint_require_pin === '1',
    paymentChangeRequirePin: values.pos_payment_change_require_pin === '1',
  };
}

async function authorizePosAction(t, pin, required) {
  if (!required) return '';
  const policy = await getPosPolicy(t);
  if (!policy.pinHash) throw Object.assign(new Error('Configura primero el NIP de autorización en Mi negocio'), { statusCode: 409 });
  if (!(await bcrypt.compare(String(pin || ''), policy.pinHash))) {
    throw Object.assign(new Error('NIP de autorización incorrecto'), { statusCode: 403 });
  }
  return 'NIP del negocio';
}

function n(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

/** La caja no toca ventas de vendedores externos: su mercancía y su dinero se llevan aparte. */
function assertRegisterSale(sale) {
  if (sale?.source_channel === 'vendedor') {
    throw Object.assign(new Error('Es una venta de vendedor externo: adminístrala en el módulo Vendedor externo'), { statusCode: 409 });
  }
}

/** Registra un evento en la auditoría de ventas y devuelve su id (o null si no se conoce). */
async function insertSalesAudit(t, req, event) {
  const inserted = await t.run(
    `INSERT INTO {s}.sales_audit_log
     (event_type, order_id, table_account_id, table_round_id, session_id, branch_id, amount, reason,
      actor_username, actor_role, authorized_by, before_data, after_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING id`,
    [event.eventType, event.orderId || null, event.tableAccountId || null, event.tableRoundId || null,
      event.sessionId || null, event.branchId || null, n(event.amount), event.reason || '',
      req.user.username, req.user.role || '', event.authorizedBy || '',
      JSON.stringify(event.before || {}), JSON.stringify(event.after || {})]
  );
  return Number(inserted?.rows?.[0]?.id) || null;
}

function normalizePublicMediaPath(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^(https?:)?\/\//i.test(value) || value.startsWith('data:') || value.startsWith('blob:')) return value;
  return value.startsWith('/') ? value : `/${value.replace(/^\/+/, '')}`;
}

async function resolveExistingPublicMediaPath(raw) {
  const normalized = normalizePublicMediaPath(raw);
  if (!normalized || !normalized.startsWith('/uploads/')) return normalized;
  const relativePath = normalized.slice('/uploads/'.length);
  if (!relativePath || relativePath.includes('..')) return '';
  try {
    await fs.access(path.join(config.UPLOADS_DIR, relativePath.replaceAll('/', path.sep)));
    return normalized;
  } catch {
    return '';
  }
}

function sameMoney(a, b) {
  return Math.abs(n(a) - n(b)) < 0.01;
}

function parseJsonArray(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** JSON con las llaves ordenadas: sirve para comparar dos estructuras sin importar el orden de sus campos. */
function stableJson(value) {
  const sorted = (item) => (Array.isArray(item) ? item.map(sorted)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted(item[key])])) : item);
  return JSON.stringify(sorted(value));
}

function parseJsonObject(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function tableItemsTotal(items) {
  return n(parseJsonArray(items).reduce((sum, item) => sum + n(item?.price) * Math.max(0, Number(item?.qty) || 0), 0));
}

function serializeTableAccount(row) {
  if (!row) return null;
  const items = parseJsonArray(row.items);
  return {
    ...row,
    items,
    subtotal: n(row.subtotal ?? tableItemsTotal(items)),
    total: n(row.total ?? tableItemsTotal(items)),
  };
}

function serializeTableRound(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    roundNumber: Number(row.round_number),
    items: parseJsonArray(row.items),
    subtotal: n(row.subtotal),
    notes: row.notes || '',
    createdBy: row.created_by || '',
    createdAt: row.created_at || '',
  };
}

async function listTableRounds(t, accountIds = []) {
  const ids = [...new Set(accountIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return [];
  const rows = await t.all(
    `SELECT id, account_id, round_number, items, subtotal::float AS subtotal, notes, created_by,
            to_char(created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at
     FROM {s}.table_rounds
     WHERE account_id = ANY($1::int[])
     ORDER BY account_id, round_number`,
    [ids]
  );
  return rows.map(serializeTableRound);
}

async function getTableAccountWithRounds(t, accountId) {
  const row = await t.get(
    `SELECT id, table_id, table_number, table_label, branch_id, waiter_name, customer_name, customer_phone, source_channel, items,
            subtotal::float AS subtotal, total::float AS total, status, opened_session_id,
            closed_session_id, order_id, opened_by, closed_by,
            to_char(opened_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS opened_at,
            to_char(closed_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS closed_at
     FROM {s}.table_accounts WHERE id = $1 LIMIT 1`,
    [accountId]
  );
  if (!row) return null;
  return { ...serializeTableAccount(row), rounds: await listTableRounds(t, [accountId]) };
}

async function getSessionTableSummary(t, sessionId) {
  const session = await t.get('SELECT branch_id FROM {s}.pos_sessions WHERE id = $1 LIMIT 1', [sessionId]);
  const branchId = Number(session?.branch_id || 0);
  const closedRows = await t.all(
    `SELECT id, table_number, table_label, waiter_name, total::float AS total, order_id,
            to_char(opened_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS opened_at,
            to_char(closed_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS closed_at
     FROM {s}.table_accounts ta
     WHERE closed_session_id = $1 AND status = 'closed'
     ORDER BY ta.closed_at, table_number`,
    [sessionId]
  );
  // Sólo cuentan las cuentas abiertas de mesas habilitadas: una mesa deshabilitada ya no se ve ni se
  // opera en el punto de venta, así que su cuenta vieja no debe aparecer como "mesa abierta" en el corte.
  // Si la mesa se vuelve a habilitar, la cuenta reaparece (no se borra ni se pierde nada).
  const openRows = await t.all(
    `SELECT ta.id, ta.table_number, ta.table_label, ta.waiter_name, ta.customer_name, ta.customer_phone, ta.source_channel, ta.items,
            ta.subtotal::float AS subtotal, ta.total::float AS total,
            to_char(ta.opened_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS opened_at
     FROM {s}.table_accounts ta
     JOIN {s}.restaurant_tables rt ON rt.id = ta.table_id AND rt.enabled = 1
     WHERE ta.status = 'open' AND ta.branch_id = $1
     ORDER BY ta.table_number`,
    [branchId]
  );
  return {
    closedCount: closedRows.length,
    closedTotal: n(closedRows.reduce((sum, row) => sum + n(row.total), 0)),
    closed: closedRows.map(serializeTableAccount),
    openCount: openRows.length,
    openTotal: n(openRows.reduce((sum, row) => sum + tableItemsTotal(row.items), 0)),
    open: openRows.map(serializeTableAccount),
  };
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizeIsoDate(value) {
  const date = String(value || '').trim();
  if (!date) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return date;
}

/**
 * Retorna la sesión abierta del usuario:
 * - Cajero: filtra por branch_id (su sucursal asignada).
 * - Admin/owner: filtra por opened_by (solo ve su propia sesión abierta).
 * Esto permite que varias sucursales tengan sesiones abiertas simultáneamente.
 */
async function getOpenSession(t, { forUsername = null, forBranchId = null } = {}) {
  const SEL = `SELECT id, status, opening_amount::float AS opening_amount, closing_amount::float AS closing_amount,
            expected_amount::float AS expected_amount, difference_amount::float AS difference_amount,
            branch_id, branch_name,
            notes, opened_by, closed_by,
            to_char(opened_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS opened_at,
            to_char(closed_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS closed_at
          FROM {s}.pos_sessions ps`;

  const branchId = Number.isInteger(Number(forBranchId)) && Number(forBranchId) > 0 ? Number(forBranchId) : null;
  if (branchId) {
    return t.get(`${SEL} WHERE status = 'open' AND branch_id = $1 ORDER BY ps.opened_at DESC LIMIT 1`, [branchId]);
  }
  if (forUsername) {
    return t.get(`${SEL} WHERE status = 'open' AND opened_by = $1 ORDER BY ps.opened_at DESC LIMIT 1`, [forUsername]);
  }
  return t.get(`${SEL} WHERE status = 'open' ORDER BY ps.opened_at DESC LIMIT 1`);
}

async function getLastClosedSession(t, { forUsername = null, forBranchId = null } = {}) {
  const SEL = `SELECT id, status, opening_amount::float AS opening_amount, closing_amount::float AS closing_amount,
            expected_amount::float AS expected_amount, difference_amount::float AS difference_amount,
            branch_id, branch_name,
            notes, opened_by, closed_by,
            to_char(opened_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS opened_at,
            to_char(closed_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS closed_at
          FROM {s}.pos_sessions ps`;

  const branchId = Number.isInteger(Number(forBranchId)) && Number(forBranchId) > 0 ? Number(forBranchId) : null;
  if (branchId) {
    return t.get(`${SEL} WHERE status = 'closed' AND branch_id = $1 ORDER BY ps.closed_at DESC NULLS LAST LIMIT 1`, [branchId]);
  }
  if (forUsername) {
    return t.get(`${SEL} WHERE status = 'closed' AND opened_by = $1 ORDER BY ps.closed_at DESC NULLS LAST LIMIT 1`, [forUsername]);
  }
  return t.get(`${SEL} WHERE status = 'closed' ORDER BY ps.closed_at DESC NULLS LAST LIMIT 1`);
}

async function getSessionTotals(t, sessionId) {
  const effectiveTotal = '(total - COALESCE(sar_credit_adjustment_total,0))';
  const paidInSession = `channel = 'pos' AND status != 'cancelado' AND COALESCE(payment_status, 'paid') = 'paid'
    AND ((pos_session_id = $1 AND credit_paid_session_id IS NULL) OR credit_paid_session_id = $1)`;
  const sales = await t.get(
    `SELECT COUNT(*)::int AS tickets,
            COUNT(*) FILTER (WHERE payment_method = 'cash' OR (payment_method = 'mixed' AND COALESCE((payment_breakdown::jsonb ->> 'cash')::numeric, 0) > 0))::int AS cash_count,
            COUNT(*) FILTER (WHERE payment_method = 'card' OR (payment_method = 'mixed' AND COALESCE((payment_breakdown::jsonb ->> 'card')::numeric, 0) > 0))::int AS card_count,
            COUNT(*) FILTER (WHERE payment_method = 'transfer' OR (payment_method = 'mixed' AND COALESCE((payment_breakdown::jsonb ->> 'transfer')::numeric, 0) > 0))::int AS transfer_count,
            COUNT(*) FILTER (WHERE payment_method = 'platform' OR (payment_method = 'mixed' AND COALESCE((payment_breakdown::jsonb ->> 'platform')::numeric, 0) > 0))::int AS platform_count,
            COALESCE(SUM(${effectiveTotal}), 0)::float AS total_sales,
            COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN ${effectiveTotal} ELSE 0 END), 0)::float AS sales_cash_only,
            COALESCE(SUM(CASE WHEN payment_method = 'card' THEN ${effectiveTotal} ELSE 0 END), 0)::float AS sales_card_only,
            COALESCE(SUM(CASE WHEN payment_method = 'transfer' THEN ${effectiveTotal} ELSE 0 END), 0)::float AS sales_transfer_only,
            COALESCE(SUM(CASE WHEN payment_method = 'platform' THEN ${effectiveTotal} ELSE 0 END), 0)::float AS sales_platform_only,
            COALESCE(SUM(CASE WHEN payment_method NOT IN ('cash','card','transfer','platform','mixed','multiple') THEN ${effectiveTotal} ELSE 0 END), 0)::float AS sales_other_only,
            COALESCE(SUM(CASE WHEN payment_method = 'mixed' THEN ${effectiveTotal} ELSE 0 END), 0)::float AS sales_mixed,
            COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN ${effectiveTotal} WHEN payment_method = 'mixed' THEN COALESCE((payment_breakdown::jsonb ->> 'cash')::numeric, 0) ELSE 0 END), 0)::float AS collected_cash,
            COALESCE(SUM(CASE WHEN payment_method = 'card' THEN ${effectiveTotal} WHEN payment_method = 'mixed' THEN COALESCE((payment_breakdown::jsonb ->> 'card')::numeric, 0) ELSE 0 END), 0)::float AS collected_card,
            COALESCE(SUM(CASE WHEN payment_method = 'transfer' THEN ${effectiveTotal} WHEN payment_method = 'mixed' THEN COALESCE((payment_breakdown::jsonb ->> 'transfer')::numeric, 0) ELSE 0 END), 0)::float AS collected_transfer,
            COALESCE(SUM(CASE WHEN payment_method = 'platform' THEN ${effectiveTotal} WHEN payment_method = 'mixed' THEN COALESCE((payment_breakdown::jsonb ->> 'platform')::numeric, 0) ELSE 0 END), 0)::float AS collected_platform,
            COUNT(CASE WHEN delivery = 'domicilio' THEN 1 END)::int AS delivery_tickets,
            COALESCE(SUM(CASE WHEN delivery = 'domicilio' THEN ${effectiveTotal} ELSE 0 END), 0)::float AS delivery_total,
            COALESCE(SUM(CASE WHEN delivery = 'domicilio' THEN COALESCE(delivery_fee, 0) ELSE 0 END), 0)::float AS delivery_fees
     FROM {s}.orders WHERE ${paidInSession}`,
    [sessionId]
  );
  const canceled = await t.get(
    `SELECT COUNT(*)::int AS canceled_tickets, COALESCE(SUM(total), 0)::float AS canceled_total
     FROM {s}.orders WHERE channel = 'pos' AND pos_session_id = $1 AND status = 'cancelado'`,
    [sessionId]
  );
  const taxRows = await t.all(`SELECT items FROM {s}.orders WHERE ${paidInSession}`, [sessionId]);
  const productTax = taxRows.reduce((summary, row) => {
    for (const line of parseJsonArray(row.items)) {
      if (line?.taxEnabled !== true || !Number.isFinite(Number(line.taxRate))) continue;
      const qty = Math.max(0, Number(line.qty || 1));
      const gross = n(Number(line.price || 0) * qty);
      const base = n((Number.isFinite(Number(line.taxBasePrice))
        ? Number(line.taxBasePrice)
        : Number(line.price || 0) / (1 + Number(line.taxRate || 0))) * qty);
      summary.base = n(summary.base + base);
      summary.tax = n(summary.tax + gross - base);
      summary.gross = n(summary.gross + gross);
      summary.lines += 1;
      summary.rates.add(Number(line.taxRate));
    }
    return summary;
  }, { base: 0, tax: 0, gross: 0, lines: 0, rates: new Set() });
  const moves = await t.get(
    `SELECT COUNT(*)::int AS movement_count,
            COUNT(*) FILTER (WHERE kind = 'income')::int AS income_count,
            COUNT(*) FILTER (WHERE kind = 'withdrawal')::int AS withdrawal_count,
            COUNT(*) FILTER (WHERE kind = 'expense')::int AS expense_count,
            COALESCE(SUM(CASE WHEN kind = 'income' THEN amount ELSE 0 END), 0)::float AS incomes,
            COALESCE(SUM(CASE WHEN kind = 'withdrawal' THEN amount ELSE 0 END), 0)::float AS withdrawals,
            COALESCE(SUM(CASE WHEN kind = 'expense' THEN amount ELSE 0 END), 0)::float AS expenses
     FROM {s}.pos_cash_movements WHERE session_id = $1`,
    [sessionId]
  );
  const configuredCustomMethods = parseCustomPaymentMethods(await getSetting(t, 'custom_payment_methods_json', '[]'));
  const customRows = await t.all(
    `SELECT payment_method AS id, COUNT(*)::int AS tickets, COALESCE(SUM(total-COALESCE(sar_credit_adjustment_total,0)), 0)::float AS total,
            MAX(CASE WHEN payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
              THEN NULLIF(payment_breakdown::jsonb ->> 'customLabel', '') ELSE NULL END) AS stored_label
     FROM {s}.orders WHERE ${paidInSession}
       AND payment_method LIKE 'custom\\_%' ESCAPE '\\'
     GROUP BY payment_method ORDER BY payment_method`,
    [sessionId]
  );
  const customRowsById = new Map(customRows.map((row) => [row.id, row]));
  const customIds = [...new Set([
    ...configuredCustomMethods.filter((method) => method.active).map((method) => method.id),
    ...customRows.map((row) => row.id),
  ])];
  const customPayments = customIds.map((id) => {
    const configured = configuredCustomMethods.find((method) => method.id === id);
    const row = customRowsById.get(id);
    return {
      id,
      label: configured?.label || row?.stored_label || 'Medio personalizado',
      total: n(row?.total),
      tickets: Number(row?.tickets || 0),
      active: configured?.active !== false,
    };
  });
  const openCreditRows = await t.all(
    `SELECT o.id, (o.total-COALESCE(o.sar_credit_adjustment_total,0))::float AS total, o.payment_breakdown,
            to_char(o.created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at
     FROM {s}.orders o JOIN {s}.pos_sessions ps ON ps.id = $1
     WHERE o.channel = 'pos' AND o.pos_session_id = $1 AND o.status != 'cancelado'
       AND (o.payment_method = 'credit' OR o.credit_paid_session_id IS NOT NULL)
       AND ((ps.status = 'open' AND COALESCE(o.payment_status, 'paid') = 'pending')
         OR (ps.status = 'closed' AND (o.credit_paid_at IS NULL OR o.credit_paid_at > ps.closed_at)
           AND (o.sar_credit_adjusted_at IS NULL OR o.sar_credit_adjusted_at > ps.closed_at)))
     ORDER BY o.id`,
    [sessionId]
  );
  const openCreditLines = openCreditRows.map((row) => {
    const breakdown = parseJsonObject(row.payment_breakdown);
    return {
      id: Number(row.id),
      customerName: breakdown.creditCustomerName || 'Cliente',
      customerPhone: breakdown.creditCustomerPhone || '',
      amount: n(row.total),
      createdAt: row.created_at,
    };
  });
  const platformRows = await t.all(
    `SELECT payment_method, payment_breakdown, ${effectiveTotal}::float AS effective_total
     FROM {s}.orders
     WHERE ${paidInSession}
       AND (payment_method = 'platform'
         OR (payment_method = 'mixed' AND payment_breakdown ~ '^\\s*\\{.*\\}\\s*$' AND COALESCE((payment_breakdown::jsonb ->> 'platform')::numeric, 0) > 0))`,
    [sessionId]
  );
  const platformBreakdown = {
    uber: { id: 'uber', label: 'Uber Eats', total: 0, tickets: 0 },
    didi: { id: 'didi', label: 'Didi Food', total: 0, tickets: 0 },
    rappi: { id: 'rappi', label: 'Rappi', total: 0, tickets: 0 },
    other: { id: 'other', label: 'Plataforma general', total: 0, tickets: 0 },
  };
  for (const row of platformRows) {
    const bd = parseJsonObject(row.payment_breakdown);
    const amount = row.payment_method === 'platform' ? n(row.effective_total) : n(bd.platform);
    if (amount <= 0) continue;
    const key = normalizePlatformProvider(bd.platformProvider || bd.platform_provider) || 'other';
    platformBreakdown[key].total = n(platformBreakdown[key].total + amount);
    platformBreakdown[key].tickets += 1;
  }
  const tables = await getSessionTableSummary(t, sessionId);
  return {
    tickets: Number(sales?.tickets || 0),
    totalSales: n(sales?.total_sales),
    salesByMethod: {
      cash: n(sales?.sales_cash_only),
      card: n(sales?.sales_card_only),
      transfer: n(sales?.sales_transfer_only),
      platform: n(sales?.sales_platform_only),
      mixed: n(sales?.sales_mixed),
      other: n(sales?.sales_other_only),
    },
    customPayments,
    platformBreakdown,
    openCredit: {
      tickets: openCreditLines.length,
      total: n(openCreditLines.reduce((sum, line) => sum + line.amount, 0)),
      lines: openCreditLines,
    },
    collected: {
      cash: n(sales?.collected_cash),
      card: n(sales?.collected_card),
      transfer: n(sales?.collected_transfer),
      platform: n(sales?.collected_platform),
    },
    paymentCounts: {
      cash: Number(sales?.cash_count || 0), card: Number(sales?.card_count || 0),
      transfer: Number(sales?.transfer_count || 0), platform: Number(sales?.platform_count || 0),
    },
    movements: {
      income: n(moves?.incomes),
      withdrawal: n(moves?.withdrawals),
      expense: n(moves?.expenses),
      count: Number(moves?.movement_count || 0),
      incomeCount: Number(moves?.income_count || 0),
      withdrawalCount: Number(moves?.withdrawal_count || 0),
      expenseCount: Number(moves?.expense_count || 0),
    },
    cancellations: {
      tickets: Number(canceled?.canceled_tickets || 0),
      total: n(canceled?.canceled_total),
    },
    productTax: {
      base: productTax.base,
      tax: productTax.tax,
      gross: productTax.gross,
      lines: productTax.lines,
      rates: [...productTax.rates].sort((a, b) => a - b),
    },
    delivery: {
      tickets: Number(sales?.delivery_tickets || 0),
      total: n(sales?.delivery_total),
      fees: n(sales?.delivery_fees),
    },
    tables,
  };
}

function expectedCashForSession(session, totals) {
  return n(session.opening_amount) + totals.collected.cash + totals.movements.income
    - totals.movements.withdrawal - totals.movements.expense;
}

async function isChatbotPosIntegrationEnabled(t) {
  const value = await getSetting(t, 'chatbot_pos_integration_enabled', '0');
  return String(value || '0') === '1';
}

async function areGlobalChatbotPosOrdersEnabled(t) {
  const value = await getSetting(t, 'chatbot_pos_global_orders_enabled', '0');
  return String(value || '0') === '1';
}

async function getProductExtrasMaps(t, productIds = []) {
  const ids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  const variantsMap = new Map();
  const groupsMap = new Map();
  if (!ids.length) return { variantsMap, groupsMap };

  const variants = await t.all(
    `SELECT id, product_id, name, price::float AS price, sort, active
     FROM {s}.product_variants
     WHERE active = 1 AND product_id = ANY($1::int[])
     ORDER BY product_id, sort, id`,
    [ids]
  );

  for (const v of variants) {
    if (!variantsMap.has(v.product_id)) variantsMap.set(v.product_id, []);
    variantsMap.get(v.product_id).push(v);
  }

  const groups = await t.all(
    `SELECT id, product_id, name, min_selections, max_selections, sort
     FROM {s}.modifier_groups
     WHERE product_id = ANY($1::int[])
     ORDER BY product_id, sort, id`,
    [ids]
  );

  const groupIds = groups.map((g) => Number(g.id)).filter((id) => Number.isInteger(id) && id > 0);
  const options = groupIds.length
    ? await t.all(
      `SELECT id, group_id, name, extra_price::float AS extra_price, sort, active
       FROM {s}.modifier_options
       WHERE active = 1 AND group_id = ANY($1::int[])
       ORDER BY group_id, sort, id`,
      [groupIds]
    )
    : [];

  const optionsByGroup = new Map();
  for (const o of options) {
    if (!optionsByGroup.has(o.group_id)) optionsByGroup.set(o.group_id, []);
    optionsByGroup.get(o.group_id).push(o);
  }

  for (const g of groups) {
    const group = { ...g, options: optionsByGroup.get(g.id) || [] };
    if (!groupsMap.has(g.product_id)) groupsMap.set(g.product_id, []);
    groupsMap.get(g.product_id).push(group);
  }

  return { variantsMap, groupsMap };
}

function paymentBreakdownForMethod(method, total) {
  const amount = n(total);
  if (method === 'card') return { cash: 0, card: amount, transfer: 0 };
  if (method === 'transfer') return { cash: 0, card: 0, transfer: amount };
  if (method === 'platform') return { cash: 0, card: 0, transfer: 0, platform: amount };
  if (isCustomPaymentMethod(method)) return { cash: 0, card: 0, transfer: 0, [method]: amount };
  return { cash: amount, card: 0, transfer: 0 };
}

/** Un cobro en línea (Mercado Pago, Stripe, PayPal) conserva su origen mientras siga siendo transferencia. */
function keepTransferSource(method, breakdown, previous) {
  if (method === 'transfer' && previous?.transferSource) Object.assign(breakdown, { transferSource: previous.transferSource, online: true });
}

async function loadChatbotOrderForImport(t, orderId) {
  return t.get(
    `SELECT o.id, o.customer_id, o.items, o.subtotal::float AS subtotal, o.total::float AS total, o.status, o.channel, o.delivery, o.notes, o.order_notes,
            o.payment_method, o.pickup_branch_id, o.pickup_branch_name, o.payment_breakdown, o.customer_location_text, o.customer_location_resolved,
            o.receiving_mode_label, o.receiving_mode_behavior, o.delivery_address, o.delivery_neighborhood, o.delivery_reference,
            o.delivery_fee::float AS delivery_fee, o.delivery_zone_name, o.service_branch_id, o.service_branch_name,o.branch_stock_applied, o.scheduled_for,
            to_char(o.scheduled_for AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS scheduled_for_label,
            to_char(o.created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at,
            c.name_enc, c.phone_enc, c.address_enc
     FROM {s}.orders o
     LEFT JOIN {s}.customers c ON c.id = o.customer_id
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );
}

function chatbotSummaryNote(order) {
  const name = decrypt(order?.name_enc) || 'Cliente';
  const phone = decrypt(order?.phone_enc) || '';
  const address = String(order?.delivery_address || decrypt(order?.address_enc) || '');
  const parts = [];
  parts.push(`Pedido chatbot #${order.id}`);
  parts.push(`Cliente: ${name}${phone ? ` (${phone})` : ''}`);
  const receivingLabel = order.receiving_mode_label || (order.delivery === 'domicilio' ? 'Domicilio' : (order.delivery === 'comer_sucursal' ? 'Comer en sucursal' : 'Recoger'));
  parts.push(`Modalidad: ${receivingLabel}${order.pickup_branch_name ? ` · ${order.pickup_branch_name}` : ''}`);
  if (order.service_branch_name) parts.push(`Sucursal gestora: ${order.service_branch_name}`);
  if (order.scheduled_for_label) parts.push(`Programado para: ${order.scheduled_for_label}`);
  if (address) parts.push(`Dirección: ${address}`);
  if (order.delivery_neighborhood) parts.push(`Urbanización / colonia / barrio / sector: ${order.delivery_neighborhood}`);
  if (order.delivery_reference) parts.push(`Referencia: ${order.delivery_reference}`);
  if (order.customer_location_text) parts.push(`Ubicación: ${order.customer_location_text}`);
  if (order.customer_location_resolved) parts.push(`Referencia mapa: ${order.customer_location_resolved}`);
  if ((order.receiving_mode_behavior === 'delivery' || order.delivery === 'domicilio') && Number(order.delivery_fee || 0) > 0) {
    parts.push(`Envío: ${n(order.delivery_fee)}${order.delivery_zone_name ? ` (${order.delivery_zone_name})` : ''}`);
  }
  const orderNote = operationalOrderNote(order);
  if (orderNote) parts.push(`Nota del pedido: ${orderNote}`);
  return parts.join('\n');
}

async function listRecentSales(t, sessionId = null) {
  const params = [];
  let where = `WHERE channel = 'pos' AND COALESCE(source_channel,'') <> 'vendedor'`;
  if (sessionId) {
    params.push(sessionId);
    where += ` AND pos_session_id = $${params.length}`;
  }
  params.push(15);
  const rows = await t.all(
        `SELECT id, invoice_code, invoice_token, total::float AS total, status, payment_status, payment_method, payment_breakdown, cash_received::float AS cash_received,
          credit_paid_session_id, credit_paid_at, credit_paid_by,
            cash_change::float AS cash_change, COALESCE(NULLIF(order_notes, ''), notes) AS notes, items, table_account_id, table_number, waiter_name,
            service_branch_id, service_branch_name, source_channel,
            delivery, delivery_fee::float AS delivery_fee, receiving_mode_label, receiving_mode_behavior, delivery_address, delivery_neighborhood, delivery_reference,
            to_char(created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at
     FROM {s}.orders
     ${where}
     ORDER BY id DESC LIMIT $${params.length}`,
    params
  );
  const rounds = await listTableRounds(t, rows.map((row) => row.table_account_id).filter(Boolean));
  return rows.map((row) => ({
    ...row,
    items: JSON.parse(row.items || '[]'),
    payment_breakdown: row.payment_breakdown ? JSON.parse(row.payment_breakdown) : null,
    rounds: rounds.filter((round) => Number(round.accountId) === Number(row.table_account_id)),
  }));
}

async function listPendingSelfServiceOrders(t, branchId) {
  const normalizedBranchId = Number(branchId || 0);
  if (!Number.isInteger(normalizedBranchId) || normalizedBranchId <= 0) return [];
  const rows = await t.all(
    `SELECT o.id,o.self_service_folio,o.self_service_device_id,o.items,o.total::float AS total,o.notes,o.service_branch_id,o.service_branch_name,
            o.payment_method,o.payment_breakdown,
            c.name_enc,c.phone_enc,to_char(o.created_at AT TIME ZONE '${tenantTimeZone(t)}','DD Mon YYYY, HH24:MI') AS created_at
     FROM {s}.orders o
     LEFT JOIN {s}.customers c ON c.id=o.customer_id
     WHERE o.channel='kiosk' AND o.status='pendiente_cobro' AND o.service_branch_id=$1
     ORDER BY o.created_at ASC LIMIT 100`,
    [normalizedBranchId]
  );
  return rows.map((row) => ({
    ...row,
    items: parseJsonArray(row.items),
    customerName: decrypt(row.name_enc) || 'Cliente',
    customerPhone: decrypt(row.phone_enc) || '',
    payment_breakdown: parseJsonObject(row.payment_breakdown),
    name_enc: undefined,
    phone_enc: undefined,
  }));
}

async function listOpenCreditSales(t, branchId) {
  const normalizedBranchId = Number(branchId || 0);
  if (!Number.isInteger(normalizedBranchId) || normalizedBranchId <= 0) return [];
  const rows = await t.all(
    `SELECT id, items, subtotal::float AS subtotal, total::float AS total,
            (total-COALESCE(sar_credit_adjustment_total,0))::float AS amount_due, payment_breakdown, notes, table_number,
            EXISTS(SELECT 1 FROM {s}.sar_documents d WHERE d.order_id=orders.id) AS has_sar_document,
            service_branch_id, service_branch_name,
            delivery, delivery_fee::float AS delivery_fee,
            delivery_address, delivery_neighborhood, delivery_reference,
            to_char(created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at
     FROM {s}.orders
     WHERE channel = 'pos' AND status != 'cancelado' AND payment_status = 'pending'
       AND payment_method = 'credit' AND service_branch_id = $1 AND COALESCE(source_channel,'') <> 'vendedor'
    ORDER BY orders.created_at, id`,
    [normalizedBranchId]
  );
  return rows.map((row) => ({
    ...row,
    items: parseJsonArray(row.items),
    payment_breakdown: parseJsonObject(row.payment_breakdown),
  }));
}

async function listSalesHistoryPage(t, options = {}) {
  const {
    page = 1,
    filter = 'today',
    startDate = null,
    endDate = null,
    branchId = null,
  } = options;
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = 10;
  const safeFilter = SALES_HISTORY_FILTERS.has(filter) ? filter : 'today';
  const localCreatedAt = `(created_at AT TIME ZONE '${tenantTimeZone(t)}')`;

  const params = [];
  const where = [`channel = 'pos'`, `COALESCE(source_channel,'') <> 'vendedor'`];

  if (Number.isInteger(Number(branchId)) && Number(branchId) > 0) {
    params.push(Number(branchId));
    where.push(`service_branch_id = $${params.length}`);
  }

  if (safeFilter === 'today') {
    where.push(`${localCreatedAt}::date = (now() AT TIME ZONE '${tenantTimeZone(t)}')::date`);
  }

  if (safeFilter === 'week') {
    where.push(
      `${localCreatedAt} >= date_trunc('week', now() AT TIME ZONE '${tenantTimeZone(t)}')`,
      `${localCreatedAt} < date_trunc('week', now() AT TIME ZONE '${tenantTimeZone(t)}') + INTERVAL '1 week'`
    );
  }

  if (safeFilter === 'month') {
    where.push(
      `${localCreatedAt} >= date_trunc('month', now() AT TIME ZONE '${tenantTimeZone(t)}')`,
      `${localCreatedAt} < date_trunc('month', now() AT TIME ZONE '${tenantTimeZone(t)}') + INTERVAL '1 month'`
    );
  }

  if (safeFilter === 'custom') {
    if (!startDate || !endDate) {
      throw badRequest('Selecciona fecha inicial y fecha final para el rango personalizado');
    }
    if (startDate > endDate) {
      throw badRequest('La fecha inicial no puede ser mayor a la fecha final');
    }
    params.push(startDate);
    where.push(`${localCreatedAt}::date >= $${params.length}::date`);
    params.push(endDate);
    where.push(`${localCreatedAt}::date <= $${params.length}::date`);
  }

  const whereSql = `WHERE ${where.join(' AND ')}`;

  const totalRow = await t.get(`SELECT COUNT(*)::int AS c FROM {s}.orders ${whereSql}`, params);
  const total = Number(totalRow?.c || 0);
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const boundedPage = Math.min(safePage, totalPages);
  const offset = (boundedPage - 1) * safeSize;

  const rows = await t.all(
        `SELECT id, invoice_code, invoice_token, total::float AS total,
          (total-COALESCE(sar_credit_adjustment_total,0))::float AS amount_due, status, payment_status, payment_method, payment_breakdown, cash_received::float AS cash_received,
          credit_paid_session_id, credit_paid_at, credit_paid_by,
            cash_change::float AS cash_change, COALESCE(NULLIF(order_notes, ''), notes) AS notes, items, table_account_id, table_number, waiter_name,
            service_branch_id, service_branch_name, source_channel,
            delivery, delivery_fee::float AS delivery_fee, receiving_mode_label, receiving_mode_behavior, delivery_address, delivery_neighborhood, delivery_reference,
            to_char(created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at,
            to_char(created_at AT TIME ZONE '${tenantTimeZone(t)}', 'YYYY-MM-DD') AS business_date,
            (SELECT i.id FROM {s}.invoices i WHERE i.order_id=o.id ORDER BY i.id DESC LIMIT 1) AS fiscal_invoice_id,
            (SELECT i.status FROM {s}.invoices i WHERE i.order_id=o.id ORDER BY i.id DESC LIMIT 1) AS fiscal_invoice_status,
            (SELECT i.uuid FROM {s}.invoices i WHERE i.order_id=o.id ORDER BY i.id DESC LIMIT 1) AS fiscal_invoice_uuid,
            (SELECT gi.id FROM {s}.global_invoice_orders gio JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id WHERE gio.order_id=o.id AND gio.active=1 ORDER BY gi.id DESC LIMIT 1) AS global_invoice_id,
            (SELECT gi.status FROM {s}.global_invoice_orders gio JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id WHERE gio.order_id=o.id AND gio.active=1 ORDER BY gi.id DESC LIMIT 1) AS global_invoice_status,
            (SELECT gi.uuid FROM {s}.global_invoice_orders gio JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id WHERE gio.order_id=o.id AND gio.active=1 ORDER BY gi.id DESC LIMIT 1) AS global_invoice_uuid,
            (SELECT sd.id FROM {s}.sar_documents sd WHERE sd.order_id=o.id ORDER BY sd.id DESC LIMIT 1) AS sar_document_id,
            (SELECT sd.status FROM {s}.sar_documents sd WHERE sd.order_id=o.id ORDER BY sd.id DESC LIMIT 1) AS sar_document_status,
            (SELECT sd.document_number FROM {s}.sar_documents sd WHERE sd.order_id=o.id ORDER BY sd.id DESC LIMIT 1) AS sar_document_number
     FROM {s}.orders o
     ${whereSql}
     ORDER BY id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, safeSize, offset]
  );

  const rounds = await listTableRounds(t, rows.map((row) => row.table_account_id).filter(Boolean));
  return {
    rows: rows.map((row) => ({
      ...row,
      items: JSON.parse(row.items || '[]'),
      payment_breakdown: row.payment_breakdown ? JSON.parse(row.payment_breakdown) : null,
      rounds: rounds.filter((round) => Number(round.accountId) === Number(row.table_account_id)),
    })),
    page: boundedPage,
    pageSize: safeSize,
    total,
    totalPages,
    filter: safeFilter,
    startDate,
    endDate,
  };
}

async function listRecentMovements(t, sessionId) {
  if (!sessionId) return [];
  return t.all(
    `SELECT id, kind, amount::float AS amount, note, created_by, category_name,
            to_char(created_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS created_at,
            ((created_at AT TIME ZONE '${tenantTimeZone(t)}')::date = (now() AT TIME ZONE '${tenantTimeZone(t)}')::date) AS is_today
     FROM {s}.pos_cash_movements
     WHERE session_id = $1
     ORDER BY id DESC`,
    [sessionId]
  );
}

async function listDeletedMovements(t, sessionId) {
  if (!sessionId) return [];
  return t.all(
    `SELECT movement_id AS id, kind, amount::float AS amount, note, created_by, deleted_by, authorized_by,
            to_char(deleted_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS deleted_at
     FROM {s}.deleted_pos_cash_movements WHERE session_id=$1 ORDER BY deleted_at DESC, id DESC`,
    [sessionId]
  );
}

async function listSoldQtyByProduct(t) {
  const rows = await readSalesRanking(t, 'pos-sold-quantities', () => t.all(
    `SELECT product_id, SUM(qty)::float AS sold_qty
     FROM (
       SELECT
         CASE
           WHEN (it.item->>'productId') ~ '^[0-9]+$' THEN (it.item->>'productId')::int
           WHEN (it.item->>'id') ~ '^[0-9]+$' THEN (it.item->>'id')::int
           ELSE NULL
         END AS product_id,
         CASE
           WHEN (it.item->>'qty') ~ '^[0-9]+([.][0-9]{1,3})?$' THEN GREATEST((it.item->>'qty')::numeric, 0)
           ELSE 1
         END AS qty
       FROM {s}.orders o
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.items::jsonb, '[]'::jsonb)) AS it(item)
       WHERE o.status <> 'cancelado' AND o.channel IN ('pos', 'chatbot', 'whatsapp')
     ) sold
     WHERE product_id IS NOT NULL
     GROUP BY product_id`,
    []
  ));
  return new Map(rows.map((row) => [Number(row.product_id), Number(row.sold_qty || 0)]));
}

function normalizePayment(method, paymentInput, total, cashReceivedInput, customMethods = []) {
  assertPosAmount(n(total), 'El total de la venta');
  const breakdown = {
    cash: 0,
    card: 0,
    transfer: 0,
    platform: 0,
  };
  let cashReceived = 0;
  let cashChange = 0;
  const cardType = String(paymentInput?.cardType || paymentInput?.card_type || '').trim().toLowerCase();
  const rawPlatform = String(paymentInput?.platformProvider || paymentInput?.platform_provider || '').trim().toLowerCase();
  const platformProvider = rawPlatform === 'uber' || rawPlatform === 'uber_eats' || rawPlatform === 'ubereats' || rawPlatform === 'uber eats'
    ? 'uber'
    : rawPlatform === 'didi' || rawPlatform === 'didi_food' || rawPlatform === 'didifood' || rawPlatform === 'didi food'
      ? 'didi'
      : rawPlatform === 'rappi'
        ? 'rappi'
        : '';
  const platformProviderLabels = { uber: 'Uber Eats', didi: 'Didi Food', rappi: 'Rappi' };

  const customMethod = customMethods.find((item) => item.id === method);
  if (!PAYMENT_METHODS.has(method) && !customMethod) throw badRequest('Método de pago inválido');

  if (method === 'credit') {
    const creditCustomerName = String(paymentInput?.creditCustomerName || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const creditCustomerPhone = String(paymentInput?.creditCustomerPhone || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (creditCustomerName.length < 2) throw badRequest('Captura el nombre del cliente para registrar la venta a crédito');
    return {
      method,
      breakdown: { creditCustomerName, creditCustomerPhone, creditOriginalAmount: n(total) },
      cashReceived: 0,
      cashChange: 0,
    };
  }

  if (isCustomPaymentMethod(method)) {
    breakdown[method] = n(total);
    breakdown.customLabel = customMethod.label;
    return { method, breakdown, cashReceived: 0, cashChange: 0 };
  }

  if (method === 'cash') {
    breakdown.cash = n(total);
    assertCoherentCashReceived(n(cashReceivedInput), total);
    cashReceived = Math.max(n(cashReceivedInput), n(total));
    if (cashReceived < n(total)) throw badRequest('El efectivo recibido no cubre el total');
    cashChange = n(cashReceived - total);
    return { method, breakdown, cashReceived, cashChange };
  }

  if (method === 'card') {
    if (!['debit', 'credit'].includes(cardType)) throw badRequest('Selecciona si la tarjeta es de débito o crédito');
    breakdown.card = n(total);
    breakdown.cardType = cardType;
    return { method, breakdown, cashReceived: 0, cashChange: 0 };
  }

  if (method === 'transfer') {
    breakdown.transfer = n(total);
    return { method, breakdown, cashReceived: 0, cashChange: 0 };
  }
  if (method === 'platform') {
    breakdown.platform = n(total);
    if (platformProvider) {
      breakdown.platformProvider = platformProvider;
      breakdown.platformLabel = platformProviderLabels[platformProvider];
    }
    return { method, breakdown, cashReceived: 0, cashChange: 0 };
  }

  breakdown.cash = n(paymentInput?.cash);
  breakdown.card = n(paymentInput?.card);
  breakdown.transfer = n(paymentInput?.transfer);
  breakdown.platform = n(paymentInput?.platform);
  if ([breakdown.cash, breakdown.card, breakdown.transfer, breakdown.platform].some((amount) => amount < 0)) {
    throw badRequest('Los importes de pago no pueden ser negativos');
  }
  [breakdown.cash, breakdown.card, breakdown.transfer, breakdown.platform].forEach((amount) => assertPosAmount(amount, 'Un importe del pago mixto'));
  if (breakdown.card > 0) {
    if (!['debit', 'credit'].includes(cardType)) throw badRequest('Selecciona si la tarjeta es de débito o crédito');
    breakdown.cardType = cardType;
  }
  if (breakdown.platform > 0 && platformProvider) {
    breakdown.platformProvider = platformProvider;
    breakdown.platformLabel = platformProviderLabels[platformProvider];
  }
  const used = [breakdown.cash, breakdown.card, breakdown.transfer, breakdown.platform].filter((value) => value > 0).length;
  const paid = n(breakdown.cash + breakdown.card + breakdown.transfer + breakdown.platform);
  if (used < 2) throw badRequest('El pago mixto debe usar al menos dos medios de pago');
  if (!sameMoney(paid, total)) throw badRequest('La suma de pagos no coincide con el total de la venta');
  if (breakdown.cash > 0) {
    assertCoherentCashReceived(n(cashReceivedInput), breakdown.cash);
    cashReceived = Math.max(n(cashReceivedInput), breakdown.cash);
    if (cashReceived < breakdown.cash) throw badRequest('El efectivo recibido no cubre la parte en efectivo');
    cashChange = n(cashReceived - breakdown.cash);
  }
  return { method, breakdown, cashReceived, cashChange };
}

// Tope de importes del punto de venta. La base admite hasta 9,999,999,999.99 (numeric(12,2)); un código
// de barras escaneado en "Efectivo recibido" (12-13 dígitos) lo rebasaba y la venta fallaba con error 500.
// 99,999,999.99 deja margen de sobra para cualquier moneda en uso (la venta más alta registrada es de 62,000).
const POS_MAX_AMOUNT = 99999999.99;
// Efectivo recibido incoherente: más de 1,000 veces lo que se cobra en efectivo y al menos 1,000,000.
// Ningún billete lo explica en ninguna moneda; sí un código de barras corto (EAN-8) en el campo de efectivo.
const POS_INCOHERENT_CASH_RATIO = 1000;
const POS_INCOHERENT_CASH_FLOOR = 1000000;

function assertPosAmount(value, label) {
  if (!Number.isFinite(Number(value)) || Number(value) > POS_MAX_AMOUNT) {
    throw badRequest(`${label} excede el máximo permitido (${POS_MAX_AMOUNT.toLocaleString('es-MX')}). Revisa lo capturado.`);
  }
}

function assertCoherentCashReceived(received, due) {
  assertPosAmount(received, 'El efectivo recibido');
  if (received >= POS_INCOHERENT_CASH_FLOOR && received > n(due) * POS_INCOHERENT_CASH_RATIO) {
    throw badRequest(`El efectivo recibido (${received.toLocaleString('es-MX')}) no es coherente con lo que se cobra (${n(due).toLocaleString('es-MX')}). Parece un código de barras escaneado en el campo de efectivo: corrígelo y vuelve a cobrar.`);
  }
}

async function normalizeTenantPayment(t, method, paymentInput, total, cashReceivedInput) {
  const customMethods = parseCustomPaymentMethods(await getSetting(t, 'custom_payment_methods_json', '[]'));
  return normalizePayment(method, paymentInput, total, cashReceivedInput, customMethods);
}

// `dineIn`: venta para comer en el local. Los insumos marcados "no descontar al comer aquí" (vajilla)
// ni descuentan inventario ni suman costo en esa venta; los renglones quedan con `dineIn: true`.
async function normalizePosItems(t, inputItems, { dineIn = false } = {}) {
  const items = Array.isArray(inputItems) ? inputItems : [];
  if (!items.length) throw badRequest('Agrega al menos un producto al ticket');
  const ids = [...new Set(items.map((item) => Number(item.productId ?? item.id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) throw badRequest('Los productos del ticket no son válidos');
  const rows = await t.all(
    `SELECT id, name, price::float AS price, COALESCE(unit_cost, 0)::float AS unit_cost, active, pos_active, category_id, sale_days, sar_tax_category, grocery_unit, grocery_presentation
     FROM {s}.products
     WHERE id = ANY($1::int[])`,
    [ids]
  );
  const taxConfig = await loadProductTaxConfig(t);
  const isGrocery = (await getSetting(t, 'business_type', 'restaurant')) === 'grocery';
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  // Costo que NO se carga por la vajilla omitida (por unidad), sólo si la venta es "comer aquí".
  const dineLive = dineIn ? await loadLiveCosts(t) : null;
  const dineSaving = (productId) => {
    const reduced = dineLive?.dine?.get(Number(productId));
    return reduced === undefined ? 0 : Math.max(0, (dineLive.get(Number(productId)) || 0) - reduced);
  };
  const normalized = items.map((item) => {
    const product = byId.get(Number(item.productId ?? item.id));
    const qty = Number(item.qty);
    if (!product || !Number(product.pos_active) || !isProductAvailableToday(product, new Date(), tenantTimeZone(t))) {
      throw badRequest('Uno de los productos no está disponible para venta hoy');
    }
    const bulk = isGrocery && ['kg', 'liter'].includes(product.grocery_unit);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 9999 || (!bulk && !Number.isInteger(qty))
        || (bulk && Math.abs(qty * 1000 - Math.round(qty * 1000)) > 1e-7)) {
      throw badRequest('La cantidad de un producto es inválida');
    }

    const requestedName = String(item.name || '').trim();
    const requestedPrice = Number(item.originalUnitPrice ?? item.listPrice ?? item.price);
    if (Number.isFinite(requestedPrice) && requestedPrice > POS_MAX_AMOUNT) {
      throw badRequest('El precio de un producto excede el máximo permitido. Revisa lo capturado.');
    }
    const hasCustomLine = Boolean(item.cartKey || item._cartKey || item.variantId || item.modifiersLabel || Array.isArray(item.modifiers));
    const presentation = isGrocery ? String(product.grocery_presentation || '').trim() : '';
    const productName = presentation && !String(product.name).toLocaleLowerCase('es').includes(presentation.toLocaleLowerCase('es'))
      ? `${product.name} · ${presentation}` : product.name;
    const unitCost = preciseCost(Math.max(0, product.unit_cost - dineSaving(product.id)));
    const effectivePrice = hasCustomLine && Number.isFinite(requestedPrice) && requestedPrice >= 0
      ? n(requestedPrice)
      : effectiveProductPrice(product.price, taxConfig);
    return {
      id: product.id,
      categoryId: Number(product.category_id || 0),
      name: hasCustomLine ? (requestedName || productName) : productName,
      price: effectivePrice,
      qty,
      sarTaxCategory: product.sar_tax_category || '',
      ...productTaxLineSnapshot(effectivePrice, taxConfig),
      unitCost,
      lineCost: preciseCost(unitCost * qty),
      variantId: item.variantId ? Number(item.variantId) : null,
      variantName: item.variantName ? String(item.variantName).trim() : null,
      modifiers: Array.isArray(item.modifiers) ? item.modifiers : [],
      modifiersLabel: item.modifiersLabel ? String(item.modifiersLabel).trim() : '',
      modifiersExtraPrice: Number.isFinite(Number(item.modifiersExtraPrice)) ? n(item.modifiersExtraPrice) : 0,
      _cartKey: item.cartKey || item._cartKey ? String(item.cartKey || item._cartKey) : null,
    };
  });
  const promoted = await applyPromotionsToItems(t, normalized, 'pos');
  return attachStockDeductionsToItems(t, promoted, { dineIn });
}

async function attachCostsToExistingItems(t, inputItems) {
  const items = parseJsonArray(inputItems);
  const ids = [...new Set(items.map((item) => Number(item?.id || item?.product_id || 0)).filter((id) => id > 0))];
  if (!ids.length) return items;
  const rows = await t.all(
    'SELECT id, COALESCE(unit_cost, 0)::float AS unit_cost, sar_tax_category FROM {s}.products WHERE id = ANY($1::int[])',
    [ids]
  );
  const costs = new Map(rows.map((row) => [Number(row.id), preciseCost(row.unit_cost)]));
  const sarCategories = new Map(rows.map((row) => [Number(row.id), row.sar_tax_category || '']));
  const costed = items.map((item) => {
    const qty = Math.max(0, Number(item?.qty || item?.quantity || 0));
    const existingCost = Number(item?.unitCost ?? item?.unit_cost);
    const unitCost = Number.isFinite(existingCost) && existingCost >= 0
      ? preciseCost(existingCost)
      : (costs.get(Number(item?.id || item?.product_id || 0)) || 0);
    const productId = Number(item?.id || item?.product_id || 0);
    return { ...item, sarTaxCategory: sarCategories.has(productId) ? sarCategories.get(productId) : (item.sarTaxCategory || ''), unitCost, lineCost: preciseCost(unitCost * qty) };
  });
  return attachStockDeductionsToItems(t, costed);
}

async function decrementBranchStockForSale(t, branchId, inputItems) {
  return applyBranchSaleStock(t, branchId, inputItems);
}

async function restoreBranchStockForCancelledSale(t, branchId, inputItems) {
  return restoreBranchSaleStock(t, branchId, inputItems);
}

function selectedOwnerPosBranchId(req) {
  if (!req || req.user?.role === 'cashier') return null;
  const raw = req.get('x-cbp-pos-branch-id') || req.query?.posBranchId || req.body?.posBranchId;
  const branchId = Number(raw);
  return Number.isInteger(branchId) && branchId > 0 ? branchId : null;
}

function userSessionContext(user, req = null) {
  const cashierBranchId = user?.role === 'cashier' ? Number(user?.branchId || 0) : null;
  const selectedBranchId = selectedOwnerPosBranchId(req);
  return {
    forUsername: cashierBranchId || selectedBranchId ? null : (user?.username || null),
    forBranchId: cashierBranchId || selectedBranchId || null,
  };
}

async function listRestaurantTables(t, session = null, includeDisabled = false) {
  const branchId = Number(session?.branch_id || 0);
  const params = [];
  const where = [];
  let accountJoin = `LEFT JOIN {s}.table_accounts ta ON ta.table_id = rt.id AND ta.status = 'open' AND 1 = 0`;
  if (!includeDisabled) where.push('rt.enabled = 1');
  if (session) {
    params.push(branchId);
    where.push(`rt.branch_id IN (0, $${params.length})`);
    accountJoin = `LEFT JOIN {s}.table_accounts ta ON ta.table_id = rt.id AND ta.status = 'open' AND ta.branch_id = $${params.length}`;
  }
  const rows = await t.all(
    `SELECT rt.id, rt.table_number, rt.label, rt.branch_id, rt.position_x, rt.position_y, rt.shape, rt.enabled,
            ta.id AS account_id, ta.waiter_name, ta.customer_name, ta.customer_phone, ta.source_channel, ta.items, ta.subtotal::float AS account_subtotal,
            ta.total::float AS account_total,
            to_char(ta.opened_at AT TIME ZONE '${tenantTimeZone(t)}', 'DD Mon YYYY, HH24:MI') AS account_opened_at
     FROM {s}.restaurant_tables rt
     ${accountJoin}
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY rt.branch_id, rt.table_number`,
    params
  );
  const tables = rows.map((row) => ({
    id: Number(row.id),
    tableNumber: Number(row.table_number),
    label: row.label || '',
    branchId: Number(row.branch_id || 0),
    positionX: Number(row.position_x || 50),
    positionY: Number(row.position_y || 50),
    shape: row.shape || 'round',
    enabled: Boolean(Number(row.enabled)),
    account: row.account_id ? { ...serializeTableAccount({
      id: Number(row.account_id),
      table_id: Number(row.id),
      table_number: Number(row.table_number),
      table_label: row.label || '',
      waiter_name: row.waiter_name,
      customer_name: row.customer_name || '',
      customer_phone: row.customer_phone || '',
      source_channel: row.source_channel || '',
      items: row.items,
      subtotal: row.account_subtotal,
      total: row.account_total,
      opened_at: row.account_opened_at,
    }), rounds: [] } : null,
  }));
  const rounds = await listTableRounds(t, tables.map((table) => table.account?.id).filter(Boolean));
  const roundsByAccount = new Map();
  for (const round of rounds) {
    if (!roundsByAccount.has(round.accountId)) roundsByAccount.set(round.accountId, []);
    roundsByAccount.get(round.accountId).push(round);
  }
  for (const table of tables) {
    if (table.account) table.account.rounds = roundsByAccount.get(Number(table.account.id)) || [];
  }
  return tables;
}

router.get('/tables/config', requireOwner, async (req, res, next) => {
  try {
    res.json({
      tables: await listRestaurantTables(req.tdb, null, true),
      branches: await req.tdb.all('SELECT id, name FROM {s}.branches WHERE active = 1 ORDER BY name'),
    });
  } catch (e) {
    next(e);
  }
});

router.put('/tables/config', requireOwner, async (req, res, next) => {
  try {
    const input = Array.isArray(req.body?.tables) ? req.body.tables : [];
    if (input.length > 200) return res.status(400).json({ error: 'Puedes configurar hasta 200 mesas' });
    const validBranches = new Set((await req.tdb.all('SELECT id FROM {s}.branches WHERE active = 1')).map((row) => Number(row.id)));
    const seen = new Set();
    await req.tdb.tx(async (tx) => {
      for (const item of input) {
        const id = Number(item.id || 0);
        const tableNumber = Number(item.tableNumber);
        const branchId = Number(item.branchId || 0);
        if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 999) throw badRequest('Cada mesa debe tener un número entre 1 y 999');
        if (branchId && !validBranches.has(branchId)) throw badRequest(`La sucursal de la mesa ${tableNumber} no es válida`);
        const uniqueKey = `${branchId}:${tableNumber}`;
        if (seen.has(uniqueKey)) throw badRequest(`La mesa ${tableNumber} está repetida en la misma sucursal`);
        seen.add(uniqueKey);
        const label = String(item.label || '').trim().slice(0, 40);
        const positionX = Math.max(5, Math.min(95, Math.round(Number(item.positionX) || 50)));
        const positionY = Math.max(7, Math.min(93, Math.round(Number(item.positionY) || 50)));
        const shape = ['round', 'square', 'rectangle'].includes(item.shape) ? item.shape : 'round';
        const enabled = item.enabled === false || item.enabled === 0 ? 0 : 1;
        if (id > 0) {
          const updated = await tx.run(
            `UPDATE {s}.restaurant_tables
             SET table_number = $1, label = $2, branch_id = $3, position_x = $4, position_y = $5,
                 shape = $6, enabled = $7, updated_at = now()
             WHERE id = $8`,
            [tableNumber, label, branchId, positionX, positionY, shape, enabled, id]
          );
          if (!updated.rowCount) throw badRequest(`No se encontró la mesa ${tableNumber}`);
        } else {
          await tx.run(
            `INSERT INTO {s}.restaurant_tables
             (table_number, label, branch_id, position_x, position_y, shape, enabled)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [tableNumber, label, branchId, positionX, positionY, shape, enabled]
          );
        }
      }
    });
    res.json({ ok: true, tables: await listRestaurantTables(req.tdb, null, true) });
  } catch (e) {
    if (e.statusCode === 400 || e.code === '23505') return res.status(400).json({ error: e.code === '23505' ? 'No puede repetirse un número de mesa en la misma sucursal' : e.message });
    next(e);
  }
});

router.delete('/tables/config/:id', requireOwner, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const open = await req.tdb.get(`SELECT 1 AS ok FROM {s}.table_accounts WHERE table_id = $1 AND status = 'open' LIMIT 1`, [id]);
    if (open) return res.status(409).json({ error: 'No puedes eliminar una mesa con cuenta abierta; ciérrala o deshabilítala' });
    const result = await req.tdb.run('DELETE FROM {s}.restaurant_tables WHERE id = $1', [id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Mesa no encontrada' });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

router.post('/tables/:id/open', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja antes de abrir una mesa' });
    const tableId = Number(req.params.id);
    const table = await req.tdb.get('SELECT * FROM {s}.restaurant_tables WHERE id = $1 AND enabled = 1 LIMIT 1', [tableId]);
    if (!table) return res.status(404).json({ error: 'Mesa no disponible' });
    const sessionBranchId = Number(session.branch_id || 0);
    if (Number(table.branch_id || 0) !== 0 && Number(table.branch_id) !== sessionBranchId) {
      return res.status(409).json({ error: 'Esta mesa pertenece a otra sucursal' });
    }
    const waiterName = String(req.body?.waiterName || '').trim().slice(0, 80);
    if (!waiterName) return res.status(400).json({ error: 'Escribe el nombre del mesero' });
    const row = await req.tdb.get(
      `INSERT INTO {s}.table_accounts
       (table_id, table_number, table_label, branch_id, waiter_name, source_channel, items, opened_session_id, opened_by)
       VALUES ($1, $2, $3, $4, $5, 'pos', '[]', $6, $7)
       RETURNING *`,
      [table.id, table.table_number, table.label || '', sessionBranchId, waiterName, session.id, req.user.username]
    );
    res.json({ ok: true, account: { ...serializeTableAccount(row), rounds: [] } });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'La mesa ya tiene una cuenta abierta' });
    next(e);
  }
});

router.put('/table-accounts/:id', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja para guardar la cuenta' });
    const id = Number(req.params.id);
    const account = await req.tdb.get('SELECT * FROM {s}.table_accounts WHERE id = $1 AND status = $2 LIMIT 1', [id, 'open']);
    if (!account) return res.status(404).json({ error: 'La cuenta de mesa ya no está abierta' });
    if (Number(account.branch_id || 0) !== Number(session.branch_id || 0)) return res.status(409).json({ error: 'La cuenta pertenece a otra sucursal' });
    const items = await normalizePosItems(req.tdb, req.body?.items);
    const subtotal = n(items.reduce((sum, item) => sum + item.price * item.qty, 0));
    const waiterName = String(req.body?.waiterName || account.waiter_name || '').trim().slice(0, 80);
    const row = await req.tdb.get(
      `UPDATE {s}.table_accounts
       SET items = $1, subtotal = $2, total = $2, waiter_name = $3, updated_at = now()
       WHERE id = $4 AND status = 'open'
       RETURNING *`,
      [JSON.stringify(items), subtotal, waiterName, id]
    );
    res.json({ ok: true, account: await getTableAccountWithRounds(req.tdb, row.id) });
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    next(e);
  }
});

// Ventana en la que la misma ronda, del mismo usuario, se considera un envío repetido.
const ROUND_DUPLICATE_WINDOW_SECONDS = 6;

router.post('/table-accounts/:id/rounds', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja para enviar la ronda' });
    const accountId = Number(req.params.id);
    const result = await req.tdb.tx(async (tx) => {
      const account = await tx.get(
        `SELECT * FROM {s}.table_accounts WHERE id = $1 AND status = 'open' FOR UPDATE`,
        [accountId]
      );
      if (!account) throw Object.assign(new Error('La cuenta de mesa ya no está abierta'), { statusCode: 409 });
      if (Number(account.branch_id || 0) !== Number(session.branch_id || 0)) {
        throw Object.assign(new Error('La cuenta pertenece a otra sucursal'), { statusCode: 409 });
      }
      const roundItems = await normalizePosItems(tx, req.body?.items);
      const roundSubtotal = n(roundItems.reduce((sum, item) => sum + item.price * item.qty, 0));
      const notes = String(req.body?.notes || '').trim().slice(0, 180);
      // La cuenta ya está bloqueada: si el mismo usuario acaba de mandar exactamente esta ronda,
      // es un doble clic (o una pestaña repetida) y no debe llegar dos veces a cocina ni a la cuenta.
      const lastRound = await tx.get(
        `SELECT items, notes, created_by, EXTRACT(EPOCH FROM (now() - created_at))::float AS age_seconds
         FROM {s}.table_rounds WHERE account_id = $1 ORDER BY round_number DESC, id DESC LIMIT 1`,
        [accountId]
      );
      if (lastRound && String(lastRound.created_by) === String(req.user.username)
        && Number(lastRound.age_seconds) <= ROUND_DUPLICATE_WINDOW_SECONDS
        && String(lastRound.notes || '') === notes
        && stableJson(parseJsonArray(lastRound.items)) === stableJson(roundItems)) {
        throw Object.assign(new Error('Esta ronda ya se envió hace un momento, por eso no se mandó otra vez. Revisa la cuenta de la mesa; si de verdad es otra, espera unos segundos y vuelve a enviarla.'), { statusCode: 409 });
      }
      const currentItems = parseJsonArray(account.items);
      const latest = await tx.get(
        'SELECT COALESCE(MAX(round_number), 0)::int AS n FROM {s}.table_rounds WHERE account_id = $1',
        [accountId]
      );
      let roundNumber = Number(latest?.n || 0) + 1;
      if (roundNumber === 1 && currentItems.length) {
        await tx.run(
          `INSERT INTO {s}.table_rounds (account_id, round_number, items, subtotal, notes, created_by, created_at)
           VALUES ($1, 1, $2, $3, 'Ronda inicial migrada', $4, COALESCE($5::timestamptz, now()))`,
          [accountId, JSON.stringify(currentItems), tableItemsTotal(currentItems), account.opened_by || req.user.username, account.updated_at]
        );
        roundNumber = 2;
      }
      const round = await tx.get(
        `INSERT INTO {s}.table_rounds (account_id, round_number, items, subtotal, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [accountId, roundNumber, JSON.stringify(roundItems), roundSubtotal, notes, req.user.username]
      );
      const accumulatedItems = [...currentItems, ...roundItems];
      const accumulatedTotal = n(tableItemsTotal(accumulatedItems));
      await tx.run(
        `UPDATE {s}.table_accounts
         SET items = $1, subtotal = $2, total = $2, updated_at = now()
         WHERE id = $3`,
        [JSON.stringify(accumulatedItems), accumulatedTotal, accountId]
      );
      if (account.source_channel === 'chatbot') {
        await decrementBranchStockForSale(tx, session.branch_id, roundItems);
      }
      return { roundId: round.id, roundNumber, roundSubtotal, accumulatedTotal };
    });
    const account = await getTableAccountWithRounds(req.tdb, accountId);
    const round = account?.rounds?.find((item) => Number(item.id) === Number(result.roundId));
    res.json({ ok: true, account, round: round || { id: result.roundId, roundNumber: result.roundNumber, subtotal: result.roundSubtotal, items: [] }, accumulatedTotal: result.accumulatedTotal });
  } catch (e) {
    if (e.statusCode === 400 || e.statusCode === 409) return res.status(e.statusCode).json({ error: e.message });
    next(e);
  }
});

router.put('/table-accounts/:accountId/rounds/:roundId', async (req, res, next) => {
  try {
    const policy = await getPosPolicy(req.tdb);
    if (!policy.roundEditEnabled) return res.status(403).json({ error: 'La edición de rondas está deshabilitada por el negocio' });
    const accountId = Number(req.params.accountId);
    const roundId = Number(req.params.roundId);
    const reason = String(req.body?.reason || '').trim().slice(0, 180);
    if (!reason) return res.status(400).json({ error: 'Escribe el motivo de la edición' });
    const authorizedBy = await authorizePosAction(req.tdb, req.body?.pin, policy.roundEditRequirePin);
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja para editar la ronda' });

    await req.tdb.tx(async (tx) => {
      const account = await tx.get("SELECT * FROM {s}.table_accounts WHERE id=$1 AND status='open' FOR UPDATE", [accountId]);
      if (!account) throw Object.assign(new Error('La cuenta de mesa ya no está abierta'), { statusCode: 409 });
      if (Number(account.branch_id || 0) !== Number(session.branch_id || 0)) throw Object.assign(new Error('La cuenta pertenece a otra sucursal'), { statusCode: 409 });
      const round = await tx.get('SELECT * FROM {s}.table_rounds WHERE id=$1 AND account_id=$2 FOR UPDATE', [roundId, accountId]);
      if (!round) throw Object.assign(new Error('No se encontró la ronda'), { statusCode: 404 });
      const requestedItems = Array.isArray(req.body?.items) ? req.body.items : [];
      const nextItems = requestedItems.length ? await normalizePosItems(tx, requestedItems) : [];
      const nextSubtotal = tableItemsTotal(nextItems);
      const previousItems = parseJsonArray(round.items);

      if (account.source_channel === 'chatbot') {
        await restoreBranchStockForCancelledSale(tx, session.branch_id, previousItems);
        if (nextItems.length) await decrementBranchStockForSale(tx, session.branch_id, nextItems);
      }
      if (nextItems.length) {
        await tx.run('UPDATE {s}.table_rounds SET items=$1, subtotal=$2, notes=$3 WHERE id=$4', [JSON.stringify(nextItems), nextSubtotal, reason, roundId]);
      } else {
        await tx.run('DELETE FROM {s}.table_rounds WHERE id=$1', [roundId]);
      }
      const remainingRounds = await tx.all('SELECT items FROM {s}.table_rounds WHERE account_id=$1 ORDER BY round_number', [accountId]);
      const accumulatedItems = remainingRounds.flatMap((item) => parseJsonArray(item.items));
      const accumulatedTotal = tableItemsTotal(accumulatedItems);
      await tx.run('UPDATE {s}.table_accounts SET items=$1, subtotal=$2, total=$2, updated_at=now() WHERE id=$3', [JSON.stringify(accumulatedItems), accumulatedTotal, accountId]);
      await insertSalesAudit(tx, req, {
        eventType: nextItems.length ? 'table_round_edited' : 'table_round_deleted',
        tableAccountId: accountId, tableRoundId: roundId, sessionId: session.id, branchId: session.branch_id,
        amount: n(Number(round.subtotal || 0) - nextSubtotal), reason, authorizedBy,
        before: { roundNumber: round.round_number, items: previousItems, subtotal: n(round.subtotal) },
        after: { roundNumber: round.round_number, items: nextItems, subtotal: nextSubtotal },
      });
    });
    res.json({ ok: true, account: await getTableAccountWithRounds(req.tdb, accountId) });
  } catch (e) {
    if ([400, 403, 404, 409].includes(e.statusCode)) return res.status(e.statusCode).json({ error: e.message });
    next(e);
  }
});

router.post('/table-accounts/:id/checkout', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja para cerrar la cuenta' });
    const accountId = Number(req.params.id);
    const result = await req.tdb.tx(async (tx) => {
      const account = await tx.get(
        `SELECT * FROM {s}.table_accounts WHERE id = $1 AND status = 'open' FOR UPDATE`,
        [accountId]
      );
      if (!account) throw Object.assign(new Error('La cuenta de mesa ya no está abierta'), { statusCode: 409 });
      if (Number(account.branch_id || 0) !== Number(session.branch_id || 0)) throw Object.assign(new Error('La cuenta pertenece a otra sucursal'), { statusCode: 409 });
      const costedItems = await attachCostsToExistingItems(tx, account.items);
      const items = await applyPromotionsToItems(tx, costedItems, 'pos');
      if (!items.length) throw badRequest('La mesa no tiene productos para cobrar');
      const subtotal = n(items.reduce((sum, item) => sum + n(item.price) * Number(item.qty), 0));
      const paymentMethod = String(req.body?.paymentMethod || '').trim();
      const payment = await normalizeTenantPayment(tx, paymentMethod, req.body?.payments || {}, subtotal, req.body?.cashReceived);
      const paymentStatus = payment.method === 'credit' ? 'pending' : 'paid';
      const waiterName = String(account.waiter_name || '').trim();
      const userNote = String(req.body?.notes || '').trim().slice(0, 180);
      const notes = [`Mesa ${account.table_number}`, `Mesero: ${waiterName}`, userNote].filter(Boolean).join(' · ');
      const cogsTotal = itemsCost(items);
      const linkedOrder = Number(account.order_id || 0) > 0
        ? await tx.get('SELECT id, channel, branch_stock_applied FROM {s}.orders WHERE id = $1 FOR UPDATE', [account.order_id])
        : null;
      let saleRow;
      if (linkedOrder?.channel === 'table_account') {
        saleRow = await tx.get(
          `UPDATE {s}.orders
           SET items=$1, subtotal=$2, total=$2, status='entregado', channel='pos', notes=$3,
               payment_method=$4, payment_breakdown=$5, cash_received=$6, cash_change=$7,
               pos_session_id=$8, delivery_fee=0, service_branch_id=$9, service_branch_name=$10,
               table_account_id=$11, table_number=$12, waiter_name=$13, cogs_total=$14,
               order_notes=CASE WHEN $15 <> '' THEN $15 ELSE order_notes END,
               payment_status=$16, credit_paid_session_id=NULL, credit_paid_at=NULL, credit_paid_by=''
             WHERE id=$17 RETURNING id, invoice_code, invoice_token`,
          [JSON.stringify(items), subtotal, notes, payment.method, JSON.stringify(payment.breakdown), payment.cashReceived || null,
            payment.cashChange || null, session.id, session.branch_id || null, session.branch_name || null,
            account.id, account.table_number, waiterName, cogsTotal, userNote, paymentStatus, linkedOrder.id]
        );
      } else {
        saleRow = await tx.get(
          `INSERT INTO {s}.orders
           (customer_id, items, subtotal, total, status, channel, source_channel, delivery, notes, payment_method, payment_breakdown,
            cash_received, cash_change, pos_session_id, delivery_fee, service_branch_id, service_branch_name,
            table_account_id, table_number, waiter_name, cogs_total, order_notes, payment_status)
           VALUES (NULL, $1, $2, $2, 'entregado', 'pos', 'pos', 'mesa', $3, $4, $5, $6, $7, $8, 0, $9, $10, $11, $12, $13, $14, $15, $16)
           RETURNING id, invoice_code, invoice_token`,
          [JSON.stringify(items), subtotal, notes, payment.method, JSON.stringify(payment.breakdown), payment.cashReceived || null,
            payment.cashChange || null, session.id, session.branch_id || null, session.branch_name || null,
            account.id, account.table_number, waiterName, cogsTotal, userNote, paymentStatus]
        );
      }
      if (!Number(linkedOrder?.branch_stock_applied) && await decrementBranchStockForSale(tx, session.branch_id, items)) {
        await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [saleRow.id]);
      }
      await tx.run(
        `UPDATE {s}.table_accounts
         SET items = $1, subtotal = $2, total = $2, status = 'closed', closed_session_id = $3,
             order_id = $4, closed_by = $5, closed_at = now(), updated_at = now()
         WHERE id = $6`,
        [JSON.stringify(items), subtotal, session.id, saleRow.id, req.user.username, account.id]
      );
      return { account, items, subtotal, payment, notes, orderNote: userNote, saleId: saleRow.id, invoiceCode: saleRow.invoice_code, invoiceToken: saleRow.invoice_token };
    });
    notifyPosActivity(req, {
      kind: 'pos_sale', orderId: result.saleId, total: result.subtotal,
      branchId: session.branch_id, branchName: session.branch_name,
      paymentMethod: result.payment.method, paymentBreakdown: result.payment.breakdown,
      channelLabel: saleChannelLabel({ tableNumber: result.account.table_number }), items: result.items,
    });
    const totals = await getSessionTotals(req.tdb, session.id);
    const rounds = await listTableRounds(req.tdb, [accountId]);
    res.json({
      ok: true,
      sale: {
        id: result.saleId,
        subtotal: result.subtotal,
        deliveryFee: 0,
        total: result.subtotal,
        items: result.items,
        paymentMethod: result.payment.method,
        paymentStatus: result.payment.method === 'credit' ? 'pending' : 'paid',
        paymentBreakdown: result.payment.breakdown,
        cashReceived: result.payment.cashReceived,
        cashChange: result.payment.cashChange,
        notes: result.orderNote,
        tableNumber: result.account.table_number,
        waiterName: result.account.waiter_name,
        rounds,
        invoiceCode: result.invoiceCode,
        invoiceToken: result.invoiceToken,
      },
      totals,
      expectedCash: expectedCashForSession(session, totals),
    });
  } catch (e) {
    if (e.statusCode === 400 || e.statusCode === 409 || e.message) return res.status(e.statusCode || 400).json({ error: e.message });
    next(e);
  }
});

router.get('/overview', async (req, res, next) => {
  try {
    const [categories, branches, allOpenSessions, products] = await Promise.all([
      req.tdb.all('SELECT id, name, sort FROM {s}.categories ORDER BY sort, name'),
      req.tdb.all('SELECT id, name, address, reference, active FROM {s}.branches WHERE active = 1 ORDER BY name'),
    // Sessiones activas de otras sucursales (para bloquear selección en admin)
      req.tdb.all(
      `SELECT id, branch_id, branch_name, opened_by,
              opening_amount::float AS opening_amount,
              to_char(opened_at AT TIME ZONE '${tenantTimeZone(req.tdb)}', 'DD Mon YYYY, HH24:MI') AS opened_at
       FROM {s}.pos_sessions ps
       WHERE status = 'open'
       ORDER BY ps.opened_at DESC`
      ),
      req.tdb.all(
      `SELECT p.id, p.category_id, p.name, p.description, p.price::float AS price, p.image, p.sale_days, p.barcode, p.sat_product_code,
              p.grocery_brand, p.grocery_presentation, p.grocery_unit, c.name AS category_name
       FROM {s}.products p
       LEFT JOIN {s}.categories c ON c.id = p.category_id
       WHERE p.pos_active = 1
       ORDER BY COALESCE(c.sort, 0), c.name NULLS FIRST, p.name`
      ),
    ]);
    const availableProducts = products.filter((product) => isProductAvailableToday(product, new Date(), tenantTimeZone(req.tdb)));
    const unavailableProducts = products.filter((product) => !isProductAvailableToday(product, new Date(), tenantTimeZone(req.tdb)))
      .map(({ id, name, barcode, sat_product_code }) => ({ id, name, barcode, sat_product_code }));
    const ctx = userSessionContext(req.user, req);
    const [extras, taxConfig, soldQtyByProduct, promotions, session, lastClosedSession, chatbotIntegrationEnabled, policy, barcodeSetting, dineInSkipIds] = await Promise.all([
      getProductExtrasMaps(req.tdb, availableProducts.map((p) => p.id)),
      loadProductTaxConfig(req.tdb),
      listSoldQtyByProduct(req.tdb),
      getActivePromotions(req.tdb, 'pos'),
      getOpenSession(req.tdb, ctx),
      getLastClosedSession(req.tdb, ctx),
      isChatbotPosIntegrationEnabled(req.tdb),
      getPosPolicy(req.tdb),
      getSetting(req.tdb, 'barcode_enabled', '0'),
      loadDineInSkipIds(req.tdb),
    ]);
    const { variantsMap, groupsMap } = extras;
    const barcodeEnabled = barcodeSetting === '1';
    const productsWithExtras = await Promise.all(availableProducts.map(async (p) => applyProductTaxToCatalogProduct({
      ...p,
      image: await resolveExistingPublicMediaPath(p.image),
      soldQty: Number(soldQtyByProduct.get(Number(p.id)) || 0),
      variants: variantsMap.get(p.id) || [],
      modifierGroups: groupsMap.get(p.id) || [],
    }, taxConfig)));
    const productsWithPromotions = decorateCatalogProducts(productsWithExtras, promotions);
    const [sessionTotals, tables, selfServiceOrders, creditSales, recentSales, recentMovements, deletedMovements] = await Promise.all([
      session ? getSessionTotals(req.tdb, session.id) : null,
      listRestaurantTables(req.tdb, session, false),
      listPendingSelfServiceOrders(req.tdb, session?.branch_id),
      listOpenCreditSales(req.tdb, session?.branch_id),
      listRecentSales(req.tdb, session?.id || null),
      listRecentMovements(req.tdb, session?.id || null),
      listDeletedMovements(req.tdb, session?.id || null),
    ]);
    const activeSession = session
      ? {
          ...session,
          totals: sessionTotals,
          expectedCash: expectedCashForSession(session, sessionTotals),
        }
      : null;

    // Sucursales bloqueadas por otras sesiones abiertas (distintas al usuario actual)
    const blockedBranchIds = allOpenSessions
      .filter((s) => s.branch_id && s.opened_by !== req.user.username)
      .map((s) => Number(s.branch_id));

    res.json({
      categories,
      branches,
      products: productsWithPromotions,
      unavailableProducts,
      productTax: taxConfig,
      barcodeEnabled,
      // Insumos marcados "no descontar al comer aquí": con al menos uno, la caja muestra el botón.
      dineInSkipCount: dineInSkipIds.size,
      activeSession,
      lastClosedSession,
      chatbotIntegrationEnabled,
      policy: {
        roundEditEnabled: policy.roundEditEnabled,
        roundEditRequirePin: policy.roundEditRequirePin,
        sameDayCancelEnabled: policy.sameDayCancelEnabled,
        cancelRequirePin: policy.cancelRequirePin,
        cashierCards: policy.cashierCards,
        closeRequireApproval: policy.closeRequireApproval,
        movementDeleteRequirePin: policy.movementDeleteRequirePin,
        cashierDeletePastExpenses: policy.cashierDeletePastExpenses,
        reprintEnabled: policy.reprintEnabled,
        reprintRequirePin: policy.reprintRequirePin,
        paymentChangeRequirePin: policy.paymentChangeRequirePin,
      },
      openSessions: allOpenSessions,
      tables,
      blockedBranchIds,
      selfServiceOrders,
      creditSales,
      recentSales,
      recentMovements,
      deletedMovements,
    });
  } catch (e) {
    next(e);
  }
});

router.get('/chatbot-orders', async (req, res, next) => {
  try {
    const enabled = await isChatbotPosIntegrationEnabled(req.tdb);
    if (!enabled) return res.status(403).json({ error: 'Activa la integración de pedidos chatbot en Mi negocio para usar esta función' });
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    const globalOrdersEnabled = await areGlobalChatbotPosOrdersEnabled(req.tdb);
    const restrictToSessionBranch = !globalOrdersEnabled && Boolean(session?.branch_id);

    const pageSize = 10;
    const safePage = Math.max(1, Number(req.query.page || 1) || 1);
    const countParams = [Array.from(CHATBOT_IMPORTABLE_STATUSES)];
    const branchFilter = restrictToSessionBranch
      ? ` AND COALESCE(o.service_branch_id, o.pickup_branch_id) = $2`
      : '';
    if (restrictToSessionBranch) countParams.push(Number(session.branch_id));

    const totalRow = await req.tdb.get(
      `SELECT COUNT(*)::int AS c
       FROM {s}.orders o
       WHERE o.channel IN ('chatbot', 'whatsapp')
         AND o.status = ANY($1::text[])
         ${branchFilter}
         AND (COALESCE(o.scheduled_for, o.created_at) AT TIME ZONE '${req.timezone}')::date = (now() AT TIME ZONE '${req.timezone}')::date`,
      countParams
    );
    const total = Number(totalRow?.c || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const boundedPage = Math.min(safePage, totalPages);
    const offset = (boundedPage - 1) * pageSize;

    const rowParams = [Array.from(CHATBOT_IMPORTABLE_STATUSES)];
    let limitIndex = 2;
    let offsetIndex = 3;
    if (restrictToSessionBranch) {
      rowParams.push(Number(session.branch_id));
      limitIndex = 3;
      offsetIndex = 4;
    }
    rowParams.push(pageSize, offset);

    const rows = await req.tdb.all(
      `SELECT o.id, o.items, o.total::float AS total, o.status, o.delivery, o.notes, o.order_notes, o.payment_method,
              o.payment_breakdown, o.source_channel, o.pickup_branch_name, o.customer_location_text, o.customer_location_resolved,
              o.receiving_mode_label, o.receiving_mode_behavior, o.delivery_address, o.delivery_neighborhood, o.delivery_reference,
              o.service_branch_id, o.service_branch_name, o.scheduled_for,
              to_char(o.scheduled_for AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS scheduled_for_label,
              to_char(o.created_at AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS created_at,
              c.name_enc, c.phone_enc, c.address_enc
       FROM {s}.orders o
       LEFT JOIN {s}.customers c ON c.id = o.customer_id
       WHERE o.channel IN ('chatbot', 'whatsapp')
         AND o.status = ANY($1::text[])
         ${branchFilter}
         AND (COALESCE(o.scheduled_for, o.created_at) AT TIME ZONE '${req.timezone}')::date = (now() AT TIME ZONE '${req.timezone}')::date
       ORDER BY o.id ASC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      rowParams
    );

    const result = rows.map((row) => ({
      id: row.id,
      total: n(row.total),
      status: row.status,
      delivery: row.delivery,
      payment_method: row.payment_method || 'cash',
      payment_breakdown: parseJsonObject(row.payment_breakdown),
      source_channel: row.source_channel || '',
      notes: row.order_notes || '',
      pickup_branch_name: row.pickup_branch_name,
      service_branch_id: row.service_branch_id,
      service_branch_name: row.service_branch_name,
      receiving_mode_label: row.receiving_mode_label || '',
      receiving_mode_behavior: row.receiving_mode_behavior || (row.delivery === 'domicilio' ? 'delivery' : 'branch'),
      customer_location_text: row.customer_location_text,
      customer_location_resolved: row.customer_location_resolved,
      delivery_address: row.delivery_address || decrypt(row.address_enc) || '',
      delivery_neighborhood: row.delivery_neighborhood || '',
      delivery_reference: row.delivery_reference || ((row.receiving_mode_behavior === 'delivery' || row.delivery === 'domicilio') ? row.notes : '') || '',
      created_at: row.created_at,
      scheduled_for: row.scheduled_for,
      scheduled_for_label: row.scheduled_for_label || '',
      customer_name: decrypt(row.name_enc) || 'Cliente',
      customer_phone: decrypt(row.phone_enc) || '',
      items: JSON.parse(row.items || '[]'),
    }));

    res.json({ rows: result, page: boundedPage, pageSize, total, totalPages, sessionBranchName: session?.branch_name || '' });
  } catch (e) {
    next(e);
  }
});

// Aviso de pedidos nuevos para la pantalla del POS: mismos criterios que la lista «Pedidos chatbot»
// (canal chatbot/whatsapp —incluye los de la tienda web—, estado activo, día de operación y sucursal de la
// caja abierta), pero sólo con lo necesario para avisar. La pantalla lo consulta sin abrir la lista.
const CHATBOT_ALERT_LIMIT = 30;
router.get('/chatbot-orders/alerts', async (req, res, next) => {
  try {
    const enabled = await isChatbotPosIntegrationEnabled(req.tdb);
    if (!enabled) return res.json({ enabled: false, rows: [], total: 0 });
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.json({ enabled: true, hasSession: false, rows: [], total: 0 });
    const globalOrdersEnabled = await areGlobalChatbotPosOrdersEnabled(req.tdb);
    const restrictToSessionBranch = !globalOrdersEnabled && Boolean(session.branch_id);

    const params = [Array.from(CHATBOT_IMPORTABLE_STATUSES)];
    let branchFilter = '';
    if (restrictToSessionBranch) {
      params.push(Number(session.branch_id));
      branchFilter = ' AND COALESCE(o.service_branch_id, o.pickup_branch_id) = $2';
    }
    const where = `o.channel IN ('chatbot', 'whatsapp')
         AND o.status = ANY($1::text[])
         ${branchFilter}
         AND (COALESCE(o.scheduled_for, o.created_at) AT TIME ZONE '${req.timezone}')::date = (now() AT TIME ZONE '${req.timezone}')::date`;

    const totalRow = await req.tdb.get(`SELECT COUNT(*)::int AS c FROM {s}.orders o WHERE ${where}`, params);
    const rows = await req.tdb.all(
      `SELECT o.id, o.items, o.total::float AS total, o.status, o.delivery, o.receiving_mode_label, o.receiving_mode_behavior,
              o.pickup_branch_name, o.service_branch_name, o.source_channel, o.channel,
              to_char(o.scheduled_for AT TIME ZONE '${req.timezone}', 'DD/MM, HH24:MI') AS scheduled_for_label,
              (o.scheduled_for IS NOT NULL AND o.scheduled_for <= now() + interval '30 minutes') AS due_soon,
              c.name_enc
       FROM {s}.orders o
       LEFT JOIN {s}.customers c ON c.id = o.customer_id
       WHERE ${where}
       ORDER BY o.id ASC
       LIMIT ${CHATBOT_ALERT_LIMIT}`,
      params
    );

    res.json({
      enabled: true,
      hasSession: true,
      branchName: session.branch_name || '',
      total: Number(totalRow?.c || 0),
      rows: rows.map((row) => {
        const items = parseJsonArray(row.items);
        return {
          id: Number(row.id),
          total: n(row.total),
          status: row.status,
          delivery: row.delivery,
          receiving_mode_label: row.receiving_mode_label || '',
          receiving_mode_behavior: row.receiving_mode_behavior || (row.delivery === 'domicilio' ? 'delivery' : 'branch'),
          pickup_branch_name: row.pickup_branch_name,
          service_branch_name: row.service_branch_name,
          source_channel: row.source_channel || '',
          channel: row.channel,
          scheduled_for_label: row.scheduled_for_label || '',
          due_soon: row.due_soon === true,
          customer_name: decrypt(row.name_enc) || 'Cliente',
          items_count: items.reduce((sum, item) => sum + (Number(item?.qty) || 0), 0),
        };
      }),
    });
  } catch (e) {
    next(e);
  }
});

router.post('/chatbot-orders/:id/import', async (req, res, next) => {
  try {
    const enabled = await isChatbotPosIntegrationEnabled(req.tdb);
    if (!enabled) return res.status(403).json({ error: 'Activa la integración de pedidos chatbot en Mi negocio para usar esta función' });

    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja antes de importar pedidos chatbot al POS' });

    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Pedido de chatbot inválido' });

    const sourceOrder = await loadChatbotOrderForImport(req.tdb, id);
    if (!sourceOrder) return res.status(404).json({ error: 'No se encontró el pedido de chatbot' });
    if (!['chatbot', 'whatsapp'].includes(sourceOrder.channel)) return res.status(409).json({ error: 'Este pedido ya fue integrado al POS' });
    const globalOrdersEnabled = await areGlobalChatbotPosOrdersEnabled(req.tdb);
    const assignedBranchId = Number(sourceOrder.service_branch_id || sourceOrder.pickup_branch_id || 0);
    if (!globalOrdersEnabled && session.branch_id && assignedBranchId > 0 && assignedBranchId !== Number(session.branch_id)) {
      return res.status(409).json({ error: `Este pedido corresponde a la sucursal ${sourceOrder.service_branch_name || 'asignada'} y no a la caja abierta.` });
    }
    if (!CHATBOT_IMPORTABLE_STATUSES.has(sourceOrder.status)) {
      return res.status(409).json({ error: 'Solo puedes integrar pedidos chatbot activos (no cancelados ni entregados)' });
    }

    const isToday = await req.tdb.get(
      `SELECT 1 AS ok
       FROM {s}.orders
       WHERE id = $1
         AND (COALESCE(scheduled_for, created_at) AT TIME ZONE '${req.timezone}')::date = (now() AT TIME ZONE '${req.timezone}')::date
       LIMIT 1`,
      [id]
    );
    if (!isToday) {
      return res.status(409).json({ error: 'Solo puedes pasar a caja pedidos del día de operación' });
    }

    const sourceItems = JSON.parse(sourceOrder.items || '[]');
    if (!Array.isArray(sourceItems) || !sourceItems.length) {
      return res.status(400).json({ error: 'El pedido no tiene productos para cobrar en caja' });
    }

    const costedSourceItems = await attachCostsToExistingItems(req.tdb, sourceItems);
    const cogsTotal = itemsCost(costedSourceItems);
    const isDineInOrder = sourceOrder.delivery === 'comer_sucursal';

    if (isDineInOrder) {
      const tableId = Number(req.body?.tableId || 0);
      const waiterName = String(req.body?.waiterName || req.user?.displayName || req.user?.username || '').trim().slice(0, 80);
      if (!Number.isInteger(tableId) || tableId <= 0) {
        return res.status(400).json({ error: 'Selecciona una mesa disponible para abrir la cuenta', requiresTable: true });
      }
      if (!waiterName) return res.status(400).json({ error: 'Escribe el nombre del mesero' });

      const customerName = (decrypt(sourceOrder.name_enc) || 'Cliente').trim().slice(0, 100);
      const customerPhone = (decrypt(sourceOrder.phone_enc) || '').trim().slice(0, 40);
      const subtotal = n(costedSourceItems.reduce((sum, item) => sum + n(item.price) * Number(item.qty || 0), 0));
      const tableResult = await req.tdb.tx(async (tx) => {
        const table = await tx.get(
          'SELECT * FROM {s}.restaurant_tables WHERE id = $1 AND enabled = 1 FOR UPDATE',
          [tableId]
        );
        if (!table) throw Object.assign(new Error('La mesa seleccionada no está disponible'), { statusCode: 404 });
        const sessionBranchId = Number(session.branch_id || 0);
        if (Number(table.branch_id || 0) !== 0 && Number(table.branch_id) !== sessionBranchId) {
          throw Object.assign(new Error('La mesa seleccionada pertenece a otra sucursal'), { statusCode: 409 });
        }
        const occupied = await tx.get(
          `SELECT id FROM {s}.table_accounts WHERE table_id = $1 AND branch_id = $2 AND status = 'open' LIMIT 1`,
          [tableId, sessionBranchId]
        );
        if (occupied) throw Object.assign(new Error('La mesa ya tiene una cuenta abierta'), { statusCode: 409 });

        const account = await tx.get(
          `INSERT INTO {s}.table_accounts
           (table_id, table_number, table_label, branch_id, waiter_name, customer_name, customer_phone,
            source_channel, items, subtotal, total, opened_session_id, order_id, opened_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'chatbot',$8,$9,$9,$10,$11,$12)
           RETURNING *`,
          [table.id, table.table_number, table.label || '', sessionBranchId, waiterName, customerName, customerPhone,
            JSON.stringify(costedSourceItems), subtotal, session.id, id, req.user.username]
        );
        const roundNote = String(sourceOrder.order_notes || '').trim().slice(0, 180);
        const round = await tx.get(
          `INSERT INTO {s}.table_rounds (account_id, round_number, items, subtotal, notes, created_by)
           VALUES ($1,1,$2,$3,$4,$5) RETURNING id`,
          [account.id, JSON.stringify(costedSourceItems), subtotal, roundNote, req.user.username]
        );
        const moved = await tx.run(
          `UPDATE {s}.orders
           SET channel = 'table_account', source_channel = CASE WHEN source_channel = 'web' THEN 'web' ELSE 'chatbot' END,
               status = 'preparando', service_branch_id = $1, service_branch_name = $2,
               items = $3, cogs_total = $4, table_account_id = $5, table_number = $6, waiter_name = $7
           WHERE id = $8 AND channel IN ('chatbot', 'whatsapp') AND status = ANY($9::text[])
           RETURNING id`,
          [session.branch_id || null, session.branch_name || null, JSON.stringify(costedSourceItems), cogsTotal,
            account.id, table.table_number, waiterName, id, Array.from(CHATBOT_IMPORTABLE_STATUSES)]
        );
        if (!moved.rowCount) throw Object.assign(new Error('El pedido ya no está disponible para abrirlo en mesa'), { statusCode: 409 });
        if (!Number(sourceOrder.branch_stock_applied) && await decrementBranchStockForSale(tx, session.branch_id, costedSourceItems)) {
          await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [id]);
        }
        return { accountId: account.id, roundId: round.id, tableNumber: table.table_number };
      });

      const account = await getTableAccountWithRounds(req.tdb, tableResult.accountId);
      return res.json({
        ok: true,
        openedInTable: true,
        orderId: id,
        account,
        round: account?.rounds?.find((round) => Number(round.id) === Number(tableResult.roundId)) || null,
        totals: await getSessionTotals(req.tdb, session.id),
      });
    }

    const customPaymentMethods = parseCustomPaymentMethods(await getSetting(req.tdb, 'custom_payment_methods_json', '[]'));
    const customPaymentMethod = customPaymentMethods.find((item) => item.id === sourceOrder.payment_method);
    const paymentMethod = PAYMENT_METHODS.has(sourceOrder.payment_method) || isCustomPaymentMethod(sourceOrder.payment_method)
      ? sourceOrder.payment_method
      : 'cash';
    const paymentBreakdown = paymentBreakdownForMethod(paymentMethod, sourceOrder.total);
    if (isCustomPaymentMethod(paymentMethod)) {
      paymentBreakdown.customLabel = customPaymentMethod?.label || parseJsonObject(sourceOrder.payment_breakdown).customLabel || 'Medio personalizado';
    }
    keepTransferSource(paymentMethod, paymentBreakdown, parseJsonObject(sourceOrder.payment_breakdown));
    const mergedNote = chatbotSummaryNote(sourceOrder);
    const deliveryAddress = String(sourceOrder.delivery_address || decrypt(sourceOrder.address_enc) || '').trim().slice(0, 300);
    const deliveryNeighborhood = String(sourceOrder.delivery_neighborhood || '').trim().slice(0, 160);
    const deliveryReference = String(sourceOrder.delivery_reference || ((sourceOrder.receiving_mode_behavior === 'delivery' || sourceOrder.delivery === 'domicilio') ? sourceOrder.notes : '') || '').trim().slice(0, 240);

    const update = await req.tdb.tx(async (tx) => {
      const claimed = await tx.run(
        `UPDATE {s}.orders
         SET channel = 'pos',
             source_channel = CASE WHEN source_channel = 'web' THEN 'web' ELSE 'chatbot' END,
             status = 'entregado',
             pos_session_id = $1,
             payment_method = $2,
             payment_breakdown = $3,
             service_branch_id = $7,
             service_branch_name = $8,
             items = $9,
             cogs_total = $10,
             delivery_address = $11,
             delivery_neighborhood = $12,
             delivery_reference = $13,
             cash_received = CASE WHEN $2 = 'cash' THEN total ELSE NULL END,
             cash_change = 0,
             notes = CASE
               WHEN COALESCE(notes, '') = '' THEN $4
               ELSE notes || E'\n\n' || $4
             END
         WHERE id = $5
           AND channel IN ('chatbot', 'whatsapp')
           AND status = ANY($6::text[])
           AND (COALESCE(scheduled_for, created_at) AT TIME ZONE '${req.timezone}')::date = (now() AT TIME ZONE '${req.timezone}')::date
         RETURNING id, total::float AS total, payment_method, payment_breakdown, cash_received::float AS cash_received,
                   cash_change::float AS cash_change, notes, order_notes, items,
                   to_char(created_at AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS created_at`,
        [session.id, paymentMethod, JSON.stringify(paymentBreakdown), mergedNote, id, Array.from(CHATBOT_IMPORTABLE_STATUSES), session.branch_id || null, session.branch_name || null, JSON.stringify(costedSourceItems), cogsTotal, deliveryAddress, deliveryNeighborhood, deliveryReference]
      );
      if (!claimed.rowCount) {
        throw Object.assign(new Error('El pedido ya no está disponible para integrarse al POS'), { statusCode: 409 });
      }
      if (!Number(sourceOrder.branch_stock_applied) && await decrementBranchStockForSale(tx, session.branch_id, costedSourceItems)) {
        await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [id]);
      }
      return claimed;
    });

    const saleRow = await req.tdb.get(
      `SELECT id, invoice_code, invoice_token, subtotal::float AS subtotal, total::float AS total, delivery_fee::float AS delivery_fee,
              status, payment_method, payment_breakdown, cash_received::float AS cash_received,
              cash_change::float AS cash_change, notes, order_notes, items, delivery, receiving_mode_label, receiving_mode_behavior,
              delivery_address, delivery_neighborhood, delivery_reference, source_channel,
              to_char(created_at AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS created_at
       FROM {s}.orders
       WHERE id = $1`,
      [id]
    );

    const totals = await getSessionTotals(req.tdb, session.id);
    res.json({
      ok: true,
      sale: {
        ...saleRow,
        notes: saleRow.order_notes || '',
        subtotal: Number(saleRow.subtotal || saleRow.total || 0),
        deliveryFee: Number(saleRow.delivery_fee || 0),
        items: JSON.parse(saleRow.items || '[]'),
        payment_breakdown: saleRow.payment_breakdown ? JSON.parse(saleRow.payment_breakdown) : null,
      },
      totals,
      expectedCash: expectedCashForSession(session, totals),
      recentSales: await listRecentSales(req.tdb, session.id),
    });
  } catch (e) {
    console.error('[pos][chatbot-import] error:', e?.message || e);
    if (e?.statusCode) return res.status(e.statusCode).json({ error: e.message });
    if (e?.code === '23505') return res.status(409).json({ error: 'La mesa ya tiene una cuenta abierta' });
    return res.status(500).json({ error: e?.message || 'No se pudo pasar el pedido a caja' });
  }
});

router.get('/sales-history', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    const page = Number(req.query.page || 1);
    const filter = String(req.query.filter || 'today').trim();
    const startDate = normalizeIsoDate(req.query.startDate);
    const endDate = normalizeIsoDate(req.query.endDate);
    if (req.query.startDate && !startDate) throw badRequest('La fecha inicial no es válida');
    if (req.query.endDate && !endDate) throw badRequest('La fecha final no es válida');
    const data = await listSalesHistoryPage(req.tdb, { page, filter, startDate, endDate, branchId: session?.branch_id || null });
    res.json(data);
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    next(e);
  }
});

router.get('/credits', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.json({ rows: [], total: 0, amount: 0 });
    const rows = await listOpenCreditSales(req.tdb, session.branch_id);
    res.json({
      rows,
      total: rows.length,
      amount: n(rows.reduce((sum, row) => sum + Number(row.total || 0), 0)),
    });
  } catch (e) { next(e); }
});

// Con cuánto se cerró el turno anterior de esta sucursal, para que quien abre lo reciba y firme.
router.get('/session/handover', async (req, res, next) => {
  try {
    const branchId = req.user.role === 'cashier' ? Number(req.user.branchId || 0) : Number(req.query.branchId || 0);
    res.set('Cache-Control', 'no-store');
    res.json({ reference: await loadHandoverReference(req.tdb, branchId, tenantTimeZone(req.tdb)) });
  } catch (e) { next(e); }
});

router.post('/session/open', async (req, res, next) => {
  try {
    let openingAmount = n(req.body?.openingAmount);
    const notes = String(req.body?.notes || '').trim().slice(0, 240);
    const branchIdRaw = req.user.role === 'cashier' ? Number(req.user.branchId || 0) : Number(req.body?.branchId);
    const activeBranches = await req.tdb.all('SELECT id, name FROM {s}.branches WHERE active = 1 ORDER BY name');
    const selectedBranch = Number.isInteger(branchIdRaw) && branchIdRaw > 0
      ? activeBranches.find((branch) => Number(branch.id) === branchIdRaw)
      : null;
    if (activeBranches.length && !selectedBranch) {
      return res.status(400).json({ error: 'Selecciona la sucursal para abrir la caja' });
    }

    await ensureHandoverSchema(req.tdb);
    // Las comprobaciones y el alta van juntas y bajo candado: dos aperturas simultáneas (doble clic,
    // dos pestañas) se atienden una tras otra y la segunda ve la caja que abrió la primera.
    const opened = await req.tdb.tx(async (tx) => {
      await lockSubmission(tx, ['session-open', tx.schema, selectedBranch?.id || 0, req.user.role === 'cashier' ? '' : (req.user.username || '')]);

      // Verificar que el usuario no tenga ya una caja abierta
      const myExisting = await getOpenSession(tx, req.user.role === 'cashier'
        ? { forBranchId: req.user.branchId || null }
        : { forUsername: req.user.username || null });
      if (myExisting) return { error: 'Ya tienes una caja abierta' };

      // Verificar que la sucursal no esté ya tomada por otro usuario
      if (selectedBranch) {
        const branchConflict = await tx.get(
          `SELECT id, opened_by FROM {s}.pos_sessions WHERE status = 'open' AND branch_id = $1 LIMIT 1`,
          [selectedBranch.id]
        );
        if (branchConflict) {
          return {
            error: `La sucursal "${selectedBranch.name}" ya tiene una caja abierta (por ${branchConflict.opened_by}). Debe cerrarse antes de abrirla desde aquí.`,
          };
        }
      }

      // Si hubo un cierre antes, quien abre tiene que firmar lo que recibe.
      const reference = await loadHandoverReference(tx, selectedBranch?.id || 0, tenantTimeZone(req.tdb));
      const handover = reference ? readHandover(req.body, reference, POS_MAX_AMOUNT) : null;
      if (handover) openingAmount = handover.openingAmount;

      const inserted = await tx.get(
        `INSERT INTO {s}.pos_sessions (status, opening_amount, branch_id, branch_name, notes, opened_by)
         VALUES ('open', $1, $2, $3, $4, $5)
         RETURNING id`,
        [openingAmount, selectedBranch?.id || null, selectedBranch?.name || null, notes, req.user.username]
      );
      if (handover) await saveHandover(tx, inserted.id, reference, handover);
      return inserted;
    });
    if (opened.error) return res.status(409).json({ error: opened.error });
    const row = opened;
    const session = await getOpenSession(req.tdb, selectedBranch
      ? { forBranchId: selectedBranch.id }
      : userSessionContext(req.user, req));
    res.json({ ok: true, sessionId: row.id, activeSession: { ...session, totals: await getSessionTotals(req.tdb, row.id), expectedCash: openingAmount } });
  } catch (e) {
    if (e.statusCode) return res.status(e.statusCode).json({ error: e.message, errorCode: e.errorCode });
    next(e);
  }
});

router.post('/session/close-approval', async (req, res, next) => {
  try {
    const policy = await getPosPolicy(req.tdb);
    if (req.user.role !== 'cashier' || !policy.closeRequireApproval) return res.status(403).json({ error: 'Esta caja no requiere autorización remota' });
    if (!policy.pinHash) return res.status(409).json({ error: 'El dueño debe configurar un NIP en Mi negocio' });
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(409).json({ error: 'No hay una caja abierta' });
    const rawAmount = Number(req.body?.closingAmount);
    if (req.body?.closingAmount === null || req.body?.closingAmount === '' || !Number.isFinite(rawAmount) || rawAmount < 0) return res.status(400).json({ error: 'Escribe el efectivo contado' });
    const closingAmount = n(rawAmount);
    const notes = String(req.body?.notes || '').trim().slice(0, 240);
    const totals = await getSessionTotals(req.tdb, session.id);
    const snapshot = JSON.stringify({ openingAmount: session.opening_amount, expectedAmount: expectedCashForSession(session, totals), totals });
    const token = crypto.randomBytes(32).toString('hex');
    const approval = await req.tdb.tx(async (tx) => {
      await tx.run("UPDATE {s}.pos_close_approvals SET status='replaced' WHERE session_id=$1 AND status IN ('pending','approved')", [session.id]);
      return tx.get(`INSERT INTO {s}.pos_close_approvals (session_id, token_hash, snapshot_json, closing_amount, notes, requested_by, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,now()+interval '30 minutes') RETURNING id, expires_at`,
      [session.id, closeTokenHash(token), snapshot, closingAmount, notes, req.user.username]);
    });
    const baseUrl = String(process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '') || `${req.protocol}://${req.get('host')}`;
    const link = `${baseUrl}/autorizar-cierre/${encodeURIComponent(req.tenant.slug)}/${token}`;
    res.json({ id: approval.id, status: 'pending', expiresAt: approval.expires_at, link });
  } catch (e) { next(e); }
});

router.get('/session/close-approval/status', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.json({ status: 'closed' });
    const approval = await req.tdb.get('SELECT id, status, expires_at, closing_amount::float AS closing_amount, notes FROM {s}.pos_close_approvals WHERE session_id=$1 ORDER BY id DESC LIMIT 1', [session.id]);
    if (!approval) return res.json({ status: 'none' });
    res.json({ id: approval.id, status: new Date(approval.expires_at).getTime() <= Date.now() ? 'expired' : approval.status,
      closingAmount: approval.closing_amount, notes: approval.notes });
  } catch (e) { next(e); }
});

router.post('/session/close', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'No hay una caja abierta' });
    const pendingPointPayment = await req.tdb.get(
      `SELECT p.id,o.self_service_folio
       FROM {s}.self_service_payments p JOIN {s}.orders o ON o.id=p.order_id
       WHERE p.pos_session_id=$1 AND p.status IN ('creating','created','at_terminal','action_required')
       ORDER BY p.id DESC LIMIT 1`,
      [session.id]
    );
    if (pendingPointPayment) {
      return res.status(409).json({
        error: `Hay un autocobro Mercado Pago en proceso (${pendingPointPayment.self_service_folio || pendingPointPayment.id}). Espera a que termine antes de cerrar caja.`,
      });
    }
    const rawAmount = Number(req.body?.closingAmount);
    if (req.body?.closingAmount === null || req.body?.closingAmount === '' || !Number.isFinite(rawAmount) || rawAmount < 0) return res.status(400).json({ error: 'Escribe el efectivo contado' });
    const closingAmount = n(rawAmount);
    const notes = String(req.body?.notes || '').trim().slice(0, 240);
    const policy = await getPosPolicy(req.tdb);
    const closeResult = await req.tdb.tx(async (tx) => {
      const locked = await tx.get("SELECT id, status, opening_amount::float AS opening_amount FROM {s}.pos_sessions WHERE id=$1 FOR UPDATE", [session.id]);
      if (!locked || locked.status !== 'open') throw Object.assign(new Error('La caja ya está cerrada'), { statusCode: 409 });
      const totals = await getSessionTotals(tx, session.id);
      const expectedAmount = expectedCashForSession(locked, totals);
      if (req.user.role === 'cashier' && policy.closeRequireApproval) {
        const approval = await tx.get("SELECT * FROM {s}.pos_close_approvals WHERE session_id=$1 ORDER BY id DESC LIMIT 1 FOR UPDATE", [session.id]);
        if (!approval || approval.status !== 'approved' || new Date(approval.expires_at).getTime() <= Date.now()) {
          throw Object.assign(new Error('Solicita y espera la autorización del dueño para cerrar'), { statusCode: 409 });
        }
        if (Number(approval.closing_amount) !== closingAmount || approval.notes !== notes ||
          approval.snapshot_json !== JSON.stringify({ openingAmount: locked.opening_amount, expectedAmount, totals })) {
          throw Object.assign(new Error('El corte cambió desde la autorización. Solicita una nueva.'), { statusCode: 409 });
        }
        await tx.run("UPDATE {s}.pos_close_approvals SET status='used', used_at=now() WHERE id=$1", [approval.id]);
      }
      const differenceAmount = n(closingAmount - expectedAmount);
      await tx.run(
      `UPDATE {s}.pos_sessions
       SET status = 'closed', closing_amount = $1, expected_amount = $2, difference_amount = $3,
           notes = CASE WHEN COALESCE(notes, '') = '' THEN $4 ELSE notes || E'\n' || $4 END,
           closed_by = $5, closed_at = now()
       WHERE id = $6`,
      [closingAmount, expectedAmount, differenceAmount, notes, req.user.username, session.id]
      );
      return { totals, expectedAmount, differenceAmount };
    });
    const closed = await getLastClosedSession(req.tdb, userSessionContext(req.user, req));
    res.json({
      ok: true,
      closedSession: closed,
      totals: closeResult.totals,
      expectedAmount: closeResult.expectedAmount,
      closingAmount,
      differenceAmount: closeResult.differenceAmount,
    });
  } catch (e) {
    next(e);
  }
});

router.get('/expense-categories', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const rows = await req.tdb.all('SELECT id, name FROM {s}.expense_categories WHERE active=TRUE ORDER BY name');
    res.json({ categories: rows.map((row) => ({ id: Number(row.id), name: row.name, active: true, payroll: isPayrollCategoryName(row.name) })) });
  } catch (error) { next(error); }
});

// Empleados del reloj checador que pueden recibir adelantos de nómina desde la caja.
router.get('/payroll-employees', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const branchId = req.user.role === 'cashier' ? Number(req.user.branchId || 0) : 0;
    res.json({ employees: await listAdvanceEmployees(req.tdb, { branchId }) });
  } catch (error) { next(error); }
});

// La caja pide autorización para un adelanto que rebasa el límite que fijó el dueño en el reloj checador.
// El dueño la ve allá, la aprueba y le dicta una clave de un solo uso. Aquí sólo nace la solicitud.
router.post('/payroll-advance/request', async (req, res, next) => {
  try {
    if (req.user.role === 'owner') return res.status(400).json({ error: 'El administrador no necesita autorización' });
    const amount = n(req.body?.amount);
    if (amount <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a cero' });
    const resolved = await resolveAdvanceEmployee(req.tdb, req.body?.employeeId, { branchId: req.user.role === 'cashier' ? Number(req.user.branchId || 0) : 0 });
    if (resolved.error || !resolved.employee) return res.status(400).json({ error: resolved.error || 'Selecciona al empleado que recibe el adelanto de nómina' });
    const policy = await loadAdvancePolicy(req.tdb);
    if (!policy.enabled) return res.status(409).json({ error: 'Los candados de adelantos no están activos' });
    const standing = await advanceStanding(req.tdb, {
      employeeId: resolved.employee.id, timezone: tenantTimeZone(req.tdb), policy, config: await loadClockConfig(req.tdb),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date || '')) ? String(req.body.date) : null,
    });
    const verdict = evaluateAdvance({ policy, salary: standing.salary, accumulated: standing.accumulated, amount });
    if (verdict.status !== 'blocked') return res.status(409).json({ error: 'Este adelanto no necesita autorización' });
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    const branchId = Number(session?.branch_id || req.user.branchId || 0) || null;
    const branch = session?.branch_name ? { name: session.branch_name }
      : branchId ? await req.tdb.get('SELECT name FROM {s}.branches WHERE id = $1', [branchId]) : null;
    await ensureAdvanceAuthSchema(req.tdb);
    const created = await createAuthorizationRequest(req.tdb, {
      employee: resolved.employee, amount, standing, policy, requestedBy: req.user.username,
      session: { branch_id: branchId, branch_name: branch?.name || '' },
    });
    // Aviso al dueño; si el push falla la solicitud sigue ahí esperando en el reloj checador.
    sendTenantPush(req.tenant.slug, {
      title: 'Autoriza un adelanto de nómina',
      body: `${branch?.name || 'Una caja'}: ${req.user.username} pide $${amount.toFixed(2)} para ${resolved.employee.name}`,
      slug: req.tenant.slug, event: 'advance_auth', tag: `advance-auth-${created.id}`, url: '/app#checador',
    }, { ttl: 3600, urgency: 'high', kind: 'advance_auth', audience: 'owners' }).catch(() => {});
    res.json({ id: Number(created.id), status: 'pending', expiresAt: created.expires_at });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

// Estado de la solicitud (sin la clave): la caja sólo sabe si ya la autorizaron, rechazaron o venció.
router.get('/payroll-advance/request/:id', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Solicitud inválida' });
    await ensureAdvanceAuthSchema(req.tdb);
    const row = await req.tdb.get(
      'SELECT id, status, expires_at FROM {s}.payroll_advance_authorizations WHERE id = $1 AND requested_by = $2',
      [id, req.user.username]
    );
    if (!row) return res.status(404).json({ error: 'La solicitud no existe' });
    res.json({ id: Number(row.id), status: advanceAuthStatus(row), expiresAt: row.expires_at });
  } catch (error) { next(error); }
});

router.get('/payment-reconciliation/:method', async (req, res, next) => {
  try {
    const method = String(req.params.method || '').trim();
    if (!['card', 'transfer', 'platform'].includes(method) && !isCustomPaymentMethod(method)) {
      return res.status(400).json({ error: 'Medio de pago inválido' });
    }
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja para consultar la conciliación' });
    const rows = await req.tdb.all(
      `SELECT id, invoice_code, payment_method, payment_breakdown,
              (total-COALESCE(sar_credit_adjustment_total,0))::float AS effective_total,
              to_char((CASE WHEN credit_paid_session_id=$1 THEN COALESCE(credit_paid_at,created_at) ELSE created_at END)
                AT TIME ZONE '${tenantTimeZone(req.tdb)}', 'DD Mon YYYY, HH24:MI') AS paid_at
       FROM {s}.orders
       WHERE channel='pos' AND status!='cancelado' AND COALESCE(payment_status,'paid')='paid'
         AND ((pos_session_id=$1 AND credit_paid_session_id IS NULL) OR credit_paid_session_id=$1)
       ORDER BY COALESCE(credit_paid_at,created_at) DESC, id DESC`,
      [session.id]
    );
    const customMethods = isCustomPaymentMethod(method)
      ? parseCustomPaymentMethods(await getSetting(req.tdb, 'custom_payment_methods_json', '[]')) : [];
    const transactions = rows.flatMap((row) => {
      const breakdown = parseJsonObject(row.payment_breakdown);
      const amount = row.payment_method === method ? n(row.effective_total)
        : row.payment_method === 'mixed' && !isCustomPaymentMethod(method) ? n(breakdown[method]) : 0;
      if (amount <= 0) return [];
      const prov = method === 'platform'
        ? (normalizePlatformProvider(breakdown.platformProvider || breakdown.platform_provider) || 'other')
        : null;
      return [{ orderId: Number(row.id), ticket: row.invoice_code || `#${row.id}`,
        paidAt: row.paid_at, amount, mixed: row.payment_method === 'mixed',
        cardType: method === 'card' ? (['debit', 'credit'].includes(breakdown.cardType) ? breakdown.cardType : 'unknown') : null,
        transferSource: method === 'transfer' ? breakdown.transferSource || null : null,
        platformProvider: prov,
        platformLabel: prov && prov !== 'other' ? platformProviderLabel(prov) : (method === 'platform' ? 'Plataforma general' : null) }];
    });
    const total = n(transactions.reduce((sum, row) => sum + row.amount, 0));
    const groups = method === 'card'
      ? ['debit', 'credit', 'unknown'].map((type) => {
          const matching = transactions.filter((row) => row.cardType === type);
          return { type, count: matching.length, total: n(matching.reduce((sum, row) => sum + row.amount, 0)) };
        })
      : method === 'platform'
        ? [...PLATFORM_PROVIDERS.map((p) => p.id), 'other'].map((type) => {
            const matching = transactions.filter((row) => row.platformProvider === type);
            return {
              type,
              label: type === 'other' ? 'Sin rubro específico' : platformProviderLabel(type),
              count: matching.length,
              total: n(matching.reduce((sum, row) => sum + row.amount, 0)),
            };
          })
        : [];
    const storedLabel = rows.find((row) => row.payment_method === method && parseJsonObject(row.payment_breakdown).customLabel);
    const label = method === 'card' ? 'Tarjeta' : method === 'transfer' ? 'Transferencia'
      : method === 'platform' ? 'Plataforma'
        : customMethods.find((item) => item.id === method)?.label || parseJsonObject(storedLabel?.payment_breakdown).customLabel || 'Medio local';
    res.set('Cache-Control', 'no-store');
    res.json({ method, label, sessionId: Number(session.id), branchName: session.branch_name || 'Sin sucursal',
      count: transactions.length, total, groups, transactions });
  } catch (error) { next(error); }
});

router.post('/movements', async (req, res, next) => {
  try {
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre una caja antes de registrar movimientos' });
    const kind = String(req.body?.kind || '').trim();
    const amount = n(req.body?.amount);
    const note = String(req.body?.note || '').trim().slice(0, 240);
    if (!MOVEMENT_KINDS.has(kind)) return res.status(400).json({ error: 'Tipo de movimiento inválido' });
    if (amount <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a cero' });
    let category = null;
    let employee = null;
    if (kind === 'expense') {
      const categoryId = Number(req.body?.categoryId);
      if (!Number.isSafeInteger(categoryId) || categoryId <= 0) return res.status(400).json({ error: 'Selecciona una categoría de gasto' });
      category = await req.tdb.get('SELECT id, name FROM {s}.expense_categories WHERE id=$1 AND active=TRUE', [categoryId]);
      if (!category) return res.status(400).json({ error: 'La categoría de gasto no está habilitada' });
      if (isPayrollCategoryName(category.name)) {
        const resolved = await resolveAdvanceEmployee(req.tdb, req.body?.employeeId, { branchId: req.user.role === 'cashier' ? Number(req.user.branchId || 0) : 0 });
        if (resolved.error) return res.status(400).json({ error: resolved.error });
        employee = resolved.employee;
      }
    }
    const movementNote = employee ? advanceConcept(employee, note, 240) : note;
    const requestId = cleanRequestId(req.body?.requestId);
    if (employee && req.body?.advanceAuthId) await ensureAdvanceAuthSchema(req.tdb);
    // Candado por huella + clave de idempotencia: un doble clic o un reintento por red lenta
    // no puede registrar dos veces el mismo gasto, retiro o ingreso (ver utils/submissionGuard).
    const outcome = await req.tdb.tx(async (tx) => {
      await lockSubmission(tx, ['movement', tx.schema, session.id, req.user.username, kind, n(amount), movementNote.toLowerCase(), category?.id || 0]);
      if (requestId) {
        const same = await tx.get('SELECT id FROM {s}.pos_cash_movements WHERE request_id=$1', [requestId]);
        if (same) return { duplicate: true };
      }
      const recent = await tx.get(
        `SELECT id, EXTRACT(EPOCH FROM (now() - created_at)) AS age
           FROM {s}.pos_cash_movements
          WHERE session_id=$1 AND created_by=$2 AND kind=$3 AND amount=$4 AND lower(note)=lower($5)
            AND COALESCE(category_id,0)=$6
            AND created_at > now() - ($7 * interval '1 second')
          ORDER BY id DESC LIMIT 1`,
        [session.id, req.user.username, kind, amount, movementNote, category?.id || 0, DUPLICATE_WINDOW_SECONDS]
      );
      if (recent) return { blocked: true, age: Number(recent.age) };
      // Candados de adelantos (reloj checador → Configurar): alerta de acumulado o autorización del administrador.
      const gate = employee
        ? await gateAdvance(tx, {
          user: req.user, employee, amount, timezone: tenantTimeZone(req.tdb), branchId: session.branch_id,
          ack: req.body?.advanceAck === true, authId: req.body?.advanceAuthId, authCode: req.body?.advanceAuthCode,
        })
        : { pass: true };
      if (gate.stop) return { advanceStop: gate.stop };
      const movement = await tx.get(
        'INSERT INTO {s}.pos_cash_movements (session_id, kind, amount, note, created_by, category_id, category_name, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
        [session.id, kind, amount, movementNote, req.user.username, category?.id || null, category?.name || '', requestId]
      );
      if (gate.authorizationId) await markAuthorizationMovement(tx, gate.authorizationId, Number(movement.id), 'pos');
      if (employee) {
        await recordAdvance(tx, {
          employee, amount, timezone: tenantTimeZone(req.tdb), branchId: session.branch_id, branchName: session.branch_name,
          source: 'pos', sourceId: Number(movement.id), note, createdBy: req.user.username,
        });
      }
      return { duplicate: false };
    });
    if (outcome.advanceStop) return res.status(outcome.advanceStop.status).json(outcome.advanceStop.body);
    if (outcome.blocked) {
      const label = kind === 'expense' ? 'este gasto' : kind === 'withdrawal' ? 'este retiro' : 'este ingreso';
      return res.status(409).json({ error: duplicateMessage(label, outcome.age), duplicate: true });
    }
    const totals = await getSessionTotals(req.tdb, session.id);
    res.json({ ok: true, duplicate: outcome.duplicate, totals, expectedCash: expectedCashForSession(session, totals), recentMovements: await listRecentMovements(req.tdb, session.id) });
  } catch (e) {
    next(e);
  }
});

router.delete('/movements/:id', movementDeleteLimiter, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Movimiento inválido' });
    if (!['owner', 'cashier'].includes(req.user.role)) return res.status(403).json({ error: 'No tienes permiso para borrar movimientos' });
    const policy = await getPosPolicy(req.tdb);
    let authorizedBy = await authorizePosAction(req.tdb, req.body?.pin, policy.movementDeleteRequirePin);
    const todayOnly = req.user.role === 'cashier' && !policy.cashierDeletePastExpenses;
    const result = await req.tdb.tx(async (tx) => {
      const session = await getOpenSession(tx, userSessionContext(req.user, req));
      if (!session) throw Object.assign(new Error('Abre la caja correspondiente antes de borrar el movimiento'), { statusCode: 400 });
      await tx.get('SELECT id FROM {s}.pos_sessions WHERE id=$1 AND status=$2 FOR UPDATE', [session.id, 'open']);
      const movement = await tx.get(
        `SELECT id, session_id, kind, amount, note, created_by, created_at, category_id, category_name,
                ((created_at AT TIME ZONE '${tenantTimeZone(req.tdb)}')::date = (now() AT TIME ZONE '${tenantTimeZone(req.tdb)}')::date) AS is_today
           FROM {s}.pos_cash_movements WHERE id=$1 AND session_id=$2 FOR UPDATE`,
        [id, session.id]
      );
      if (!movement) throw Object.assign(new Error('Movimiento no encontrado en esta caja'), { statusCode: 404 });
      // Candado del dueño: gastos y retiros de la caja sólo si son de hoy, y con NIP aunque no se pida para lo demás.
      if (todayOnly && movement.kind !== 'income') {
        if (movement.is_today !== true) throw Object.assign(new Error(PAST_EXPENSE_DELETE_MESSAGE), { statusCode: 403 });
        if (!authorizedBy) authorizedBy = await authorizePosAction(tx, req.body?.pin, true);
      }
      await tx.run(
        `INSERT INTO {s}.deleted_pos_cash_movements
         (movement_id, session_id, branch_id, kind, amount, note, created_by, original_created_at, deleted_by, authorized_by, category_id, category_name, deleted_role)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [movement.id, session.id, session.branch_id || null, movement.kind, movement.amount, movement.note || '', movement.created_by || '', movement.created_at, req.user.username, authorizedBy, movement.category_id || null, movement.category_name || '', req.user.role]
      );
      await releaseAdvance(tx, 'pos', id);
      await tx.run('DELETE FROM {s}.pos_cash_movements WHERE id=$1', [id]);
      await tx.run("UPDATE {s}.pos_close_approvals SET status='stale' WHERE session_id=$1 AND status='approved'", [session.id]);
      return { kind: movement.kind, totals: await getSessionTotals(tx, session.id), session };
    });
    res.json({ ok: true, deletedKind: result.kind, totals: result.totals,
      expectedCash: expectedCashForSession(result.session, result.totals),
      recentMovements: await listRecentMovements(req.tdb, result.session.id),
      deletedMovements: await listDeletedMovements(req.tdb, result.session.id) });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

async function findPosSaleByIdempotency(t, key) {
  if (!key) return null;
  return t.get(
    `SELECT id, items, subtotal::float AS subtotal, total::float AS total, delivery_fee::float AS delivery_fee,
            payment_status, payment_method, payment_breakdown, cash_received::float AS cash_received, cash_change::float AS cash_change,
            notes, delivery, delivery_address, delivery_neighborhood, delivery_reference, invoice_code, invoice_token
     FROM {s}.orders
     WHERE channel = 'pos' AND pos_idempotency_key = $1
     LIMIT 1`,
    [key]
  );
}

function posSaleResponse(row) {
  return {
    id: Number(row.id),
    subtotal: n(row.subtotal),
    deliveryFee: n(row.delivery_fee),
    total: n(row.total),
    items: parseJsonArray(row.items),
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status || 'paid',
    paymentBreakdown: parseJsonObject(row.payment_breakdown),
    cashReceived: n(row.cash_received),
    cashChange: n(row.cash_change),
    notes: row.notes || '',
    delivery: row.delivery || 'mostrador',
    deliveryAddress: row.delivery_address || '',
    deliveryNeighborhood: row.delivery_neighborhood || '',
    deliveryReference: row.delivery_reference || '',
    invoiceCode: row.invoice_code,
    invoiceToken: row.invoice_token,
  };
}

async function createPosSale(req, res, next) {
  const idempotencyKey = String(req.body?.idempotencyKey || req.get('x-idempotency-key') || '').trim();
  try {
    if (idempotencyKey && !/^[a-zA-Z0-9_-]{12,80}$/.test(idempotencyKey)) {
      throw badRequest('La clave de seguridad de la venta no es válida');
    }
    const existingSale = await findPosSaleByIdempotency(req.tdb, idempotencyKey);
    if (existingSale) return res.json({ ok: true, duplicate: true, sale: posSaleResponse(existingSale) });
    const isDelivery = Boolean(req.body?.isDelivery);
    let deliveryFee = isDelivery ? Math.max(0, n(req.body?.deliveryFee)) : 0;
    assertPosAmount(deliveryFee, 'El costo de envío');
    // "Comer aquí" y "domicilio" se excluyen entre sí.
    const isDineIn = !isDelivery && Boolean(req.body?.isDineIn);
    const deliveryType = isDelivery ? 'domicilio' : (isDineIn ? 'comer_sucursal' : 'mostrador');
    const notes = String(req.body?.notes || '').trim().slice(0, 240);
    const deliveryAddress = isDelivery ? String(req.body?.deliveryAddress || '').trim().replace(/\s+/g, ' ').slice(0, 300) : '';
    const deliveryNeighborhood = isDelivery ? String(req.body?.deliveryNeighborhood || '').trim().replace(/\s+/g, ' ').slice(0, 160) : '';
    const deliveryReference = isDelivery ? String(req.body?.deliveryReference || '').trim().replace(/\s+/g, ' ').slice(0, 240) : '';
    const result = await req.tdb.tx(async (tx) => {
      const session = await getOpenSession(tx, userSessionContext(req.user, req));
      if (!session) throw badRequest('Abre una caja antes de registrar una venta');

      let saleItems = await normalizePosItems(tx, req.body?.items, { dineIn: isDineIn });
      let sarExoneration = null;
      let deliveryExonerated = false;
      if (req.body?.sarExoneration) {
        if (req.tenant.phone_country !== 'HN') throw badRequest('La exoneración SAR sólo aplica a Honduras');
        const input = req.body.sarExoneration;
        const name = String(input.name || '').trim().slice(0,180);
        const rtn = String(input.rtn || '').replace(/[-\s]/g,'');
        const evidenceType = String(input.evidenceType || '').trim();
        const evidenceNumber = String(input.evidenceNumber || '').trim().slice(0,100);
        if (!name || !validRtn(rtn) || !['OCE','CONSTANCIA','SAG'].includes(evidenceType) || !evidenceNumber) throw badRequest('La exoneración requiere nombre, RTN y referencia del documento OCE, constancia o SAG');
        const sarProfile = await tx.get('SELECT delivery_tax_category FROM {s}.sar_profiles WHERE id=1');
        if (!sarProfile) throw badRequest('Configura el emisor SAR antes de aplicar exoneraciones');
        const adjusted = exonerateSarItems(saleItems, deliveryFee, sarProfile.delivery_tax_category);
        saleItems = adjusted.items;
        deliveryFee = adjusted.deliveryFee;
        deliveryExonerated = adjusted.deliveryExonerated;
        const calculated = calculateSarTotals(saleItems, deliveryFee, sarProfile.delivery_tax_category, deliveryExonerated);
        sarExoneration = { name, rtn, evidenceType, evidenceNumber };
        if (!calculated.totals.exonerated15 && !calculated.totals.exonerated18) throw badRequest('La venta no tiene partidas gravadas a exonerar');
      }
      const subtotal = n(saleItems.reduce((sum, item) => sum + item.price * item.qty, 0));
      const total = n(subtotal + deliveryFee);
      const paymentMethod = String(req.body?.paymentMethod || '').trim();
      const payment = await normalizeTenantPayment(tx, paymentMethod, req.body?.payments || {}, total, req.body?.cashReceived);
      const paymentStatus = payment.method === 'credit' ? 'pending' : 'paid';
      const cogsTotal = itemsCost(saleItems);
      const row = await tx.get(
        `INSERT INTO {s}.orders
         (customer_id, items, subtotal, total, status, channel, source_channel, delivery, notes, payment_method, payment_breakdown, cash_received, cash_change, pos_session_id, delivery_fee, service_branch_id, service_branch_name, cogs_total, order_notes, delivery_address, delivery_neighborhood, delivery_reference, pos_idempotency_key, payment_status,sar_exoneration_enc,sar_delivery_exonerated)
         VALUES (NULL, $1, $2, $3, 'confirmado', 'pos', 'pos', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,$21,$22)
         RETURNING id, invoice_code, invoice_token`,
        [
          JSON.stringify(saleItems),
          subtotal,
          total,
          deliveryType,
          notes,
          payment.method,
          JSON.stringify(payment.breakdown),
          payment.cashReceived || null,
          payment.cashChange || null,
          session.id,
          deliveryFee,
          session.branch_id || null,
          session.branch_name || null,
          cogsTotal,
          notes,
          deliveryAddress,
          deliveryNeighborhood,
          deliveryReference,
          idempotencyKey,
          paymentStatus,
          sarExoneration ? encrypt(JSON.stringify(sarExoneration)) : null,
          deliveryExonerated,
        ]
      );
      if (await decrementBranchStockForSale(tx, session.branch_id, saleItems)) {
        await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [row.id]);
      }
      return {
        row,
        session,
        saleItems,
        subtotal,
        total,
        payment,
      };
    });

    notifyPosActivity(req, {
      kind: 'pos_sale', orderId: result.row.id, total: result.total,
      branchId: result.session.branch_id, branchName: result.session.branch_name,
      paymentMethod: result.payment.method, paymentBreakdown: result.payment.breakdown,
      channelLabel: saleChannelLabel({ delivery: deliveryType }), items: result.saleItems,
    });
    res.json({
      ok: true,
      sale: {
        id: result.row.id,
        subtotal: result.subtotal,
        deliveryFee,
        total: result.total,
        items: result.saleItems,
        paymentMethod: result.payment.method,
        paymentStatus: result.payment.method === 'credit' ? 'pending' : 'paid',
        paymentBreakdown: result.payment.breakdown,
        cashReceived: result.payment.cashReceived,
        cashChange: result.payment.cashChange,
        notes,
        delivery: deliveryType,
        deliveryAddress,
        deliveryNeighborhood,
        deliveryReference,
        invoiceCode: result.row.invoice_code,
        invoiceToken: result.row.invoice_token,
      },
    });
  } catch (e) {
    if (e.code === '23505' && idempotencyKey) {
      const existingSale = await findPosSaleByIdempotency(req.tdb, idempotencyKey);
      if (existingSale) return res.json({ ok: true, duplicate: true, sale: posSaleResponse(existingSale) });
    }
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    console.error('[pos][sale] error:', e?.message || e);
    next(e);
  }
}

router.put('/sales/:id/credit', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('Venta a crédito inválida');

    const result = await req.tdb.tx(async (tx) => {
      const session = await getOpenSession(tx, userSessionContext(req.user, req));
      if (!session) throw badRequest('Abre una caja antes de editar una venta a crédito');

      const sale = await tx.get(
        `SELECT id, items, subtotal::float AS subtotal, total::float AS total, status, channel,
                payment_status, payment_method, payment_breakdown, pos_session_id, source_channel,
                service_branch_id, service_branch_name, branch_stock_applied,
                delivery, delivery_fee::float AS delivery_fee, notes, order_notes,
                delivery_address, delivery_neighborhood, delivery_reference
         FROM {s}.orders
         WHERE id=$1
         FOR UPDATE`,
        [id]
      );
      if (!sale || sale.channel !== 'pos') throw Object.assign(new Error('No se encontró la venta POS'), { statusCode: 404 });
      assertRegisterSale(sale);
      if (sale.status === 'cancelado') throw Object.assign(new Error('No se puede editar una venta cancelada'), { statusCode: 409 });
      if (sale.payment_status !== 'pending' || sale.payment_method !== 'credit') {
        throw Object.assign(new Error('Esta venta a crédito ya fue liquidada'), { statusCode: 409 });
      }
      if (Number(session.branch_id || 0) !== Number(sale.service_branch_id || 0)) {
        throw Object.assign(new Error('La venta a crédito pertenece a otra sucursal'), { statusCode: 403 });
      }

      const fiscalInvoice = await tx.get(
        `SELECT status FROM {s}.invoices
         WHERE order_id=$1 AND status IN ('pending','unknown','active','cancel_pending')
         ORDER BY id DESC LIMIT 1`,
        [id]
      );
      if (fiscalInvoice) {
        throw Object.assign(new Error('No puedes cambiar los productos después de timbrar; cancela primero el CFDI'), { statusCode: 409 });
      }
      if (await tx.get('SELECT id FROM {s}.sar_documents WHERE order_id=$1 LIMIT 1', [id])) {
        throw Object.assign(new Error('La venta tiene un documento SAR; no se pueden cambiar sus productos'), { statusCode: 409 });
      }
      const globalInvoice = await tx.get(
        `SELECT gi.status FROM {s}.global_invoice_orders gio
         JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id
         WHERE gio.order_id=$1 AND gio.active=1 AND gi.status IN ('pending','unknown','active') LIMIT 1`,
        [id]
      );
      if (globalInvoice) {
        throw Object.assign(new Error('No puedes cambiar una venta incluida en una factura global'), { statusCode: 409 });
      }

      const isDelivery = Boolean(req.body?.isDelivery);
      const isDineIn = !isDelivery && Boolean(req.body?.isDineIn);
      const saleItems = await normalizePosItems(tx, req.body?.items, { dineIn: isDineIn });
      const subtotal = n(saleItems.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0));
      const deliveryFee = isDelivery ? Math.max(0, n(req.body?.deliveryFee)) : 0;
      assertPosAmount(deliveryFee, 'El costo de envío');
      const total = n(subtotal + deliveryFee);
      const paymentMethod = String(req.body?.paymentMethod || 'credit').trim();
      const payment = await normalizeTenantPayment(tx, paymentMethod, req.body?.payments || {}, total, req.body?.cashReceived);
      const remainsCredit = payment.method === 'credit';
      const previousBreakdown = parseJsonObject(sale.payment_breakdown);
      const paymentBreakdown = remainsCredit
        ? { ...previousBreakdown, ...payment.breakdown, creditEditedAt: new Date().toISOString(), creditEditedBy: req.user.username }
        : { ...previousBreakdown, ...payment.breakdown, creditSettledAt: new Date().toISOString(), creditSettledBy: req.user.username };
      const notes = String(req.body?.notes ?? sale.order_notes ?? sale.notes ?? '').trim().slice(0, 240);
      const deliveryAddress = isDelivery ? String(req.body?.deliveryAddress || '').trim().replace(/\s+/g, ' ').slice(0, 300) : '';
      const deliveryNeighborhood = isDelivery ? String(req.body?.deliveryNeighborhood || '').trim().replace(/\s+/g, ' ').slice(0, 160) : '';
      const deliveryReference = isDelivery ? String(req.body?.deliveryReference || '').trim().replace(/\s+/g, ' ').slice(0, 240) : '';
      const oldItems = parseJsonArray(sale.items);

      if (Number(sale.branch_stock_applied)) {
        await restoreBranchStockForCancelledSale(tx, sale.service_branch_id, oldItems);
      }
      const branchStockApplied = await decrementBranchStockForSale(tx, sale.service_branch_id, saleItems);

      const updated = await tx.get(
        `UPDATE {s}.orders
         SET items=$1, subtotal=$2, total=$3, delivery=$4, delivery_fee=$5,
             notes=$6, order_notes=$6, delivery_address=$7, delivery_neighborhood=$8, delivery_reference=$9,
             payment_method=$10, payment_breakdown=$11, cash_received=$12, cash_change=$13,
             payment_status=$14, cogs_total=$15, branch_stock_applied=$16,
             credit_paid_session_id=CASE WHEN $14='paid' THEN $17::integer ELSE NULL END,
             credit_paid_at=CASE WHEN $14='paid' THEN now() ELSE NULL END,
             credit_paid_by=CASE WHEN $14='paid' THEN $18 ELSE '' END
         WHERE id=$19 AND payment_status='pending' AND payment_method='credit'
         RETURNING id, items, subtotal::float AS subtotal, total::float AS total,
                   delivery_fee::float AS delivery_fee, payment_status, payment_method, payment_breakdown,
                   cash_received::float AS cash_received, cash_change::float AS cash_change,
                   notes, delivery, delivery_address, delivery_neighborhood, delivery_reference,
                   invoice_code, invoice_token`,
        [
          JSON.stringify(saleItems), subtotal, total, isDelivery ? 'domicilio' : (isDineIn ? 'comer_sucursal' : 'mostrador'), deliveryFee,
          notes, deliveryAddress, deliveryNeighborhood, deliveryReference,
          payment.method, JSON.stringify(paymentBreakdown), payment.cashReceived || null, payment.cashChange || null,
          remainsCredit ? 'pending' : 'paid', itemsCost(saleItems), branchStockApplied ? 1 : 0,
          session.id, req.user.username, id,
        ]
      );
      if (!updated) throw Object.assign(new Error('Esta venta a crédito fue modificada o liquidada por otro usuario'), { statusCode: 409 });

      await insertSalesAudit(tx, req, {
        eventType: remainsCredit ? 'credit_sale_edited' : 'credit_sale_edited_and_paid',
        orderId: id,
        sessionId: session.id,
        branchId: sale.service_branch_id,
        amount: n(total - Number(sale.total || 0)),
        reason: remainsCredit ? 'Edición de productos de venta a crédito' : 'Edición y liquidación de venta a crédito',
        before: { total: n(sale.total), items: oldItems, paymentStatus: sale.payment_status },
        after: { total, items: saleItems, paymentStatus: remainsCredit ? 'pending' : 'paid', paymentMethod: payment.method },
      });

      return { updated, session, remainsCredit };
    });

    const totals = await getSessionTotals(req.tdb, result.session.id);
    res.json({
      ok: true,
      sale: posSaleResponse(result.updated),
      remainsCredit: result.remainsCredit,
      totals,
      expectedCash: expectedCashForSession(result.session, totals),
    });
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.statusCode)) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.post('/self-service/:id/checkout', async (req, res, next) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'Pedido de autoservicio inválido' });
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre la caja de esta sucursal antes de cobrar el pedido' });

    const result = await req.tdb.tx(async (tx) => {
      const order = await tx.get(
        `SELECT o.id,o.self_service_folio,o.items,o.total::float AS total,o.notes,o.status,o.channel,o.service_branch_id,o.service_branch_name,
                c.name_enc,c.phone_enc
         FROM {s}.orders o LEFT JOIN {s}.customers c ON c.id=o.customer_id WHERE o.id=$1 FOR UPDATE OF o`,
        [orderId]
      );
      if (!order || order.channel !== 'kiosk') throw Object.assign(new Error('Pedido de autoservicio no encontrado'), { statusCode: 404 });
      if (order.status !== 'pendiente_cobro') throw Object.assign(new Error('Este pedido ya fue cobrado o cancelado'), { statusCode: 409 });
      if (Number(order.service_branch_id || 0) !== Number(session.branch_id || 0)) {
        throw Object.assign(new Error('El pedido pertenece a otra sucursal'), { statusCode: 403 });
      }
      const payment = await normalizeTenantPayment(
        tx,
        String(req.body?.paymentMethod || '').trim(),
        req.body?.payments || {},
        Number(order.total || 0),
        req.body?.cashReceived
      );
      const items = await attachCostsToExistingItems(tx, order.items);
      const cogsTotal = itemsCost(items);
      const updated = await tx.get(
        `UPDATE {s}.orders
         SET channel='pos',status='confirmado',items=$1,payment_method=$2,payment_breakdown=$3,
             cash_received=$4,cash_change=$5,pos_session_id=$6,cogs_total=$7
         WHERE id=$8
         RETURNING id,invoice_code,invoice_token,self_service_folio,total::float AS total`,
        [JSON.stringify(items), payment.method, JSON.stringify(payment.breakdown), payment.cashReceived || null,
          payment.cashChange || null, session.id, cogsTotal, orderId]
      );
      const stockApplied = await decrementBranchStockForSale(tx, session.branch_id, items);
      if (stockApplied) await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [orderId]);
      await insertSalesAudit(tx, req, {
        eventType: 'self_service_paid', orderId, sessionId: session.id, branchId: session.branch_id,
        amount: order.total, reason: `Cobro de autoservicio ${order.self_service_folio || orderId}`,
        before: { status: 'pendiente_cobro', channel: 'kiosk' },
        after: { status: 'confirmado', channel: 'pos', paymentMethod: payment.method },
      });
      return { order, updated, items, payment };
    });

    const sale = {
      id: result.updated.id,
      folio: result.updated.self_service_folio,
      subtotal: Number(result.updated.total), total: Number(result.updated.total), deliveryFee: 0,
      items: result.items, notes: result.order.notes || '', delivery: 'mostrador',
      paymentMethod: result.payment.method, paymentBreakdown: result.payment.breakdown,
      cashReceived: result.payment.cashReceived, cashChange: result.payment.cashChange,
      serviceBranchId: Number(result.order.service_branch_id), serviceBranchName: result.order.service_branch_name,
      invoiceCode: result.updated.invoice_code, invoiceToken: result.updated.invoice_token,
      customerName: decrypt(result.order.name_enc) || 'Cliente',
      customerPhone: decrypt(result.order.phone_enc) || '',
    };
    emitSelfServiceStatus(req.tenant.slug, { id: orderId, folio: sale.folio, status: 'confirmado' });
    // El dueño recibe este cobro como venta de caja (con medio de pago y sucursal); el aviso
    // genérico de pedido sigue llegando a los paneles y al resto de los dispositivos.
    emitNewOrder(req.tenant.slug, {
      id: orderId, businessName: req.tenant.business_name, total: sale.total, selfService: true,
      summary: `Autoservicio ${sale.folio} · ${result.items.length} producto(s) · Total ${sale.total}`,
    }, { audience: 'non_owners' }).catch(error => console.error('[pos][self-service][notify] error:', error?.message || error));
    notifyPosActivity(req, {
      kind: 'pos_sale', orderId, total: sale.total,
      branchId: session.branch_id, branchName: session.branch_name || sale.serviceBranchName,
      paymentMethod: result.payment.method, paymentBreakdown: result.payment.breakdown,
      channelLabel: saleChannelLabel({ selfService: true }), items: result.items,
    });
    const totals = await getSessionTotals(req.tdb, session.id);
    res.json({ ok: true, sale, totals, expectedCash: expectedCashForSession(session, totals) });
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.statusCode)) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.post('/self-service/:id/cancel', async (req, res, next) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'Pedido inválido' });
    const session = await getOpenSession(req.tdb, userSessionContext(req.user, req));
    if (!session) return res.status(400).json({ error: 'Abre la caja de esta sucursal antes de cancelar el pedido' });
    const row = await req.tdb.get(
      `UPDATE {s}.orders SET status='cancelado',cancel_note=$1
       WHERE id=$2 AND channel='kiosk' AND status='pendiente_cobro' AND service_branch_id=$3
       RETURNING id,self_service_folio,service_branch_id`,
      [String(req.body?.reason || 'Cancelado en caja').trim().slice(0, 180), orderId, session.branch_id]
    );
    if (!row) return res.status(409).json({ error: 'El pedido ya fue cobrado, cancelado, no existe o pertenece a otra sucursal' });
    emitSelfServiceStatus(req.tenant.slug, { id: orderId, folio: row.self_service_folio, status: 'cancelado' });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.post('/sales/:id/cancel', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Venta inválida' });
    const policy = await getPosPolicy(req.tdb);
    if (!policy.sameDayCancelEnabled) return res.status(403).json({ error: 'La cancelación de ventas está deshabilitada por el negocio' });
    const reason = String(req.body?.reason || '').trim().slice(0, 180);
    if (!reason) return res.status(400).json({ error: 'Escribe el motivo de la cancelación' });
    const authorizedBy = await authorizePosAction(req.tdb, req.body?.pin, policy.cancelRequirePin);
    const stamp = new Date().toLocaleString('es-MX', { timeZone: req.timezone });
    const cancelText = `[CANCELADO ${stamp}] ${reason}`;
    const sale = await req.tdb.tx(async (tx) => {
      const row = await tx.get(
        `SELECT id, status, notes, pos_session_id, items, total::float AS total, payment_method, payment_breakdown, source_channel,
                service_branch_id, pickup_branch_id, branch_stock_applied, table_account_id,
                ((created_at AT TIME ZONE '${tenantTimeZone(tx)}')::date = (now() AT TIME ZONE '${tenantTimeZone(tx)}')::date) AS is_today
         FROM {s}.orders WHERE id=$1 AND channel='pos' FOR UPDATE`,
        [id]
      );
      if (!row) throw Object.assign(new Error('No se encontró la venta POS'), { statusCode: 404 });
      assertRegisterSale(row);
      if (row.status === 'cancelado') throw Object.assign(new Error('La venta ya está cancelada'), { statusCode: 409 });
      if (!row.is_today) throw Object.assign(new Error('Sólo se pueden cancelar ventas del mismo día'), { statusCode: 409 });
      const fiscalInvoice = await tx.get(
        `SELECT status FROM {s}.invoices WHERE order_id=$1 AND status IN ('pending','unknown','active','cancel_pending') ORDER BY id DESC LIMIT 1`,
        [id]
      );
      if (fiscalInvoice) {
        throw Object.assign(new Error('Cancela primero el CFDI de esta venta desde Facturación MX'), { statusCode: 409 });
      }
      const sarDocument = await tx.get("SELECT id FROM {s}.sar_documents WHERE order_id=$1 AND status='issued' LIMIT 1", [id]);
      if (sarDocument) {
        throw Object.assign(new Error('Anula primero la factura SAR desde Facturación Honduras'), { statusCode: 409 });
      }
      const globalInvoice = await tx.get(
        `SELECT gi.status FROM {s}.global_invoice_orders gio JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id
         WHERE gio.order_id=$1 AND gio.active=1 AND gi.status IN ('pending','unknown','active') LIMIT 1`, [id]
      );
      if (globalInvoice) {
        throw Object.assign(new Error('Esta venta pertenece a una factura global; cancela y regenera primero el CFDI global'), { statusCode: 409 });
      }
      await tx.run(
        `UPDATE {s}.orders SET status='cancelado', branch_stock_applied=0,
         notes=CASE WHEN COALESCE(notes,'')='' THEN $1 ELSE notes || E'\n' || $1 END WHERE id=$2`,
        [cancelText, id]
      );
      if (Number(row.branch_stock_applied)) await restoreBranchStockForCancelledSale(tx, row.service_branch_id || row.pickup_branch_id, row.items);
      const auditId = await insertSalesAudit(tx, req, {
        eventType: 'sale_cancelled', orderId: id, tableAccountId: row.table_account_id,
        sessionId: row.pos_session_id, branchId: row.service_branch_id || row.pickup_branch_id,
        amount: row.total, reason, authorizedBy,
        before: { status: row.status, total: n(row.total), paymentMethod: row.payment_method, items: parseJsonArray(row.items) },
        after: { status: 'cancelado' },
      });
      return { ...row, auditId };
    });

    notifyPosActivity(req, {
      kind: 'pos_cancel', orderId: id, auditId: sale.auditId, total: sale.total,
      branchId: sale.service_branch_id || sale.pickup_branch_id,
      paymentMethod: sale.payment_method, paymentBreakdown: sale.payment_breakdown, reason, authorizedBy,
    });
    const totals = sale.pos_session_id ? await getSessionTotals(req.tdb, sale.pos_session_id) : null;
    res.json({ ok: true, saleId: id, totals });
  } catch (e) {
    if ([400, 403, 404, 409].includes(e.statusCode)) return res.status(e.statusCode).json({ error: e.message });
    next(e);
  }
});

/** Huella estable de un desglose de pago: las llaves en otro orden no cuentan como cambio. */
function stablePaymentJson(value) {
  return stableJson(typeof value === 'string' ? parseJsonObject(value) : (value || {}));
}

/** ¿El pago que se pide es exactamente el que la venta ya tiene? (envío repetido o "cambio" sin cambio). */
function isSamePaymentChange(current, payment) {
  return String(current.payment_method || '') === String(payment.method || '')
    && stablePaymentJson(current.payment_breakdown) === stablePaymentJson(payment.breakdown)
    && n(current.cash_received || 0) === n(payment.cashReceived || 0)
    && n(current.cash_change || 0) === n(payment.cashChange || 0);
}

router.put('/sales/:id/payment', (req, res, next) => (req.body?.pin ? paymentPinLimiter(req, res, next) : next()), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Venta inválida' });
    const sale = await req.tdb.get(
      `SELECT id, total::float AS total, sar_credit_adjustment_total::float AS sar_credit_adjustment_total,
              status, payment_status, pos_session_id, payment_method, payment_breakdown,
              cash_received::float AS cash_received, cash_change::float AS cash_change, service_branch_id, source_channel
       FROM {s}.orders
       WHERE id = $1 AND channel = 'pos'
       LIMIT 1`,
      [id]
    );
    if (!sale) return res.status(404).json({ error: 'No se encontró la venta POS' });
    if (sale.source_channel === 'vendedor') return res.status(409).json({ error: 'Es una venta de vendedor externo: adminístrala en el módulo Vendedor externo' });
    if (sale.status === 'cancelado') return res.status(409).json({ error: 'No se puede cambiar pago de una venta cancelada' });
    const settlingCredit = sale.payment_status === 'pending' && sale.payment_method === 'credit';
    const settlementSession = settlingCredit ? await getOpenSession(req.tdb, userSessionContext(req.user, req)) : null;
    if (settlingCredit && !settlementSession) return res.status(409).json({ error: 'Abre una caja para cobrar esta venta a crédito' });
    if (settlingCredit && Number(settlementSession.branch_id || 0) !== Number(sale.service_branch_id || 0)) {
      return res.status(403).json({ error: 'La venta a crédito pertenece a otra sucursal' });
    }
    const fiscalInvoice = await req.tdb.get(
      `SELECT status FROM {s}.invoices WHERE order_id=$1 AND status IN ('pending','unknown','active','cancel_pending') ORDER BY id DESC LIMIT 1`,
      [id]
    );
    if (fiscalInvoice) return res.status(409).json({ error: 'No puedes cambiar el pago después de timbrar; cancela primero el CFDI' });
    if (!settlingCredit && await req.tdb.get('SELECT id FROM {s}.sar_documents WHERE order_id=$1 LIMIT 1', [id])) {
      return res.status(409).json({ error: 'No puedes cambiar el pago de una venta con factura SAR' });
    }
    const globalInvoice = await req.tdb.get(
      `SELECT gi.status FROM {s}.global_invoice_orders gio JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id
       WHERE gio.order_id=$1 AND gio.active=1 AND gi.status IN ('pending','unknown','active') LIMIT 1`, [id]
    );
    if (globalInvoice) return res.status(409).json({ error: 'No puedes cambiar el pago de una venta incluida en una factura global' });

    const paymentMethod = String(req.body?.paymentMethod || '').trim();
    if (paymentMethod === 'credit') return res.status(400).json({ error: 'Selecciona un medio de pago para liquidar el crédito' });
    const amountDue = settlingCredit ? n(Number(sale.total)-Number(sale.sar_credit_adjustment_total || 0)) : n(sale.total);
    const payment = await normalizeTenantPayment(req.tdb, paymentMethod, req.body?.payments || {}, amountDue, req.body?.cashReceived);
    // Cobrar un crédito no es cambiar un pago ya registrado: no pide autorización.
    const policy = await getPosPolicy(req.tdb);
    const authorizedBy = await authorizePosAction(req.tdb, req.body?.pin, !settlingCredit && policy.paymentChangeRequirePin);
    const previousBreakdown = parseJsonObject(sale.payment_breakdown);
    keepTransferSource(payment.method, payment.breakdown, previousBreakdown);
    const nextBreakdown = settlingCredit
      ? { ...previousBreakdown, ...payment.breakdown, creditSettledAt: new Date().toISOString(), creditSettledBy: req.user.username }
      : payment.breakdown;
    // La venta se bloquea mientras se cambia el pago: dos envíos casi simultáneos (doble clic, dos
    // pestañas) se atienden uno tras otro. El segundo ve el pago que dejó el primero y, si pide lo
    // mismo, no cambia nada ni deja otro renglón de "Pago editado" en la auditoría.
    const outcome = await req.tdb.tx(async (tx) => {
      const current = await tx.get(
        `SELECT status, payment_method, payment_breakdown, cash_received::float AS cash_received, cash_change::float AS cash_change
         FROM {s}.orders WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!current) return { error: 'No se encontró la venta POS', status: 404 };
      if (current.status === 'cancelado') return { error: 'No se puede cambiar pago de una venta cancelada', status: 409 };
      if (!settlingCredit && isSamePaymentChange(current, payment)) return { unchanged: true };
      const updatedPayment = await tx.get(
        `UPDATE {s}.orders
         SET payment_method = $1,
             payment_breakdown = $2,
             cash_received = $3,
             cash_change = $4,
             payment_status = CASE WHEN $6 THEN 'paid' ELSE payment_status END,
             credit_paid_session_id = CASE WHEN $6 THEN $7 ELSE credit_paid_session_id END,
             credit_paid_at = CASE WHEN $6 THEN now() ELSE credit_paid_at END,
             credit_paid_by = CASE WHEN $6 THEN $8 ELSE credit_paid_by END
         WHERE id = $5 AND (NOT $6 OR payment_status = 'pending') AND sar_credit_adjustment_total=$9
         RETURNING id`,
        [
          payment.method,
          JSON.stringify(nextBreakdown),
          payment.cashReceived || null,
          payment.cashChange || null,
          id,
          settlingCredit,
          settlementSession?.id || null,
          req.user.username,
          sale.sar_credit_adjustment_total || 0,
        ]
      );
      if (!updatedPayment) return { error: 'Esta venta a crédito ya fue liquidada', status: 409 };
      const paymentAuditEvent = {
        eventType: 'sale_payment_edited', orderId: id,
        sessionId: settlingCredit ? settlementSession.id : sale.pos_session_id,
        branchId: sale.service_branch_id, amount: amountDue, authorizedBy,
        reason: settlingCredit ? 'Liquidación de venta a crédito' : 'Cambio de forma de pago',
        before: { paymentMethod: current.payment_method, paymentBreakdown: current.payment_breakdown, cashReceived: current.cash_received, cashChange: current.cash_change },
        after: { paymentMethod: payment.method, paymentStatus: 'paid', paymentBreakdown: nextBreakdown, cashReceived: payment.cashReceived, cashChange: payment.cashChange },
      };
      if (settlingCredit) paymentAuditEvent.eventType = 'credit_sale_paid';
      const auditId = await insertSalesAudit(tx, req, paymentAuditEvent);
      return { changed: true, auditId, previous: current };
    });
    if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
    // Cobrar un crédito es dinero que entra, no un cambio de pago: no se avisa como corrección.
    if (outcome.changed && !settlingCredit) {
      notifyPosActivity(req, {
        kind: 'pos_payment_change', orderId: id, auditId: outcome.auditId, total: amountDue,
        branchId: sale.service_branch_id, authorizedBy,
        previousPaymentMethod: outcome.previous.payment_method, previousBreakdown: outcome.previous.payment_breakdown,
        paymentMethod: payment.method, paymentBreakdown: nextBreakdown,
      });
    }

    const updated = await req.tdb.get(
      `SELECT id, total::float AS total, status, payment_status, payment_method, payment_breakdown,
              cash_received::float AS cash_received, cash_change::float AS cash_change,
              credit_paid_session_id, credit_paid_at, credit_paid_by,
              notes, items,
              to_char(created_at AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS created_at
       FROM {s}.orders
       WHERE id = $1`,
      [id]
    );
    const totalsSessionId = settlingCredit ? settlementSession.id : sale.pos_session_id;
    const totals = totalsSessionId ? await getSessionTotals(req.tdb, totalsSessionId) : null;
    res.json({
      ok: true,
      unchanged: Boolean(outcome.unchanged),
      sale: {
        ...updated,
        items: JSON.parse(updated.items || '[]'),
        payment_breakdown: updated.payment_breakdown ? JSON.parse(updated.payment_breakdown) : null,
      },
      totals,
    });
  } catch (e) {
    if (e.message) return res.status(e.statusCode || 400).json({ error: e.message });
    next(e);
  }
});

router.post('/sales', createPosSale);
router.post('/checkout', createPosSale);

// Subpestañas del módulo Cancelaciones.
const AUDIT_CATEGORIES = {
  cancellations: { countKey: 'corrections', events: ['sale_cancelled', 'table_round_edited', 'table_round_deleted', 'credit_sale_edited'] },
  payments: { countKey: 'payment_edits', events: ['sale_payment_edited', 'credit_sale_paid', 'credit_sale_edited_and_paid'] },
  reprints: { countKey: 'reprints', events: ['ticket_reprinted'] },
  expenses: { countKey: 'expense_deletions', events: ['expense_deleted'] },
};

// Fuente única de la auditoría: la bitácora de ventas + los gastos borrados.
// Los gastos y retiros borrados (del módulo Gastos o de la caja) ya quedan guardados con quién, cuándo y con
// qué autorización en deleted_expenses / deleted_pos_cash_movements; aquí sólo se leen y se presentan como un
// evento más ('expense_deleted'). No se duplican datos ni se toca el borrado, que mueve dinero, y los gastos
// borrados antes de este cambio también aparecen. Un borrado hecho desde la caja puede estar en las dos tablas:
// se cuenta una sola vez (misma regla que el módulo Gastos). Los ingresos a caja no son gastos y no entran.
function auditEventsSource(timeZone) {
  const stamp = (column) => `to_char(${column} AT TIME ZONE '${timeZone}', 'DD Mon YYYY, HH24:MI')`;
  const snapshot = (fields) => `jsonb_strip_nulls(jsonb_build_object(${fields}))::text`;
  const deletedState = `'{"status":"deleted"}'`;
  return `(
    SELECT 'a' || id::text AS row_key, id, event_type, order_id, table_account_id, table_round_id, session_id, branch_id,
           amount, reason, actor_username, actor_role, authorized_by, before_data, after_data, created_at
      FROM {s}.sales_audit_log
    UNION ALL
    SELECT 'e' || d.id::text, d.id::int, 'expense_deleted', NULL::int, NULL::int, NULL::int, d.session_id, d.branch_id,
           d.amount, d.concept, d.deleted_by, d.deleted_role, d.authorized_by,
           ${snapshot(`'concept', d.concept, 'amount', d.amount, 'kind', d.movement_kind,
             'origin', CASE WHEN d.source = 'pos' THEN 'pos' ELSE 'manual' END,
             'category', NULLIF(d.category_name, ''), 'expenseDate', to_char(d.expense_date, 'DD Mon YYYY'),
             'createdBy', NULLIF(d.created_by, ''), 'capturedAt', ${stamp('d.original_created_at')}, 'notes', NULLIF(d.notes, '')`)},
           ${deletedState}, d.deleted_at
      FROM {s}.deleted_expenses d
    UNION ALL
    SELECT 'm' || x.id::text, x.id::int, 'expense_deleted', NULL::int, NULL::int, NULL::int, x.session_id, x.branch_id,
           x.amount, COALESCE(NULLIF(x.note, ''), CASE WHEN x.kind = 'withdrawal' THEN 'Retiro de caja' ELSE 'Gasto de caja' END),
           x.deleted_by, x.deleted_role, x.authorized_by,
           ${snapshot(`'concept', COALESCE(NULLIF(x.note, ''), CASE WHEN x.kind = 'withdrawal' THEN 'Retiro de caja' ELSE 'Gasto de caja' END),
             'amount', x.amount, 'kind', x.kind, 'origin', 'pos', 'category', NULLIF(x.category_name, ''),
             'createdBy', NULLIF(x.created_by, ''), 'capturedAt', ${stamp('x.original_created_at')}`)},
           ${deletedState}, x.deleted_at
      FROM {s}.deleted_pos_cash_movements x
     WHERE x.kind IN ('expense', 'withdrawal')
       AND NOT EXISTS (SELECT 1 FROM {s}.deleted_expenses d2 WHERE d2.source = 'pos' AND d2.source_id = x.movement_id)
  )`;
}

router.get('/audit-log', async (req, res, next) => {
  try {
    const isCashier = req.user?.role === 'cashier';
    // Cancelaciones es opcional para las cajas: el dueño puede quitarla por sucursal.
    if (isCashier && !(req.user.cashierModules || []).includes('cancelaciones')) {
      return res.status(403).json({ error: 'No tienes permiso para acceder a este modulo' });
    }
    const requestedPage = Math.max(1, Number(req.query.page) || 1);
    const requestedPageSize = Number(req.query.pageSize) || 10;
    const pageSize = [10, 20, 50].includes(requestedPageSize) ? requestedPageSize : 10;
    const filter = SALES_HISTORY_FILTERS.has(req.query.filter) ? req.query.filter : 'month';
    const search = String(req.query.search || '').trim().slice(0, 80);
    const branchId = isCashier
      ? (req.user?.branchId ? String(req.user.branchId) : 'general')
      : String(req.query.branchId || 'all').trim();
    const startDate = normalizeIsoDate(req.query.startDate);
    const endDate = normalizeIsoDate(req.query.endDate);
    if (req.query.startDate && !startDate) throw badRequest('La fecha inicial no es válida');
    if (req.query.endDate && !endDate) throw badRequest('La fecha final no es válida');
    const params = [];
    const where = [];
    const localCreatedAt = `(sal.created_at AT TIME ZONE '${tenantTimeZone(req.tdb)}')`;
    if (search) {
      params.push(`%${search}%`);
      where.push(`(CAST(sal.id AS TEXT) ILIKE $${params.length} OR CAST(sal.order_id AS TEXT) ILIKE $${params.length} OR CAST(sal.table_account_id AS TEXT) ILIKE $${params.length} OR sal.actor_username ILIKE $${params.length} OR sal.reason ILIKE $${params.length} OR sal.event_type ILIKE $${params.length})`);
    }
    if (branchId === 'general') {
      where.push('sal.branch_id IS NULL');
    } else if (Number.isInteger(Number(branchId)) && Number(branchId) > 0) {
      params.push(Number(branchId));
      where.push(`sal.branch_id = $${params.length}`);
    }
    if (filter === 'today') where.push(`${localCreatedAt}::date = (now() AT TIME ZONE '${tenantTimeZone(req.tdb)}')::date`);
    if (filter === 'week') where.push(`${localCreatedAt} >= date_trunc('week', now() AT TIME ZONE '${tenantTimeZone(req.tdb)}')`);
    if (filter === 'month') where.push(`${localCreatedAt} >= date_trunc('month', now() AT TIME ZONE '${tenantTimeZone(req.tdb)}')`);
    if (filter === 'custom') {
      if (!startDate || !endDate) throw badRequest('Selecciona fecha inicial y fecha final');
      if (startDate > endDate) throw badRequest('La fecha inicial no puede ser mayor que la fecha final');
      params.push(startDate);
      where.push(`${localCreatedAt}::date >= $${params.length}::date`);
      params.push(endDate);
      where.push(`${localCreatedAt}::date <= $${params.length}::date`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // El resumen ignora la subpestaña: sus contadores describen periodo y sucursal.
    const category = Object.hasOwn(AUDIT_CATEGORIES, req.query.category) ? req.query.category : 'all';
    const summary = await req.tdb.get(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE sal.event_type IN ('sale_cancelled','table_round_edited','table_round_deleted','credit_sale_edited'))::int AS corrections,
              COUNT(*) FILTER (WHERE sal.event_type='ticket_reprinted')::int AS reprints,
              COUNT(*) FILTER (WHERE sal.event_type='sale_cancelled')::int AS cancellations,
              COUNT(*) FILTER (WHERE sal.event_type IN ('table_round_edited','table_round_deleted'))::int AS round_edits,
              COUNT(*) FILTER (WHERE sal.event_type IN ('sale_payment_edited','credit_sale_paid','credit_sale_edited_and_paid'))::int AS payment_edits,
              COUNT(*) FILTER (WHERE sal.event_type='expense_deleted')::int AS expense_deletions,
              COALESCE(SUM(sal.amount) FILTER (WHERE sal.event_type='sale_cancelled'),0)::float AS cancelled_amount,
              COALESCE(SUM(ABS(sal.amount)) FILTER (WHERE sal.event_type IN ('table_round_edited','table_round_deleted')),0)::float AS corrected_amount,
              COALESCE(SUM(sal.amount) FILTER (WHERE sal.event_type='expense_deleted'),0)::float AS deleted_expenses_amount
       FROM ${auditEventsSource(tenantTimeZone(req.tdb))} sal ${whereSql}`,
      params
    );
    const total = Number(summary?.[category === 'all' ? 'total' : AUDIT_CATEGORIES[category].countKey] || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const rowParams = [...params];
    let rowWhereSql = whereSql;
    if (category !== 'all') {
      rowParams.push(AUDIT_CATEGORIES[category].events);
      rowWhereSql = `${whereSql ? `${whereSql} AND` : 'WHERE'} sal.event_type = ANY($${rowParams.length}::text[])`;
    }
    const rows = await req.tdb.all(
      `SELECT sal.row_key, sal.id, sal.event_type, sal.order_id, sal.table_account_id, sal.table_round_id, sal.session_id, sal.branch_id,
              sal.amount::float AS amount, sal.reason, sal.actor_username, sal.actor_role, sal.authorized_by,
              sal.before_data, sal.after_data, COALESCE(b.name, 'General') AS branch_name,
              to_char(sal.created_at AT TIME ZONE '${tenantTimeZone(req.tdb)}', 'DD Mon YYYY, HH24:MI') AS created_at
       FROM ${auditEventsSource(tenantTimeZone(req.tdb))} sal
       LEFT JOIN {s}.branches b ON b.id=sal.branch_id
       ${rowWhereSql} ORDER BY sal.created_at DESC NULLS LAST, sal.row_key DESC LIMIT $${rowParams.length + 1} OFFSET $${rowParams.length + 2}`,
      [...rowParams, pageSize, (page - 1) * pageSize]
    );
    const branches = isCashier
      ? (req.user?.branchId ? [{ id: Number(req.user.branchId), name: req.user.branchName || 'Mi sucursal' }] : [{ id: 'general', name: 'General' }])
      : await req.tdb.all('SELECT id, name FROM {s}.branches ORDER BY active DESC, name');
    res.json({ rows, branches, summary, page, pageSize, total, totalPages, filter, startDate, endDate, search, branchId, category });
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    next(e);
  }
});

router.get('/cuts', async (req, res, next) => {
  try {
    const isCashier = req.user?.role === 'cashier';
    const requestedPage = Math.max(1, Number(req.query.page) || 1);
    const requestedPageSize = Number(req.query.pageSize) || 10;
    const pageSize = [10, 20, 40, 60].includes(requestedPageSize) ? requestedPageSize : 10;
    const search = String(req.query.search || '').trim().slice(0, 80);
    const branchId = isCashier
      ? (req.user?.branchId ? String(req.user.branchId) : 'general')
      : String(req.query.branchId || 'all').trim();
    const period = normalizeCutsPeriod(req.query.period);
    const focus = normalizeCutsFocus(req.query.focus);
    const startDate = normalizeIsoDate(req.query.startDate);
    const endDate = normalizeIsoDate(req.query.endDate);
    if (req.query.startDate && !startDate) throw badRequest('La fecha inicial no es válida');
    if (req.query.endDate && !endDate) throw badRequest('La fecha final no es válida');
    const tz = tenantTimeZone(req.tdb);
    await ensureHandoverSchema(req.tdb);
    const localOpened = `(opened_at AT TIME ZONE '${tz}')`;
    const today = `(now() AT TIME ZONE '${tz}')::date`;
    const params = [];
    const where = [];
    if (search) {
      params.push(`%${search}%`);
      where.push(`(CAST(id AS TEXT) ILIKE $${params.length} OR opened_by ILIKE $${params.length} OR closed_by ILIKE $${params.length} OR received_by ILIKE $${params.length} OR COALESCE(branch_name, 'General') ILIKE $${params.length})`);
    }
    if (branchId === 'general') {
      where.push('branch_id IS NULL');
    } else if (Number.isInteger(Number(branchId)) && Number(branchId) > 0) {
      params.push(Number(branchId));
      where.push(`branch_id = $${params.length}`);
    }
    // Búsqueda + sucursal, sin periodo: sirve para avisar si el periodo elegido esconde cortes existentes.
    const historyWhereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const historyParams = [...params];
    if (period === 'today') where.push(`${localOpened}::date = ${today}`);
    if (period === '7d') where.push(`${localOpened}::date >= ${today} - 6`);
    if (period === '30d') where.push(`${localOpened}::date >= ${today} - 29`);
    if (period === 'month') where.push(`${localOpened}::date >= date_trunc('month', ${today})::date`);
    if (period === 'custom') {
      if (!startDate || !endDate) throw badRequest('Selecciona fecha inicial y fecha final');
      if (startDate > endDate) throw badRequest('La fecha inicial no puede ser mayor que la fecha final');
      params.push(startDate);
      where.push(`${localOpened}::date >= $${params.length}::date`);
      params.push(endDate);
      where.push(`${localOpened}::date <= $${params.length}::date`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // Los contadores de las pestañas describen periodo, sucursal y búsqueda: ignoran la pestaña activa.
    const summaryRow = await req.tdb.get(`${CUTS_CHAIN_CTE} ${CUTS_SUMMARY_SELECT} FROM cut_base ps ${whereSql}`, params);
    const summary = cleanCutsSummary(summaryRow);
    // Solo se consulta cuando el periodo dejó la vista vacía: cuántos cortes hay fuera de ese periodo.
    const historyTotal = summary.total === 0 && period !== 'all'
      ? Number((await req.tdb.get(`${CUTS_CHAIN_CTE} SELECT COUNT(*)::int AS total FROM cut_base ps ${historyWhereSql}`, historyParams))?.total || 0)
      : null;
    const rowWhereSql = CUTS_FOCUS_SQL[focus]
      ? `${whereSql ? `${whereSql} AND` : 'WHERE'} (${CUTS_FOCUS_SQL[focus]})`
      : whereSql;
    const total = focus === 'all' ? summary.total : Number((await req.tdb.get(`${CUTS_CHAIN_CTE} SELECT COUNT(*)::int AS total FROM cut_base ps ${rowWhereSql}`, params))?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const rows = await req.tdb.all(
      `${CUTS_CHAIN_CTE}
       SELECT id, status, opening_amount::float AS opening_amount, closing_amount::float AS closing_amount,
              expected_amount::float AS expected_amount, difference_amount::float AS difference_amount,
              branch_id, branch_name, notes, opened_by, closed_by, received_by, handover_accepted, handover_note,
              prev_id, prev_closing_amount::float AS prev_closing_amount, prev_closed_by,
              to_char(prev_closed_at AT TIME ZONE '${tz}', 'DD Mon YYYY, HH24:MI') AS prev_closed_at,
              to_char(opened_at AT TIME ZONE '${tz}', 'DD Mon YYYY, HH24:MI') AS opened_at,
              to_char(closed_at AT TIME ZONE '${tz}', 'DD Mon YYYY, HH24:MI') AS closed_at
            FROM cut_base ps ${rowWhereSql} ORDER BY ps.opened_at DESC, ps.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    const sessionIds = rows.map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
    const movementRows = sessionIds.length
      ? await req.tdb.all(
        `SELECT id, session_id, kind, amount::float AS amount, note, created_by, COALESCE(category_name, '') AS category_name,
                to_char(created_at AT TIME ZONE '${tz}', 'DD/MM/YYYY HH24:MI') AS created_at,
                to_char(created_at AT TIME ZONE '${tz}', 'HH24:MI') AS created_time
           FROM {s}.pos_cash_movements
          WHERE session_id = ANY($1::int[])
          ORDER BY id ASC`,
        [sessionIds]
      )
      : [];
    const movementsBySession = new Map();
    for (const mov of movementRows) {
      const sid = Number(mov.session_id);
      if (!movementsBySession.has(sid)) movementsBySession.set(sid, []);
      movementsBySession.get(sid).push({
        id: Number(mov.id),
        kind: mov.kind,
        amount: n(mov.amount),
        note: mov.note || '',
        created_by: mov.created_by || '',
        category_name: mov.category_name || '',
        created_at: mov.created_at || '',
        created_time: mov.created_time || '',
      });
    }
    const enriched = await Promise.all(rows.map(async (row) => {
      const totals = await getSessionTotals(req.tdb, row.id);
      const { prev_id, prev_closing_amount, prev_closed_by, prev_closed_at, ...session } = row;
      return {
        ...session,
        expected_cash: row.status === 'closed' ? n(row.expected_amount) : expectedCashForSession(row, totals),
        opening_check: cutOpeningCheck(row),
        totals,
        cash_movements: movementsBySession.get(Number(row.id)) || [],
      };
    }));
    const branches = isCashier
      ? (req.user?.branchId ? [{ id: Number(req.user.branchId), name: req.user.branchName || 'Mi sucursal' }] : [{ id: 'general', name: 'General' }])
      : await req.tdb.all('SELECT id, name FROM {s}.branches ORDER BY active DESC, name');
    res.json({ rows: enriched, branches, summary, historyTotal, page, pageSize, total, totalPages, search, branchId, period, focus, startDate, endDate });
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    next(e);
  }
});

// La integración con Bancos lee los cortes con el mismo cálculo que ve el cajero.
router.getSessionTotals = getSessionTotals;
router.normalizePayment = normalizePayment;

// La venta en ruta cobra con las mismas reglas que la caja (precios, impuestos, promociones y pagos).
router.saleHelpers = { normalizePosItems, normalizeTenantPayment };

module.exports = router;
