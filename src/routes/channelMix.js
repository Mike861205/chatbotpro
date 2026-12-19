const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const hs = require('../utils/hourlySales');
const cm = require('../utils/channelMix');
const { loadLiveCosts, liveCostsJson, itemUnitCostSql } = require('../utils/liveCosts');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('canales-venta'));
router.use(requireOwner);

// sucursal: all → null · general (sin sucursal) → 0 · id → id
function parseBranch(raw) {
  const value = String(raw || 'all').trim().toLowerCase();
  if (value === 'general' || value === 'none') return { key: 'general', id: 0 };
  const id = Number.parseInt(value, 10);
  if (Number.isInteger(id) && id > 0 && String(id) === value) return { key: String(id), id };
  return { key: 'all', id: null };
}

// Mismos filtros que el reporte de ventas: sin cancelados, sólo lo ya cobrado, en la fecha
// financiera (cobro de un crédito si lo hay) y en la zona horaria del negocio.
const RANGE_SQL = `rng AS (
  SELECT ($2::date)::timestamp AT TIME ZONE $1::text AS lo,
         (($3::date + 1))::timestamp AT TIME ZONE $1::text AS hi
)`;

const scopeSql = (joins = '') => `
  FROM {s}.orders o
  CROSS JOIN rng
  ${joins}
  WHERE o.status != 'cancelado'
    AND o.channel <> 'table_account'
    AND COALESCE(o.payment_status, 'paid') = 'paid'
    AND COALESCE(o.credit_paid_at, o.created_at) >= rng.lo
    AND COALESCE(o.credit_paid_at, o.created_at) < rng.hi
    AND ($4::int IS NULL OR COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0), 0) = $4::int)`;

// Costo de cada pedido con la receta vigente (ver utils/liveCosts); $5 trae los costos vigentes.
const COST_JOIN = `LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(
             ${itemUnitCostSql('$5')}
             * COALESCE(NULLIF(item->>'qty', '')::numeric, NULLIF(item->>'quantity', '')::numeric, 0)
           ), 0)::numeric AS cogs,
           COUNT(*)::int AS lines
    FROM jsonb_array_elements(COALESCE(NULLIF(o.items, '')::jsonb, '[]'::jsonb)) item
    LEFT JOIN {s}.products p
      ON p.id = COALESCE(NULLIF(item->>'id', '')::int, NULLIF(item->>'product_id', '')::int)
  ) item_cost ON TRUE`;

