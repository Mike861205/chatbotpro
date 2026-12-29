/**
 * Integración con Bancos (FinControl Pro).
 *
 * - El dueño genera o revoca la clave desde Mi negocio → Integraciones.
 * - Bancos consulta los cortes cerrados y los gastos con esa clave (Authorization: Bearer).
 * - Única escritura: Bancos deja sus gastos externos (los capturados a mano en Bancos y las
 *   comisiones de conciliación) en `external_expenses` con origen 'bancos'. No toca ventas,
 *   cortes, gastos de caja ni del módulo Gastos, ni lo capturado a mano en ChatbotPro.
 */
const express = require('express');
const { q, tdb, getSetting, setSetting } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/security');
const { normalizeTimeZone } = require('../utils/regional');
const { ensureCostingSchema } = require('../utils/costing');
const { parseCustomPaymentMethods } = require('../utils/paymentMethods');
const { getSessionTotals } = require('./pos');
const {
  SETTINGS: EXTERNAL_SETTINGS, ensureExternalExpensesSchema, normalizeBancosSnapshot, snapshotHash, replaceBancosExpenses,
  accountCatalogJson,
} = require('../utils/externalExpenses');
const {
  SETTINGS, PLATFORM_IDS, NO_CATEGORY, generateKey, hashKey, keyMatches, bearerToken, parseIds, isIsoDate,
  buildCutExport, buildExpenseExport, formatLocalTime,
} = require('../utils/bancosExport');

const router = express.Router();
const LAST_USED_WRITE_MS = 10 * 60 * 1000;
const MAX_CUTS_LISTED = 5000;
const MAX_EXPENSES_LISTED = 5000;
const PLATFORM_LABELS = { uber: 'Uber Eats', didi: 'Didi Food', rappi: 'Rappi', other: 'Plataforma general' };

const machineLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: 'Demasiadas consultas de integración. Intenta en un minuto.',
});

// ───────────── Dueño: generar, consultar y revocar la clave ─────────────

function requireRealOwner(req, res, next) {
  if (req.user?.role !== 'owner') return res.status(403).json({ error: 'Sólo el dueño puede administrar integraciones' });
  next();
}

async function keyStatus(t) {
  const [hash, hint, createdAt, lastUsedAt, externalSyncedAt, externalCount] = await Promise.all([
    getSetting(t, SETTINGS.hash, ''), getSetting(t, SETTINGS.hint, ''),
    getSetting(t, SETTINGS.createdAt, ''), getSetting(t, SETTINGS.lastUsedAt, ''),
    getSetting(t, EXTERNAL_SETTINGS.syncedAt, ''), getSetting(t, EXTERNAL_SETTINGS.count, ''),
  ]);
  return {
    configured: Boolean(hash),
    hint,
    createdAt: createdAt || null,
    lastUsedAt: lastUsedAt || null,
    externalSyncedAt: externalSyncedAt || null,
    externalCount: externalCount ? Number(externalCount) || 0 : 0,
  };
}

router.get('/bancos', requireAuth, requireRealOwner, async (req, res, next) => {
  try {
    res.json({ ...(await keyStatus(req.tdb)), slug: req.user.slug || req.tenant?.slug || '' });
  } catch (error) { next(error); }
});

router.post('/bancos/key', requireAuth, requireRealOwner, async (req, res, next) => {
  try {
    const key = generateKey();
    await req.tdb.tx(async (tx) => {
      await setSetting(tx, SETTINGS.hash, hashKey(key));
      await setSetting(tx, SETTINGS.hint, key.slice(-4));
      await setSetting(tx, SETTINGS.createdAt, new Date().toISOString());
      await setSetting(tx, SETTINGS.lastUsedAt, '');
    });
    res.json({ ...(await keyStatus(req.tdb)), key, slug: req.user.slug || req.tenant?.slug || '' });
  } catch (error) { next(error); }
});

router.delete('/bancos/key', requireAuth, requireRealOwner, async (req, res, next) => {
  try {
    await req.tdb.tx(async (tx) => {
      for (const key of Object.values(SETTINGS)) await setSetting(tx, key, '');
    });
    res.json(await keyStatus(req.tdb));
  } catch (error) { next(error); }
});

