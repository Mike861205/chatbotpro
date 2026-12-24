const express = require('express');
const { requireAuth, requireModules } = require('../middleware/auth');
const { q, getSetting, setSetting } = require('../db');
const cs = require('../utils/cashSemaphore');
const coach = require('../utils/cashierCoach');

const router = express.Router();
router.use(requireAuth);

const CONFIG_KEY = 'semaphore_config_json';

async function loadConfig(tdb) {
  return cs.normalizeConfig(await getSetting(tdb, CONFIG_KEY, '{}'));
}

async function localToday(tdb, timeZone) {
  const row = await tdb.get("SELECT to_char((now() AT TIME ZONE $1::text)::date, 'YYYY-MM-DD') AS today", [timeZone]);
  return row.today;
}

// ───────────────────────── Consultas ─────────────────────────
// Una "caja" es quien abre el turno (pos_sessions.opened_by) en una sucursal: las ventas
// se ligan a su sesión. Todo sale agrupado por caja y día local del negocio.

const LOWER = '(($2::date)::timestamp AT TIME ZONE $1::text)';
const UPPER = '((($3::date + 1))::timestamp AT TIME ZONE $1::text)';
const localDay = (column) => `to_char((${column} AT TIME ZONE $1::text)::date, 'YYYY-MM-DD')`;

const EFFECTIVE_TOTAL = '(o.total - COALESCE(o.sar_credit_adjustment_total, 0))';
const SALE_COUNTS = "(o.status <> 'cancelado' AND COALESCE(o.payment_status, 'paid') = 'paid')";
const breakdownAmount = (key) => `CASE WHEN o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
  THEN COALESCE(NULLIF(o.payment_breakdown::jsonb ->> '${key}', '')::numeric, 0) ELSE 0 END`;
const methodAmount = (method) => `CASE WHEN o.payment_method = '${method}' THEN ${EFFECTIVE_TOTAL}
  WHEN o.payment_method = 'mixed' THEN ${breakdownAmount(method)} ELSE 0 END`;
const soldSum = (expression) => `COALESCE(SUM(CASE WHEN ${SALE_COUNTS} THEN ${expression} ELSE 0 END), 0)::float`;
const EVENT_TIME = 'COALESCE(o.credit_paid_at, o.created_at)';