// Pedidos agrupados por día × sucursal × canal (y plataforma), con su desglose de cobro y costo.
async function fetchRows(tdb, { timeZone, start, end, branchId, liveCosts }) {
  const rows = await tdb.all(
    `WITH ${RANGE_SQL},
     base AS (
       SELECT o.id, o.total::numeric AS total, o.payment_method, o.receiving_mode_behavior, o.delivery,
              COALESCE(o.delivery_fee, 0)::numeric AS delivery_fee,
              COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0), 0) AS branch_id,
              (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE $1::text)::date AS day,
              ${cm.BREAKDOWN_SQL('o')} AS bd,
              CASE WHEN item_cost.lines > 0 THEN item_cost.cogs ELSE COALESCE(o.cogs_total, 0) END::numeric AS cogs
       ${scopeSql(COST_JOIN)}
     ),
     classified AS (
       SELECT b.*, ${cm.CHANNEL_SQL('b', 'b.bd')} AS ch FROM base b
     ),
     split AS (
       SELECT c.*,
              CASE WHEN c.payment_method = 'cash' THEN c.total
                   WHEN c.payment_method IN ('mixed', 'multiple') THEN COALESCE((c.bd ->> 'cash')::numeric, 0) ELSE 0 END AS pay_cash,
              CASE WHEN c.payment_method = 'card' THEN c.total
                   WHEN c.payment_method IN ('mixed', 'multiple') THEN COALESCE((c.bd ->> 'card')::numeric, 0) ELSE 0 END AS pay_card,
              CASE WHEN c.payment_method = 'transfer' THEN c.total
                   WHEN c.payment_method IN ('mixed', 'multiple') THEN COALESCE((c.bd ->> 'transfer')::numeric, 0) ELSE 0 END AS pay_transfer,
              CASE WHEN c.payment_method = 'platform' THEN c.total
                   WHEN c.payment_method IN ('mixed', 'multiple') THEN COALESCE((c.bd ->> 'platform')::numeric, 0) ELSE 0 END AS pay_platform
       FROM classified c
     )
     SELECT to_char(s.day, 'YYYY-MM-DD') AS day,
            s.branch_id,
            s.ch AS channel,
            CASE WHEN s.ch = 'platform'
                 THEN COALESCE(NULLIF(s.bd ->> 'platformProvider', ''), NULLIF(s.bd ->> 'platform_provider', ''), '')
                 ELSE '' END AS provider,
            COUNT(*)::int AS tickets,
            SUM(s.total)::float AS sales,
            SUM(s.cogs)::float AS cogs,
            SUM(s.delivery_fee)::float AS delivery_fee,
            SUM(s.pay_cash)::float AS cash,
            SUM(s.pay_card)::float AS card,
            SUM(s.pay_transfer)::float AS transfer,
            SUM(s.pay_platform)::float AS platform,
            SUM(GREATEST(s.total - s.pay_cash - s.pay_card - s.pay_transfer - s.pay_platform, 0))::float AS other
     FROM split s
     GROUP BY 1, 2, 3, 4
     ORDER BY 1, 2, 3, 4`,
    [timeZone, start, end, branchId, liveCostsJson(liveCosts)]
  );
  return rows.map((row) => ({
    day: row.day,
    branch_id: Number(row.branch_id) || 0,
    channel: row.channel,
    provider: row.provider || '',
    tickets: Number(row.tickets) || 0,
    sales: Number(row.sales) || 0,
    cogs: Number(row.cogs) || 0,
    delivery_fee: Number(row.delivery_fee) || 0,
    cash: Number(row.cash) || 0,
    card: Number(row.card) || 0,
    transfer: Number(row.transfer) || 0,
    platform: Number(row.platform) || 0,
    other: Number(row.other) || 0,
  }));
}

// Total de control: ventas y tickets del mismo alcance SIN clasificar. Los tres canales deben sumar esto.
async function fetchControl(tdb, { timeZone, start, end, branchId }) {
  const row = await tdb.get(
    `WITH ${RANGE_SQL}
     SELECT COALESCE(SUM(o.total), 0)::float AS sales, COUNT(*)::int AS tickets
     ${scopeSql()}`,
    [timeZone, start, end, branchId]
  );
  return { sales: Number(row?.sales) || 0, tickets: Number(row?.tickets) || 0 };
}

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const timeZone = req.timezone;
    const nowRow = await req.tdb.get(`SELECT to_char(now() AT TIME ZONE $1::text, 'YYYY-MM-DD') AS date`, [timeZone]);
    const range = hs.resolveRange({ period: req.query.period, start: req.query.start, end: req.query.end }, nowRow.date);
    const compare = String(req.query.compare || '1') === '0' ? null : hs.compareRange(range);
    const branch = parseBranch(req.query.branch);
    const liveCosts = await loadLiveCosts(req.tdb);

    const [rows, prevRows, control, branches] = await Promise.all([
      fetchRows(req.tdb, { timeZone, start: range.start, end: range.end, branchId: branch.id, liveCosts }),
      compare ? fetchRows(req.tdb, { timeZone, start: compare.start, end: compare.end, branchId: branch.id, liveCosts }) : null,
      fetchControl(req.tdb, { timeZone, start: range.start, end: range.end, branchId: branch.id }),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
    ]);

    const branchList = branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) }));
    const branchName = branch.key === 'all'
      ? 'Todas las sucursales (General)'
      : branch.key === 'general'
        ? 'Sin sucursal asignada'
        : (branchList.find((row) => String(row.id) === branch.key)?.name || 'Sucursal');

    res.json({
      ...cm.buildChannelMix({
        rows,
        prevRows,
        branches: branchList,
        range,
        compare,
        control,
        scope: { branch: branch.key, branchName },
      }),
      branchList,
    });
  } catch (error) {
    if (error.statusCode === 400) return res.status(400).json({ error: error.message });
    next(error);
  }
});

// Expuestas para poder probar las consultas contra una base real.
router.fetchRows = fetchRows;
router.fetchControl = fetchControl;
router.parseBranch = parseBranch;

module.exports = router;
