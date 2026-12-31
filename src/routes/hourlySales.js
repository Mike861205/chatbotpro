const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const hs = require('../utils/hourlySales');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('ventas-hora'));
router.use(requireOwner);

// Un turno de caja que se quedó abierto no debe inventar horas: se cuenta máximo esto desde su apertura.
const MAX_SESSION_HOURS = 18;

// sucursal: all → null · general (sin sucursal) → 0 · id → id
function parseBranch(raw) {
  const value = String(raw || 'all').trim().toLowerCase();
  if (value === 'general' || value === 'none') return { key: 'general', id: 0 };
  const id = Number.parseInt(value, 10);
  if (Number.isInteger(id) && id > 0 && String(id) === value) return { key: String(id), id };
  return { key: 'all', id: null };
}

const RANGE_SQL = `params AS (
  SELECT ($2::date)::timestamp AT TIME ZONE $1::text AS lo,
         (($3::date + 1))::timestamp AT TIME ZONE $1::text AS hi
)`;

// Ventas cobradas del periodo en hora local: la misma regla para las horas y para el ritmo de tickets.
const SALE_SQL = `sale AS (
       SELECT x.branch_id,
              (x.ev AT TIME ZONE $1::text)::date AS day,
              EXTRACT(HOUR FROM x.ev AT TIME ZONE $1::text)::int AS hour,
              x.total
       FROM (
         SELECT COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0), 0) AS branch_id,
                COALESCE(o.credit_paid_at, o.created_at) AS ev,
                o.total
         FROM {s}.orders o
         WHERE o.status != 'cancelado'
           AND o.channel <> 'table_account'
           AND COALESCE(o.payment_status, 'paid') = 'paid'
       ) x, params p
       WHERE x.ev >= p.lo AND x.ev < p.hi
         AND ($4::int IS NULL OR x.branch_id = $4::int)
     )`;

// Una "celda" es una sucursal, un día local y una hora en que el negocio operó: hubo ventas o una
// caja abierta. Cada celda cuenta como una unidad abierta; el promedio por hora se saca de ahí.
async function fetchCells(tdb, { timeZone, start, end, branchId }) {
  return tdb.all(
    `WITH ${RANGE_SQL},
     ${SALE_SQL},
     sale_cell AS (
       SELECT branch_id, day, hour, SUM(total)::float AS sales, COUNT(*)::int AS tickets
       FROM sale GROUP BY 1, 2, 3
     ),
     sess_cell AS (
       SELECT DISTINCT COALESCE(s.branch_id, 0) AS branch_id, g.lh::date AS day, EXTRACT(HOUR FROM g.lh)::int AS hour
       FROM {s}.pos_sessions s
       CROSS JOIN params p
       CROSS JOIN LATERAL generate_series(
         date_trunc('hour', s.opened_at AT TIME ZONE $1::text),
         date_trunc('hour', GREATEST(
           s.opened_at,
           LEAST(COALESCE(s.closed_at, now()), s.opened_at + interval '${MAX_SESSION_HOURS} hours') - interval '1 second'
         ) AT TIME ZONE $1::text),
         interval '1 hour'
       ) AS g(lh)
       WHERE s.opened_at < p.hi
         AND COALESCE(s.closed_at, now()) >= p.lo
         AND ($4::int IS NULL OR COALESCE(s.branch_id, 0) = $4::int)
         AND g.lh::date BETWEEN $2::date AND $3::date
     ),
     cell AS (
       SELECT branch_id, day, hour FROM sale_cell
       UNION
       SELECT branch_id, day, hour FROM sess_cell
     )
     SELECT c.branch_id,
            EXTRACT(ISODOW FROM c.day)::int AS dow,
            c.hour,
            COUNT(*)::int AS units,
            COALESCE(SUM(sc.sales), 0)::float AS sales,
            COALESCE(SUM(sc.tickets), 0)::int AS tickets
     FROM cell c
     LEFT JOIN sale_cell sc ON sc.branch_id = c.branch_id AND sc.day = c.day AND sc.hour = c.hour
     GROUP BY 1, 2, 3
     ORDER BY 1, 2, 3`,
    [timeZone, start, end, branchId]
  );
}

// Por sucursal: cuántos días hubo turno, horas de caja abierta y a qué hora abre/cierra en promedio
// (primera apertura y último cierre de cada día, aunque haya varios turnos de cajeros distintos).
async function fetchSessionRows(tdb, { timeZone, start, end, branchId }) {
  const rows = await tdb.all(
    `WITH ${RANGE_SQL},
     d AS (
       SELECT COALESCE(s.branch_id, 0) AS branch_id,
              (s.opened_at AT TIME ZONE $1::text)::date AS day,
              MIN(s.opened_at AT TIME ZONE $1::text) AS first_open,
              MAX(COALESCE(s.closed_at, now()) AT TIME ZONE $1::text) AS last_close,
              BOOL_AND(s.closed_at IS NOT NULL) AS all_closed,
              SUM(LEAST(EXTRACT(EPOCH FROM (COALESCE(s.closed_at, now()) - s.opened_at)) / 3600.0, ${MAX_SESSION_HOURS})) AS open_hours
       FROM {s}.pos_sessions s
       CROSS JOIN params p
       WHERE s.opened_at >= p.lo AND s.opened_at < p.hi
         AND ($4::int IS NULL OR COALESCE(s.branch_id, 0) = $4::int)
       GROUP BY 1, 2
     )
     SELECT branch_id,
            COUNT(*)::int AS days,
            COUNT(*) FILTER (WHERE all_closed)::int AS closed_days,
            COALESCE(SUM(open_hours), 0)::float AS open_hours,
            AVG(EXTRACT(EPOCH FROM (first_open - day::timestamp)) / 60.0)::float AS avg_open_min,
            (AVG(EXTRACT(EPOCH FROM (last_close - day::timestamp)) / 60.0) FILTER (WHERE all_closed))::float AS avg_close_min
     FROM d
     GROUP BY branch_id`,
    [timeZone, start, end, branchId]
  );
  return rows.map((row) => ({
    branchId: Number(row.branch_id) || 0,
    days: Number(row.days) || 0,
    closedDays: Number(row.closed_days) || 0,
    openHours: Number(row.open_hours) || 0,
    avgOpenMin: row.avg_open_min === null ? null : Number(row.avg_open_min),
    avgCloseMin: row.avg_close_min === null ? null : Number(row.avg_close_min),
  }));
}

