const express = require('express');
const { requireAuth, requireOwner, requireModules, allowCashierModules } = require('../middleware/auth');
const { branchCapacity } = require('../utils/branchLimit');
const { localDayRange } = require('../utils/queryDates');

const router = express.Router();
router.use(requireAuth);
router.use(allowCashierModules('dashboard'));
router.use(requireModules('dashboard'));
router.use(requireOwner);

const TZ = 'America/Mexico_City';

const PERIOD_META = {
  day: {
    key: 'day',
    salesLabel: 'Ventas de hoy',
    ordersLabel: 'Pedidos de hoy',
    chartTitle: 'Ventas por hora',
    topTitle: 'Más vendidos de hoy',
    whereSql: localDayRange('COALESCE(o.credit_paid_at, o.created_at)', `'${TZ}'`),
    seriesSql: `SELECT bucket,
                       COALESCE(SUM(o.total),0)::float AS sales,
                       COUNT(o.id)::int AS count
                FROM generate_series(
                       date_trunc('day', now() AT TIME ZONE '${TZ}'),
                       date_trunc('day', now() AT TIME ZONE '${TZ}') + interval '23 hour',
                       interval '1 hour'
                     ) bucket
                LEFT JOIN {s}.orders o
                  ON date_trunc('hour', COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}') = bucket
                 AND COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('day', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
                 AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('day', now() AT TIME ZONE '${TZ}') + interval '1 day') AT TIME ZONE '${TZ}')
                 AND o.status != 'cancelado'
                 AND o.channel <> 'table_account'
                 AND COALESCE(o.payment_status, 'paid') = 'paid'
                 {{BRANCH_JOIN}}
                GROUP BY bucket
                ORDER BY bucket`,
  },
  week: {
    key: 'week',
    salesLabel: 'Ventas de la semana',
    ordersLabel: 'Pedidos de la semana',
    chartTitle: 'Ventas de la semana',
    topTitle: 'Más vendidos de la semana',
    whereSql: `COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('week', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
      AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('week', now() AT TIME ZONE '${TZ}') + interval '1 week') AT TIME ZONE '${TZ}')`,
    seriesSql: `SELECT bucket,
                       COALESCE(SUM(o.total),0)::float AS sales,
                       COUNT(o.id)::int AS count
                FROM generate_series(
                       date_trunc('week', now() AT TIME ZONE '${TZ}'),
                       date_trunc('week', now() AT TIME ZONE '${TZ}') + interval '6 day',
                       interval '1 day'
                     ) bucket
                LEFT JOIN {s}.orders o
                  ON (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}')::date = bucket::date
                 AND COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('week', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
                 AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('week', now() AT TIME ZONE '${TZ}') + interval '1 week') AT TIME ZONE '${TZ}')
                 AND o.status != 'cancelado'
                 AND o.channel <> 'table_account'
                 AND COALESCE(o.payment_status, 'paid') = 'paid'
                 {{BRANCH_JOIN}}
                GROUP BY bucket
                ORDER BY bucket`,
  },
  month: {
    key: 'month',
    salesLabel: 'Ventas del mes',
    ordersLabel: 'Pedidos del mes',
    chartTitle: 'Ventas del mes',
    topTitle: 'Más vendidos del mes',
    whereSql: `COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('month', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
      AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('month', now() AT TIME ZONE '${TZ}') + interval '1 month') AT TIME ZONE '${TZ}')`,
    seriesSql: `SELECT bucket,
                       COALESCE(SUM(o.total),0)::float AS sales,
                       COUNT(o.id)::int AS count
                FROM generate_series(
                       date_trunc('month', now() AT TIME ZONE '${TZ}'),
                       date_trunc('month', now() AT TIME ZONE '${TZ}') + interval '1 month' - interval '1 day',
                       interval '1 day'
                     ) bucket
                LEFT JOIN {s}.orders o
                  ON (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}')::date = bucket::date
                 AND COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('month', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
                 AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('month', now() AT TIME ZONE '${TZ}') + interval '1 month') AT TIME ZONE '${TZ}')
                 AND o.status != 'cancelado'
                 AND o.channel <> 'table_account'
                 AND COALESCE(o.payment_status, 'paid') = 'paid'
                 {{BRANCH_JOIN}}
                GROUP BY bucket
                ORDER BY bucket`,
  },
  year: {
    key: 'year',
    salesLabel: 'Ventas del año',
    ordersLabel: 'Pedidos del año',
    chartTitle: 'Ventas del año',
    topTitle: 'Más vendidos del año',
    whereSql: `COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('year', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
      AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('year', now() AT TIME ZONE '${TZ}') + interval '1 year') AT TIME ZONE '${TZ}')`,
    seriesSql: `SELECT bucket,
                       COALESCE(SUM(o.total),0)::float AS sales,
                       COUNT(o.id)::int AS count
                FROM generate_series(
                       date_trunc('year', now() AT TIME ZONE '${TZ}'),
                       date_trunc('year', now() AT TIME ZONE '${TZ}') + interval '11 month',
                       interval '1 month'
                     ) bucket
                LEFT JOIN {s}.orders o
                  ON date_trunc('month', COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}') = bucket
                 AND COALESCE(o.credit_paid_at, o.created_at) >= (date_trunc('year', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')
                 AND COALESCE(o.credit_paid_at, o.created_at) < ((date_trunc('year', now() AT TIME ZONE '${TZ}') + interval '1 year') AT TIME ZONE '${TZ}')
                 AND o.status != 'cancelado'
                 AND o.channel <> 'table_account'
                 AND COALESCE(o.payment_status, 'paid') = 'paid'
                 {{BRANCH_JOIN}}
                GROUP BY bucket
                ORDER BY bucket`,
  },
};

