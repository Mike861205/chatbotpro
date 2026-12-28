'use strict';

/* Comisiones de plataformas y terminales.

   Nacen de una conciliación (lo vendido contra lo que de verdad depositaron), hecha en Bancos o aquí,
   y se guardan en `external_expenses` con kind='commission' y su periodo (period_from/period_to), tipo
   (platform | terminal) y, si aplica, plataforma (recon_flow = 'platform:uber'…).

   En «Ventas por sucursal» restan como su propio renglón. En «Ventas por producto» (si el dueño enciende
   el interruptor) se reparten SÓLO entre lo cobrado por ese medio, en la sucursal y el periodo
   conciliados: tasa = comisión ÷ lo cobrado por ese medio; cada venta paga su parte según su importe
   (que es como cobran: un porcentaje, no una cuota por pieza). Una venta que todavía no se concilia usa
   la tasa de la conciliación más cercana y se marca como estimada. */

const { money } = require('./costing');
const { normalizePlatformProvider, platformProviderLabel } = require('./paymentMethods');

const KINDS = { platform: 'plataformas', terminal: 'terminales' };
const CATEGORY = { platform: 'Comisiones plataformas', terminal: 'Comisiones terminales' };
const FLOW_PATTERN = /^platform:(uber|didi|rappi|other)$/;
const GROUP_PATTERN = /^rec:[A-Za-z0-9_-]{1,64}$/;
const ESTIMATE_WINDOW_DAYS = 120;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDate(value) {
  if (!ISO_DATE.test(String(value || ''))) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
}

function shiftDays(iso, days) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** Datos de conciliación que manda Bancos con cada comisión; `null` si no vienen o no son válidos. */
function normalizeReconInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const group = String(raw.group || '');
  const kind = String(raw.kind || '');
  const flow = String(raw.flow || '');
  const from = String(raw.from || '');
  const to = String(raw.to || '');
  if (!GROUP_PATTERN.test(group) || !Object.hasOwn(KINDS, kind) || !isIsoDate(from) || !isIsoDate(to) || from > to) return null;
  if (flow && (kind !== 'platform' || !FLOW_PATTERN.test(flow))) return null;
  return { group, kind, flow, from, to };
}

/* ── Cuánto de cada pedido se cobró por plataforma y por terminal ── */