// Para el ritmo de tickets hacen falta los días y los turnos uno por uno: las celdas vienen sumadas
// por día de la semana y no dicen cuántos días se trabajó ni cuántas horas reales estuvo abierto.
async function fetchOperation(tdb, { timeZone, start, end, branchId }) {
  const params = [timeZone, start, end, branchId];
  const [days, sessions] = await Promise.all([
    tdb.all(
      `WITH ${RANGE_SQL},
     ${SALE_SQL}
     SELECT branch_id, to_char(day, 'YYYY-MM-DD') AS day, COUNT(*)::int AS tickets,
            array_agg(DISTINCT hour) AS hours
     FROM sale GROUP BY branch_id, day`,
      params
    ),
    tdb.all(
      `WITH ${RANGE_SQL}
     SELECT COALESCE(s.branch_id, 0) AS branch_id,
            (EXTRACT(EPOCH FROM s.opened_at AT TIME ZONE $1::text) / 60.0)::float AS start_min,
            (EXTRACT(EPOCH FROM LEAST(COALESCE(s.closed_at, now()), s.opened_at + interval '${MAX_SESSION_HOURS} hours')
              AT TIME ZONE $1::text) / 60.0)::float AS end_min
     FROM {s}.pos_sessions s
     CROSS JOIN params p
     WHERE s.opened_at < p.hi
       AND s.opened_at >= p.lo - interval '${MAX_SESSION_HOURS} hours'
       AND COALESCE(s.closed_at, now()) >= p.lo
       AND ($4::int IS NULL OR COALESCE(s.branch_id, 0) = $4::int)`,
      params
    ),
  ]);
  return {
    days: days.map((row) => ({ branchId: Number(row.branch_id) || 0, day: row.day, tickets: Number(row.tickets) || 0, hours: (row.hours || []).map(Number) })),
    sessions: sessions.map((row) => ({ branchId: Number(row.branch_id) || 0, start: Number(row.start_min), end: Number(row.end_min) })),
  };
}

const camelCells = (rows) => rows.map((row) => ({
  branchId: Number(row.branch_id) || 0,
  dow: Number(row.dow),
  hour: Number(row.hour),
  units: Number(row.units) || 0,
  sales: Number(row.sales) || 0,
  tickets: Number(row.tickets) || 0,
}));

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const timeZone = req.timezone;
    const nowRow = await req.tdb.get(
      `SELECT to_char(now() AT TIME ZONE $1::text, 'YYYY-MM-DD') AS date,
              EXTRACT(HOUR FROM now() AT TIME ZONE $1::text)::int AS hour`,
      [timeZone]
    );
    const range = hs.resolveRange({ period: req.query.period, start: req.query.start, end: req.query.end }, nowRow.date);
    const compare = String(req.query.compare || '1') === '0' ? null : hs.compareRange(range);
    const branch = parseBranch(req.query.branch);

    const [cells, prevCells, sessionRows, operation, prevOperation, branches] = await Promise.all([
      fetchCells(req.tdb, { timeZone, start: range.start, end: range.end, branchId: branch.id }),
      compare ? fetchCells(req.tdb, { timeZone, start: compare.start, end: compare.end, branchId: branch.id }) : null,
      fetchSessionRows(req.tdb, { timeZone, start: range.start, end: range.end, branchId: branch.id }),
      fetchOperation(req.tdb, { timeZone, start: range.start, end: range.end, branchId: branch.id }),
      compare ? fetchOperation(req.tdb, { timeZone, start: compare.start, end: compare.end, branchId: branch.id }) : null,
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
    ]);

    const branchList = branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) }));
    const branchName = branch.key === 'all'
      ? 'Todas las sucursales (General)'
      : branch.key === 'general'
        ? 'Sin sucursal asignada'
        : (branchList.find((row) => String(row.id) === branch.key)?.name || 'Sucursal');

    res.json({
      ...hs.buildHourly({
        cells: camelCells(cells),
        prevCells: prevCells ? camelCells(prevCells) : null,
        sessionRows,
        operation,
        prevOperation,
        branches: branchList,
        range,
        compare,
        scope: { branch: branch.key, branchName },
        now: nowRow,
      }),
      branchList,
      dowLabels: hs.DOW_LABELS,
    });
  } catch (error) {
    if (error.statusCode === 400) return res.status(400).json({ error: error.message });
    next(error);
  }
});

// Expuestas para poder probar las consultas contra una base real.
router.fetchCells = fetchCells;
router.fetchSessionRows = fetchSessionRows;
router.fetchOperation = fetchOperation;
router.camelCells = camelCells;
router.parseBranch = parseBranch;

module.exports = router;