function normalizePeriod(value) {
  return PERIOD_META[value] ? value : 'day';
}

function parseDashboardBranch(rawBranch) {
  const raw = String(rawBranch || 'all').trim().toLowerCase();
  if (!raw || raw === 'all') return { key: 'all', clause: '', params: [] };
  if (raw === 'general' || raw === 'none') {
    return {
      key: 'general',
      clause: 'AND COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0)) IS NULL',
      params: [],
    };
  }
  const branchId = Number.parseInt(raw, 10);
  if (Number.isInteger(branchId) && branchId > 0) {
    return {
      key: String(branchId),
      clause: 'AND COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0)) = $1',
      params: [branchId],
    };
  }
  return { key: 'all', clause: '', params: [] };
}

function formatSeriesLabel(period, value) {
  const date = new Date(value);
  const common = { timeZone: 'UTC' };
  if (period === 'day') {
    return date.toLocaleTimeString('es-MX', { ...common, hour: '2-digit', minute: '2-digit' });
  }
  if (period === 'year') {
    return date.toLocaleDateString('es-MX', { ...common, month: 'short' });
  }
  return date.toLocaleDateString('es-MX', { ...common, weekday: 'short', day: 'numeric' });
}

function money(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

function parseJsonSafe(raw, fallback) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '') : raw;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