async function fetchDayRows(tdb, { timeZone, from, to, tolerance }) {
  const range = [timeZone, from, to];
  const [orders, sessions, movements, audit] = await Promise.all([
    tdb.all(
      `SELECT s.opened_by AS username, COALESCE(s.branch_id, 0)::int AS branch_id, ${localDay(EVENT_TIME)} AS day,
              COUNT(*) FILTER (WHERE ${SALE_COUNTS})::int AS tickets,
              COUNT(*) FILTER (WHERE o.status = 'cancelado')::int AS cancelled,
              COALESCE(SUM(o.total) FILTER (WHERE o.status = 'cancelado'), 0)::float AS cancelled_amount,
              ${soldSum(EFFECTIVE_TOTAL)} AS sales,
              ${soldSum(methodAmount('cash'))} AS cash,
              ${soldSum(methodAmount('card'))} AS card,
              ${soldSum(methodAmount('transfer'))} AS transfer,
              ${soldSum(methodAmount('platform'))} AS platform,
              ${soldSum(`CASE WHEN o.payment_method NOT IN ('cash','card','transfer','platform','mixed','multiple') THEN ${EFFECTIVE_TOTAL} ELSE 0 END`)} AS other
       FROM {s}.orders o
       JOIN {s}.pos_sessions s
         ON s.id = CASE WHEN o.status = 'cancelado' THEN o.pos_session_id ELSE COALESCE(o.credit_paid_session_id, o.pos_session_id) END
       WHERE o.channel = 'pos' AND ${EVENT_TIME} >= ${LOWER} AND ${EVENT_TIME} < ${UPPER}
       GROUP BY 1, 2, 3`,
      range
    ),
    tdb.all(
      `SELECT s.opened_by AS username, COALESCE(s.branch_id, 0)::int AS branch_id, ${localDay('s.opened_at')} AS day,
              COUNT(*)::int AS sessions,
              COUNT(*) FILTER (WHERE s.status = 'closed')::int AS closed,
              COALESCE(SUM(LEAST(EXTRACT(EPOCH FROM (COALESCE(s.closed_at, now()) - s.opened_at)) / 3600.0, 16)), 0)::float AS hours,
              COALESCE(SUM(s.difference_amount) FILTER (WHERE s.status = 'closed'), 0)::float AS diff_sum,
              COUNT(*) FILTER (WHERE s.status = 'closed' AND s.difference_amount < -($4::numeric))::int AS short_sessions,
              COUNT(*) FILTER (WHERE s.status = 'closed' AND ABS(COALESCE(s.difference_amount, 0)) < 0.005)::int AS exact_sessions
       FROM {s}.pos_sessions s
       WHERE s.opened_at >= ${LOWER} AND s.opened_at < ${UPPER}
       GROUP BY 1, 2, 3`,
      [...range, tolerance]
    ),
    tdb.all(
      `SELECT s.opened_by AS username, COALESCE(s.branch_id, 0)::int AS branch_id, ${localDay('s.opened_at')} AS day,
              COALESCE(SUM(m.amount) FILTER (WHERE m.kind IN ('withdrawal', 'expense')), 0)::float AS outflow
       FROM {s}.pos_cash_movements m
       JOIN {s}.pos_sessions s ON s.id = m.session_id
       WHERE s.opened_at >= ${LOWER} AND s.opened_at < ${UPPER}
       GROUP BY 1, 2, 3`,
      range
    ),
    tdb.all(
      `SELECT username, branch_id, day, SUM(edits)::int AS payment_edits, SUM(reprints)::int AS reprints
       FROM (
         SELECT COALESCE(NULLIF(s.opened_by, ''), CASE WHEN sal.actor_role = 'cashier' THEN sal.actor_username END) AS username,
                COALESCE(s.branch_id, sal.branch_id, 0)::int AS branch_id,
                ${localDay('sal.created_at')} AS day,
                (sal.event_type = 'sale_payment_edited')::int AS edits,
                (sal.event_type = 'ticket_reprinted')::int AS reprints
         FROM {s}.sales_audit_log sal
         LEFT JOIN {s}.pos_sessions s ON s.id = sal.session_id
         WHERE sal.event_type IN ('sale_payment_edited', 'ticket_reprinted')
           AND sal.created_at >= ${LOWER} AND sal.created_at < ${UPPER}
       ) events
       WHERE username IS NOT NULL
       GROUP BY 1, 2, 3`,
      range
    ),
  ]);

  const camel = {
    cancelled_amount: 'cancelledAmount', diff_sum: 'diffSum', short_sessions: 'shortSessions',
    exact_sessions: 'exactSessions', payment_edits: 'paymentEdits',
  };
  const dayRows = [];
  for (const source of [orders, sessions, movements, audit]) {
    for (const row of source) {
      if (!row.username) continue;
      const out = { key: `${row.branch_id}:${row.username}`, username: row.username, branchId: row.branch_id, day: row.day };
      for (const [field, value] of Object.entries(row)) {
        if (['username', 'branch_id', 'day'].includes(field)) continue;
        out[camel[field] || field] = Number(value) || 0;
      }
      dayRows.push(out);
    }
  }
  return dayRows;
}

async function loadCajaMeta(req, dayRows) {
  const [users, branches] = await Promise.all([
    q('SELECT username, display_name, role FROM users WHERE tenant_id = $1', [req.tenant.id]),
    req.tdb.all('SELECT id, name FROM {s}.branches'),
  ]);
  const userByName = new Map(users.rows.map((user) => [user.username, user]));
  const branchName = new Map(branches.map((branch) => [Number(branch.id), branch.name]));
  const cajas = new Map();
  for (const row of dayRows) {
    if (cajas.has(row.key)) continue;
    const user = userByName.get(row.username);
    cajas.set(row.key, {
      username: row.username,
      name: user?.display_name || row.username,
      role: user?.role || '',
      branchId: row.branchId,
      branchName: row.branchId ? (branchName.get(row.branchId) || `Sucursal ${row.branchId}`) : 'General',
    });
  }
  return { cajas, branches: branches.map((branch) => ({ id: Number(branch.id), name: branch.name })) };
}

// ───────────────────────── Espejo del cajero ─────────────────────────
// Lo ve la propia caja (no necesita el módulo): sólo sus datos y un promedio de otras
// cajas cuando hay al menos dos. Nunca el dato de una compañera en particular.

