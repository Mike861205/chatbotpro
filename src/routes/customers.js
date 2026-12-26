const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { decrypt } = require('../utils/crypto');
const { buildCustomerReport, resolveCustomerPeriod } = require('../utils/customerReport');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('clientes'));
router.use(requireOwner);

function decodeCustomerField(value, fallback = '') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const dec = decrypt(raw);
  if (dec && String(dec).trim()) return String(dec).trim();
  // Compatibilidad con datos legacy que pudieron guardarse sin cifrar.
  return raw;
}

// Un pedido en línea sigue siéndolo después de cobrarse en caja: ahí `channel` pasa a 'pos' y el
// origen queda en `source_channel`.
const ONLINE_ORDER_SQL = `customer_id IS NOT NULL AND COALESCE(status, '') <> 'cancelado'
  AND (channel IN ('chatbot', 'whatsapp') OR source_channel IN ('chatbot', 'whatsapp', 'whatsapp_bot', 'web'))`;

router.get('/', async (req, res, next) => {
  try {
    const todayRow = await req.tdb.get("SELECT to_char((now() AT TIME ZONE $1::text)::date, 'YYYY-MM-DD') AS today", [req.timezone]);
    const today = todayRow.today;
    const period = resolveCustomerPeriod(req.query, today);
    const branch = String(req.query.branch || 'all');
    const origin = String(req.query.origin || 'all');

    // Los filtros sólo deciden qué se cuenta en el periodo; el historial completo de cada cliente
    // hace falta para saber si es nuevo y cuántas veces ha pedido.
    const params = [req.timezone];
    const inFilter = [];
    if (period.start) {
      params.push(period.start);
      inFilter.push(`(o.created_at AT TIME ZONE $1)::date >= $${params.length}::date`);
    }
    if (period.end) {
      params.push(period.end);
      inFilter.push(`(o.created_at AT TIME ZONE $1)::date <= $${params.length}::date`);
    }
    if (branch === 'none') inFilter.push('o.branch IS NULL');
    else if (/^\d{1,9}$/.test(branch) && Number(branch) > 0) {
      params.push(Number(branch));
      inFilter.push(`o.branch = $${params.length}`);
    }
    if (origin === 'web') inFilter.push("o.source_channel = 'web'");
    else if (origin === 'chatbot') inFilter.push("COALESCE(o.source_channel, '') <> 'web'");
    const match = inFilter.length ? inFilter.join(' AND ') : 'TRUE';

    const [rows, branches] = await Promise.all([
      req.tdb.all(
        `WITH online AS (
           SELECT customer_id, total, created_at, source_channel,
                  COALESCE(NULLIF(service_branch_id, 0), NULLIF(pickup_branch_id, 0)) AS branch
           FROM {s}.orders
           WHERE ${ONLINE_ORDER_SQL}
         )
         SELECT
           c.id, c.name_enc, c.phone_enc,
           COUNT(*)::int AS total_orders,
           COALESCE(SUM(o.total), 0)::float AS total_amount,
           to_char(MIN(o.created_at) AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI') AS first_at,
           to_char(MAX(o.created_at) AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI') AS last_at,
           COUNT(*) FILTER (WHERE ${match})::int AS orders,
           COALESCE(SUM(o.total) FILTER (WHERE ${match}), 0)::float AS amount,
           COUNT(*) FILTER (WHERE ${match} AND o.source_channel = 'web')::int AS web_orders
         FROM online o
         JOIN {s}.customers c ON c.id = o.customer_id
         GROUP BY c.id, c.name_enc, c.phone_enc`,
        params
      ),
      req.tdb.all('SELECT id, name FROM {s}.branches WHERE active = 1 ORDER BY id'),
    ]);

    const report = buildCustomerReport(
      rows.map((row) => ({
        ...row,
        name: decodeCustomerField(row.name_enc, 'Cliente'),
        phone: decodeCustomerField(row.phone_enc, ''),
        name_enc: undefined,
        phone_enc: undefined,
      })),
      { period, today }
    );

    res.json({
      today,
      period,
      branches: branches.map((row) => ({ id: Number(row.id), name: row.name || `Sucursal ${row.id}` })),
      ...report,
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