router.get('/stats', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const t = req.tdb;
    const period = normalizePeriod(String(req.query.period || 'day'));
    // Una caja sólo ve su sucursal: el filtro lo fija el servidor, no la pantalla.
    const cashierBranchId = req.user.role === 'cashier' ? Number(req.user.branchId || 0) : 0;
    if (req.user.role === 'cashier' && !cashierBranchId) {
      return res.status(403).json({ error: 'Tu caja no tiene una sucursal asignada' });
    }
    const branchFilter = parseDashboardBranch(cashierBranchId ? String(cashierBranchId) : req.query.branch);
    const template = PERIOD_META[period];
    const whereSql = template.whereSql.replaceAll(TZ, req.timezone);
    const seriesSql = template.seriesSql
      .replaceAll(TZ, req.timezone)
      .replace('{{BRANCH_JOIN}}', branchFilter.clause);

    const [
      periodRows,
      totals,
      productCountRow,
      customerCountRow,
      branches,
      last7raw,
      paidPeriodOrders,
      branchBreakdownRows,
    ] = await Promise.all([
      t.all(
        `SELECT o.status, COUNT(*)::int AS c,
                COUNT(*) FILTER (WHERE o.status != 'cancelado' AND COALESCE(o.payment_status, 'paid') = 'paid')::int AS paid_count,
                COALESCE(SUM(SUM(o.total) FILTER (WHERE o.status != 'cancelado' AND COALESCE(o.payment_status, 'paid') = 'paid')) OVER (), 0)::float AS paid_total
         FROM {s}.orders o
         WHERE o.channel <> 'table_account'
           AND ${whereSql}
           ${branchFilter.clause}
         GROUP BY o.status`,
        branchFilter.params
      ),
      t.get(
        `SELECT COUNT(*)::int AS count, COALESCE(SUM(o.total),0)::float AS sales
         FROM {s}.orders o
         WHERE o.channel <> 'table_account'
           AND o.status != 'cancelado'
           AND COALESCE(o.payment_status, 'paid') = 'paid'
           ${branchFilter.clause}`,
        branchFilter.params
      ),
      t.get("SELECT COUNT(*)::int AS c FROM {s}.products WHERE COALESCE(item_type, 'product') = 'product' AND (active = 1 OR pos_active = 1)"),
      t.get('SELECT COUNT(*)::int AS c FROM {s}.customers'),
      t.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
      t.all(seriesSql, branchFilter.params),
      t.all(
        `SELECT o.items, o.total::float AS total, o.payment_method, o.payment_breakdown
         FROM {s}.orders o
         WHERE o.channel <> 'table_account'
           AND o.status != 'cancelado'
           AND COALESCE(o.payment_status, 'paid') = 'paid'
           AND ${whereSql}
           ${branchFilter.clause}`,
        branchFilter.params
      ),
      t.all(
        `SELECT COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0), 0) AS branch_id,
                COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal') AS branch_name,
                COUNT(o.id)::int AS orders,
                COALESCE(SUM(o.total), 0)::float AS sales
         FROM {s}.orders o
         LEFT JOIN {s}.branches b ON b.id = COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0))
         WHERE o.channel <> 'table_account'
           AND o.status != 'cancelado'
           AND COALESCE(o.payment_status, 'paid') = 'paid'
           AND ${whereSql}
         GROUP BY 1, 2
         ORDER BY sales DESC`
      ),
    ]);

    const today = {
      count: periodRows.reduce((sum, row) => sum + Number(row.paid_count || 0), 0),
      sales: money(periodRows[0]?.paid_total || 0),
    };
    const byStatus = periodRows.map(({ status, c }) => ({ status, c }));
    const pending = byStatus.find((row) => row.status === 'pendiente')?.c || 0;
    const avgTicket = today.count ? money(today.sales / today.count) : 0;

    const activeBranchCount = branches.filter((b) => Number(b.active) === 1).length;
    const capacity = branchCapacity(activeBranchCount, req.tenant.branch_limit);

    const last7 = last7raw.map((r) => ({
      day: formatSeriesLabel(period, r.bucket),
      sales: money(r.sales),
      count: Number(r.count || 0),
    }));

    const peakRow = last7.reduce((best, cur) => (cur.sales > (best?.sales || 0) ? cur : best), null);
    const peakBucket = peakRow && peakRow.sales > 0 ? peakRow : null;

    const productMap = new Map();
    const paymentMix = { cash: 0, card: 0, transfer: 0, platform: 0, other: 0 };

    for (const o of paidPeriodOrders) {
      const items = parseJsonSafe(o.items, []);
      if (Array.isArray(items)) {
        for (const it of items) {
          const name = String(it?.name || 'Producto').trim();
          const qty = Math.max(0, Number(it?.qty ?? it?.quantity ?? 1));
          const price = Math.max(0, Number(it?.price ?? 0));
          const prev = productMap.get(name) || { name, qty: 0, revenue: 0 };
          prev.qty = Number((prev.qty + qty).toFixed(3));
          prev.revenue = money(prev.revenue + qty * price);
          productMap.set(name, prev);
        }
      }

      const method = String(o.payment_method || '').trim().toLowerCase();
      const bd = parseJsonSafe(o.payment_breakdown, {});
      const total = Math.max(0, Number(o.total || 0));
      if (method === 'mixed' || method === 'multiple') {
        paymentMix.cash = money(paymentMix.cash + Number(bd?.cash || 0));
        paymentMix.card = money(paymentMix.card + Number(bd?.card || 0));
        paymentMix.transfer = money(paymentMix.transfer + Number(bd?.transfer || 0));
        paymentMix.platform = money(paymentMix.platform + Number(bd?.platform || 0));
      } else if (method === 'cash') {
        paymentMix.cash = money(paymentMix.cash + total);
      } else if (method === 'card') {
        paymentMix.card = money(paymentMix.card + total);
      } else if (method === 'transfer') {
        paymentMix.transfer = money(paymentMix.transfer + total);
      } else if (method === 'platform') {
        paymentMix.platform = money(paymentMix.platform + total);
      } else {
        paymentMix.other = money(paymentMix.other + total);
      }
    }

    const topProducts = [...productMap.values()]
      .sort((a, b) => (b.qty - a.qty) || (b.revenue - a.revenue))
      .slice(0, 5);

    // El comparativo y la lista de sucursales no se arman con el filtro: a una caja se le recortan.
    const visibleBreakdownRows = cashierBranchId
      ? branchBreakdownRows.filter((row) => Number(row.branch_id || 0) === cashierBranchId)
      : branchBreakdownRows;
    const visibleBranches = cashierBranchId ? branches.filter((b) => Number(b.id) === cashierBranchId) : branches;
    const totalGlobalBranchesSales = visibleBreakdownRows.reduce((s, r) => s + Number(r.sales || 0), 0);
    const branchComparison = visibleBreakdownRows.map((row) => ({
      branchId: Number(row.branch_id || 0),
      branchName: row.branch_name || 'Sin sucursal',
      orders: Number(row.orders || 0),
      sales: money(row.sales),
      sharePercent: totalGlobalBranchesSales > 0
        ? Number(((Number(row.sales || 0) / totalGlobalBranchesSales) * 100).toFixed(1))
        : 0,
    }));

    const selectedBranchName = branchFilter.key === 'all'
      ? 'Todas las sucursales (General)'
      : branchFilter.key === 'general'
        ? 'Sin sucursal asignada'
        : (branches.find((b) => String(b.id) === branchFilter.key)?.name || 'Sucursal');

    res.json({
      today,
      totals,
      pending,
      productCount: Number(productCountRow?.c || 0),
      customerCount: Number(customerCountRow?.c || 0),
      avgTicket,
      peakBucket,
      last7,
      topProducts,
      paymentMix,
      branchComparison,
      branches: visibleBranches.map((b) => ({ id: Number(b.id), name: b.name, active: Number(b.active) })),
      scope: {
        branch: branchFilter.key,
        branchName: selectedBranchName,
      },
      byStatus,
      period: {
        key: template.key,
        salesLabel: template.salesLabel,
        ordersLabel: template.ordersLabel,
        chartTitle: template.chartTitle,
        topTitle: template.topTitle,
      },
      // El plan y el cobro del negocio no son de una caja.
      subscription: cashierBranchId ? null : {
        active: Boolean(req.tenant.customer_since),
        planName: req.tenant.plan_name || 'starter',
        billingStatus: req.tenant.billing_status || 'active',
        dueDate: req.tenant.billing_due_date || null,
        branchLimit: capacity.limit,
        activeBranches: capacity.active,
        availableBranches: capacity.available,
        totalBranches: branches.length,
      },
    });
  } catch (e) { next(e); }
});

router.parseDashboardBranch = parseDashboardBranch;

module.exports = router;
