'use strict';

/*
 * Semáforo de cajas: compara a cada caja contra su propio historial y contra las
 * demás sucursales para detectar, sin tocar el dinero físico, los patrones típicos
 * del robo hormiga en efectivo (cancelar tras cobrar, mover cobros a transferencia,
 * faltantes pequeños y constantes, retiros anormales...).
 *
 * Todo aquí es lógica pura (sin base de datos) para poder probarla a fondo:
 * las rutas sólo traen filas por caja y día y llaman a buildSemaphore / buildMirror.
 * Una "caja" es quien abre el turno (pos_sessions.opened_by) en una sucursal.
 */

const DAY_MS = 86400000;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PERIOD_DAYS = 92;

const COMPARE_MODES = ['self', 'branches', 'both'];
const SELF_BASELINES = ['previous', 'rolling', 'weekday'];
const SENSITIVITIES = { low: 1.5, normal: 1, high: 0.7 };
const PERIOD_KEYS = ['today', 'yesterday', '7d', '30d', 'month', 'custom'];

const GROUP_LABELS = Object.freeze({
  payments: 'Formas de pago',
  corrections: 'Correcciones',
  cash: 'Corte de caja',
  movements: 'Retiros y gastos',
  rhythm: 'Ritmo de ventas',
});

const DEFAULT_NUDGES = Object.freeze({
  enabled: true,
  greeting: true,
  saleConfirm: true,
  mirror: true,
  transparency: true,
  customerScreen: true,
});

const DEFAULT_CONFIG = Object.freeze({
  compareMode: 'both',
  selfBaseline: 'rolling',
  baselineDays: 28,
  sensitivity: 'normal',
  minTickets: 20,
  shortageTolerance: 10,
  nudges: DEFAULT_NUDGES,
});

function asBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 1 || value === '1' || value === 'true';
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function normalizeConfig(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = {}; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  const nudges = value.nudges && typeof value.nudges === 'object' && !Array.isArray(value.nudges) ? value.nudges : {};
  const tolerance = Number(value.shortageTolerance);
  return {
    compareMode: COMPARE_MODES.includes(value.compareMode) ? value.compareMode : DEFAULT_CONFIG.compareMode,
    selfBaseline: SELF_BASELINES.includes(value.selfBaseline) ? value.selfBaseline : DEFAULT_CONFIG.selfBaseline,
    baselineDays: clampInt(value.baselineDays, 7, 90, DEFAULT_CONFIG.baselineDays),
    sensitivity: Object.hasOwn(SENSITIVITIES, value.sensitivity) ? value.sensitivity : DEFAULT_CONFIG.sensitivity,
    minTickets: clampInt(value.minTickets, 5, 200, DEFAULT_CONFIG.minTickets),
    shortageTolerance: Number.isFinite(tolerance) && tolerance >= 0
      ? Math.min(10000, Math.round(tolerance * 100) / 100)
      : DEFAULT_CONFIG.shortageTolerance,
    nudges: Object.fromEntries(Object.entries(DEFAULT_NUDGES).map(([key, def]) => [key, asBool(nudges[key], def)])),
  };
}

// ───────────────────────── Fechas (YYYY-MM-DD, aritmética en UTC) ─────────────────────────