function parseBreakdown(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const positive = (value) => Math.max(0, Number(value) || 0);

function paymentAmounts(order) {
  const method = String(order?.payment_method || '').trim().toLowerCase();
  const breakdown = parseBreakdown(order?.payment_breakdown);
  const total = positive(order?.total);
  let platform = 0;
  let terminal = 0;
  if (method === 'platform') platform = total;
  else if (method === 'card') terminal = total;
  else {
    platform = positive(breakdown.platform);
    terminal = positive(breakdown.card);
  }
  const provider = platform > 0
    ? (normalizePlatformProvider(breakdown.platformProvider || breakdown.platform_provider) || 'other')
    : '';
  return { platform, terminal, provider };
}

const flowMatches = (kind, flow, provider) => kind !== 'platform' || !flow || flow === `platform:${provider}`;

/* ── Reparto ── */

/**
 * `pools`: comisiones conciliadas `{ kind, flow, branchId (null = todas), from, to, amount }`.
 * `baseOrders`: lo cobrado `{ date, branchId, platform, terminal, provider }` que cubre esos periodos.
 */
function buildCommissionAllocator(pools = [], baseOrders = []) {
  const rated = pools.map((pool) => {
    let base = 0;
    for (const order of baseOrders) {
      if (pool.branchId !== null && order.branchId !== pool.branchId) continue;
      if (order.date < pool.from || order.date > pool.to) continue;
      if (!flowMatches(pool.kind, pool.flow, order.provider)) continue;
      base += order[pool.kind] || 0;
    }
    // Nunca más que lo cobrado: lo que sobre (o si no hay ventas) queda sin repartir.
    const rate = base > 0 ? Math.min(1, pool.amount / base) : 0;
    return { ...pool, base, rate, unallocated: money(pool.amount - rate * base) };
  });

  function rateFor(kind, order) {
    const candidates = rated.filter((pool) => pool.kind === kind && pool.rate > 0
      && (pool.branchId === null || pool.branchId === order.branchId)
      && flowMatches(kind, pool.flow, order.provider));
    if (!candidates.length) return null;
    const covering = candidates.filter((pool) => order.date >= pool.from && order.date <= pool.to);
    if (covering.length) return { rate: Math.min(1, covering.reduce((sum, pool) => sum + pool.rate, 0)), estimated: false };
    let best = null;
    for (const pool of candidates) {
      const before = pool.to < order.date;
      const distance = before ? daysBetween(pool.to, order.date) : daysBetween(order.date, pool.from);
      if (distance > ESTIMATE_WINDOW_DAYS) continue;
      // A igual distancia gana la conciliación anterior.
      if (!best || distance < best.distance || (distance === best.distance && before && !best.before)) best = { pool, distance, before };
    }
    if (!best) return null;
    const same = candidates.filter((pool) => pool.from === best.pool.from && pool.to === best.pool.to);
    return { rate: Math.min(1, same.reduce((sum, pool) => sum + pool.rate, 0)), estimated: true };
  }

  /** Comisión de un pedido `{ date, branchId, platform, terminal, provider }`. */
  function allocate(order) {
    const out = { platform: 0, terminal: 0, estimated: 0, total: 0 };
    for (const kind of Object.keys(KINDS)) {
      if (!(order[kind] > 0)) continue;
      const found = rateFor(kind, order);
      if (!found) continue;
      out[kind] = order[kind] * found.rate;
      if (found.estimated) out.estimated += out[kind];
    }
    out.total = out.platform + out.terminal;
    return out;
  }

  return { pools: rated, allocate };
}

/** Qué parte de la comisión de un pedido toca a cada renglón: por importe (por piezas si todo va en cero). */
function itemShares(items) {
  const qty = items.map((item) => positive(item?.qty ?? item?.quantity));
  let weights = items.map((item, i) => positive(item?.price) * qty[i]);
  let total = weights.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) {
    weights = qty;
    total = qty.reduce((sum, value) => sum + value, 0);
  }
  return weights.map((value) => (total > 0 ? value / total : 0));
}

/* ── Qué gasto externo cuenta ──
   '' cuenta · 'row' quitado por el dueño · 'account' su cuenta de Bancos está apagada (las comisiones
   conciliadas no dependen de la cuenta: nunca vienen en los cortes) · 'bancos' conciliación hecha aquí
   de un periodo que Bancos ya concilió (manda la de Bancos, que sale del depósito real). */
function exclusionReasonSql(accountsRef = '', alias = 'e') {
  const e = alias;
  const account = accountsRef
    ? `WHEN ${e}.source = 'bancos' AND ${e}.kind <> 'commission' AND ${e}.account_name = ANY(${accountsRef}) THEN 'account'`
    : '';
  return `CASE
    WHEN ${e}.source = 'bancos' AND EXISTS (SELECT 1 FROM {s}.external_expense_exclusions x WHERE x.source = ${e}.source AND x.source_ref = ${e}.source_ref) THEN 'row'
    ${account}
    WHEN ${e}.source = 'manual' AND ${e}.origin = 'reconciliation' AND EXISTS (
      SELECT 1 FROM {s}.external_expenses b
       WHERE b.source = 'bancos' AND b.kind = 'commission' AND b.recon_kind = ${e}.recon_kind
         AND (COALESCE(b.branch_id, 0) = 0 OR b.branch_id = ${e}.branch_id)
         AND b.period_from <= ${e}.period_to AND ${e}.period_from <= b.period_to
         AND (COALESCE(b.recon_flow, '') = '' OR COALESCE(${e}.recon_flow, '') = '' OR b.recon_flow = ${e}.recon_flow)
         AND NOT EXISTS (SELECT 1 FROM {s}.external_expense_exclusions x2 WHERE x2.source = b.source AND x2.source_ref = b.source_ref)
    ) THEN 'bancos'
    ELSE '' END`;
}

/* ── Lecturas ── */