const MEASURED = Object.freeze([
  { icon: 'ph-x-circle', text: 'Cancelaciones de ventas' },
  { icon: 'ph-arrows-left-right', text: 'Cambios de forma de pago' },
  { icon: 'ph-printer', text: 'Reimpresiones de ticket' },
  { icon: 'ph-scales', text: 'Diferencias en el corte de caja' },
  { icon: 'ph-hand-coins', text: 'Retiros y gastos de caja' },
  { icon: 'ph-chart-donut', text: 'Cómo se reparten las ventas por forma de pago' },
]);

const COACH_HISTORY_DAYS = 56;

// Lectura del turno: lo de hoy de esta caja y cómo suele ir su sucursal a esta misma hora.
async function loadDayReading(req, { today, branchId, closed, config }) {
  const { tdb, timezone: timeZone, user } = req;
  const session = await tdb.get(
    `SELECT id, (EXTRACT(EPOCH FROM (now() - opened_at)) / 3600.0)::float AS hours_open, ${localDay('opened_at')} AS day, opened_by
     FROM {s}.pos_sessions
     WHERE status = 'open' AND COALESCE(branch_id, 0) = $2 AND ($2::int > 0 OR opened_by = $3)
     ORDER BY opened_at DESC LIMIT 1`,
    [timeZone, branchId, user.username]
  );
  // Las ventas se ligan a quien abrió la caja: si hay turno abierto, se lee ese.
  const cashier = session?.opened_by || user.username;
  // Un turno que cruzó la medianoche sigue contando desde que abrió.
  const from = session && session.day < today ? session.day : today;

  const [dayRows, removals, history, closedToday] = await Promise.all([
    fetchDayRows(tdb, { timeZone, from, to: today, tolerance: config.shortageTolerance }),
    tdb.get(
      `SELECT COUNT(*)::int AS total
       FROM {s}.sales_audit_log sal
       LEFT JOIN {s}.pos_sessions s ON s.id = sal.session_id
       WHERE sal.event_type IN ('table_round_edited', 'table_round_deleted')
         AND COALESCE(NULLIF(s.opened_by, ''), sal.actor_username) = $3
         AND COALESCE(s.branch_id, sal.branch_id, 0) = $4
         AND sal.created_at >= ${LOWER}`,
      [timeZone, from, cashier, branchId]
    ),
    tdb.all(
      `SELECT ${localDay(EVENT_TIME)} AS day,
              EXTRACT(DOW FROM (${EVENT_TIME} AT TIME ZONE $1::text))::int AS weekday,
              COUNT(*)::int AS tickets,
              COALESCE(SUM(${methodAmount('cash')}), 0)::float AS cash,
              COALESCE(SUM(${EFFECTIVE_TOTAL}), 0)::float AS collected
       FROM {s}.orders o
       JOIN {s}.pos_sessions s ON s.id = COALESCE(o.credit_paid_session_id, o.pos_session_id)
       WHERE o.channel = 'pos' AND ${SALE_COUNTS} AND COALESCE(s.branch_id, 0) = $4
         AND ${EVENT_TIME} >= ${LOWER} AND ${EVENT_TIME} < ${UPPER}
         AND (${EVENT_TIME} AT TIME ZONE $1::text)::time <= (now() AT TIME ZONE $1::text)::time
       GROUP BY 1, 2`,
      [timeZone, cs.addDays(today, -COACH_HISTORY_DAYS), today, branchId]
    ),
    tdb.get(
      `SELECT COUNT(*)::int AS total FROM {s}.pos_sessions
       WHERE opened_by = $3 AND COALESCE(branch_id, 0) = $4 AND status = 'closed' AND closed_at >= ${LOWER}`,
      [timeZone, today, user.username, branchId]
    ),
  ]);

  const own = cs.emptyAgg();
  for (const row of dayRows) {
    if (row.key !== `${branchId}:${cashier}`) continue;
    for (const field of cs.SUM_FIELDS) own[field] += Number(row[field]) || 0;
  }
  const weekday = cs.weekdayOf(today);
  return coach.buildCoach({
    session: session ? { id: session.id, hoursOpen: session.hours_open } : null,
    closedToday: Number(closedToday?.total) > 0,
    durations: closed.map((row) => row.hours),
    own: { ...own, collected: own.cash + own.card + own.transfer + own.platform + own.other },
    corrections: { paymentEdits: own.paymentEdits, reprints: own.reprints, productRemovals: removals?.total },
    branchToday: history.find((row) => row.day === today),
    usual: coach.usualAtThisHour(history, today, weekday),
    streak: cs.streakStats(closed, config.shortageTolerance),
    tolerance: config.shortageTolerance,
    variant: weekday,
  });
}