// ───────────── Bancos: lectura con la clave del negocio ─────────────

async function requireIntegrationKey(req, res, next) {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    const presented = bearerToken(req.get('authorization'));
    const deny = () => res.status(401).json({ error: 'Clave de integración inválida' });
    if (!/^[a-z0-9-]{1,80}$/.test(slug) || !presented) return deny();
    const tenant = (await q('SELECT id, slug, business_name, timezone FROM tenants WHERE slug = $1 LIMIT 1', [slug])).rows[0];
    if (!tenant) return deny();
    const t = tdb(tenant.slug);
    t.timezone = normalizeTimeZone(tenant.timezone);
    if (!keyMatches(presented, await getSetting(t, SETTINGS.hash, ''))) return deny();
    const lastUsed = Date.parse(await getSetting(t, SETTINGS.lastUsedAt, '')) || 0;
    if (Date.now() - lastUsed > LAST_USED_WRITE_MS) await setSetting(t, SETTINGS.lastUsedAt, new Date().toISOString());
    req.integrationTenant = tenant;
    req.itdb = t;
    res.set('Cache-Control', 'no-store');
    next();
  } catch (error) { next(error); }
}

const machine = express.Router({ mergeParams: true });
machine.use(machineLimiter, requireIntegrationKey);

machine.get('/catalog', async (req, res, next) => {
  try {
    const t = req.itdb;
    await ensureCostingSchema(t);
    const [branches, categories, usedCategories, customRaw, currency] = await Promise.all([
      t.all('SELECT id, name, active FROM {s}.branches ORDER BY id'),
      t.all('SELECT id, name, active FROM {s}.expense_categories ORDER BY name'),
      t.all(`SELECT DISTINCT COALESCE(NULLIF(trim(category_name), ''), $1) AS name
             FROM {s}.pos_cash_movements
             WHERE kind = 'expense' AND created_at > now() - interval '400 days'`, [NO_CATEGORY]),
      getSetting(t, 'custom_payment_methods_json', '[]'),
      getSetting(t, 'currency', 'MXN'),
    ]);
    const categoryNames = new Map(categories.map((row) => [row.name.trim().toLowerCase(), row]));
    const expenseCategories = categories.map((row) => ({ id: Number(row.id), name: row.name, active: row.active !== false }));
    for (const row of usedCategories) {
      if (!categoryNames.has(row.name.trim().toLowerCase())) expenseCategories.push({ id: null, name: row.name, active: false });
    }
    res.json({
      business: {
        slug: req.integrationTenant.slug,
        name: req.integrationTenant.business_name,
        timezone: t.timezone,
        currency,
      },
      branches: branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) !== 0 })),
      expenseCategories,
      platforms: PLATFORM_IDS.map((id) => ({ id, label: PLATFORM_LABELS[id] })),
      customPaymentMethods: parseCustomPaymentMethods(customRaw).map((row) => ({ id: row.id, label: row.label, active: row.active !== false })),
    });
  } catch (error) { next(error); }
});