/** Lo cobrado por terminal o plataforma entre dos fechas (mismas ventas que cuentan en Ventas). */
async function loadChargedOrders(t, timezone, from, to) {
  const rows = await t.all(
    `SELECT o.payment_method, o.payment_breakdown, o.total::float AS total,
            COALESCE(o.service_branch_id, o.pickup_branch_id, 0) AS branch_id,
            to_char((COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${timezone}')::date, 'YYYY-MM-DD') AS sale_date
       FROM {s}.orders o
      WHERE o.status != 'cancelado'
        AND COALESCE(o.payment_status, 'paid') = 'paid'
        AND (COALESCE(o.credit_paid_at, o.created_at) AT TIME ZONE '${timezone}')::date BETWEEN $1::date AND $2::date
        AND (o.payment_method IN ('card', 'platform', 'mixed', 'multiple')
             OR o.payment_breakdown LIKE '%"card"%' OR o.payment_breakdown LIKE '%"platform"%')`,
    [from, to]
  );
  return rows.map((row) => ({ date: row.sale_date, branchId: Number(row.branch_id) || 0, ...paymentAmounts(row) }))
    .filter((row) => row.platform > 0 || row.terminal > 0);
}

/**
 * Reparto listo para un reporte del periodo `from`–`to`. Trae también las conciliaciones cercanas,
 * para estimar los días que aún no se concilian.
 */
async function loadCommissionAllocator(t, timezone, from, to) {
  const [rows, loose] = await Promise.all([
    t.all(
      `SELECT e.recon_group, e.recon_kind, COALESCE(e.recon_flow, '') AS recon_flow, COALESCE(e.branch_id, 0) AS branch_id,
              to_char(e.period_from, 'YYYY-MM-DD') AS period_from, to_char(e.period_to, 'YYYY-MM-DD') AS period_to,
              SUM(e.amount)::float AS amount
         FROM {s}.external_expenses e
        WHERE e.kind = 'commission' AND e.period_from IS NOT NULL AND e.period_to >= $1::date AND e.period_from <= $2::date
          AND ${exclusionReasonSql()} = ''
        GROUP BY e.recon_group, e.recon_kind, e.recon_flow, e.branch_id, e.period_from, e.period_to`,
      [shiftDays(from, -ESTIMATE_WINDOW_DAYS), shiftDays(to, ESTIMATE_WINDOW_DAYS)]
    ),
    // Comisiones que llegaron sin periodo (Bancos sin actualizar): no se sabe a qué ventas tocan.
    t.get(
      `SELECT COALESCE(SUM(e.amount), 0)::float AS amount FROM {s}.external_expenses e
        WHERE e.kind = 'commission' AND e.period_from IS NULL AND e.expense_date BETWEEN $1::date AND $2::date
          AND ${exclusionReasonSql()} = ''`,
      [from, to]
    ),
  ]);
  const pools = rows.map((row) => ({
    kind: row.recon_kind,
    flow: row.recon_flow,
    branchId: Number(row.branch_id) || null,
    from: row.period_from,
    to: row.period_to,
    amount: Number(row.amount) || 0,
  })).filter((pool) => Object.hasOwn(KINDS, pool.kind));
  let base = [];
  if (pools.length) {
    const first = pools.reduce((min, pool) => (pool.from < min ? pool.from : min), pools[0].from);
    const last = pools.reduce((max, pool) => (pool.to > max ? pool.to : max), pools[0].to);
    base = await loadChargedOrders(t, timezone, first, last);
  }
  const allocator = buildCommissionAllocator(pools, base);
  // Sólo lo del periodo del reporte: comisión conciliada que no tiene ventas sobre las cuales repartirse.
  const orphan = allocator.pools.filter((pool) => pool.from <= to && pool.to >= from)
    .reduce((sum, pool) => sum + pool.unallocated, 0);
  return { ...allocator, unallocated: money(orphan + Number(loose?.amount || 0)) };
}

/* ── Conciliar aquí ── */

function flowLabel(kind, flow) {
  return flow ? platformProviderLabel(flow.slice('platform:'.length)) || 'Plataforma general' : KINDS[kind];
}

/** Valida lo que pide la pantalla (tipo, plataforma y periodo). */
function parsePeriodSelection(input = {}, today) {
  const kind = String(input.kind || '');
  if (!Object.hasOwn(KINDS, kind)) return { error: 'Elige plataformas o terminales' };
  const flow = String(input.flow || '');
  if (flow && (kind !== 'platform' || !FLOW_PATTERN.test(flow))) return { error: 'La plataforma no es válida' };
  const from = String(input.from || '');
  const to = String(input.to || '');
  if (!isIsoDate(from) || !isIsoDate(to)) return { error: 'Indica el periodo (desde y hasta)' };
  if (from > to) return { error: 'La fecha inicial no puede ser posterior a la final' };
  if (today && to > today) return { error: 'El periodo no puede terminar después de hoy' };
  if (daysBetween(from, to) > 366) return { error: 'Concilia como máximo un año a la vez' };
  return { kind, flow, from, to };
}