router.get('/me', async (req, res, next) => {
  try {
    const config = await loadConfig(req.tdb);
    const nudges = config.nudges;
    const name = req.user.displayName || req.user.username;
    // La pantalla del cliente la puede usar quien cobra (también el dueño); el resto es sólo para cajas.
    const base = { active: false, role: req.user.role, name, customerScreen: Boolean(nudges.customerScreen) };
    if (req.user.role !== 'cashier' || !nudges.enabled) return res.json(base);

    const timeZone = req.timezone;
    const today = await localToday(req.tdb, timeZone);
    const branchId = Number(req.user.branchId) || 0;
    const key = `${branchId}:${req.user.username}`;
    const period = cs.resolvePeriod({ period: '7d' }, today);

    const [dayRows, closed] = await Promise.all([
      nudges.mirror ? fetchDayRows(req.tdb, { timeZone, from: period.start, to: period.end, tolerance: config.shortageTolerance }) : [],
      req.tdb.all(
        `SELECT difference_amount::float AS difference,
                (EXTRACT(EPOCH FROM (closed_at - opened_at)) / 3600.0)::float AS hours
         FROM {s}.pos_sessions
         WHERE opened_by = $1 AND COALESCE(branch_id, 0) = $2 AND status = 'closed' AND difference_amount IS NOT NULL
         ORDER BY closed_at DESC LIMIT 60`,
        [req.user.username, branchId]
      ),
    ]);
    const cajas = new Map(dayRows.map((row) => [row.key, { branchId: row.branchId }]));
    // Si la lectura falla, la caja conserva su saludo de siempre.
    const day = nudges.greeting
      ? await loadDayReading(req, { today, branchId, closed, config }).catch((error) => {
        console.warn('[semaforo] No se pudo armar la lectura del turno:', error.message);
        return null;
      })
      : null;
    res.json({
      ...base,
      active: true,
      branchName: req.user.branchName || '',
      nudges,
      tolerance: config.shortageTolerance,
      streak: cs.streakStats(closed, config.shortageTolerance),
      mirror: nudges.mirror ? cs.buildMirror({ dayRows, key, branchId, cajas, config, period }) : null,
      measured: nudges.transparency ? MEASURED : [],
      day,
    });
  } catch (error) {
    next(error);
  }
});

// ───────────────────────── Módulo del dueño ─────────────────────────

router.use(requireModules('semaforo'));

router.get('/', async (req, res, next) => {
  try {
    const config = await loadConfig(req.tdb);
    const timeZone = req.timezone;
    const today = await localToday(req.tdb, timeZone);
    const period = cs.resolvePeriod({ period: req.query.period, start: req.query.start, end: req.query.end }, today);
    const baseline = cs.baselineRange(config, period);
    const from = baseline.start < period.start ? baseline.start : period.start;
    const dayRows = await fetchDayRows(req.tdb, { timeZone, from, to: period.end, tolerance: config.shortageTolerance });
    const { cajas, branches } = await loadCajaMeta(req, dayRows);
    res.json({
      ...cs.buildSemaphore({ dayRows, cajas, config, period, today }),
      branchList: branches,
      groups: cs.GROUP_LABELS,
    });
  } catch (error) {
    if (error.statusCode === 400) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.get('/config', async (req, res, next) => {
  try {
    res.json({ config: await loadConfig(req.tdb) });
  } catch (error) {
    next(error);
  }
});

router.put('/config', async (req, res, next) => {
  try {
    if (req.user.role !== 'owner') return res.status(403).json({ error: 'Sólo el administrador puede cambiar esta configuración' });
    const config = cs.normalizeConfig(req.body?.config ?? req.body);
    await setSetting(req.tdb, CONFIG_KEY, JSON.stringify(config));
    res.json({ ok: true, config });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
module.exports.fetchDayRows = fetchDayRows;