// Lista ligera de cortes cerrados en un rango de fechas locales del negocio.
machine.get('/cuts', async (req, res, next) => {
  try {
    const from = String(req.query.from || '');
    const to = String(req.query.to || '');
    if (!isIsoDate(from) || (to && !isIsoDate(to))) return res.status(400).json({ error: 'Usa fechas AAAA-MM-DD' });
    const t = req.itdb;
    const nowIso = new Date().toISOString();
    const rows = await t.all(
      `SELECT id, branch_id, branch_name, opened_at, closed_at,
              to_char(opened_at AT TIME ZONE $1, 'YYYY-MM-DD') AS opened_date,
              to_char(closed_at AT TIME ZONE $1, 'YYYY-MM-DD') AS closed_date,
              to_char(opened_at AT TIME ZONE $1, 'HH24:MI') AS opened_time,
              to_char(closed_at AT TIME ZONE $1, 'HH24:MI') AS closed_time
       FROM {s}.pos_sessions
       WHERE status = 'closed' AND closed_at IS NOT NULL
         AND closed_at >= ($2::date)::timestamp AT TIME ZONE $1
         AND ($3::date IS NULL OR closed_at < (($3::date + 1))::timestamp AT TIME ZONE $1)
       ORDER BY closed_at, id
       LIMIT ${MAX_CUTS_LISTED + 1}`,
      [t.timezone, from, to || null]
    );
    res.json({
      timezone: t.timezone,
      exportedAt: nowIso,
      exportedTime: formatLocalTime(nowIso, t.timezone),
      truncated: rows.length > MAX_CUTS_LISTED,
      cuts: rows.slice(0, MAX_CUTS_LISTED).map((row) => ({
        id: Number(row.id),
        branchId: Number(row.branch_id) > 0 ? Number(row.branch_id) : null,
        branchName: row.branch_name || '',
        openedAt: row.opened_at ? new Date(row.opened_at).toISOString() : null,
        closedAt: new Date(row.closed_at).toISOString(),
        openedDate: row.opened_date,
        closedDate: row.closed_date,
        openedTime: row.opened_time || null,
        closedTime: row.closed_time || null,
      })),
    });
  } catch (error) { next(error); }
});

// Detalle de hasta 30 cortes cerrados, con las cifras del cierre de caja y horas de gastos/ingresos/retiros.
machine.get('/cuts/detail', async (req, res, next) => {
  try {
    const ids = parseIds(req.query.ids);
    if (!ids.length) return res.status(400).json({ error: 'Indica los cortes a consultar' });
    const t = req.itdb;
    const nowIso = new Date().toISOString();
    const sessions = await t.all(
      `SELECT id, status, branch_id, branch_name, opened_at, closed_at, opened_by, closed_by,
              opening_amount::float AS opening_amount, expected_amount::float AS expected_amount,
              closing_amount::float AS closing_amount, difference_amount::float AS difference_amount,
              to_char(opened_at AT TIME ZONE $2, 'YYYY-MM-DD') AS opened_date,
              to_char(closed_at AT TIME ZONE $2, 'YYYY-MM-DD') AS closed_date,
              to_char(opened_at AT TIME ZONE $2, 'HH24:MI') AS opened_time,
              to_char(closed_at AT TIME ZONE $2, 'HH24:MI') AS closed_time
       FROM {s}.pos_sessions WHERE id = ANY($1::int[]) AND status = 'closed'
       ORDER BY closed_at, id`,
      [ids, t.timezone]
    );
    const cuts = [];
    for (const session of sessions) {
      const [totals, expenseRows, expenseLines, movementLines] = await Promise.all([
        getSessionTotals(t, session.id),
        t.all(
          `SELECT COALESCE(NULLIF(trim(category_name), ''), $2) AS category, MAX(category_id) AS category_id,
                  COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::float AS amount
           FROM {s}.pos_cash_movements WHERE session_id = $1 AND kind = 'expense'
           GROUP BY 1`,
          [session.id, NO_CATEGORY]
        ),
        t.all(
          `SELECT id, COALESCE(NULLIF(trim(category_name), ''), $2) AS category, category_id, amount::float AS amount,
                  note, created_by, created_at
           FROM {s}.pos_cash_movements WHERE session_id = $1 AND kind = 'expense' ORDER BY id`,
          [session.id, NO_CATEGORY]
        ),
        t.all(
          `SELECT id, kind, amount::float AS amount, note, created_by, created_at
           FROM {s}.pos_cash_movements WHERE session_id = $1 AND kind IN ('income', 'withdrawal') ORDER BY id`,
          [session.id]
        ),
      ]);
      cuts.push(buildCutExport(session, totals, expenseRows, expenseLines, movementLines, { timezone: t.timezone }));
    }
    const found = new Set(cuts.map((cut) => cut.id));
    res.json({
      timezone: t.timezone,
      exportedAt: nowIso,
      exportedTime: formatLocalTime(nowIso, t.timezone),
      cuts,
      missing: ids.filter((id) => !found.has(id)),
    });
  } catch (error) { next(error); }
});