/** Lo cobrado por sucursal (id 0 = sin sucursal), en centavos, para lo elegido. */
function grossByBranch(orders, { kind, flow }) {
  const out = new Map();
  for (const order of orders) {
    if (!(order[kind] > 0) || !flowMatches(kind, flow, order.provider)) continue;
    out.set(order.branchId, (out.get(order.branchId) || 0) + Math.round(order[kind] * 100));
  }
  return out;
}

/** Reparte `total` (centavos) en proporción a los pesos, sin perder ni un centavo. */
function splitProportional(total, weights) {
  const list = weights.filter((item) => item.weight > 0);
  const sum = list.reduce((acc, item) => acc + item.weight, 0);
  if (!list.length || !(sum > 0)) return new Map();
  const parts = list.map((item) => {
    const exact = (total * item.weight) / sum;
    return { key: item.key, cents: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let left = total - parts.reduce((acc, part) => acc + part.cents, 0);
  for (const part of [...parts].sort((a, b) => b.remainder - a.remainder)) {
    if (left <= 0) break;
    part.cents += 1;
    left -= 1;
  }
  return new Map(parts.map((part) => [part.key, part.cents]));
}

/** Comisión en centavos según el depósito real o el porcentaje que descuentan. */
function commissionFrom(input, grossCents) {
  if (!(grossCents > 0)) return { error: 'No hay ventas cobradas por ese medio en el periodo y sucursales elegidos' };
  if (input.mode === 'percent') {
    const percent = Number(input.percent);
    if (!(percent > 0) || percent > 100) return { error: 'El porcentaje debe estar entre 0 y 100' };
    const cents = Math.round((grossCents * percent) / 100);
    return cents > 0 ? { cents } : { error: 'Con ese porcentaje no hay comisión que registrar' };
  }
  if (input.mode !== 'deposit') return { error: 'Indica el depósito real o el porcentaje' };
  const deposit = Number(input.deposit);
  if (input.deposit === '' || input.deposit === null || !Number.isFinite(deposit) || deposit < 0) return { error: 'Escribe cuánto te depositaron' };
  const cents = grossCents - Math.round(deposit * 100);
  if (cents < 0) return { error: 'El depósito es mayor que lo vendido: revisa el periodo, probablemente faltan días' };
  if (cents === 0) return { error: 'Te depositaron todo lo vendido: no hay comisión que registrar' };
  return { cents };
}

/** Comisiones ya registradas que se cruzan con lo elegido (para no descontar dos veces). */
async function findOverlaps(t, { kind, flow, from, to }, branchIds) {
  return t.all(
    `SELECT DISTINCT e.source, COALESCE(e.branch_id, 0) AS branch_id,
            to_char(e.period_from, 'YYYY-MM-DD') AS period_from, to_char(e.period_to, 'YYYY-MM-DD') AS period_to
       FROM {s}.external_expenses e
      WHERE e.kind = 'commission' AND e.recon_kind = $1
        AND e.period_from <= $3::date AND $2::date <= e.period_to
        AND ($4 = '' OR COALESCE(e.recon_flow, '') = '' OR e.recon_flow = $4)
        AND (COALESCE(e.branch_id, 0) = 0 OR e.branch_id = ANY($5::int[]))
        AND ${exclusionReasonSql()} <> 'row'
      ORDER BY 3, 2`,
    [kind, from, to, flow, branchIds]
  );
}

module.exports = {
  KINDS,
  CATEGORY,
  ESTIMATE_WINDOW_DAYS,
  normalizeReconInfo,
  paymentAmounts,
  buildCommissionAllocator,
  itemShares,
  exclusionReasonSql,
  loadChargedOrders,
  loadCommissionAllocator,
  flowLabel,
  parsePeriodSelection,
  grossByBranch,
  splitProportional,
  commissionFrom,
  findOverlaps,
};