function parseIso(iso) {
  if (typeof iso !== 'string' || !ISO_RE.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return t;
}
const toIso = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (iso, n) => toIso(parseIso(iso) + n * DAY_MS);
const diffDays = (a, b) => Math.round((parseIso(b) - parseIso(a)) / DAY_MS);
const weekdayOf = (iso) => new Date(parseIso(iso)).getUTCDay();

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function resolvePeriod(input = {}, today) {
  if (parseIso(today) === null) throw new Error('today inválido');
  const key = PERIOD_KEYS.includes(input.period) ? input.period : 'today';
  let start = today;
  let end = today;
  if (key === 'yesterday') { start = end = addDays(today, -1); }
  else if (key === '7d') { start = addDays(today, -6); }
  else if (key === '30d') { start = addDays(today, -29); }
  else if (key === 'month') { start = `${today.slice(0, 8)}01`; }
  else if (key === 'custom') {
    start = String(input.start || '');
    end = String(input.end || '');
    if (parseIso(start) === null || parseIso(end) === null) throw httpError('Selecciona fecha inicial y fecha final');
    if (start > end) throw httpError('La fecha inicial no puede ser mayor que la fecha final');
    if (end > today) end = today;
    if (start > end) throw httpError('El periodo no puede estar en el futuro');
    if (diffDays(start, end) + 1 > MAX_PERIOD_DAYS) throw httpError(`El periodo máximo es de ${MAX_PERIOD_DAYS} días`);
  }
  return { key, start, end, days: diffDays(start, end) + 1 };
}

// Contra qué días de la misma caja se compara el periodo. "weekday" sólo tiene
// sentido para un solo día (mismo día de la semana en las últimas semanas).
function baselineRange(config, period) {
  let mode = config.selfBaseline;
  let fallback = false;
  if (mode === 'weekday' && period.days !== 1) { mode = 'rolling'; fallback = true; }
  if (mode === 'previous') {
    const end = addDays(period.start, -1);
    const start = addDays(end, -(period.days - 1));
    return { mode, fallback, start, end, matches: (day) => day >= start && day <= end };
  }
  if (mode === 'weekday') {
    const weeks = Math.max(2, Math.round(config.baselineDays / 7));
    const dow = weekdayOf(period.start);
    const end = addDays(period.start, -1);
    const start = addDays(period.start, -7 * weeks);
    return { mode, fallback, start, end, weeks, matches: (day) => day >= start && day <= end && weekdayOf(day) === dow };
  }
  const end = addDays(period.start, -1);
  const start = addDays(period.start, -config.baselineDays);
  return { mode: 'rolling', fallback, start, end, matches: (day) => day >= start && day <= end };
}

// ───────────────────────── Agregados ─────────────────────────

const SUM_FIELDS = [
  'tickets', 'cancelled', 'cancelledAmount', 'sales', 'cash', 'card', 'transfer', 'platform', 'other',
  'sessions', 'closed', 'hours', 'diffSum', 'shortSessions', 'exactSessions', 'outflow', 'paymentEdits', 'reprints',
];

function emptyAgg() {
  return Object.fromEntries(SUM_FIELDS.map((field) => [field, 0]));
}

function addInto(target, row) {
  for (const field of SUM_FIELDS) target[field] += Number(row?.[field]) || 0;
  return target;
}

function aggregateDays(dayMap, predicate = () => true) {
  const agg = emptyAgg();
  if (!dayMap) return agg;
  for (const [day, row] of dayMap) if (predicate(day)) addInto(agg, row);
  return agg;
}

function poolAggregates(list) {
  const agg = emptyAgg();
  for (const item of list) addInto(agg, item);
  return agg;
}

const collectedOf = (a) => a.cash + a.card + a.transfer + a.platform + a.other;
const hasActivity = (a) => a.tickets > 0 || a.cancelled > 0 || a.sessions > 0;

// ───────────────────────── Métricas ─────────────────────────
// kind:
//   high      sube = mal; compara contra una referencia (historial u otras sucursales)
//   low-pts   baja = mal, en puntos porcentuales
//   low-ratio baja = mal, en proporción de la referencia
//   abs-high  umbral absoluto (no depende de la referencia)
//   exact     "cierres demasiado perfectos" frente a la referencia
//   info      sólo se muestra
// Los umbrales (abs/rel/ratio) se afinan con la sensibilidad que elige el negocio.

const METRICS = Object.freeze([
  {
    id: 'cash_share', label: 'Ventas en efectivo', group: 'payments', unit: 'pct', kind: 'low-pts', abs: [10, 20],
    why: 'Si el efectivo baja y otra forma de pago sube sin razón, puede haber cobros en efectivo registrados como transferencia o tarjeta.',
    value: (a, c) => (collectedOf(a) > 0 && a.tickets >= c.minTickets ? (a.cash / collectedOf(a)) * 100 : null),
  },
  {
    id: 'transfer_share', label: 'Ventas por transferencia', group: 'payments', unit: 'pct', kind: 'high', abs: [10, 20], rel: [1.3, 1.8], floor: 5,
    why: 'Una transferencia sin respaldo en el banco es la forma más fácil de esconder un cobro en efectivo. Concilia las transferencias con tu estado de cuenta.',
    value: (a, c) => (collectedOf(a) > 0 && a.tickets >= c.minTickets ? (a.transfer / collectedOf(a)) * 100 : null),
  },
  {
    id: 'card_share', label: 'Ventas con tarjeta', group: 'payments', unit: 'pct', kind: 'info',
    why: 'La tarjeta se concilia sola con la terminal; sirve de referencia para ver cómo se reparte el cobro.',
    value: (a, c) => (collectedOf(a) > 0 && a.tickets >= c.minTickets ? (a.card / collectedOf(a)) * 100 : null),
  },
  {
    id: 'other_share', label: 'Plataformas y otros', group: 'payments', unit: 'pct', kind: 'info',
    why: 'Uber, Didi, Rappi, crédito y medios personalizados.',
    value: (a, c) => (collectedOf(a) > 0 && a.tickets >= c.minTickets ? ((a.platform + a.other) / collectedOf(a)) * 100 : null),
  },
  {
    id: 'cancel_rate', label: 'Cancelaciones', group: 'corrections', unit: 'pct', kind: 'high', abs: [2, 5], rel: [1.5, 2.5], floor: 1,
    why: 'Cobrar y luego cancelar la venta es la forma más común de quedarse con el efectivo.',
    value: (a, c) => (a.tickets + a.cancelled >= c.minTickets ? (a.cancelled / (a.tickets + a.cancelled)) * 100 : null),
  },
  {
    id: 'payment_edit_rate', label: 'Cambios de forma de pago', group: 'corrections', unit: 'per100', kind: 'high', abs: [2, 5], rel: [1.5, 2.5], floor: 1,
    why: 'Cambiar el método de pago después de cobrar mueve dinero entre el cajón y el banco.',
    value: (a, c) => (a.tickets >= c.minTickets ? (a.paymentEdits / a.tickets) * 100 : null),
  },
  {
    id: 'reprint_rate', label: 'Reimpresiones de ticket', group: 'corrections', unit: 'per100', kind: 'high', abs: [10, 25], rel: [1.5, 2.5], floor: 3, watchOnly: true,
    why: 'Reimprimir tickets seguido puede indicar ventas duplicadas o comprobantes que se reutilizan.',
    value: (a, c) => (a.tickets >= c.minTickets ? (a.reprints / a.tickets) * 100 : null),
  },
  {
    id: 'net_shortage', label: 'Faltante acumulado', group: 'cash', unit: 'pct', kind: 'abs-high', abs: [0.5, 1.5], suffix: ' del efectivo cobrado',
    why: 'El robo hormiga se ve en la suma: faltantes chicos y constantes que, uno por uno, parecen errores.',
    value: (a) => (a.closed >= 2 && a.cash > 0 ? (-a.diffSum / a.cash) * 100 : null),
  },
  {
    id: 'shortage_rate', label: 'Cortes con faltante', group: 'cash', unit: 'pct', kind: 'abs-high', abs: [35, 60], suffix: ' de sus cortes',
    why: 'Los errores honestos se reparten entre faltantes y sobrantes; si casi todos los cortes faltan, hay un sesgo.',
    value: (a) => (a.closed >= 4 ? (a.shortSessions / a.closed) * 100 : null),
  },
  {
    id: 'exact_close', label: 'Cortes exactos', group: 'cash', unit: 'pct', kind: 'exact',
    why: 'Cuando casi todos los cortes salen en cero y las demás cajas no, vale la pena confirmar que se cuenta el dinero físico y no se copia el esperado.',
    value: (a) => (a.closed >= 8 ? (a.exactSessions / a.closed) * 100 : null),
  },
  {
    id: 'withdrawals_rate', label: 'Retiros y gastos de caja', group: 'movements', unit: 'pct', kind: 'high', abs: [4, 10], rel: [1.5, 2.5], floor: 2, watchOnly: true,
    why: 'Los retiros y gastos con motivo vago son otra salida frecuente del efectivo.',
    value: (a) => (a.cash >= 1 && a.closed >= 1 ? (a.outflow / a.cash) * 100 : null),
  },
  {
    id: 'tickets_per_hour', label: 'Tickets por hora de caja', group: 'rhythm', unit: 'rate', kind: 'low-ratio', ratio: [0.75, 0.55],
    why: 'Si una caja abierta registra menos ventas que de costumbre, parte del movimiento puede no estar capturándose.',
    value: (a, c) => (a.hours >= 3 && a.tickets >= c.minTickets ? a.tickets / a.hours : null),
  },
  {
    id: 'avg_ticket', label: 'Ticket promedio', group: 'rhythm', unit: 'money', kind: 'info',
    why: 'Referencia del tamaño de la venta.',
    value: (a, c) => (a.tickets >= c.minTickets ? a.sales / a.tickets : null),
  },
]);

const METRIC_BY_ID = new Map(METRICS.map((metric) => [metric.id, metric]));
const SEVERITY = { na: -1, info: -1, ok: 0, watch: 1, alert: 2 };
const worst = (a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a);

function formatValue(metric, value) {
  if (value === null || value === undefined) return '—';
  if (metric.unit === 'pct') return `${value.toFixed(1)}%`;
  if (metric.unit === 'per100') return `${value.toFixed(1)} por 100 tickets`;
  if (metric.unit === 'rate') return `${value.toFixed(1)}/h`;
  return String(Math.round(value * 100) / 100);
}

function judge(metric, value, ref, sensitivity) {
  if (value === null || value === undefined) return { status: 'na', delta: null };
  const m = SENSITIVITIES[sensitivity] ?? 1;
  const delta = ref === null || ref === undefined ? null : value - ref;
  let status = 'ok';
  switch (metric.kind) {
    case 'info':
      return { status: 'info', delta };
    case 'abs-high': {
      const [watch, alert] = metric.abs.map((x) => x * m);
      status = value >= alert ? 'alert' : value >= watch ? 'watch' : 'ok';
      break;
    }
    case 'high': {
      if (delta === null) return { status: 'na', delta };
      const [absW, absA] = metric.abs.map((x) => x * m);
      const relW = 1 + (metric.rel[0] - 1) * m;
      const relA = 1 + (metric.rel[1] - 1) * m;
      const base = Math.max(ref, metric.floor || 0);
      if (delta >= absA && value >= base * relA) status = 'alert';
      else if (delta >= absW && value >= base * relW) status = 'watch';
      break;
    }
    case 'low-pts': {
      if (delta === null) return { status: 'na', delta };
      const drop = -delta;
      const [absW, absA] = metric.abs.map((x) => x * m);
      if (drop >= absA) status = 'alert';
      else if (drop >= absW) status = 'watch';
      break;
    }
    case 'low-ratio': {
      if (delta === null || ref <= 0) return { status: 'na', delta };
      const ratio = value / ref;
      const clamp = (x) => Math.min(0.98, Math.max(0.05, x));
      const watchRatio = clamp(1 - (1 - metric.ratio[0]) * m);
      const alertRatio = clamp(1 - (1 - metric.ratio[1]) * m);
      if (ratio <= alertRatio) status = 'alert';
      else if (ratio <= watchRatio) status = 'watch';
      break;
    }
    case 'exact': {
      if (delta === null) return { status: 'na', delta };
      status = value >= 90 && ref <= 60 ? 'watch' : 'ok';
      break;
    }
    default:
      return { status: 'na', delta };
  }
  if (metric.watchOnly && status === 'alert') status = 'watch';
  return { status, delta };
}

const REF_LABEL = { self: 'su historial', branches: 'otras sucursales', branch: 'otras cajas de su sucursal' };

function againstLabel(comparison, peerScope) {
  if (comparison.against !== 'peers') return REF_LABEL.self;
  return peerScope === 'same_branch' ? REF_LABEL.branch : REF_LABEL.branches;
}

function reasonText(metric, value, comparisons, peerScope) {
  const own = formatValue(metric, value);
  if (metric.kind === 'abs-high') return `${metric.label}: ${own}${metric.suffix || ''}`;
  const refs = comparisons.map((comparison) => `${againstLabel(comparison, peerScope)} ${formatValue(metric, comparison.ref)}`).join(', ');
  if (metric.kind === 'exact') return `${metric.label}: ${own} de sus cortes salen exactos (${refs})`;
  return `${metric.label}: ${own} (${refs})`;
}

function compareOne(metric, value, refAgg, config, againstKey) {
  if (!refAgg) return null;
  const ref = metric.value(refAgg, config);
  const verdict = judge(metric, value, ref, config.sensitivity);
  return { against: againstKey, ref, delta: verdict.delta, status: verdict.status };
}

function evaluateMetrics(own, selfRef, peerRef, config, peerScope) {
  const useSelf = config.compareMode !== 'branches';
  const usePeers = config.compareMode !== 'self' && peerScope !== 'none';
  return METRICS.map((metric) => {
    const value = metric.value(own, config);
    const self = useSelf ? compareOne(metric, value, selfRef, config, 'self') : null;
    const peers = usePeers ? compareOne(metric, value, peerRef, config, 'peers') : null;
    let status = 'na';
    const reasons = [];
    if (metric.kind === 'info') status = value === null ? 'na' : 'info';
    else if (metric.kind === 'abs-high') {
      status = judge(metric, value, null, config.sensitivity).status;
      if (status === 'watch' || status === 'alert') reasons.push({ status, text: reasonText(metric, value, [], peerScope) });
    } else {
      for (const comparison of [self, peers]) if (comparison) status = worst(status, comparison.status);
      // Una sola razón por medida, aunque la desviación aparezca contra el historial y contra otras sucursales.
      const flagged = [self, peers].filter((comparison) => comparison && (comparison.status === 'watch' || comparison.status === 'alert'));
      if (flagged.length) {
        reasons.push({ status: flagged.some((c) => c.status === 'alert') ? 'alert' : 'watch', text: reasonText(metric, value, flagged, peerScope) });
      }
    }
    return {
      id: metric.id, label: metric.label, group: metric.group, groupLabel: GROUP_LABELS[metric.group], unit: metric.unit,
      kind: metric.kind, why: metric.why, value, self, peers, status, reasons,
    };
  });
}

function overallStatus(metrics, own, config) {
  const enoughData = own.tickets >= config.minTickets || own.closed >= 2;
  const byGroup = new Map();
  for (const metric of metrics) {
    if (metric.status !== 'watch' && metric.status !== 'alert') continue;
    byGroup.set(metric.group, worst(byGroup.get(metric.group) || 'ok', metric.status));
  }
  const alerts = [...byGroup.values()].filter((s) => s === 'alert').length;
  const watches = [...byGroup.values()].filter((s) => s === 'watch').length;
  const score = Math.max(0, 100 - alerts * 30 - watches * 12);
  if (!enoughData) return { status: 'gray', score: null, alerts, watches };
  const status = alerts >= 1 || watches >= 3 ? 'red' : watches >= 1 ? 'yellow' : 'green';
  return { status, score, alerts, watches };
}

function mixOf(agg) {
  const total = collectedOf(agg);
  if (total <= 0) return null;
  const pct = (x) => Math.round((x / total) * 1000) / 10;
  return { cash: pct(agg.cash), card: pct(agg.card), transfer: pct(agg.transfer), other: pct(agg.platform + agg.other) };
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ───────────────────────── Armado del semáforo ─────────────────────────
// dayRows: [{ key, day, ...SUM_FIELDS }]  cajas: Map(key -> { username, name, role, branchId, branchName })

function indexRows(dayRows) {
  const byKey = new Map();
  for (const row of dayRows) {
    if (!byKey.has(row.key)) byKey.set(row.key, new Map());
    const days = byKey.get(row.key);
    const current = days.get(row.day) || emptyAgg();
    addInto(current, row);
    days.set(row.day, current);
  }
  return byKey;
}

function peersFor(key, branchId, periodByKey, cajas) {
  const others = [...periodByKey.entries()].filter(([otherKey, agg]) => otherKey !== key && hasActivity(agg));
  const otherBranches = others.filter(([otherKey]) => cajas.get(otherKey)?.branchId !== branchId);
  if (otherBranches.length) return { scope: 'other_branches', agg: poolAggregates(otherBranches.map(([, agg]) => agg)), cajas: otherBranches.length };
  const sameBranch = others.filter(([otherKey]) => cajas.get(otherKey)?.branchId === branchId);
  if (sameBranch.length) return { scope: 'same_branch', agg: poolAggregates(sameBranch.map(([, agg]) => agg)), cajas: sameBranch.length };
  return { scope: 'none', agg: null, cajas: 0 };
}

function buildSemaphore({ dayRows, cajas, config: rawConfig, period, today }) {
  const config = normalizeConfig(rawConfig);
  const baseline = baselineRange(config, period);
  const inPeriod = (day) => day >= period.start && day <= period.end;
  const byKey = indexRows(dayRows);

  const periodByKey = new Map();
  const baselineByKey = new Map();
  for (const [key, days] of byKey) {
    periodByKey.set(key, aggregateDays(days, inPeriod));
    baselineByKey.set(key, aggregateDays(days, baseline.matches));
  }

  const dailyFrom = diffDays(period.start, period.end) > 30 ? addDays(period.end, -30) : period.start;
  const rows = [];
  for (const [key, own] of periodByKey) {
    if (!hasActivity(own)) continue;
    const meta = cajas.get(key) || { username: key, name: key, role: '', branchId: 0, branchName: 'General' };
    const selfAgg = baselineByKey.get(key);
    const peers = config.compareMode === 'self' ? { scope: 'none', agg: null, cajas: 0 } : peersFor(key, meta.branchId, periodByKey, cajas);
    const metrics = evaluateMetrics(own, selfAgg, peers.agg, config, peers.scope);
    const verdict = overallStatus(metrics, own, config);
    const comparable = metrics.some((m) => (m.self && m.self.status !== 'na') || (m.peers && m.peers.status !== 'na'));
    const days = byKey.get(key);
    const daily = [];
    for (let day = dailyFrom; day <= period.end; day = addDays(day, 1)) {
      const row = days.get(day);
      daily.push({ day, tickets: row?.tickets || 0, sales: round2(row?.sales), diff: round2(row?.diffSum) });
    }
    rows.push({
      key, username: meta.username, name: meta.name, role: meta.role, branchId: meta.branchId, branchName: meta.branchName,
      status: verdict.status, score: verdict.score, alerts: verdict.alerts, watches: verdict.watches,
      comparable, peerScope: peers.scope, peerCajas: peers.cajas,
      flags: metrics.flatMap((m) => m.reasons.map((reason) => ({ metric: m.id, group: m.group, status: reason.status, text: reason.text }))),
      metrics,
      mix: { own: mixOf(own), self: selfAgg && mixOf(selfAgg), peers: peers.agg && mixOf(peers.agg) },
      totals: {
        tickets: own.tickets, sales: round2(own.sales), cancelled: own.cancelled, cancelledAmount: round2(own.cancelledAmount),
        sessions: own.sessions, closed: own.closed, hours: round2(own.hours), cashDiff: round2(own.diffSum),
        cashCollected: round2(own.cash), outflow: round2(own.outflow),
      },
      daily,
    });
  }

  const rank = { red: 0, yellow: 1, gray: 2, green: 3 };
  rows.sort((a, b) => rank[a.status] - rank[b.status] || (a.score ?? 101) - (b.score ?? 101) || a.name.localeCompare(b.name, 'es'));

  const branches = new Map();
  for (const row of rows) {
    const agg = periodByKey.get(row.key);
    const entry = branches.get(row.branchId) || { id: row.branchId, name: row.branchName, agg: emptyAgg(), cajas: 0 };
    addInto(entry.agg, agg);
    entry.cajas += 1;
    branches.set(row.branchId, entry);
  }
  const branchSummary = [...branches.values()].map((entry) => ({
    id: entry.id, name: entry.name, cajas: entry.cajas, tickets: entry.agg.tickets, sales: round2(entry.agg.sales),
    metrics: Object.fromEntries(METRICS.filter((m) => m.kind !== 'info' || m.id === 'avg_ticket').map((m) => [m.id, m.value(entry.agg, config)])),
  })).sort((a, b) => b.sales - a.sales);

  const count = (status) => rows.filter((row) => row.status === status).length;
  return {
    config,
    period,
    baseline: { mode: baseline.mode, fallback: baseline.fallback, start: baseline.start, end: baseline.end, weeks: baseline.weeks || null, days: config.baselineDays },
    today,
    summary: {
      total: rows.length, green: count('green'), yellow: count('yellow'), red: count('red'), gray: count('gray'),
      flags: rows.reduce((sum, row) => sum + row.flags.length, 0),
    },
    cajas: rows,
    branches: branchSummary,
  };
}

// ───────────────────────── Espejo y rachas del cajero ─────────────────────────

const STREAK_LEVELS = Object.freeze([
  { min: 30, key: 'platinum', label: 'Caja platino' },
  { min: 15, key: 'gold', label: 'Caja de oro' },
  { min: 7, key: 'trusted', label: 'Caja confiable' },
  { min: 3, key: 'steady', label: 'Caja constante' },
]);

// sessions: cortes cerrados de la caja, del más reciente al más antiguo: [{ difference }]
function streakStats(sessions, tolerance) {
  const list = (sessions || []).filter((s) => s && s.difference !== null && s.difference !== undefined && Number.isFinite(Number(s.difference)));
  const ok = (s) => Number(s.difference) >= -Math.abs(tolerance);
  let streak = 0;
  while (streak < list.length && ok(list[streak])) streak += 1;
  let best = 0;
  let run = 0;
  for (const s of list) {
    run = ok(s) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  const level = STREAK_LEVELS.find((item) => streak >= item.min) || null;
  const next = [...STREAK_LEVELS].reverse().find((item) => item.min > streak) || null;
  const last = list[0] || null;
  return {
    streak, best, closes: list.length,
    level: level ? { key: level.key, label: level.label } : null,
    next: next ? { label: next.label, remaining: next.min - streak } : null,
    lastDifference: last ? round2(last.difference) : null,
    lastExact: last ? Math.abs(Number(last.difference)) < 0.005 : null,
  };
}

function buildMirror({ dayRows, key, branchId, cajas, config: rawConfig, period }) {
  const config = normalizeConfig(rawConfig);
  const byKey = indexRows(dayRows);
  const inPeriod = (day) => day >= period.start && day <= period.end;
  const own = aggregateDays(byKey.get(key), inPeriod);
  const periodByKey = new Map([...byKey].map(([k, days]) => [k, aggregateDays(days, inPeriod)]));
  const others = [...periodByKey.entries()].filter(([k, agg]) => k !== key && hasActivity(agg));
  const sameBranch = others.filter(([k]) => cajas.get(k)?.branchId === branchId);
  // Con una sola caja de referencia se estaría mostrando el dato de una compañera: hacen falta al menos dos.
  const pool = sameBranch.length >= 2 ? sameBranch : others;
  const scope = pool.length < 2 ? 'none' : pool === sameBranch ? 'branch' : 'all';
  const ref = scope === 'none' ? null : poolAggregates(pool.map(([, agg]) => agg));
  const pick = (id) => {
    const metric = METRIC_BY_ID.get(id);
    const value = metric.value(own, config);
    const refValue = ref ? metric.value(ref, config) : null;
    return { value: value === null ? null : Math.round(value * 10) / 10, ref: refValue === null ? null : Math.round(refValue * 10) / 10 };
  };
  return {
    period: { start: period.start, end: period.end },
    scope,
    tickets: own.tickets,
    sales: round2(own.sales),
    cancelRate: pick('cancel_rate'),
    cashShare: pick('cash_share'),
    paymentEditRate: pick('payment_edit_rate'),
  };
}

module.exports = {
  COMPARE_MODES, SELF_BASELINES, SENSITIVITIES, PERIOD_KEYS, MAX_PERIOD_DAYS, GROUP_LABELS, DEFAULT_CONFIG, METRICS, SUM_FIELDS,
  normalizeConfig, parseIso, addDays, diffDays, weekdayOf, resolvePeriod, baselineRange,
  emptyAgg, aggregateDays, poolAggregates, indexRows, judge, formatValue, evaluateMetrics, overallStatus,
  buildSemaphore, streakStats, buildMirror,
};
