'use strict';

/**
 * Kárdex de efectivo de los cortes de caja.
 *
 * Cada apertura se compara con lo que se contó al CERRAR el turno anterior de
 * la misma sucursal: si hoy abren con menos (o más) efectivo del que quedó
 * ayer, el corte lo avisa. Solo mide y muestra; no bloquea ni oculta nada.
 *
 * Reglas:
 *  - "Anterior" = el turno inmediato previo (por fecha de apertura) de la
 *    misma sucursal; "General" (sin sucursal) es su propia cadena.
 *  - Solo cuenta si ese turno ya está cerrado y tiene efectivo contado.
 *  - Brecha = fondo inicial − efectivo contado al cierre anterior.
 *      brecha < 0  → abrió de menos (faltó efectivo respecto al cierre)
 *      brecha > 0  → abrió de más
 *      |brecha| < 1 centavo → coincide
 */

const GAP_TOLERANCE = 0.01;

const CUT_FOCUS = ['all', 'open', 'mismatch', 'short', 'over', 'difference'];
const CUT_PERIODS = ['all', 'today', '7d', '30d', 'month', 'custom'];

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function normalizeFocus(value) {
  return CUT_FOCUS.includes(value) ? value : 'all';
}

function normalizePeriod(value) {
  return CUT_PERIODS.includes(value) ? value : 'all';
}

/** 'none' (sin cierre previo comparable) | 'match' | 'short' | 'over' */
function classifyOpening(gap) {
  if (gap === null || gap === undefined || gap === '' || !Number.isFinite(Number(gap))) return 'none';
  const rounded = round2(gap);
  if (Math.abs(rounded) < GAP_TOLERANCE) return 'match';
  return rounded < 0 ? 'short' : 'over';
}

/**
 * Resultado de comparar la apertura de un corte con el cierre anterior.
 * `row` trae los campos del SELECT de /cuts: opening_amount, prev_id,
 * prev_closing_amount, prev_closed_at, prev_closed_by.
 */
function openingCheck(row) {
  const comparable = row.prev_id != null && row.prev_closing_amount != null;
  const gap = comparable ? round2(Number(row.opening_amount || 0) - Number(row.prev_closing_amount)) : null;
  return {
    status: classifyOpening(gap),
    gap,
    prevId: comparable ? Number(row.prev_id) : null,
    prevClosing: comparable ? round2(row.prev_closing_amount) : null,
    prevClosedAt: comparable ? row.prev_closed_at || null : null,
    prevClosedBy: comparable ? row.prev_closed_by || null : null,
  };
}

/**
 * Condición SQL (sobre la CTE cut_base) de cada pestaña. Las brechas NULL
 * (primer turno) nunca cumplen una condición de apertura.
 */
const FOCUS_SQL = {
  all: null,
  open: "status = 'open'",
  mismatch: `ABS(opening_gap) >= ${GAP_TOLERANCE}`,
  short: `opening_gap <= -${GAP_TOLERANCE}`,
  over: `opening_gap >= ${GAP_TOLERANCE}`,
  difference: `status = 'closed' AND ABS(COALESCE(difference_amount, 0)) >= ${GAP_TOLERANCE}`,
};

/**
 * CTE con la cadena de turnos: para cada corte, el cierre anterior de su
 * sucursal (LAG en una sola pasada, sin comparar cada fila contra todas) y la
 * brecha exacta en NUMERIC.
 */
const CUTS_CHAIN_CTE = `WITH chain AS (
  SELECT s.*,
         LAG(s.id) OVER w AS prev_id,
         LAG(s.status) OVER w AS prev_status,
         LAG(s.closing_amount) OVER w AS prev_closing_amount,
         LAG(s.closed_at) OVER w AS prev_closed_at,
         LAG(s.closed_by) OVER w AS prev_closed_by
  FROM {s}.pos_sessions s
  WINDOW w AS (PARTITION BY COALESCE(s.branch_id, 0) ORDER BY s.opened_at, s.id)
), cut_base AS (
  SELECT c.id, c.status, c.opening_amount, c.closing_amount, c.expected_amount, c.difference_amount,
         c.branch_id, c.branch_name, c.notes, c.opened_by, c.closed_by, c.opened_at, c.closed_at,
         CASE WHEN k.comparable THEN c.prev_id END AS prev_id,
         CASE WHEN k.comparable THEN c.prev_closing_amount END AS prev_closing_amount,
         CASE WHEN k.comparable THEN c.prev_closed_at END AS prev_closed_at,
         CASE WHEN k.comparable THEN c.prev_closed_by END AS prev_closed_by,
         CASE WHEN k.comparable THEN ROUND(COALESCE(c.opening_amount, 0) - c.prev_closing_amount, 2) END AS opening_gap
  FROM chain c
  CROSS JOIN LATERAL (
    SELECT (c.prev_status = 'closed' AND c.prev_closing_amount IS NOT NULL) AS comparable
  ) k
)`;

/** Conteos y montos de todo el conjunto filtrado (no solo la página visible). */
const CUTS_SUMMARY_SELECT = `SELECT COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE status = 'open')::int AS open_count,
       COUNT(*) FILTER (WHERE opening_gap IS NOT NULL)::int AS compared_count,
       COUNT(*) FILTER (WHERE ${FOCUS_SQL.mismatch})::int AS mismatch_count,
       COUNT(*) FILTER (WHERE ${FOCUS_SQL.short})::int AS short_count,
       COUNT(*) FILTER (WHERE ${FOCUS_SQL.over})::int AS over_count,
       COALESCE(SUM(opening_gap) FILTER (WHERE ${FOCUS_SQL.short}), 0)::float AS short_amount,
       COALESCE(SUM(opening_gap) FILTER (WHERE ${FOCUS_SQL.over}), 0)::float AS over_amount,
       COUNT(*) FILTER (WHERE ${FOCUS_SQL.difference})::int AS difference_count,
       COALESCE(SUM(difference_amount) FILTER (WHERE status = 'closed' AND difference_amount <= -${GAP_TOLERANCE}), 0)::float AS difference_short_amount,
       COALESCE(SUM(difference_amount) FILTER (WHERE status = 'closed' AND difference_amount >= ${GAP_TOLERANCE}), 0)::float AS difference_over_amount`;

const cleanSummary = (row) => {
  const num = (key) => Number(row?.[key] || 0);
  return {
    total: num('total'),
    open: num('open_count'),
    compared: num('compared_count'),
    mismatch: num('mismatch_count'),
    short: num('short_count'),
    over: num('over_count'),
    shortAmount: round2(num('short_amount')),
    overAmount: round2(num('over_amount')),
    difference: num('difference_count'),
    differenceShortAmount: round2(num('difference_short_amount')),
    differenceOverAmount: round2(num('difference_over_amount')),
  };
};

module.exports = {
  GAP_TOLERANCE,
  CUT_FOCUS,
  CUT_PERIODS,
  FOCUS_SQL,
  CUTS_CHAIN_CTE,
  CUTS_SUMMARY_SELECT,
  normalizeFocus,
  normalizePeriod,
  classifyOpening,
  openingCheck,
  cleanSummary,
};
