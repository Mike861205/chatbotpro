const express = require('express');
const { requireAuth, requireOwner, requireModules, allowCashierModules } = require('../middleware/auth');
const { ensureCostingSchema, money } = require('../utils/costing');
const { ensurePurchasingSchema } = require('../utils/purchasing');
const { expenseKind, emptyCosts, groupExpenseRows, salesResult } = require('../utils/salesResult');
const { loadLiveCosts, liveCostFor, liveCostsJson, pickUnitCost, itemUnitCostSql } = require('../utils/liveCosts');
const { buildCostHistory } = require('../utils/costHistory');
const { buildCategoryReport, comparisonPeriods } = require('../utils/categoryReport');
const { productDisplayUnit, normalizeSupplyCategory } = require('../utils/recipes');
const { loadResaleMarks } = require('../utils/recipeResale');
const { getSetting, setSetting } = require('../db');
const {
  PAYMENT_METHODS: EXTERNAL_PAYMENT_METHODS, SETTINGS: EXTERNAL_SETTINGS, ensureExternalExpensesSchema, parseManualExternalExpense,
  cleanText: cleanExternalText, accountKey, accountLabel, isBancosRef, parseAccountRules, normalizeAccountRules, accountCounts,
  excludedAccountNames, parseAccountCatalog, accountTypeLabel,
} = require('../utils/externalExpenses');
const {
  CATEGORY: COMMISSION_CATEGORY, exclusionReasonSql, loadChargedOrders, loadCommissionAllocator, itemShares, paymentAmounts,
  flowLabel, parsePeriodSelection, grossByBranch, splitProportional, commissionFrom, findOverlaps,
} = require('../utils/commissions');
const crypto = require('crypto');
const { DUPLICATE_WINDOW_SECONDS, cleanRequestId, lockSubmission, duplicateMessage } = require('../utils/submissionGuard');
const { SETTINGS: BANCOS_KEY_SETTINGS } = require('../utils/bancosExport');
const {
  PLATFORM_PROVIDERS,
  parseCustomPaymentMethods,
  isCustomPaymentMethod,
  normalizePlatformProvider,
  platformProviderLabel,
} = require('../utils/paymentMethods');

// «Ventas por sucursal»: ¿el costo de ventas resta? Encendido salvo que el dueño lo apague (p. ej. si
// ya registra la compra de mercancía como gasto y no la quiere contar dos veces).
const BRANCH_REPORT_COGS_SETTING = 'sales_branches_subtract_cogs';
// «Ventas por producto»: ¿se suman las comisiones de plataformas y terminales al costo? Apagado salvo
// que el dueño lo encienda.
const PRODUCT_COMMISSIONS_SETTING = 'sales_products_include_commissions';

const router = express.Router();
router.use(requireAuth);
router.use(allowCashierModules('ventas', 'ventas-productos', 'plataformas'));
router.use(requireModules('ventas', 'ventas-productos', 'plataformas', 'cortes', 'cancelaciones', 'pos'));
router.use(requireOwner);

// Una caja entra aquí sólo al reporte que el dueño le abrió y sólo con los datos de su sucursal.
// Los gastos externos (/external-expenses) son del dueño: una caja no los ve ni los captura.
const CASHIER_SALES_MODULE = { '/report': 'ventas', '/detail': 'ventas', '/range': 'ventas', '/by-product': 'ventas-productos', '/platforms': 'plataformas' };
router.use((req, res, next) => {
  if (req.user.role !== 'cashier') return next();
  const needed = CASHIER_SALES_MODULE[req.path];
  if (!needed || !(req.user.cashierModules || []).includes(needed)) {
    return res.status(403).json({ error: 'No tienes permiso para acceder a este modulo' });
  }
  if (!Number(req.user.branchId)) return res.status(403).json({ error: 'Tu caja no tiene una sucursal asignada' });
  next();
});

// La sucursal de una caja la fija el servidor; ignora lo que pida la pantalla.
function scopedBranch(req) {
  return req.user.role === 'cashier' ? String(Number(req.user.branchId)) : req.query.branch;
}

// Listas que no se arman con el filtro (todas las sucursales) se recortan para una caja.
function ownBranchOnly(req, rows, keyOf) {
  if (req.user.role !== 'cashier') return rows;
  const own = String(Number(req.user.branchId));
  return rows.filter((row) => String(keyOf(row)) === own);
}

router.use(async (req, res, next) => {
  try {
    await ensureCostingSchema(req.tdb);
    await ensurePurchasingSchema(req.tdb);
    next();
  } catch (error) {
    next(error);
  }
});

const TZ = 'America/Mexico_City';
const MONTH_NAMES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

function parseInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function parseIsoDate(value) {
  const raw = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '';
  const date = new Date(`${raw}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? '' : raw;
}

function parseJson(value, fallback = {}) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '') : value;
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function branchSql(rawBranch, params) {
  const branch = String(rawBranch || 'all').trim().toLowerCase();
  if (!branch || branch === 'all') return { key: 'all', orderClause: '', expenseClause: '' };
  if (branch === 'general') {
    return {
      key: 'general',
      orderClause: 'AND COALESCE(o.service_branch_id, o.pickup_branch_id) IS NULL',
      expenseClause: 'AND COALESCE(x.branch_id, 0) = 0',
    };
  }

  const branchId = Number.parseInt(branch, 10);
  if (!Number.isInteger(branchId) || branchId <= 0) return { key: 'all', orderClause: '', expenseClause: '' };
  params.push(branchId);
  return {
    key: String(branchId),
    orderClause: `AND COALESCE(o.service_branch_id, o.pickup_branch_id) = $${params.length}`,
    expenseClause: `AND x.branch_id = $${params.length}`,
  };
}

/** Pedidos con su costo de ventas (receta vigente) y lo cobrado por forma de pago. */
function costedOrdersCteSql(liveCostRef) {
  return `costed_orders AS (
      SELECT o.*,
              COALESCE(o.credit_paid_at, o.created_at) AS financial_at,
             CASE WHEN item_cost.lines > 0 THEN item_cost.cogs ELSE COALESCE(o.cogs_total, 0) END::numeric AS calculated_cogs,
             CASE
               WHEN o.payment_method IN ('mixed', 'multiple') OR (o.payment_breakdown IS NOT NULL AND o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$') THEN
                 COALESCE((NULLIF(o.payment_breakdown, '')::jsonb ->> 'cash')::numeric, 0)
               WHEN o.payment_method = 'cash' THEN o.total::numeric
               ELSE 0::numeric
             END AS payment_cash,
             CASE
               WHEN o.payment_method IN ('mixed', 'multiple') OR (o.payment_breakdown IS NOT NULL AND o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$') THEN
                 COALESCE((NULLIF(o.payment_breakdown, '')::jsonb ->> 'card')::numeric, 0)
               WHEN o.payment_method = 'card' THEN o.total::numeric
               ELSE 0::numeric
             END AS payment_card,
             CASE
               WHEN o.payment_method IN ('mixed', 'multiple') OR (o.payment_breakdown IS NOT NULL AND o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$') THEN
                 COALESCE((NULLIF(o.payment_breakdown, '')::jsonb ->> 'transfer')::numeric, 0)
               WHEN o.payment_method = 'transfer' THEN o.total::numeric
               ELSE 0::numeric
             END AS payment_transfer,
             CASE
               WHEN o.payment_method = 'platform' THEN o.total::numeric
               WHEN o.payment_method IN ('mixed', 'multiple') OR (o.payment_breakdown IS NOT NULL AND o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$') THEN
                 COALESCE((NULLIF(o.payment_breakdown, '')::jsonb ->> 'platform')::numeric, 0)
               ELSE 0::numeric
             END AS payment_platform,
             CASE
               WHEN o.payment_method NOT IN ('cash', 'card', 'transfer', 'platform', 'mixed', 'multiple') THEN
                 o.total::numeric
               ELSE 0::numeric
             END AS payment_other
      FROM {s}.orders o
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(
          ${itemUnitCostSql(liveCostRef)}
          * COALESCE(NULLIF(item->>'qty', '')::numeric, NULLIF(item->>'quantity', '')::numeric, 0)
        ), 0)::numeric AS cogs,
        COUNT(*)::int AS lines
        FROM jsonb_array_elements(COALESCE(NULLIF(o.items, '')::jsonb, '[]'::jsonb)) item
        LEFT JOIN {s}.products p
          ON p.id = COALESCE(NULLIF(item->>'id', '')::int, NULLIF(item->>'product_id', '')::int)
      ) item_cost ON TRUE
    )`;
}

/** Gastos del módulo Gastos y gastos de caja, con su categoría para separar nómina y renta. */
function expenseEventsCteSql(TZ) {
  return `expense_events AS (
      SELECT e.expense_date AS event_date, e.amount::numeric AS amount, e.branch_id,
             COALESCE(e.category_name, '') AS category_name, COALESCE(e.concept, '') AS concept
      FROM {s}.business_expenses e
      UNION ALL
      SELECT (m.created_at AT TIME ZONE '${TZ}')::date AS event_date,
             m.amount::numeric AS amount, ps.branch_id,
             COALESCE(m.category_name, '') AS category_name, COALESCE(m.note, '') AS concept
      FROM {s}.pos_cash_movements m
      JOIN {s}.pos_sessions ps ON ps.id = m.session_id
      WHERE m.kind = 'expense'
    )`;
}

router.get('/report', async (req, res, next) => {
  try {
    const TZ = req.timezone;
    const now = new Date();
    const year = parseInteger(req.query.year, now.getFullYear(), 2000, 2100);
    const month = parseInteger(req.query.month, now.getMonth() + 1, 1, 12);
    const params = [year, month];
    const branchFilter = branchSql(scopedBranch(req), params);

    // Costo de ventas = unidades × costo ACTUAL de la receta (ver utils/liveCosts). Los
    // costos vigentes viajan como un parámetro jsonb extra, sólo para las consultas de ventas.
    const costParams = [...params, liveCostsJson(await loadLiveCosts(req.tdb))];
    const liveCostRef = `$${costParams.length}`;

    const costedOrdersCte = costedOrdersCteSql(liveCostRef);

    const dailySql = `
      WITH input AS (
        SELECT $1::int AS report_year, $2::int AS report_month
      ), days AS (
        SELECT generate_series(
          make_date(report_year, report_month, 1),
          (make_date(report_year, report_month, 1) + interval '1 month - 1 day')::date,
          interval '1 day'
        )::date AS sale_date
        FROM input
      ), ${costedOrdersCte}
      SELECT to_char(d.sale_date, 'YYYY-MM-DD') AS date,
             COALESCE(SUM(o.total), 0)::float AS sales,
             COALESCE(SUM(o.calculated_cogs), 0)::float AS cogs,
             COALESCE(SUM(o.payment_cash), 0)::float AS cash,
             COALESCE(SUM(o.payment_card), 0)::float AS card,
             COALESCE(SUM(o.payment_transfer), 0)::float AS transfer,
             COALESCE(SUM(o.payment_platform), 0)::float AS platform,
             COALESCE(SUM(o.payment_other), 0)::float AS other,
             COUNT(o.id)::int AS tickets
      FROM days d
      LEFT JOIN costed_orders o
        ON (o.financial_at AT TIME ZONE '${TZ}')::date = d.sale_date
       AND o.status != 'cancelado'
             AND COALESCE(o.payment_status, 'paid') = 'paid'
       ${branchFilter.orderClause}
      GROUP BY d.sale_date
      ORDER BY d.sale_date`;

    const monthlySql = `
      WITH input AS (
        SELECT $1::int AS report_year, $2::int AS report_month
      ), months AS (
        SELECT generate_series(
          make_date(report_year, 1, 1),
          make_date(report_year, 12, 1),
          interval '1 month'
        )::date AS sale_month
        FROM input
      ), ${costedOrdersCte}
      SELECT EXTRACT(MONTH FROM m.sale_month)::int AS month,
             COALESCE(SUM(o.total), 0)::float AS sales,
             COALESCE(SUM(o.calculated_cogs), 0)::float AS cogs,
             COALESCE(SUM(o.payment_cash), 0)::float AS cash,
             COALESCE(SUM(o.payment_card), 0)::float AS card,
             COALESCE(SUM(o.payment_transfer), 0)::float AS transfer,
             COALESCE(SUM(o.payment_platform), 0)::float AS platform,
             COALESCE(SUM(o.payment_other), 0)::float AS other,
             COUNT(o.id)::int AS tickets
      FROM months m
      LEFT JOIN costed_orders o
        ON date_trunc('month', o.financial_at AT TIME ZONE '${TZ}')::date = m.sale_month
       AND o.status != 'cancelado'
             AND COALESCE(o.payment_status, 'paid') = 'paid'
       ${branchFilter.orderClause}
      GROUP BY m.sale_month
      ORDER BY m.sale_month`;

    const branchBreakdownSql = `
      WITH input AS (
        SELECT $1::int AS report_year, $2::int AS report_month
      ), ${costedOrdersCte}
      SELECT COALESCE(COALESCE(o.service_branch_id, o.pickup_branch_id)::text, 'general') AS key,
             COALESCE(
               b.name,
               NULLIF(o.service_branch_name, ''),
               NULLIF(o.pickup_branch_name, ''),
               'Sin sucursal'
             ) AS name,
             COALESCE(SUM(o.total), 0)::float AS sales,
             COALESCE(SUM(o.calculated_cogs), 0)::float AS cogs,
             COALESCE(SUM(o.payment_cash), 0)::float AS cash,
             COALESCE(SUM(o.payment_card), 0)::float AS card,
             COALESCE(SUM(o.payment_transfer), 0)::float AS transfer,
             COALESCE(SUM(o.payment_platform), 0)::float AS platform,
             COALESCE(SUM(o.payment_other), 0)::float AS other,
             COUNT(o.id)::int AS tickets
      FROM costed_orders o
      CROSS JOIN input i
      LEFT JOIN {s}.branches b ON b.id = COALESCE(o.service_branch_id, o.pickup_branch_id)
      WHERE EXTRACT(YEAR FROM o.financial_at AT TIME ZONE '${TZ}')::int = i.report_year
        AND EXTRACT(MONTH FROM o.financial_at AT TIME ZONE '${TZ}')::int = i.report_month
        AND o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        ${branchFilter.orderClause}
      GROUP BY COALESCE(o.service_branch_id, o.pickup_branch_id),
               COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal')
      ORDER BY sales DESC, name ASC`;

    // Gastos del año con su categoría: se clasifican (gasto / nómina / renta) con la misma regla
    // que ya reconoce los adelantos de nómina y se reparten por día, mes y sucursal.
    const expenseEventsCte = expenseEventsCteSql(TZ);

    const yearExpensesSql = `
      WITH input AS (SELECT $1::int AS report_year, $2::int AS report_month), ${expenseEventsCte}
      SELECT to_char(x.event_date, 'YYYY-MM-DD') AS date,
             COALESCE(x.branch_id::text, 'general') AS branch_key,
             COALESCE(b.name, 'Sin sucursal') AS branch_name,
             x.category_name, x.concept,
             COALESCE(SUM(x.amount), 0)::float AS amount
      FROM expense_events x
      CROSS JOIN input i
      LEFT JOIN {s}.branches b ON b.id = x.branch_id
      WHERE EXTRACT(YEAR FROM x.event_date)::int = i.report_year
        ${branchFilter.expenseClause}
      GROUP BY to_char(x.event_date, 'YYYY-MM-DD'), x.branch_id, COALESCE(b.name, 'Sin sucursal'), x.category_name, x.concept`;

    const purchaseBranchClause = branchFilter.key === 'general'
      ? 'AND COALESCE(po.branch_id, 0) = 0'
      : branchFilter.key !== 'all' ? `AND po.branch_id = $${params.length}` : '';
    const dailyPurchasesSql = `WITH input AS (SELECT $1::int report_year,$2::int report_month),days AS (SELECT generate_series(make_date(report_year,report_month,1),(make_date(report_year,report_month,1)+interval '1 month - 1 day')::date,interval '1 day')::date purchase_date FROM input) SELECT to_char(d.purchase_date,'YYYY-MM-DD') AS date,COALESCE(SUM(po.total),0)::float AS purchases FROM days d LEFT JOIN {s}.purchase_orders po ON (po.received_at AT TIME ZONE '${TZ}')::date=d.purchase_date AND po.status='received' ${purchaseBranchClause} GROUP BY d.purchase_date ORDER BY d.purchase_date`;
    const monthlyPurchasesSql = `WITH input AS (SELECT $1::int report_year,$2::int report_month),months AS (SELECT generate_series(make_date(report_year,1,1),make_date(report_year,12,1),interval '1 month')::date purchase_month FROM input) SELECT EXTRACT(MONTH FROM m.purchase_month)::int AS month,COALESCE(SUM(po.total),0)::float AS purchases FROM months m LEFT JOIN {s}.purchase_orders po ON date_trunc('month',po.received_at AT TIME ZONE '${TZ}')::date=m.purchase_month AND po.status='received' ${purchaseBranchClause} GROUP BY m.purchase_month ORDER BY m.purchase_month`;
    const branchPurchasesSql = `WITH input AS (SELECT $1::int report_year,$2::int report_month) SELECT COALESCE(po.branch_id::text,'general') AS key,COALESCE(b.name,NULLIF(po.branch_name,''),'Sin sucursal') AS name,COALESCE(SUM(po.total),0)::float AS purchases FROM {s}.purchase_orders po CROSS JOIN input i LEFT JOIN {s}.branches b ON b.id=po.branch_id WHERE po.status='received' AND EXTRACT(YEAR FROM po.received_at AT TIME ZONE '${TZ}')::int=i.report_year AND EXTRACT(MONTH FROM po.received_at AT TIME ZONE '${TZ}')::int=i.report_month ${purchaseBranchClause} GROUP BY po.branch_id,COALESCE(b.name,NULLIF(po.branch_name,''),'Sin sucursal')`;

    const customPaymentsSql = `
      WITH input AS (SELECT $1::int AS report_year, $2::int AS report_month)
      SELECT o.payment_method AS id,
             to_char(COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS date,
             EXTRACT(MONTH FROM COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}')::int AS month,
             COUNT(*)::int AS tickets,
             COALESCE(SUM(o.total), 0)::float AS total,
             MAX(CASE WHEN o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
               THEN NULLIF(o.payment_breakdown::jsonb ->> 'customLabel', '') ELSE NULL END) AS stored_label
      FROM {s}.orders o CROSS JOIN input i
      WHERE EXTRACT(YEAR FROM COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}')::int = i.report_year
        AND o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        AND o.payment_method LIKE 'custom\\_%' ESCAPE '\\'
        ${branchFilter.orderClause}
      GROUP BY o.payment_method, to_char(COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}', 'YYYY-MM-DD'),
           EXTRACT(MONTH FROM COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}')
      ORDER BY o.payment_method, date`;

    const [dailyRows, monthlyRows, branchRows, yearExpenseRows, dailyPurchaseRows, monthlyPurchaseRows, branchPurchaseRows, customPaymentRows, branches, customMethodsRaw] = await Promise.all([
      req.tdb.all(dailySql, costParams),
      req.tdb.all(monthlySql, costParams),
      req.tdb.all(branchBreakdownSql, costParams),
      req.tdb.all(yearExpensesSql, params),
      req.tdb.all(dailyPurchasesSql, params),
      req.tdb.all(monthlyPurchasesSql, params),
      req.tdb.all(branchPurchasesSql, params),
      req.tdb.all(customPaymentsSql, params),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
      getSetting(req.tdb, 'custom_payment_methods_json', '[]'),
    ]);
    const configuredCustomMethods = parseCustomPaymentMethods(customMethodsRaw);
    const customPaymentIds = [...new Set([
      ...configuredCustomMethods.filter((method) => method.active).map((method) => method.id),
      ...customPaymentRows.map((row) => row.id),
    ])];
    const customPaymentSummary = (monthFilter = null, dateFilter = '') => customPaymentIds.map((id) => {
      const rows = customPaymentRows.filter((row) => row.id === id
        && (monthFilter == null || Number(row.month) === Number(monthFilter))
        && (!dateFilter || row.date === dateFilter));
      const configured = configuredCustomMethods.find((method) => method.id === id);
      return {
        id,
        label: configured?.label || rows.find((row) => row.stored_label)?.stored_label || 'Medio personalizado',
        total: money(rows.reduce((sum, row) => sum + Number(row.total || 0), 0)),
        tickets: rows.reduce((sum, row) => sum + Number(row.tickets || 0), 0),
      };
    });

    const costs = groupExpenseRows(yearExpenseRows, month);
    const dailyPurchaseMap = new Map(dailyPurchaseRows.map((row) => [row.date, Number(row.purchases || 0)]));
    const monthlyPurchaseMap = new Map(monthlyPurchaseRows.map((row) => [Number(row.month), Number(row.purchases || 0)]));
    const daily = dailyRows.map((row) => {
      const sales = Number(row.sales || 0);
      const cogs = Number(row.cogs || 0);
      const cash = Number(row.cash || 0);
      const card = Number(row.card || 0);
      const transfer = Number(row.transfer || 0);
      const platform = Number(row.platform || 0);
      const other = Number(row.other || 0);
      const dayCosts = costs.daily.get(row.date) || emptyCosts();
      return {
        date: row.date,
        day: Number(String(row.date).slice(-2)),
        sales,
        cogs,
        cash,
        card,
        transfer,
        platform,
        other,
        customPayments: customPaymentSummary(null, row.date),
        // Informativo: entrada a inventario, no se resta de la utilidad.
        purchases: dailyPurchaseMap.get(row.date) || 0,
        tickets: Number(row.tickets || 0),
        ...salesResult({ sales, cogs, ...dayCosts }),
      };
    });
    const monthly = monthlyRows.map((row) => {
      const monthNumber = Number(row.month);
      const sales = Number(row.sales || 0);
      const cogs = Number(row.cogs || 0);
      const cash = Number(row.cash || 0);
      const card = Number(row.card || 0);
      const transfer = Number(row.transfer || 0);
      const platform = Number(row.platform || 0);
      const other = Number(row.other || 0);
      const monthCosts = costs.monthly.get(monthNumber) || emptyCosts();
      return {
        month: monthNumber,
        label: MONTH_NAMES[monthNumber - 1],
        sales,
        cogs,
        cash,
        card,
        transfer,
        platform,
        other,
        customPayments: customPaymentSummary(monthNumber),
        purchases: monthlyPurchaseMap.get(monthNumber) || 0,
        tickets: Number(row.tickets || 0),
        ...salesResult({ sales, cogs, ...monthCosts }),
      };
    });

    const sumOf = (rows, key) => rows.reduce((sum, row) => sum + Number(row[key] || 0), 0);
    const periodTotals = (rows) => {
      const sales = sumOf(rows, 'sales');
      return {
        sales,
        tickets: sumOf(rows, 'tickets'),
        cogs: sumOf(rows, 'cogs'),
        purchases: sumOf(rows, 'purchases'),
        ...salesResult({ sales, cogs: sumOf(rows, 'cogs'), expenses: sumOf(rows, 'expenses'), payroll: sumOf(rows, 'payroll'), rent: sumOf(rows, 'rent') }),
      };
    };
    const monthTotals = periodTotals(daily);
    const yearTotals = periodTotals(monthly);
    const bestDay = daily.reduce((best, row) => (row.sales > (best?.sales || 0) ? row : best), null);
    const bestMonth = monthly.reduce((best, row) => (row.sales > (best?.sales || 0) ? row : best), null);

    const selectedMonthCash = money(daily.reduce((sum, row) => sum + row.cash, 0));
    const selectedMonthCard = money(daily.reduce((sum, row) => sum + row.card, 0));
    const selectedMonthTransfer = money(daily.reduce((sum, row) => sum + row.transfer, 0));
    const selectedMonthPlatform = money(daily.reduce((sum, row) => sum + row.platform, 0));
    const selectedMonthOther = money(daily.reduce((sum, row) => sum + row.other, 0));

    const yearCash = money(monthly.reduce((sum, row) => sum + row.cash, 0));
    const yearCard = money(monthly.reduce((sum, row) => sum + row.card, 0));
    const yearTransfer = money(monthly.reduce((sum, row) => sum + row.transfer, 0));
    const yearPlatform = money(monthly.reduce((sum, row) => sum + row.platform, 0));
    const yearOther = money(monthly.reduce((sum, row) => sum + row.other, 0));

    res.json({
      filters: { year, month, branch: branchFilter.key },
      branches: ownBranchOnly(req, branches, (row) => row.id).map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
      summary: {
        selectedMonthSales: monthTotals.sales,
        selectedMonthTickets: monthTotals.tickets,
        selectedMonthAverage: monthTotals.tickets ? monthTotals.sales / monthTotals.tickets : 0,
        selectedMonthCogs: monthTotals.cogs,
        selectedMonthExpenses: monthTotals.expenses,
        selectedMonthPayroll: monthTotals.payroll,
        selectedMonthRent: monthTotals.rent,
        selectedMonthFixedCosts: monthTotals.fixedCosts,
        selectedMonthPurchases: monthTotals.purchases,
        selectedMonthGrossProfit: monthTotals.grossProfit,
        selectedMonthNetProfit: monthTotals.netProfit,
        selectedMonthMarginPercent: monthTotals.marginPercent,
        selectedMonthCash,
        selectedMonthCard,
        selectedMonthTransfer,
        selectedMonthPlatform,
        selectedMonthOther,
        selectedMonthPayments: {
          cash: selectedMonthCash,
          card: selectedMonthCard,
          transfer: selectedMonthTransfer,
          platform: selectedMonthPlatform,
          other: selectedMonthOther,
          custom: customPaymentSummary(month),
        },
        yearSales: yearTotals.sales,
        yearTickets: yearTotals.tickets,
        yearAverage: yearTotals.tickets ? yearTotals.sales / yearTotals.tickets : 0,
        yearCogs: yearTotals.cogs,
        yearExpenses: yearTotals.expenses,
        yearPayroll: yearTotals.payroll,
        yearRent: yearTotals.rent,
        yearFixedCosts: yearTotals.fixedCosts,
        yearPurchases: yearTotals.purchases,
        yearGrossProfit: yearTotals.grossProfit,
        yearNetProfit: yearTotals.netProfit,
        yearMarginPercent: yearTotals.marginPercent,
        yearCash,
        yearCard,
        yearTransfer,
        yearPlatform,
        yearOther,
        yearPayments: {
          cash: yearCash,
          card: yearCard,
          transfer: yearTransfer,
          platform: yearPlatform,
          other: yearOther,
          custom: customPaymentSummary(),
        },
        bestDay,
        bestMonth,
      },
      daily,
      monthly,
      branchBreakdown: (() => {
        const blank = (key, name) => ({ key, name, sales: 0, cogs: 0, cash: 0, card: 0, transfer: 0, platform: 0, other: 0, expenses: 0, payroll: 0, rent: 0, purchases: 0, tickets: 0 });
        const map = new Map();
        for (const row of branchRows) map.set(row.key, {
          ...blank(row.key, row.name),
          sales: Number(row.sales || 0),
          cogs: Number(row.cogs || 0),
          cash: Number(row.cash || 0),
          card: Number(row.card || 0),
          transfer: Number(row.transfer || 0),
          platform: Number(row.platform || 0),
          other: Number(row.other || 0),
          tickets: Number(row.tickets || 0),
        });
        for (const [key, entry] of costs.branches) {
          const current = map.get(key) || blank(key, entry.name);
          current.expenses = entry.costs.expenses;
          current.payroll = entry.costs.payroll;
          current.rent = entry.costs.rent;
          map.set(key, current);
        }
        for (const row of branchPurchaseRows) {
          const current = map.get(row.key) || blank(row.key, row.name);
          current.purchases = Number(row.purchases || 0);
          map.set(row.key, current);
        }
        return ownBranchOnly(req, [...map.values()], (row) => row.key).map((row) => ({
          ...row,
          ...salesResult(row),
        })).sort((a, b) => b.sales - a.sales);
      })(),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/detail', async (req, res, next) => {
  try {
    const TZ = req.timezone;
    res.set('Cache-Control', 'no-store');
    const startDate = parseIsoDate(req.query.startDate);
    const endDate = parseIsoDate(req.query.endDate);
    if (!startDate || !endDate) return res.status(400).json({ error: 'Selecciona un rango de fechas válido' });
    if (startDate > endDate) return res.status(400).json({ error: 'La fecha inicial no puede ser posterior a la final' });
    const rangeDays = Math.floor((new Date(`${endDate}T12:00:00Z`) - new Date(`${startDate}T12:00:00Z`)) / 86400000) + 1;
    if (rangeDays > 731) return res.status(400).json({ error: 'El rango máximo es de 24 meses' });

    const params = [startDate, endDate];
    const branchFilter = branchSql(scopedBranch(req), params);
    // Costo de ventas con la receta de hoy (ver utils/liveCosts); sólo la consulta de pedidos lo usa.
    const liveCosts = await loadLiveCosts(req.tdb);
    const orderParams = [...params, liveCostsJson(liveCosts)];
    const liveCostRef = `$${orderParams.length}`;
    const ordersSql = `
      WITH costed_orders AS (
        SELECT o.*,
               COALESCE(o.credit_paid_at, o.created_at) AS financial_at,
               CASE WHEN item_cost.lines > 0 THEN item_cost.cogs ELSE COALESCE(o.cogs_total, 0) END::numeric AS calculated_cogs
        FROM {s}.orders o
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(
            ${itemUnitCostSql(liveCostRef)}
            * COALESCE(NULLIF(item->>'qty', '')::numeric, NULLIF(item->>'quantity', '')::numeric, 0)
          ), 0)::numeric AS cogs,
          COUNT(*)::int AS lines
          FROM jsonb_array_elements(COALESCE(NULLIF(o.items, '')::jsonb, '[]'::jsonb)) item
          LEFT JOIN {s}.products p
            ON p.id = COALESCE(NULLIF(item->>'id', '')::int, NULLIF(item->>'product_id', '')::int)
        ) item_cost ON TRUE
      )
      SELECT o.id, o.items, o.subtotal::float AS subtotal, o.total::float AS total,
             o.calculated_cogs::float AS cogs, o.channel, o.delivery, o.status,
             o.payment_method, o.payment_breakdown, o.service_branch_id, o.pickup_branch_id,
             COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal') AS branch_name,
             o.table_number, o.waiter_name,
             to_char(o.financial_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS sale_date,
             to_char(o.financial_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI') AS created_at
      FROM costed_orders o
      LEFT JOIN {s}.branches b ON b.id = COALESCE(o.service_branch_id, o.pickup_branch_id)
      WHERE (o.financial_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
        AND o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        ${branchFilter.orderClause}
      ORDER BY o.financial_at ASC, o.id ASC`;

    const expensesSql = `
      WITH expense_events AS (
        SELECT e.id, 'manual'::text AS source, e.expense_date AS event_date,
               e.amount::float AS amount, e.branch_id,
               COALESCE(NULLIF(e.branch_name, ''), b.name, 'Sin sucursal') AS branch_name,
               e.concept, COALESCE(e.category_name, '') AS category_name, e.notes, e.created_by,
               to_char(e.created_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI') AS created_at
        FROM {s}.business_expenses e
        LEFT JOIN {s}.branches b ON b.id = e.branch_id
        UNION ALL
        SELECT -m.id AS id, 'pos'::text AS source,
               (m.created_at AT TIME ZONE '${TZ}')::date AS event_date,
               m.amount::float AS amount, ps.branch_id,
               COALESCE(NULLIF(ps.branch_name, ''), b.name, 'Sin sucursal') AS branch_name,
               COALESCE(NULLIF(m.note, ''), 'Gasto de caja') AS concept,
               COALESCE(m.category_name, '') AS category_name,
               ''::text AS notes, m.created_by,
               to_char(m.created_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI') AS created_at
        FROM {s}.pos_cash_movements m
        JOIN {s}.pos_sessions ps ON ps.id = m.session_id
        LEFT JOIN {s}.branches b ON b.id = ps.branch_id
        WHERE m.kind = 'expense'
      )
      SELECT x.* FROM expense_events x
      WHERE x.event_date BETWEEN $1::date AND $2::date
        ${branchFilter.expenseClause}
      ORDER BY x.event_date ASC, x.id ASC`;

    const purchaseClause = branchFilter.key === 'general'
      ? 'AND COALESCE(po.branch_id, 0) = 0'
      : branchFilter.key !== 'all' ? `AND po.branch_id = $${params.length}` : '';
    const purchasesSql = `
      SELECT po.id, po.order_number, po.supplier_name,
             COALESCE(b.name, NULLIF(po.branch_name, ''), 'Sin sucursal') AS branch_name,
             po.total::float AS total, po.received_by,
             to_char(po.received_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS purchase_date,
             to_char(po.received_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI') AS received_at,
             COALESCE(json_agg(json_build_object(
               'productId', i.product_id, 'name', i.product_name,
               'quantity', i.quantity::float, 'unitCost', i.unit_cost::float,
               'lineTotal', i.line_total::float
             ) ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL), '[]'::json) AS items
      FROM {s}.purchase_orders po
      LEFT JOIN {s}.branches b ON b.id = po.branch_id
      LEFT JOIN {s}.purchase_order_items i ON i.purchase_order_id = po.id
      WHERE po.status = 'received'
        AND (po.received_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
        ${purchaseClause}
      GROUP BY po.id, b.name
      ORDER BY po.received_at ASC, po.id ASC`;

    const [orderRows, expenseRows, purchaseRows, productCosts] = await Promise.all([
      req.tdb.all(ordersSql, orderParams),
      req.tdb.all(expensesSql, params),
      req.tdb.all(purchasesSql, params),
      req.tdb.all('SELECT id, COALESCE(unit_cost, 0)::float AS unit_cost FROM {s}.products'),
    ]);
    const costMap = new Map(productCosts.map((row) => [Number(row.id), Number(row.unit_cost || 0)]));
    const configuredCustomMethods = parseCustomPaymentMethods(await getSetting(req.tdb, 'custom_payment_methods_json', '[]'));
    const customPaymentTotals = new Map(configuredCustomMethods.filter((method) => method.active).map((method) => [
      method.id,
      { id: method.id, label: method.label, total: 0, tickets: 0 },
    ]));
    const paymentTotals = { cash: 0, card: 0, transfer: 0, platform: 0, other: 0 };
    const productMap = new Map();

    const sales = orderRows.map((row) => {
      const total = money(row.total);
      const cogs = money(row.cogs);
      const items = parseJson(row.items, []);
      const breakdown = parseJson(row.payment_breakdown, {});
      const breakdownTotal = ['cash', 'card', 'transfer', 'platform'].reduce((sum, key) => sum + Number(breakdown[key] || 0), 0);
      if (breakdownTotal > 0) {
        paymentTotals.cash += Number(breakdown.cash || 0);
        paymentTotals.card += Number(breakdown.card || 0);
        paymentTotals.transfer += Number(breakdown.transfer || 0);
        paymentTotals.platform += Number(breakdown.platform || 0);
      } else if (isCustomPaymentMethod(row.payment_method)) {
        const current = customPaymentTotals.get(row.payment_method) || {
          id: row.payment_method,
          label: breakdown.customLabel || 'Medio personalizado',
          total: 0,
          tickets: 0,
        };
        current.total += total;
        current.tickets += 1;
        customPaymentTotals.set(row.payment_method, current);
      } else if (Object.hasOwn(paymentTotals, row.payment_method)) {
        paymentTotals[row.payment_method] += total;
      } else {
        paymentTotals.other += total;
      }

      if (Array.isArray(items)) {
        for (const item of items) {
          const productId = Number(item?.id || item?.product_id || 0);
          const name = String(item?.name || 'Producto');
          const qty = Math.max(0, Number(item?.qty || item?.quantity || 0));
          const price = Number(item?.price || 0);
          const unitCost = pickUnitCost(liveCostFor(liveCosts, productId, item), item?.unitCost ?? item?.unit_cost, costMap.get(productId));
          const key = productId ? `id:${productId}` : `name:${name}`;
          const current = productMap.get(key) || { productId: productId || null, name, quantity: 0, sales: 0, cogs: 0 };
          current.quantity += qty;
          current.sales += price * qty;
          current.cogs += unitCost * qty;
          productMap.set(key, current);
        }
      }
      return {
        id: Number(row.id),
        saleDate: row.sale_date,
        createdAt: row.created_at,
        branchName: row.branch_name,
        channel: row.channel,
        delivery: row.delivery,
        paymentMethod: row.payment_method || 'other',
        paymentBreakdown: breakdown,
        tableNumber: row.table_number ? Number(row.table_number) : null,
        waiterName: row.waiter_name || '',
        items: Array.isArray(items) ? items : [],
        total,
        cogs,
        grossProfit: money(total - cogs),
      };
    });

    const expenses = expenseRows.map((row) => ({
      id: Number(row.id), source: row.source, date: String(row.event_date).slice(0, 10),
      createdAt: row.created_at, branchName: row.branch_name, concept: row.concept,
      categoryName: row.category_name || '',
      // 'operating' (gasto), 'payroll' (nómina) o 'rent' (renta): se miden por separado.
      kind: expenseKind({ categoryName: row.category_name, concept: row.concept }),
      notes: row.notes || '', amount: money(row.amount), createdBy: row.created_by || '',
    }));
    const purchases = purchaseRows.map((row) => ({
      id: Number(row.id), orderNumber: row.order_number, purchaseDate: row.purchase_date,
      receivedAt: row.received_at, supplierName: row.supplier_name, branchName: row.branch_name,
      receivedBy: row.received_by || '', total: money(row.total),
      items: (Array.isArray(row.items) ? row.items : parseJson(row.items, [])).map((item) => ({
        productId: Number(item.productId || 0), name: item.name || 'Producto',
        quantity: Number(item.quantity || 0), unitCost: money(item.unitCost), lineTotal: money(item.lineTotal),
      })),
    }));
    const totalSales = money(sales.reduce((sum, row) => sum + row.total, 0));
    const totalCogs = money(sales.reduce((sum, row) => sum + row.cogs, 0));
    const totalPurchases = money(purchases.reduce((sum, row) => sum + row.total, 0));
    const kindTotal = (kind) => expenses.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.amount, 0);
    const result = salesResult({
      sales: totalSales, cogs: totalCogs,
      expenses: kindTotal('operating'), payroll: kindTotal('payroll'), rent: kindTotal('rent'),
    });
    const products = [...productMap.values()].map((row) => ({
      ...row, quantity: Number(row.quantity.toFixed(4)), sales: money(row.sales), cogs: money(row.cogs), profit: money(row.sales - row.cogs),
    })).sort((a, b) => b.sales - a.sales);

    res.json({
      filters: { startDate, endDate, branch: branchFilter.key, rangeDays },
      summary: {
        sales: totalSales, cogs: totalCogs,
        // Informativo: entrada a inventario, no se resta de la utilidad.
        purchases: totalPurchases,
        ...result,
        tickets: sales.length,
        averageTicket: sales.length ? money(totalSales / sales.length) : 0,
      },
      payments: {
        cash: money(paymentTotals.cash), card: money(paymentTotals.card),
        transfer: money(paymentTotals.transfer), platform: money(paymentTotals.platform), other: money(paymentTotals.other),
        custom: [...customPaymentTotals.values()].map((method) => ({
          ...method,
          total: money(method.total),
        })),
      },
      sales,
      expenses,
      purchases,
      products,
    });
  } catch (error) {
    next(error);
  }
});

const PAY_KEYS = ['cash', 'card', 'transfer', 'platform', 'other'];
const BRANCH_SUM_KEYS = ['sales', 'cogs', ...PAY_KEYS, 'tickets'];
const GENERAL_LABEL = 'Sin sucursal · gastos generales';

function parseDateRange(query) {
  const startDate = parseIsoDate(query.startDate);
  const endDate = parseIsoDate(query.endDate);
  if (!startDate || !endDate) return { error: 'Selecciona un rango de fechas válido' };
  if (startDate > endDate) return { error: 'La fecha inicial no puede ser posterior a la final' };
  const rangeDays = Math.floor((new Date(`${endDate}T12:00:00Z`) - new Date(`${startDate}T12:00:00Z`)) / 86400000) + 1;
  if (rangeDays > 731) return { error: 'El rango máximo es de 24 meses' };
  return { startDate, endDate, rangeDays };
}

function externalBranchClause(branchKey, paramIndex) {
  if (branchKey === 'general') return 'AND COALESCE(e.branch_id, 0) = 0';
  if (branchKey !== 'all') return `AND e.branch_id = $${paramIndex}`;
  return '';
}

function externalRowView(row) {
  return {
    id: Number(row.id),
    source: row.source,
    kind: row.kind,
    origin: row.origin || '',
    date: row.expense_date,
    time: row.tx_time_label || '',
    branchKey: Number(row.branch_id) > 0 ? String(Number(row.branch_id)) : 'general',
    branchName: Number(row.branch_id) > 0 ? (row.branch_name || 'Sucursal') : 'Sin sucursal',
    concept: row.concept,
    categoryName: row.category_name || '',
    paymentMethod: row.payment_method || '',
    paymentLabel: EXTERNAL_PAYMENT_METHODS[row.payment_method] || '',
    accountName: row.account_name || '',
    amount: money(row.amount),
    notes: row.notes || '',
    createdBy: row.created_by || '',
    createdAt: row.created_at_label || '',
    recordedAt: row.recorded_at_label || '',
    syncedAt: row.synced_at_label || '',
    syncedTime: row.synced_time_label || '',
    // Una conciliación hecha aquí no se edita: se anula (se borra completa) y se vuelve a registrar.
    editable: row.source === 'manual' && row.origin !== 'reconciliation',
    deletable: row.source === 'manual',
    reconKind: row.recon_kind || '',
    periodFrom: row.period_from || '',
    periodTo: row.period_to || '',
    // De Bancos: su referencia (no cambia entre fotos) y si cuenta aquí. 'account' = su cuenta de
    // Bancos está apagada; 'row' = el dueño lo quitó de ChatbotPro.
    ref: row.source === 'bancos' ? (row.source_ref || '') : '',
    counted: !row.excluded_reason,
    excludedReason: row.excluded_reason || '',
    excludedBy: row.excluded_by || '',
    excludedAt: row.excluded_at_label || '',
    splitGroup: row.split_group || '',
    splitMode: row.split_mode || '',
    splitTotal: row.split_total == null ? null : money(row.split_total),
    splitCount: Number(row.split_count || 1),
  };
}

// Resultado de cualquier rango (día, semana, mes o personalizado) por sucursal, con los gastos
// externos aparte: Utilidad operativa − Gastos externos = Utilidad final. Una caja recibe sólo su
// sucursal y nunca los gastos externos.
router.get('/range', async (req, res, next) => {
  try {
    const TZ = req.timezone;
    res.set('Cache-Control', 'no-store');
    const range = parseDateRange(req.query);
    if (range.error) return res.status(400).json({ error: range.error });
    const { startDate, endDate, rangeDays } = range;
    const params = [startDate, endDate];
    const branchFilter = branchSql(scopedBranch(req), params);
    const costParams = [...params, liveCostsJson(await loadLiveCosts(req.tdb))];
    const liveCostRef = `$${costParams.length}`;
    const includeExternal = req.user.role !== 'cashier';
    // Sólo la subpestaña «Ventas por sucursal» (report=branches) respeta el interruptor del costo; el
    // reporte general usa esta misma ruta y siempre lo resta.
    const isBranchReport = includeExternal && req.query.report === 'branches';
    const subtractCogs = !isBranchReport || (await getSetting(req.tdb, BRANCH_REPORT_COGS_SETTING, '1')) !== '0';
    // Gastos de Bancos que no cuentan: los de cuentas apagadas y los que el dueño quitó.
    let excludedAccounts = [];
    let undecidedAccounts = [];
    if (includeExternal) {
      await ensureExternalExpensesSchema(req.tdb);
      const [rulesRaw, accountRows] = await Promise.all([
        getSetting(req.tdb, EXTERNAL_SETTINGS.accounts, ''),
        req.tdb.all("SELECT DISTINCT account_name FROM {s}.external_expenses WHERE source = 'bancos'"),
      ]);
      const rules = parseAccountRules(rulesRaw);
      const names = accountRows.map((row) => row.account_name || '');
      excludedAccounts = excludedAccountNames(rules, names);
      undecidedAccounts = [...new Set(names.filter((name) => !rules.has(accountKey(name))).map(accountLabel))];
    }

    const salesSql = `
      WITH ${costedOrdersCteSql(liveCostRef)}
      SELECT COALESCE(COALESCE(o.service_branch_id, o.pickup_branch_id)::text, 'general') AS key,
             MAX(COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal')) AS name,
             COALESCE(SUM(o.total), 0)::float AS sales,
             COALESCE(SUM(o.calculated_cogs), 0)::float AS cogs,
             COALESCE(SUM(o.payment_cash), 0)::float AS cash,
             COALESCE(SUM(o.payment_card), 0)::float AS card,
             COALESCE(SUM(o.payment_transfer), 0)::float AS transfer,
             COALESCE(SUM(o.payment_platform), 0)::float AS platform,
             COALESCE(SUM(o.payment_other), 0)::float AS other,
             COUNT(o.id)::int AS tickets
      FROM costed_orders o
      LEFT JOIN {s}.branches b ON b.id = COALESCE(o.service_branch_id, o.pickup_branch_id)
      WHERE (o.financial_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
        AND o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        ${branchFilter.orderClause}
      GROUP BY COALESCE(o.service_branch_id, o.pickup_branch_id)`;

    const expensesSql = `
      WITH ${expenseEventsCteSql(TZ)}
      SELECT COALESCE(NULLIF(x.branch_id, 0)::text, 'general') AS branch_key,
             MAX(COALESCE(b.name, 'Sin sucursal')) AS branch_name,
             x.category_name, x.concept, COALESCE(SUM(x.amount), 0)::float AS amount
      FROM expense_events x
      LEFT JOIN {s}.branches b ON b.id = x.branch_id
      WHERE x.event_date BETWEEN $1::date AND $2::date
        ${branchFilter.expenseClause}
      GROUP BY NULLIF(x.branch_id, 0), x.category_name, x.concept`;

    const purchaseClause = branchFilter.key === 'general'
      ? 'AND COALESCE(po.branch_id, 0) = 0'
      : branchFilter.key !== 'all' ? `AND po.branch_id = $${params.length}` : '';
    const purchasesSql = `
      SELECT COALESCE(NULLIF(po.branch_id, 0)::text, 'general') AS key,
             MAX(COALESCE(b.name, NULLIF(po.branch_name, ''), 'Sin sucursal')) AS name,
             COALESCE(SUM(po.total), 0)::float AS purchases
      FROM {s}.purchase_orders po
      LEFT JOIN {s}.branches b ON b.id = po.branch_id
      WHERE po.status = 'received'
        AND (po.received_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
        ${purchaseClause}
      GROUP BY NULLIF(po.branch_id, 0)`;

    const customPaymentsSql = `
      SELECT o.payment_method AS id, COUNT(*)::int AS tickets, COALESCE(SUM(o.total), 0)::float AS total,
             MAX(CASE WHEN o.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
               THEN NULLIF(o.payment_breakdown::jsonb ->> 'customLabel', '') ELSE NULL END) AS stored_label
      FROM {s}.orders o
      WHERE (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
        AND o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        AND o.payment_method LIKE 'custom\\_%' ESCAPE '\\'
        ${branchFilter.orderClause}
      GROUP BY o.payment_method`;

    const externalClause = externalBranchClause(branchFilter.key, params.length);
    const externalParams = [...params, excludedAccounts];
    const excludedAccountsRef = `$${externalParams.length}::text[]`;
    const externalTotalsSql = `
      SELECT COALESCE(NULLIF(e.branch_id, 0)::text, 'general') AS key,
             MAX(COALESCE(b.name, NULLIF(e.branch_name, ''), 'Sin sucursal')) AS name,
             COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'commission'), 0)::float AS commissions,
             COALESCE(SUM(e.amount) FILTER (WHERE e.kind <> 'commission'), 0)::float AS expenses,
             COUNT(*)::int AS count,
             COUNT(*) FILTER (WHERE e.kind = 'commission')::int AS commission_count
      FROM {s}.external_expenses e
      LEFT JOIN {s}.branches b ON b.id = e.branch_id
      WHERE e.expense_date BETWEEN $1::date AND $2::date
        ${externalClause}
        AND ${exclusionReasonSql(excludedAccountsRef)} = ''
      GROUP BY NULLIF(e.branch_id, 0)`;
    const externalListSql = `
      SELECT e.id, e.source, e.source_ref, e.kind, e.origin, e.branch_id,
             COALESCE(b.name, NULLIF(e.branch_name, ''), '') AS branch_name,
             to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date, e.concept, e.category_name,
             e.payment_method, e.account_name, e.amount::float AS amount, e.notes, e.created_by,
             to_char(e.created_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI') AS created_at_label,
             CASE
               WHEN COALESCE(e.recorded_time, '') <> '' THEN e.recorded_time
               WHEN e.recorded_at IS NOT NULL THEN to_char(e.recorded_at AT TIME ZONE '${TZ}', 'HH24:MI')
               WHEN e.source = 'manual' THEN to_char(e.created_at AT TIME ZONE '${TZ}', 'HH24:MI')
               ELSE ''
             END AS tx_time_label,
             CASE
               WHEN e.recorded_at IS NOT NULL THEN to_char(e.recorded_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI')
               ELSE ''
             END AS recorded_at_label,
             CASE
               WHEN e.synced_at IS NOT NULL THEN to_char(e.synced_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI')
               WHEN e.source = 'bancos' THEN to_char(e.created_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI')
               ELSE ''
             END AS synced_at_label,
             CASE
               WHEN e.synced_at IS NOT NULL THEN to_char(e.synced_at AT TIME ZONE '${TZ}', 'HH24:MI')
               WHEN e.source = 'bancos' THEN to_char(e.created_at AT TIME ZONE '${TZ}', 'HH24:MI')
               ELSE ''
             END AS synced_time_label,
             e.split_group, e.split_mode, e.split_total::float AS split_total,
             CASE WHEN e.split_group IS NULL THEN 1 ELSE (SELECT COUNT(*)::int FROM {s}.external_expenses g WHERE g.split_group = e.split_group) END AS split_count,
             e.recon_kind, to_char(e.period_from, 'YYYY-MM-DD') AS period_from, to_char(e.period_to, 'YYYY-MM-DD') AS period_to,
             ${exclusionReasonSql(excludedAccountsRef)} AS excluded_reason,
             x.excluded_by,
             to_char(x.excluded_at AT TIME ZONE '${TZ}', 'DD/MM/YYYY HH24:MI') AS excluded_at_label
      FROM {s}.external_expenses e
      LEFT JOIN {s}.branches b ON b.id = e.branch_id
      LEFT JOIN {s}.external_expense_exclusions x ON e.source = 'bancos' AND x.source = e.source AND x.source_ref = e.source_ref
      WHERE e.expense_date BETWEEN $1::date AND $2::date
        ${externalClause}
      ORDER BY e.expense_date DESC, e.created_at DESC, e.id DESC
      LIMIT 3001`;

    const [salesRows, expenseRows, purchaseRows, customRows, branches, customMethodsRaw, externalTotals, externalList, bancosState] = await Promise.all([
      req.tdb.all(salesSql, costParams),
      req.tdb.all(expensesSql, params),
      req.tdb.all(purchasesSql, params),
      req.tdb.all(customPaymentsSql, params),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
      getSetting(req.tdb, 'custom_payment_methods_json', '[]'),
      includeExternal ? req.tdb.all(externalTotalsSql, externalParams) : [],
      includeExternal ? req.tdb.all(externalListSql, externalParams) : [],
      includeExternal ? Promise.all([
        getSetting(req.tdb, BANCOS_KEY_SETTINGS.hash, ''),
        getSetting(req.tdb, EXTERNAL_SETTINGS.syncedAt, ''),
        getSetting(req.tdb, EXTERNAL_SETTINGS.from, ''),
      ]) : [],
    ]);

    const blank = (key, name) => ({
      key, name, sales: 0, cogs: 0, cash: 0, card: 0, transfer: 0, platform: 0, other: 0, tickets: 0,
      expenses: 0, payroll: 0, rent: 0, purchases: 0, externalExpenses: 0, externalCommissions: 0, externalCount: 0,
      commissionCount: 0,
    });
    const map = new Map();
    const entry = (key, name) => {
      if (!map.has(key)) map.set(key, blank(key, name || 'Sin sucursal'));
      return map.get(key);
    };
    for (const row of salesRows) {
      const current = entry(row.key, row.name);
      for (const key of BRANCH_SUM_KEYS) current[key] += Number(row[key] || 0);
    }
    for (const row of expenseRows) {
      const kind = expenseKind({ categoryName: row.category_name, concept: row.concept });
      const current = entry(row.branch_key, row.branch_name);
      const bucket = kind === 'payroll' ? 'payroll' : kind === 'rent' ? 'rent' : 'expenses';
      current[bucket] += Number(row.amount || 0);
    }
    for (const row of purchaseRows) entry(row.key, row.name).purchases += Number(row.purchases || 0);
    for (const row of externalTotals) {
      const current = entry(row.key, row.name);
      current.externalExpenses += Number(row.expenses || 0);
      current.externalCommissions += Number(row.commissions || 0);
      current.externalCount += Number(row.count || 0);
      current.commissionCount += Number(row.commission_count || 0);
    }

    const finish = (row) => {
      const result = salesResult(subtractCogs ? row : { ...row, cogs: 0 });
      const external = money(row.externalExpenses + row.externalCommissions);
      const finalProfit = money(result.netProfit - external);
      return {
        ...row,
        ...result,
        sales: money(row.sales),
        cogs: money(row.cogs),
        cash: money(row.cash), card: money(row.card), transfer: money(row.transfer), platform: money(row.platform), other: money(row.other),
        purchases: money(row.purchases),
        externalExpenses: money(row.externalExpenses),
        externalCommissions: money(row.externalCommissions),
        external,
        finalProfit,
        finalMarginPercent: row.sales ? Number(((finalProfit / row.sales) * 100).toFixed(2)) : 0,
      };
    };
    const rows = [...map.values()].map((row) => {
      const done = finish(row);
      if (row.key === 'general') done.name = includeExternal && row.externalCount ? GENERAL_LABEL : 'Sin sucursal';
      return done;
    }).sort((a, b) => (a.key === 'general') - (b.key === 'general') || b.sales - a.sales || a.name.localeCompare(b.name));

    const totals = blank('total', 'Total');
    for (const row of map.values()) {
      for (const key of [...BRANCH_SUM_KEYS, 'expenses', 'payroll', 'rent', 'purchases', 'externalExpenses', 'externalCommissions', 'externalCount', 'commissionCount']) {
        totals[key] += Number(row[key] || 0);
      }
    }
    const summary = finish(totals);

    const configuredCustom = parseCustomPaymentMethods(customMethodsRaw);
    const customIds = [...new Set([...configuredCustom.filter((m) => m.active).map((m) => m.id), ...customRows.map((r) => r.id)])];
    const custom = customIds.map((id) => {
      const row = customRows.find((item) => item.id === id);
      const configured = configuredCustom.find((method) => method.id === id);
      return {
        id,
        label: configured?.label || row?.stored_label || 'Medio personalizado',
        total: money(row?.total || 0),
        tickets: Number(row?.tickets || 0),
      };
    });

    const [keyHash, syncedAt, syncFrom] = bancosState;
    res.json({
      filters: { startDate, endDate, branch: branchFilter.key, rangeDays },
      // `cogs` siempre trae el costo real; `subtractCogs` dice si se restó en las utilidades.
      subtractCogs,
      canManageCogs: isBranchReport && req.user.role === 'owner',
      includeProductCommissions: isBranchReport && (await getSetting(req.tdb, PRODUCT_COMMISSIONS_SETTING, '0')) === '1',
      branches: ownBranchOnly(req, branches, (row) => row.id).map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
      summary: {
        sales: summary.sales,
        tickets: summary.tickets,
        averageTicket: summary.tickets ? money(summary.sales / summary.tickets) : 0,
        cogs: summary.cogs,
        purchases: summary.purchases,
        expenses: summary.expenses,
        payroll: summary.payroll,
        rent: summary.rent,
        fixedCosts: summary.fixedCosts,
        grossProfit: summary.grossProfit,
        netProfit: summary.netProfit,
        marginPercent: summary.marginPercent,
        externalExpenses: summary.externalExpenses,
        externalCommissions: summary.externalCommissions,
        external: summary.external,
        finalProfit: summary.finalProfit,
        finalMarginPercent: summary.finalMarginPercent,
      },
      payments: {
        cash: summary.cash, card: summary.card, transfer: summary.transfer, platform: summary.platform, other: summary.other,
        custom,
      },
      branchBreakdown: rows,
      external: includeExternal ? (() => {
        const list = externalList.slice(0, 3000).map(externalRowView);
        const left = list.filter((row) => !row.counted);
        return {
          rows: list,
          truncated: externalList.length > 3000,
          bancos: { connected: Boolean(keyHash), syncedAt: syncedAt || null, syncFrom: syncFrom || null },
          // Lo de Bancos que no resta aquí (en el periodo y filtro elegidos).
          excluded: { count: left.length, amount: money(left.reduce((sum, row) => sum + Number(row.amount || 0), 0)) },
          accounts: { excluded: excludedAccounts.map(accountLabel), undecided: undecidedAccounts },
          canManage: req.user.role === 'owner',
        };
      })() : null,
    });
  } catch (error) {
    next(error);
  }
});

// Los dos interruptores de «Ventas por sucursal»: el costo de ventas (sólo cambia ese reporte) y las
// comisiones como costo de los productos (se ve en «Ventas por producto»). Llega uno por petición.
router.put('/branch-report/settings', requireModules('ventas'), async (req, res, next) => {
  try {
    if (req.user.role !== 'owner') return res.status(403).json({ error: 'Sólo el dueño cambia los costos de los reportes' });
    const { subtractCogs, includeCommissions } = req.body || {};
    if (typeof includeCommissions === 'boolean') {
      await setSetting(req.tdb, PRODUCT_COMMISSIONS_SETTING, includeCommissions ? '1' : '0');
      return res.json({ ok: true, includeCommissions });
    }
    if (typeof subtractCogs !== 'boolean') return res.status(400).json({ error: 'Indica si se resta el costo de ventas' });
    await setSetting(req.tdb, BRANCH_REPORT_COGS_SETTING, subtractCogs ? '1' : '0');
    res.json({ ok: true, subtractCogs });
  } catch (error) { next(error); }
});

// ───────────── Gastos externos capturados a mano en ChatbotPro ─────────────

// Sucursales del reparto: todas deben existir. Devuelve Map(id → nombre) o null si alguna no existe.
async function manualExternalBranches(t, allocations) {
  const ids = allocations.map((item) => item.branchId).filter(Boolean);
  const names = new Map([[null, '']]);
  if (!ids.length) return names;
  const rows = await t.all('SELECT id, name FROM {s}.branches WHERE id = ANY($1::int[])', [ids]);
  for (const row of rows) names.set(Number(row.id), row.name);
  return ids.every((id) => names.has(id)) ? names : null;
}

// Un renglón por sucursal; si son varias comparten split_group (se editan y borran juntas).
async function insertManualExternal(tx, input, names, { createdBy, requestId = null, splitGroup = null, createdAt = null }) {
  const group = input.allocations.length > 1 ? (splitGroup || crypto.randomUUID()) : null;
  const ids = [];
  for (const [index, item] of input.allocations.entries()) {
    const row = await tx.get(
      `INSERT INTO {s}.external_expenses
         (source, kind, origin, branch_id, branch_name, expense_date, concept, category_name, payment_method, amount, notes,
          created_by, request_id, split_group, split_mode, split_total, created_at, recorded_at, recorded_time)
       VALUES ('manual', 'expense', 'manual', $1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               COALESCE($14::timestamptz, now()), COALESCE($14::timestamptz, now()), $15)
       RETURNING id`,
      [item.branchId, names.get(item.branchId) || '', input.date, input.concept, input.category, input.paymentMethod, item.amount, input.notes,
        createdBy, index === 0 ? requestId : null, group, group ? input.splitMode : '', group ? input.amount : null, createdAt, input.time || '']
    );
    ids.push(Number(row.id));
  }
  return ids;
}

// Sólo el dueño o quien lo capturó puede corregirlo o borrarlo; los de Bancos se corrigen en Bancos.
async function editableExternal(req, res) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: 'Gasto inválido' }); return null; }
  const row = await req.tdb.get('SELECT id, source, origin, created_by, split_group FROM {s}.external_expenses WHERE id = $1', [id]);
  if (!row) { res.status(404).json({ error: 'El gasto ya no existe' }); return null; }
  if (row.source !== 'manual') { res.status(409).json({ error: 'Este gasto viene de Bancos: para que no cuente aquí usa «Quitar de ChatbotPro» (en Bancos no cambia nada); para corregirlo, hazlo en Bancos.' }); return null; }
  if (req.user.role !== 'owner' && row.created_by !== req.user.username) { res.status(403).json({ error: 'Sólo el dueño o quien lo capturó puede modificar este gasto' }); return null; }
  if (row.origin === 'reconciliation' && req.method !== 'DELETE') { res.status(409).json({ error: 'Una conciliación no se edita: anúlala y regístrala de nuevo.' }); return null; }
  return row;
}

// Renglones del gasto (todas sus sucursales si se repartió).
function externalGroupRows(t, row) {
  return row.split_group
    ? t.all("SELECT * FROM {s}.external_expenses WHERE split_group = $1 AND source = 'manual' ORDER BY id", [row.split_group])
    : t.all("SELECT * FROM {s}.external_expenses WHERE id = $1 AND source = 'manual'", [row.id]);
}

// Categorías para el formulario: las del módulo Gastos (las mismas en todo el sistema) y las que ya
// se usaron en gastos externos aunque no estén dadas de alta (p. ej. las que manda Bancos).
router.get('/external-expenses/categories', requireModules('ventas'), async (req, res, next) => {
  try {
    await ensureExternalExpensesSchema(req.tdb);
    const [catalog, used] = await Promise.all([
      req.tdb.all('SELECT id, name FROM {s}.expense_categories WHERE active = TRUE ORDER BY lower(name)'),
      req.tdb.all(`SELECT category_name AS name, COUNT(*)::int AS uses FROM {s}.external_expenses
                    WHERE category_name <> '' GROUP BY category_name ORDER BY COUNT(*) DESC, category_name LIMIT 200`),
    ]);
    const known = new Set(catalog.map((row) => row.name.toLowerCase()));
    res.set('Cache-Control', 'no-store');
    res.json({
      categories: [
        ...catalog.map((row) => ({ name: row.name, source: 'catalog' })),
        ...used.filter((row) => !known.has(String(row.name).toLowerCase())).map((row) => ({ name: row.name, source: 'used' })),
      ],
    });
  } catch (error) { next(error); }
});

// Crea la categoría en el catálogo de Gastos (queda disponible también en el módulo Gastos).
router.post('/external-expenses/categories', requireModules('ventas'), async (req, res, next) => {
  try {
    const name = cleanExternalText(req.body?.name, 80);
    if (name.length < 2) return res.status(400).json({ error: 'Escribe un nombre de categoría de al menos dos caracteres' });
    const existing = await req.tdb.get('SELECT id, name, active FROM {s}.expense_categories WHERE lower(name) = lower($1)', [name]);
    if (existing) {
      if (!existing.active) await req.tdb.run('UPDATE {s}.expense_categories SET active = TRUE WHERE id = $1', [existing.id]);
      return res.json({ ok: true, name: existing.name, existed: true });
    }
    await req.tdb.run('INSERT INTO {s}.expense_categories (name) VALUES ($1) ON CONFLICT DO NOTHING', [name]);
    res.json({ ok: true, name, existed: false });
  } catch (error) { next(error); }
});

// ───────────── Gastos de Bancos: qué cuenta en ChatbotPro (Bancos no se toca) ─────────────

function requireExternalOwner(req, res) {
  if (req.user.role === 'owner') return true;
  res.status(403).json({ error: 'Sólo el dueño decide qué gastos de Bancos cuentan aquí' });
  return false;
}

// Todas las cuentas de Bancos (el catálogo que manda con cada envío), las que han mandado gastos y las que
// ya tienen regla, con si cuentan aquí. Una cuenta desactivada en Bancos sólo sale si tiene gastos o regla.
router.get('/external-expenses/bancos/accounts', requireModules('ventas'), async (req, res, next) => {
  try {
    await ensureExternalExpensesSchema(req.tdb);
    const [rulesRaw, catalogRaw, rows] = await Promise.all([
      getSetting(req.tdb, EXTERNAL_SETTINGS.accounts, ''),
      getSetting(req.tdb, EXTERNAL_SETTINGS.catalog, ''),
      req.tdb.all(`SELECT account_name, COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::float AS amount,
                          to_char(MAX(expense_date), 'YYYY-MM-DD') AS last_date
                     FROM {s}.external_expenses WHERE source = 'bancos' GROUP BY account_name`),
    ]);
    const rules = parseAccountRules(rulesRaw);
    const byKey = new Map();
    for (const row of rows) {
      const key = accountKey(row.account_name);
      const item = byKey.get(key) || { name: cleanExternalText(row.account_name, 120), count: 0, amount: 0, lastDate: null };
      item.count += Number(row.count || 0);
      item.amount = money(item.amount + Number(row.amount || 0));
      if (row.last_date && (!item.lastDate || row.last_date > item.lastDate)) item.lastDate = row.last_date;
      byKey.set(key, item);
    }
    for (const [key, rule] of rules) {
      if (!byKey.has(key)) byKey.set(key, { name: rule.name, count: 0, amount: 0, lastDate: null });
    }
    const catalog = new Map(parseAccountCatalog(catalogRaw).map((account) => [accountKey(account.name), account]));
    for (const [key, account] of catalog) {
      if (byKey.has(key) || !account.active) continue;
      byKey.set(key, { name: account.name, count: 0, amount: 0, lastDate: null });
    }
    const accounts = [...byKey.entries()].map(([key, item]) => ({
      key,
      name: item.name,
      type: catalog.get(key)?.type || '',
      typeLabel: accountTypeLabel(catalog.get(key)?.type),
      active: catalog.get(key)?.active !== false,
      label: accountLabel(item.name),
      counts: accountCounts(rules, item.name),
      decided: rules.has(key),
      count: item.count,
      amount: item.amount,
      lastDate: item.lastDate,
    })).sort((a, b) => (a.name === '') - (b.name === '') || b.count - a.count || a.label.localeCompare(b.label, 'es'));
    res.set('Cache-Control', 'no-store');
    res.json({ accounts, canManage: req.user.role === 'owner' });
  } catch (error) { next(error); }
});

router.put('/external-expenses/bancos/accounts', requireModules('ventas'), async (req, res, next) => {
  try {
    if (!requireExternalOwner(req, res)) return;
    const result = normalizeAccountRules(req.body);
    if (result.error) return res.status(400).json({ error: result.error });
    await setSetting(req.tdb, EXTERNAL_SETTINGS.accounts, result.json);
    const off = [...result.rules.values()].filter((rule) => !rule.counts).map((rule) => accountLabel(rule.name));
    res.json({ ok: true, excluded: off });
  } catch (error) { next(error); }
});

// Quitar un gasto de Bancos de ChatbotPro (deja de restar aquí; en Bancos sigue igual). Se liga a la
// referencia de Bancos, no al id: cada foto nueva vuelve a crear los renglones con otro id.
router.post('/external-expenses/bancos/exclude', requireModules('ventas'), async (req, res, next) => {
  try {
    if (!requireExternalOwner(req, res)) return;
    const ref = String(req.body?.ref || '');
    if (!isBancosRef(ref)) return res.status(400).json({ error: 'Gasto de Bancos inválido' });
    await ensureExternalExpensesSchema(req.tdb);
    const row = await req.tdb.get(
      `SELECT concept, amount, to_char(expense_date, 'YYYY-MM-DD') AS expense_date
         FROM {s}.external_expenses WHERE source = 'bancos' AND source_ref = $1`,
      [ref]
    );
    if (!row) return res.status(404).json({ error: 'Ese gasto ya no viene en la información de Bancos. Actualiza la pantalla.' });
    await req.tdb.run(
      `INSERT INTO {s}.external_expense_exclusions (source, source_ref, concept, amount, expense_date, excluded_by)
       VALUES ('bancos', $1, $2, $3, $4::date, $5)
       ON CONFLICT (source, source_ref) DO NOTHING`,
      [ref, row.concept, row.amount, row.expense_date, req.user.username || '']
    );
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.post('/external-expenses/bancos/restore', requireModules('ventas'), async (req, res, next) => {
  try {
    if (!requireExternalOwner(req, res)) return;
    const ref = String(req.body?.ref || '');
    if (!isBancosRef(ref)) return res.status(400).json({ error: 'Gasto de Bancos inválido' });
    await ensureExternalExpensesSchema(req.tdb);
    const result = await req.tdb.run("DELETE FROM {s}.external_expense_exclusions WHERE source = 'bancos' AND source_ref = $1", [ref]);
    res.json({ ok: true, restored: Number(result?.rowCount ?? result?.changes ?? 0) });
  } catch (error) { next(error); }
});

router.get('/external-expenses/:id', requireModules('ventas'), async (req, res, next) => {
  try {
    await ensureExternalExpensesSchema(req.tdb);
    const row = await editableExternal(req, res);
    if (!row) return;
    const rows = await externalGroupRows(req.tdb, row);
    if (!rows.length) return res.status(404).json({ error: 'El gasto ya no existe' });
    const first = rows[0];
    const total = money(rows.reduce((sum, item) => sum + Number(item.amount || 0), 0));
    const fallbackTime = first.created_at
      ? new Intl.DateTimeFormat('en-GB', { timeZone: req.timezone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(first.created_at))
      : '';
    res.json({
      id: Number(row.id),
      date: first.expense_date instanceof Date ? first.expense_date.toISOString().slice(0, 10) : String(first.expense_date).slice(0, 10),
      time: first.recorded_time || fallbackTime,
      concept: first.concept,
      category: first.category_name || '',
      paymentMethod: first.payment_method || 'transfer',
      notes: first.notes || '',
      amount: total,
      split: rows.length > 1 ? (first.split_mode || 'custom') : '',
      allocations: rows.map((item) => ({ branch: Number(item.branch_id) > 0 ? String(Number(item.branch_id)) : 'general', amount: money(item.amount) })),
    });
  } catch (error) { next(error); }
});

router.post('/external-expenses', requireModules('ventas'), async (req, res, next) => {
  try {
    await ensureExternalExpensesSchema(req.tdb);
    const input = parseManualExternalExpense(req.body);
    if (input.error) return res.status(400).json({ error: input.error });
    const names = await manualExternalBranches(req.tdb, input.allocations);
    if (!names) return res.status(400).json({ error: 'Una de las sucursales no es válida' });
    const requestId = cleanRequestId(req.body?.requestId);
    const branchKey = input.allocations.map((item) => item.branchId || 0).join(',');
    const outcome = await req.tdb.tx(async (tx) => {
      await lockSubmission(tx, ['external-expense', tx.schema, req.user.username, branchKey, input.date, input.amount, input.concept.toLowerCase()]);
      if (requestId) {
        const same = await tx.get('SELECT id FROM {s}.external_expenses WHERE request_id = $1', [requestId]);
        if (same) return { id: Number(same.id), duplicate: true };
      }
      // Mismo concepto, fecha y total en los últimos segundos = doble clic (repartido o no).
      const recent = await tx.get(
        `SELECT id, EXTRACT(EPOCH FROM (now() - created_at)) AS age
           FROM {s}.external_expenses
          WHERE source = 'manual' AND created_by = $1 AND expense_date = $2::date
            AND COALESCE(split_total, amount) = $3 AND lower(concept) = lower($4)
            AND created_at > now() - ($5 * interval '1 second')
          ORDER BY id DESC LIMIT 1`,
        [req.user.username, input.date, input.amount, input.concept, DUPLICATE_WINDOW_SECONDS]
      );
      if (recent) return { blocked: true, age: Number(recent.age) };
      const ids = await insertManualExternal(tx, input, names, { createdBy: req.user.username, requestId });
      return { id: ids[0], ids, duplicate: false };
    });
    if (outcome.blocked) return res.status(409).json({ error: duplicateMessage('este gasto externo', outcome.age), duplicate: true });
    res.json({ ok: true, id: outcome.id, branches: outcome.ids?.length || 1, duplicate: outcome.duplicate });
  } catch (error) {
    next(error);
  }
});

// Editar reescribe el gasto completo (todas sus sucursales) conservando quién y cuándo lo capturó.
router.put('/external-expenses/:id', requireModules('ventas'), async (req, res, next) => {
  try {
    await ensureExternalExpensesSchema(req.tdb);
    const row = await editableExternal(req, res);
    if (!row) return;
    const input = parseManualExternalExpense(req.body);
    if (input.error) return res.status(400).json({ error: input.error });
    const names = await manualExternalBranches(req.tdb, input.allocations);
    if (!names) return res.status(400).json({ error: 'Una de las sucursales no es válida' });
    const result = await req.tdb.tx(async (tx) => {
      await lockSubmission(tx, ['external-expense-edit', tx.schema, row.split_group || String(row.id)]);
      const current = await externalGroupRows(tx, row);
      if (!current.length) return null;
      const first = current[0];
      await tx.run('DELETE FROM {s}.external_expenses WHERE id = ANY($1::int[])', [current.map((item) => Number(item.id))]);
      return insertManualExternal(tx, input, names, {
        createdBy: first.created_by,
        requestId: first.request_id,
        splitGroup: row.split_group,
        createdAt: first.created_at,
      });
    });
    if (!result) return res.status(404).json({ error: 'El gasto ya no existe' });
    res.json({ ok: true, id: result[0], branches: result.length });
  } catch (error) {
    next(error);
  }
});

router.delete('/external-expenses/:id', requireModules('ventas'), async (req, res, next) => {
  try {
    await ensureExternalExpensesSchema(req.tdb);
    const row = await editableExternal(req, res);
    if (!row) return;
    const result = row.split_group
      ? await req.tdb.run("DELETE FROM {s}.external_expenses WHERE split_group = $1 AND source = 'manual'", [row.split_group])
      : await req.tdb.run("DELETE FROM {s}.external_expenses WHERE id = $1 AND source = 'manual'", [row.id]);
    res.json({ ok: true, deleted: Number(result?.rowCount ?? result?.changes ?? 1) });
  } catch (error) {
    next(error);
  }
});

// ───────────── Conciliar plataformas y terminales desde ChatbotPro ─────────────
// La otra opción es hacerlo en Bancos. Lo vendido por ese medio menos lo depositado es la comisión;
// se reparte entre las sucursales según lo que vendió cada una.

async function commissionPreview(t, timezone, selection) {
  const [orders, branches] = await Promise.all([
    loadChargedOrders(t, timezone, selection.from, selection.to),
    t.all('SELECT id, name FROM {s}.branches ORDER BY name'),
  ]);
  const gross = grossByBranch(orders, selection);
  const names = new Map(branches.map((row) => [Number(row.id), row.name]));
  return [...gross].map(([branchId, cents]) => ({ branchId, name: names.get(branchId) || (branchId ? 'Sucursal' : 'Sin sucursal'), cents }))
    .sort((a, b) => b.cents - a.cents);
}

function overlapMessage(overlaps, branchNames) {
  const first = overlaps[0];
  const where = first.source === 'bancos' ? 'en Bancos' : 'aquí';
  const branch = Number(first.branch_id) ? ` de ${branchNames.get(Number(first.branch_id)) || 'la sucursal'}` : '';
  return `Ya hay comisiones${branch} conciliadas ${where} del ${first.period_from} al ${first.period_to}. Ajusta el periodo${first.source === 'bancos' ? '' : ' o anula la anterior'} para no descontarlas dos veces.`;
}

router.get('/commissions/preview', requireModules('ventas', 'ventas-productos'), async (req, res, next) => {
  try {
    if (!requireExternalOwner(req, res)) return;
    const tz = req.timezone || TZ;
    const selection = parsePeriodSelection(req.query, localIsoDateInTz(tz));
    if (selection.error) return res.status(400).json({ error: selection.error });
    await ensureExternalExpensesSchema(req.tdb);
    const rows = await commissionPreview(req.tdb, tz, selection);
    const overlaps = rows.length ? await findOverlaps(req.tdb, selection, rows.map((row) => row.branchId)) : [];
    const names = new Map(rows.map((row) => [row.branchId, row.name]));
    res.set('Cache-Control', 'no-store');
    res.json({
      branches: rows.map((row) => ({
        id: row.branchId,
        name: row.name,
        gross: row.cents / 100,
        // Con una conciliación "de todas las sucursales" en Bancos (branch 0), ninguna se puede.
        reconciled: overlaps.some((item) => !Number(item.branch_id) || Number(item.branch_id) === row.branchId),
      })),
      warning: overlaps.length ? overlapMessage(overlaps, names) : '',
    });
  } catch (error) { next(error); }
});

router.post('/commissions', requireModules('ventas', 'ventas-productos'), async (req, res, next) => {
  try {
    if (!requireExternalOwner(req, res)) return;
    const tz = req.timezone || TZ;
    const selection = parsePeriodSelection(req.body, localIsoDateInTz(tz));
    if (selection.error) return res.status(400).json({ error: selection.error });
    const wanted = new Set((Array.isArray(req.body?.branches) ? req.body.branches : []).map(Number).filter((id) => Number.isSafeInteger(id) && id >= 0));
    if (!wanted.size) return res.status(400).json({ error: 'Elige al menos una sucursal' });
    const note = cleanExternalText(req.body?.note, 160);
    const requestId = cleanRequestId(req.body?.requestId);
    await ensureExternalExpensesSchema(req.tdb);
    const outcome = await req.tdb.tx(async (tx) => {
      await lockSubmission(tx, ['commission', tx.schema, selection.kind]);
      if (requestId) {
        const same = await tx.get('SELECT id FROM {s}.external_expenses WHERE request_id = $1', [requestId]);
        if (same) return { duplicate: true };
      }
      const rows = (await commissionPreview(tx, tz, selection)).filter((row) => wanted.has(row.branchId));
      const grossCents = rows.reduce((sum, row) => sum + row.cents, 0);
      const amount = commissionFrom(req.body, grossCents);
      if (amount.error) return { status: 400, error: amount.error };
      const overlaps = await findOverlaps(tx, selection, rows.map((row) => row.branchId));
      if (overlaps.length) return { status: 409, error: overlapMessage(overlaps, new Map(rows.map((row) => [row.branchId, row.name]))) };

      const parts = splitProportional(amount.cents, rows.map((row) => ({ key: row.branchId, weight: row.cents })));
      const allocations = rows.filter((row) => parts.get(row.branchId) > 0);
      const group = `rec:${crypto.randomUUID().replace(/-/g, '')}`;
      const day = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
      const concept = `Conciliación ${flowLabel(selection.kind, selection.flow)} ${day(selection.from)}–${day(selection.to)}`;
      const rate = Math.round((amount.cents / grossCents) * 10000) / 100;
      const fmt = (cents) => (cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const notes = [`Vendido $${fmt(grossCents)} · depósito $${fmt(grossCents - amount.cents)} · comisión $${fmt(amount.cents)} (${rate}%)`, note].filter(Boolean).join(' · ');
      for (const [index, row] of allocations.entries()) {
        const cents = parts.get(row.branchId);
        await tx.run(
          `INSERT INTO {s}.external_expenses
             (source, kind, origin, branch_id, branch_name, expense_date, concept, category_name, amount, notes, created_by, request_id,
              split_group, split_mode, split_total, recon_group, recon_kind, recon_flow, period_from, period_to, recon_gross, recon_deposit)
           VALUES ('manual', 'commission', 'reconciliation', $1, $2, $3::date, $4, $5, $6, $7, $8, $9,
                   $10, $11, $12, $13, $14, $15, $16::date, $3::date, $17, $18)`,
          [row.branchId || null, row.branchId ? row.name : '', selection.to, concept, COMMISSION_CATEGORY[selection.kind], cents / 100, notes,
            req.user.username, index === 0 ? requestId : null,
            allocations.length > 1 ? group : null, allocations.length > 1 ? 'custom' : '', allocations.length > 1 ? amount.cents / 100 : null,
            group, selection.kind, selection.flow, selection.from, row.cents / 100, (row.cents - cents) / 100]
        );
      }
      return { gross: grossCents / 100, commission: amount.cents / 100, deposit: (grossCents - amount.cents) / 100, rate };
    });
    if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
    res.json({ ok: true, ...outcome });
  } catch (error) { next(error); }
});

function localIsoDateInTz(tz = TZ, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (type) => parts.find((p) => p.type === type)?.value || '';
    const iso = `${get('year')}-${get('month')}-${get('day')}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  } catch {}
  return now.toISOString().slice(0, 10);
}

function addDaysIso(isoDate, deltaDays) {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function resolveProductSalesPeriod(query = {}, tz = TZ, now = new Date()) {
  const rawPeriod = String(query.period || 'day').trim().toLowerCase();
  const period = ['day', 'week', 'month', 'custom'].includes(rawPeriod) ? rawPeriod : 'day';
  const today = localIsoDateInTz(tz, now);

  if (period === 'custom') {
    const startDate = parseIsoDate(query.startDate) || today;
    const endDate = parseIsoDate(query.endDate) || startDate;
    if (startDate > endDate) {
      throw Object.assign(new Error('La fecha inicial no puede ser mayor que la fecha final'), { statusCode: 400 });
    }
    return { key: 'custom', startDate, endDate };
  }

  if (period === 'week') {
    const dt = new Date(`${today}T12:00:00Z`);
    const day = dt.getUTCDay();
    const mondayOffset = day === 0 ? -6 : (1 - day);
    const startDate = addDaysIso(today, mondayOffset);
    const endDate = addDaysIso(startDate, 6);
    return { key: 'week', startDate, endDate };
  }

  if (period === 'month') {
    const [y, m] = today.split('-').map(Number);
    const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const endDate = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return { key: 'month', startDate, endDate };
  }

  return { key: 'day', startDate: today, endDate: today };
}

router.get('/by-product', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const tz = req.timezone || TZ;
    const period = resolveProductSalesPeriod(req.query, tz);
    const params = [period.startDate, period.endDate];
    const branchFilter = branchSql(scopedBranch(req), params);
    const categoryFilter = String(req.query.category || 'all').trim();

    const ordersSql = `
      SELECT o.id, o.items, o.payment_method, o.payment_breakdown, o.total::float AS total,
             COALESCE(o.service_branch_id, o.pickup_branch_id, 0) AS branch_id,
             COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal') AS branch_name,
             to_char((COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}')::date, 'YYYY-MM-DD') AS sale_date
      FROM {s}.orders o
      LEFT JOIN {s}.branches b ON b.id = COALESCE(o.service_branch_id, o.pickup_branch_id)
      WHERE o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        AND (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}')::date BETWEEN $1::date AND $2::date
        ${branchFilter.orderClause}
      ORDER BY COALESCE(o.credit_paid_at, o.created_at) ASC, o.id ASC`;

    // Comisiones de plataformas y terminales: sólo dueño/personal, y sólo si el interruptor está encendido.
    const seesCommissions = req.user.role !== 'cashier';
    const withCommissions = seesCommissions && (await getSetting(req.tdb, PRODUCT_COMMISSIONS_SETTING, '0')) === '1';
    let allocator = null;
    if (withCommissions) {
      await ensureExternalExpensesSchema(req.tdb);
      allocator = await loadCommissionAllocator(req.tdb, tz, period.startDate, period.endDate);
    }
    const commissionTotals = { platform: 0, terminal: 0, estimated: 0, platformBase: 0, terminalBase: 0 };

    // El costo es unidades × costo ACTUAL de la receta: si se edita la receta o cambia un
    // insumo, el reporte se actualiza (ver utils/liveCosts).
    const liveCosts = await loadLiveCosts(req.tdb);
    const [orders, branches, catalogRows, categories] = await Promise.all([
      req.tdb.all(ordersSql, params),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
      req.tdb.all(
        `SELECT p.id, p.name, p.category_id, COALESCE(c.name, 'Sin categoría') AS category_name,
                COALESCE(p.unit_cost, 0)::float AS unit_cost
         FROM {s}.products p
         LEFT JOIN {s}.categories c ON c.id = p.category_id`
      ),
      req.tdb.all('SELECT id, name FROM {s}.categories ORDER BY sort ASC, name ASC'),
    ]);

    const catalogMap = new Map(catalogRows.map((row) => [Number(row.id), row]));
    const productMap = new Map();
    const branchSummaryMap = new Map();
    const matchedOrderIds = new Set();

    for (const order of orders) {
      const orderId = Number(order.id);
      const bId = Number(order.branch_id || 0);
      const bName = order.branch_name || 'Sin sucursal';
      const items = parseJson(order.items, []);
      if (!Array.isArray(items)) continue;

      const orderSeenProducts = new Set();
      let orderMatchedCategory = false;
      // La comisión del pedido se reparte entre TODOS sus renglones; un filtro de categoría sólo suma los suyos.
      const paid = allocator ? paymentAmounts(order) : null;
      const commission = paid ? allocator.allocate({ date: order.sale_date, branchId: bId, ...paid }) : null;
      const shares = commission?.total > 0 ? itemShares(items) : null;

      for (const [itemIndex, item] of items.entries()) {
        const productId = Number(item?.id || item?.product_id || 0);
        const catalog = productId ? catalogMap.get(productId) : null;
        const catId = catalog?.category_id ? Number(catalog.category_id) : (item?.categoryId ? Number(item.categoryId) : 0);
        const catName = catalog?.category_name || 'Sin categoría';

        if (categoryFilter && categoryFilter !== 'all') {
          if (categoryFilter === 'none') {
            if (catId > 0) continue;
          } else if (String(catId) !== categoryFilter) {
            continue;
          }
        }

        const qty = Math.max(0, Number(item?.qty ?? item?.quantity ?? 0));
        if (!Number.isFinite(qty) || qty <= 0) continue;

        const name = String(item?.name || catalog?.name || 'Producto').trim() || 'Producto';
        const price = Math.max(0, Number(item?.price || 0));
        const unitCost = pickUnitCost(liveCostFor(liveCosts, productId, item), item?.unitCost ?? item?.unit_cost, catalog?.unit_cost);
        const lineSales = price * qty;
        const lineCogs = unitCost * qty;
        const share = shares ? shares[itemIndex] : 0;
        const lineCommission = shares ? commission.total * share : 0;
        if (paid && share > 0) {
          commissionTotals.platform += commission.platform * share;
          commissionTotals.terminal += commission.terminal * share;
          commissionTotals.estimated += commission.estimated * share;
        }

        orderMatchedCategory = true;
        const key = productId ? `id:${productId}` : `name:${name.toLowerCase()}`;
        let agg = productMap.get(key);
        if (!agg) {
          agg = {
            productId: productId || null,
            name: catalog?.name || name,
            categoryId: catId || null,
            categoryName: catName,
            quantity: 0,
            tickets: 0,
            sales: 0,
            cogs: 0,
            commission: 0,
            commissionUnits: 0,
            platformUnits: 0,
            terminalUnits: 0,
            commissionEstimated: 0,
            branchMap: new Map(),
          };
          productMap.set(key, agg);
        }
        agg.quantity += qty;
        agg.sales += lineSales;
        agg.cogs += lineCogs;
        if (lineCommission > 0) {
          agg.commission += lineCommission;
          agg.commissionUnits += qty;
          if (commission.platform > 0) agg.platformUnits += qty;
          if (commission.terminal > 0) agg.terminalUnits += qty;
          agg.commissionEstimated += commission.estimated * share;
        }
        if (!orderSeenProducts.has(key)) {
          orderSeenProducts.add(key);
          agg.tickets += 1;
        }

        const bKey = bId > 0 ? `b:${bId}` : `n:${bName}`;
        const pBranch = agg.branchMap.get(bKey) || {
          branchId: bId || null,
          branchName: bName,
          quantity: 0,
          sales: 0,
          cogs: 0,
          commission: 0,
        };
        pBranch.quantity += qty;
        pBranch.sales += lineSales;
        pBranch.cogs += lineCogs;
        pBranch.commission += lineCommission;
        agg.branchMap.set(bKey, pBranch);

        const bSummary = branchSummaryMap.get(bKey) || {
          branchId: bId || null,
          branchName: bName,
          quantity: 0,
          sales: 0,
          cogs: 0,
          commission: 0,
          orderIds: new Set(),
          productKeys: new Set(),
        };
        bSummary.quantity += qty;
        bSummary.sales += lineSales;
        bSummary.cogs += lineCogs;
        bSummary.commission += lineCommission;
        bSummary.orderIds.add(orderId);
        bSummary.productKeys.add(key);
        branchSummaryMap.set(bKey, bSummary);
      }

      if (orderMatchedCategory) matchedOrderIds.add(orderId);
    }

    const totalSalesRaw = [...productMap.values()].reduce((sum, row) => sum + row.sales, 0);
    const totalCogsRaw = [...productMap.values()].reduce((sum, row) => sum + row.cogs, 0);
    const totalUnitsRaw = [...productMap.values()].reduce((sum, row) => sum + row.quantity, 0);
    const totalCommissionRaw = [...productMap.values()].reduce((sum, row) => sum + row.commission, 0);

    const products = [...productMap.values()]
      .map((row) => {
        const quantity = Number(row.quantity.toFixed(4));
        const sales = money(row.sales);
        const cogs = money(row.cogs);
        const grossProfit = money(row.sales - row.cogs - row.commission);
        const avgPrice = quantity > 0 ? money(row.sales / quantity) : 0;
        const marginPercent = row.sales > 0 ? Number((((row.sales - row.cogs - row.commission) / row.sales) * 100).toFixed(1)) : 0;
        const salesSharePercent = totalSalesRaw > 0 ? Number(((row.sales / totalSalesRaw) * 100).toFixed(1)) : 0;
        const branchBreakdown = [...row.branchMap.values()]
          .map((b) => ({
            branchId: b.branchId,
            branchName: b.branchName,
            quantity: Number(b.quantity.toFixed(4)),
            sales: money(b.sales),
            cogs: money(b.cogs),
            commission: money(b.commission),
            grossProfit: money(b.sales - b.cogs - b.commission),
          }))
          .sort((a, b) => b.sales - a.sales || b.quantity - a.quantity);
        return {
          productId: row.productId,
          name: row.name,
          categoryId: row.categoryId,
          categoryName: row.categoryName,
          quantity,
          tickets: row.tickets,
          avgPrice,
          // Costo por unidad con el que se calculó `cogs` (cogs = quantity × unitCost).
          unitCost: quantity > 0 ? Number((row.cogs / quantity).toFixed(4)) : 0,
          sales,
          cogs,
          commission: money(row.commission),
          commissionUnits: Number(row.commissionUnits.toFixed(4)),
          platformUnits: Number(row.platformUnits.toFixed(4)),
          terminalUnits: Number(row.terminalUnits.toFixed(4)),
          commissionEstimated: money(row.commissionEstimated),
          // Promedio por pieza vendida con comisión: su costo real es `unitCost` + esto.
          unitCommission: row.commissionUnits > 0 ? Number((row.commission / row.commissionUnits).toFixed(4)) : 0,
          grossProfit,
          marginPercent,
          salesSharePercent,
          branches: branchBreakdown,
        };
      })
      .sort((a, b) => b.sales - a.sales || b.quantity - a.quantity || a.name.localeCompare(b.name, 'es-MX'));

    const branchTotals = [...branchSummaryMap.values()]
      .map((row) => {
        const sales = money(row.sales);
        const cogs = money(row.cogs);
        return {
          branchId: row.branchId,
          branchName: row.branchName,
          quantity: Number(row.quantity.toFixed(4)),
          sales,
          cogs,
          commission: money(row.commission),
          grossProfit: money(row.sales - row.cogs - row.commission),
          tickets: row.orderIds.size,
          distinctProducts: row.productKeys.size,
          salesSharePercent: totalSalesRaw > 0 ? Number(((row.sales / totalSalesRaw) * 100).toFixed(1)) : 0,
        };
      })
      .sort((a, b) => b.sales - a.sales);

    const totalSales = money(totalSalesRaw);
    const totalCogs = money(totalCogsRaw);
    const totalProfit = money(totalSalesRaw - totalCogsRaw - totalCommissionRaw);
    const selectedBranchName = branchFilter.key === 'all'
      ? 'Todas las sucursales (General)'
      : branchFilter.key === 'general'
        ? 'Sin sucursal'
        : (branches.find((b) => String(b.id) === branchFilter.key)?.name || 'Sucursal');

    res.json({
      period,
      scope: {
        branch: branchFilter.key,
        branchName: selectedBranchName,
        category: categoryFilter || 'all',
      },
      branches: ownBranchOnly(req, branches, (row) => row.id).map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
      categories: categories.map((row) => ({ id: Number(row.id), name: row.name })),
      summary: {
        totalSales,
        totalCogs,
        totalProfit,
        totalCommission: money(totalCommissionRaw),
        marginPercent: totalSalesRaw > 0 ? Number((((totalSalesRaw - totalCogsRaw - totalCommissionRaw) / totalSalesRaw) * 100).toFixed(1)) : 0,
        totalUnits: Number(totalUnitsRaw.toFixed(4)),
        distinctProducts: products.length,
        totalTickets: matchedOrderIds.size,
        topProduct: products[0] ? { name: products[0].name, quantity: products[0].quantity, sales: products[0].sales } : null,
      },
      branchTotals,
      products,
      commissions: seesCommissions ? {
        enabled: withCommissions,
        total: money(totalCommissionRaw),
        platform: money(commissionTotals.platform),
        terminal: money(commissionTotals.terminal),
        estimated: money(commissionTotals.estimated),
        unallocated: allocator ? allocator.unallocated : 0,
        reconciled: allocator ? allocator.pools.length > 0 : false,
      } : null,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

// Comparativo de categorías (Ventas por producto › Categorías): mismas reglas de venta que /by-product
// más el periodo anterior de igual duración. Sólo dueño/personal (no está en CASHIER_SALES_MODULE).
router.get('/by-category', requireModules('ventas-productos'), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const tz = req.timezone || TZ;
    const range = parseDateRange(req.query);
    if (range.error) return res.status(400).json({ error: range.error });
    const today = localIsoDateInTz(tz);
    const { period, previous } = comparisonPeriods(range.startDate, range.endDate, today);

    const params = [previous.startDate, period.effectiveEnd];
    const branchFilter = branchSql(scopedBranch(req), params);
    const liveCosts = await loadLiveCosts(req.tdb);
    const [orders, branches, products, categories] = await Promise.all([
      req.tdb.all(
        `SELECT o.id, o.items,
                COALESCE(o.service_branch_id, o.pickup_branch_id, 0) AS branch_id,
                COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal') AS branch_name,
                to_char((COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}')::date, 'YYYY-MM-DD') AS sale_date
         FROM {s}.orders o
         LEFT JOIN {s}.branches b ON b.id = COALESCE(o.service_branch_id, o.pickup_branch_id)
         WHERE o.status != 'cancelado'
           AND COALESCE(o.payment_status, 'paid') = 'paid'
           AND (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}')::date BETWEEN $1::date AND $2::date
           ${branchFilter.orderClause}`,
        params
      ),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
      req.tdb.all(
        `SELECT id, name, category_id, COALESCE(item_type, 'product') AS item_type, active, pos_active,
                COALESCE(unit_cost, 0)::float AS unit_cost
         FROM {s}.products`
      ),
      req.tdb.all('SELECT id, name FROM {s}.categories ORDER BY sort ASC, name ASC'),
    ]);

    const report = buildCategoryReport({
      orders,
      products,
      categories,
      costOf: (productId, item, product) => pickUnitCost(
        liveCostFor(liveCosts, productId, item), item?.unitCost ?? item?.unit_cost, product?.unit_cost
      ),
      startDate: range.startDate,
      endDate: range.endDate,
      today,
    });

    res.json({
      ...report,
      scope: { branch: branchFilter.key },
      branches: ownBranchOnly(req, branches, (row) => row.id).map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
    });
  } catch (error) {
    next(error);
  }
});

// Historial de costos de productos e insumos (compras, recetas, ediciones). Sólo para dueño/personal:
// no está en CASHIER_SALES_MODULE, así que una caja recibe 403.
const COST_HISTORY_MAX_EVENTS = 8000;
const COST_HISTORY_SENT_EVENTS = 4000;

router.get('/cost-history', requireModules('ventas-productos'), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const tz = req.timezone || TZ;
    const today = localIsoDateInTz(tz);
    const days = parseInteger(req.query.days, 0, 1, 731);
    let startDate;
    let endDate;
    if (days) {
      endDate = today;
      startDate = addDaysIso(today, -(days - 1));
    } else {
      endDate = parseIsoDate(req.query.endDate) || today;
      startDate = parseIsoDate(req.query.startDate) || addDaysIso(endDate, -29);
    }
    if (startDate > endDate) return res.status(400).json({ error: 'La fecha inicial no puede ser posterior a la final' });
    const rangeDays = Math.floor((new Date(`${endDate}T12:00:00Z`) - new Date(`${startDate}T12:00:00Z`)) / 86400000) + 1;
    if (rangeDays > 731) return res.status(400).json({ error: 'El rango máximo es de 24 meses' });

    await ensureCostingSchema(req.tdb);
    const liveCosts = await loadLiveCosts(req.tdb);
    const range = [startDate, endDate];
    const [itemRows, newestFirst, priorRows, edges, resaleMarks] = await Promise.all([
      req.tdb.all(
        `SELECT p.id, p.name, COALESCE(p.item_type, 'product') AS item_type,
                COALESCE(p.unit_cost, 0)::float AS unit_cost, COALESCE(p.price, 0)::float AS price,
                COALESCE(c.name, '') AS category_name, p.supply_category, p.stock_unit, p.grocery_unit
         FROM {s}.products p
         LEFT JOIN {s}.categories c ON c.id = p.category_id`
      ),
      req.tdb.all(
        `SELECT l.id, l.product_id, l.source_type, l.reference_id, l.reference_label, l.branch_name,
                l.previous_cost::float AS previous_cost, l.entry_quantity::float AS entry_quantity,
                l.entry_cost::float AS entry_cost, l.new_cost::float AS new_cost, l.notes, l.actor,
                (EXTRACT(EPOCH FROM l.created_at) * 1000)::float8 AS at_ms,
                to_char(l.created_at AT TIME ZONE '${tz}', 'DD/MM/YYYY HH24:MI') AS at_label
         FROM {s}.product_cost_ledger l
         WHERE (l.created_at AT TIME ZONE '${tz}')::date BETWEEN $1::date AND $2::date
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ${COST_HISTORY_MAX_EVENTS + 1}`,
        range
      ),
      // Último precio pagado ANTES del periodo: con él se sabe si la primera compra del periodo fue más cara.
      req.tdb.all(
        `SELECT DISTINCT ON (l.product_id) l.product_id, l.entry_cost::float AS entry_cost
         FROM {s}.product_cost_ledger l
         WHERE l.source_type IN ('purchase', 'inventory_entry') AND l.entry_quantity > 0 AND l.entry_cost > 0
           AND (l.created_at AT TIME ZONE '${tz}')::date < $1::date
         ORDER BY l.product_id, l.created_at DESC, l.id DESC`,
        [startDate]
      ),
      req.tdb.all('SELECT product_id, component_id, quantity::float AS quantity FROM {s}.product_recipe_items'),
      loadResaleMarks(req.tdb),
    ]);

    const truncated = newestFirst.length > COST_HISTORY_MAX_EVENTS;
    const eventRows = (truncated ? newestFirst.slice(0, COST_HISTORY_MAX_EVENTS) : newestFirst).reverse();
    const items = itemRows.map((row) => ({
      ...row,
      category_name: row.item_type === 'supply' ? normalizeSupplyCategory(row.supply_category) : row.category_name,
      unit: productDisplayUnit(row),
    }));
    const history = buildCostHistory({
      items,
      events: eventRows,
      priorPaid: new Map(priorRows.map((row) => [Number(row.product_id), Number(row.entry_cost)])),
      liveCosts,
      resaleMarks,
      edges,
      range: {
        startMs: new Date(`${startDate}T00:00:00Z`).getTime(),
        endMs: new Date(`${endDate}T23:59:59Z`).getTime(),
      },
    });

    res.json({
      period: { startDate, endDate, days: rangeDays },
      generatedAt: new Date().toISOString(),
      items: history.items,
      events: history.events.slice(0, COST_HISTORY_SENT_EVENTS),
      eventsTotal: history.events.length,
      truncated: truncated || history.events.length > COST_HISTORY_SENT_EVENTS,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

function buildPlatformsAnalytics(orders = [], providerFilter = 'all') {
  const providerTotals = new Map([
    ['uber', { id: 'uber', label: 'Uber Eats', shortLabel: 'Uber', color: '#06c167', sales: 0, orders: 0 }],
    ['didi', { id: 'didi', label: 'Didi Food', shortLabel: 'Didi', color: '#ff7d20', sales: 0, orders: 0 }],
    ['rappi', { id: 'rappi', label: 'Rappi', shortLabel: 'Rappi', color: '#ff441f', sales: 0, orders: 0 }],
    ['other', { id: 'other', label: 'Plataforma general', shortLabel: 'General', color: '#0ea5e9', sales: 0, orders: 0 }],
  ]);
  const timelineMap = new Map();
  const branchMap = new Map();
  const detailOrders = [];

  let businessTotalSales = 0;
  let globalPlatformSales = 0;
  let globalPlatformOrders = 0;

  for (const order of orders) {
    const orderTotal = Math.max(0, Number(order.effective_total ?? order.total ?? 0));
    businessTotalSales += orderTotal;

    const method = String(order.payment_method || '').trim().toLowerCase();
    const breakdown = parseJson(order.payment_breakdown, {});
    let platformAmount = 0;
    let mixed = false;
    if (method === 'platform') {
      platformAmount = orderTotal;
    } else if (method === 'mixed' || method === 'multiple') {
      platformAmount = Math.max(0, Number(breakdown?.platform || 0));
      mixed = platformAmount > 0;
    }
    if (platformAmount <= 0) continue;

    const providerKey = normalizePlatformProvider(breakdown?.platformProvider || breakdown?.platform_provider) || 'other';
    if (providerFilter && providerFilter !== 'all' && providerKey !== providerFilter) {
      continue;
    }

    globalPlatformSales += platformAmount;
    globalPlatformOrders += 1;

    const bucket = providerTotals.get(providerKey) || providerTotals.get('other');
    bucket.sales += platformAmount;
    bucket.orders += 1;

    const saleDate = String(order.sale_date || '');
    if (saleDate) {
      if (!timelineMap.has(saleDate)) {
        timelineMap.set(saleDate, {
          date: saleDate,
          label: order.sale_date_label || saleDate,
          uber: 0,
          didi: 0,
          rappi: 0,
          other: 0,
          total: 0,
          orders: 0,
        });
      }
      const dayEntry = timelineMap.get(saleDate);
      dayEntry[providerKey] = money(dayEntry[providerKey] + platformAmount);
      dayEntry.total = money(dayEntry.total + platformAmount);
      dayEntry.orders += 1;
    }

    const bId = Number(order.branch_id || 0);
    const bName = order.branch_name || 'Sin sucursal';
    if (!branchMap.has(bId)) {
      branchMap.set(bId, {
        branchId: bId,
        branchName: bName,
        uber: 0,
        didi: 0,
        rappi: 0,
        other: 0,
        total: 0,
        orders: 0,
      });
    }
    const bEntry = branchMap.get(bId);
    bEntry[providerKey] = money(bEntry[providerKey] + platformAmount);
    bEntry.total = money(bEntry.total + platformAmount);
    bEntry.orders += 1;

    const items = parseJson(order.items, []);
    const itemsSummary = Array.isArray(items)
      ? items.map((it) => `${Number(it?.qty || 1)}× ${String(it?.name || 'Producto')}`).join(', ')
      : '';

    detailOrders.push({
      id: Number(order.id),
      createdAt: order.created_at_label || order.sale_date || '',
      saleDate,
      branchId: bId,
      branchName: bName,
      provider: providerKey,
      providerLabel: providerKey === 'other' ? 'Plataforma general' : platformProviderLabel(providerKey),
      status: order.status || 'entregado',
      mixed,
      platformAmount: money(platformAmount),
      orderTotal: money(orderTotal),
      itemsSummary,
      notes: String(order.notes || ''),
    });
  }

  const baseProviders = ['uber', 'didi', 'rappi'].map((id) => providerTotals.get(id));
  const otherProvider = providerTotals.get('other');
  if (otherProvider.orders > 0) baseProviders.push(otherProvider);

  const rankedProviders = baseProviders
    .map((p) => ({
      id: p.id,
      label: p.label,
      shortLabel: p.shortLabel,
      color: p.color,
      sales: money(p.sales),
      orders: p.orders,
      avgTicket: p.orders > 0 ? money(p.sales / p.orders) : 0,
      sharePercent: globalPlatformSales > 0 ? Number(((p.sales / globalPlatformSales) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => (b.sales - a.sales) || (b.orders - a.orders) || a.label.localeCompare(b.label, 'es'));

  const leaderCandidate = rankedProviders.find((p) => p.sales > 0 || p.orders > 0) || null;
  const providers = rankedProviders.map((p, idx) => ({
    ...p,
    rank: idx + 1,
    isLeader: Boolean(leaderCandidate && leaderCandidate.id === p.id),
  }));

  const timeline = [...timelineMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const branchBreakdown = [...branchMap.values()]
    .map((b) => ({
      ...b,
      sharePercent: globalPlatformSales > 0 ? Number(((b.total / globalPlatformSales) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.total - a.total);

  detailOrders.sort((a, b) => b.id - a.id);

  const totalSales = money(globalPlatformSales);
  const businessSales = money(businessTotalSales);
  return {
    summary: {
      totalSales,
      totalOrders: globalPlatformOrders,
      avgTicket: globalPlatformOrders > 0 ? money(globalPlatformSales / globalPlatformOrders) : 0,
      businessTotalSales: businessSales,
      platformSharePercent: businessTotalSales > 0 ? Number(((globalPlatformSales / businessTotalSales) * 100).toFixed(1)) : 0,
      leader: leaderCandidate
        ? {
            id: leaderCandidate.id,
            label: leaderCandidate.label,
            sales: leaderCandidate.sales,
            orders: leaderCandidate.orders,
            sharePercent: leaderCandidate.sharePercent,
            color: leaderCandidate.color,
          }
        : null,
    },
    providers,
    timeline,
    branchBreakdown,
    orders: detailOrders.slice(0, 250),
  };
}

router.get('/platforms', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const tz = req.timezone || TZ;
    const period = resolveProductSalesPeriod(req.query, tz);
    const params = [period.startDate, period.endDate];
    const branchFilter = branchSql(scopedBranch(req), params);
    const rawProv = String(req.query.provider || 'all').trim().toLowerCase();
    const providerFilter = ['uber', 'didi', 'rappi', 'other'].includes(rawProv) ? rawProv : 'all';

    const ordersSql = `
      SELECT o.id, o.items, o.status, o.notes, o.payment_method, o.payment_breakdown,
             (o.total - COALESCE(o.sar_credit_adjustment_total, 0))::float AS effective_total,
             COALESCE(o.service_branch_id, o.pickup_branch_id, 0) AS branch_id,
             COALESCE(b.name, NULLIF(o.service_branch_name, ''), NULLIF(o.pickup_branch_name, ''), 'Sin sucursal') AS branch_name,
             to_char((COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}')::date, 'YYYY-MM-DD') AS sale_date,
             to_char((COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}'), 'DD/MM') AS sale_date_label,
             to_char((COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}'), 'DD/MM/YYYY HH24:MI') AS created_at_label
      FROM {s}.orders o
      LEFT JOIN {s}.branches b ON b.id = COALESCE(o.service_branch_id, o.pickup_branch_id)
      WHERE o.status != 'cancelado'
        AND o.channel <> 'table_account'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        AND (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${tz}')::date BETWEEN $1::date AND $2::date
        ${branchFilter.orderClause}
      ORDER BY COALESCE(o.credit_paid_at, o.created_at) ASC, o.id ASC`;

    const [orders, branches, platformEnabled, uberFlag, didiFlag, rappiFlag] = await Promise.all([
      req.tdb.all(ordersSql, params),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC'),
      getSetting(req.tdb, 'chatbot_payment_pickup_platform', '0'),
      getSetting(req.tdb, 'platform_provider_uber', '1'),
      getSetting(req.tdb, 'platform_provider_didi', '1'),
      getSetting(req.tdb, 'platform_provider_rappi', '1'),
    ]);

    const analytics = buildPlatformsAnalytics(orders, providerFilter);
    // El detalle pedido por pedido se pide aparte (día/sucursal propios): sólo la lista, sin el resto del reporte.
    if (String(req.query.detail || '') === '1') {
      return res.json({ orders: analytics.orders, totalOrders: analytics.summary.totalOrders });
    }
    const selectedBranchName = branchFilter.key === 'all'
      ? 'Todas las sucursales (General)'
      : branchFilter.key === 'general'
        ? 'Sin sucursal'
        : (branches.find((b) => String(b.id) === branchFilter.key)?.name || 'Sucursal');

    res.json({
      period,
      scope: {
        branch: branchFilter.key,
        branchName: selectedBranchName,
        provider: providerFilter,
        providerLabel: providerFilter === 'all'
          ? 'Todas las plataformas'
          : providerFilter === 'other'
            ? 'Plataforma general'
            : platformProviderLabel(providerFilter),
      },
      config: {
        platformEnabled: platformEnabled === '1',
        providers: PLATFORM_PROVIDERS.map((p) => ({
          id: p.id,
          label: p.label,
          color: p.color,
          enabled: platformEnabled === '1' && ({ uber: uberFlag, didi: didiFlag, rappi: rappiFlag }[p.id] !== '0'),
        })),
      },
      branches: ownBranchOnly(req, branches, (row) => row.id).map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
      ...analytics,
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.buildPlatformsAnalytics = buildPlatformsAnalytics;

module.exports = router;