// Gastos del módulo Gastos (los que registran las sucursales fuera de la caja). Sólo lectura.
// Se listan por fecha del gasto; `createdSince` agrega los capturados después aunque lleven fecha anterior.
machine.get('/expenses', async (req, res, next) => {
  try {
    const from = String(req.query.from || '');
    const to = String(req.query.to || '');
    const createdSince = String(req.query.createdSince || '');
    if (!isIsoDate(from) || (to && !isIsoDate(to))) return res.status(400).json({ error: 'Usa fechas AAAA-MM-DD' });
    if (createdSince && Number.isNaN(Date.parse(createdSince))) return res.status(400).json({ error: 'Fecha de captura inválida' });
    const t = req.itdb;
    const nowIso = new Date().toISOString();
    await ensureCostingSchema(t);
    const rows = await t.all(
      `SELECT e.id, e.branch_id, COALESCE(NULLIF(e.branch_name, ''), b.name, '') AS branch_name,
              to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date, e.concept, e.notes, e.amount::float AS amount,
              e.category_id, e.category_name, e.created_by, e.created_at
       FROM {s}.business_expenses e LEFT JOIN {s}.branches b ON b.id = e.branch_id
       WHERE (e.expense_date >= $1::date AND ($2::date IS NULL OR e.expense_date <= $2::date))
          OR ($3::timestamptz IS NOT NULL AND e.created_at >= $3::timestamptz)
       ORDER BY e.expense_date, e.id
       LIMIT ${MAX_EXPENSES_LISTED + 1}`,
      [from, to || null, createdSince || null]
    );
    res.json({
      timezone: t.timezone,
      exportedAt: nowIso,
      exportedTime: formatLocalTime(nowIso, t.timezone),
      truncated: rows.length > MAX_EXPENSES_LISTED,
      expenses: rows.slice(0, MAX_EXPENSES_LISTED).map((row) => buildExpenseExport(row, { timezone: t.timezone })),
    });
  } catch (error) { next(error); }
});

// Gastos externos que manda Bancos: la foto completa desde su "Importar desde". Reemplaza la anterior.
machine.put('/external-expenses', async (req, res, next) => {
  try {
    const t = req.itdb;
    await ensureExternalExpensesSchema(t);
    const branches = await t.all('SELECT id FROM {s}.branches');
    const snapshot = normalizeBancosSnapshot(req.body, new Set(branches.map((row) => Number(row.id))));
    if (snapshot.error) return res.status(400).json({ error: snapshot.error });
    const hash = snapshotHash(snapshot.from, snapshot.rows);
    const now = new Date().toISOString();
    const unchanged = hash === await getSetting(t, EXTERNAL_SETTINGS.hash, '');
    // El catálogo de cuentas se guarda aunque los gastos no hayan cambiado (alta de una cuenta nueva).
    const catalogJson = snapshot.accounts ? accountCatalogJson(snapshot.accounts) : null;
    const catalogChanged = catalogJson !== null && catalogJson !== await getSetting(t, EXTERNAL_SETTINGS.catalog, '');
    await t.tx(async (tx) => {
      if (!unchanged) {
        await replaceBancosExpenses(tx, snapshot.rows);
        await setSetting(tx, EXTERNAL_SETTINGS.hash, hash);
        await setSetting(tx, EXTERNAL_SETTINGS.count, String(snapshot.rows.length));
        await setSetting(tx, EXTERNAL_SETTINGS.from, snapshot.from);
      }
      if (catalogChanged) await setSetting(tx, EXTERNAL_SETTINGS.catalog, catalogJson);
      await setSetting(tx, EXTERNAL_SETTINGS.syncedAt, now);
    });
    res.json({
      ok: true, unchanged, received: snapshot.rows.length, skipped: snapshot.skipped, syncedAt: now,
      accounts: snapshot.accounts ? snapshot.accounts.length : null,
    });
  } catch (error) { next(error); }
});

router.use('/bancos/:slug/v1', machine);

module.exports = router;
