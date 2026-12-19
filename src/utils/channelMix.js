/**
 * Canales de venta: de dónde viene el dinero — Local, Domicilio o Plataformas.
 *
 * Lógica pura (sin base de datos) para poder probarla: la ruta trae los pedidos ya agrupados
 * (día × sucursal × canal) y esta pieza arma los totales, porcentajes, comparativos, el reparto
 * por sucursal, la serie diaria, la conciliación contra el total de ventas y las lecturas.
 *
 * Regla de clasificación (CHANNEL_SQL es la misma regla escrita para la consulta; cada pedido
 * cae en UN solo canal, por eso la suma de los tres canales es exactamente el total vendido):
 *   1. Plataformas — pago con plataforma (Uber Eats, Didi Food, Rappi), o pago mixto que incluye
 *      una parte pagada por plataforma. El pedido completo cuenta aquí.
 *   2. Domicilio   — el pedido se entrega: modo de recepción de reparto o entrega "domicilio",
 *      sea cual sea la forma de pago (efectivo, terminal, transferencia…).
 *   3. Local       — todo lo demás: mostrador, comer en sucursal o recoger, pagado con efectivo,
 *      terminal, transferencia u otro método propio del negocio.
 */
const { addDays, diffDays } = require('./cashSemaphore');
const { normalizePlatformProvider, PLATFORM_PROVIDERS } = require('./paymentMethods');

const CHANNELS = Object.freeze([
  {
    key: 'local',
    label: 'Local',
    short: 'Local',
    color: '#2563eb',
    description: 'Venta en sucursal sin entrega a domicilio: efectivo, terminal y transferencia.',
  },
  {
    key: 'delivery',
    label: 'Domicilio',
    short: 'Domicilio',
    color: '#f59e0b',
    description: 'Pedidos con entrega a domicilio, pagados en efectivo, terminal o transferencia.',
  },
  {
    key: 'platform',
    label: 'Plataformas',
    short: 'Plataformas',
    color: '#7c3aed',
    description: 'Pedidos cobrados por Uber Eats, Didi Food, Rappi u otra plataforma.',
  },
]);
const CHANNEL_KEYS = CHANNELS.map((channel) => channel.key);
const CHANNEL_MAP = new Map(CHANNELS.map((channel) => [channel.key, channel]));

const METHODS = Object.freeze([
  { key: 'cash', label: 'Efectivo' },
  { key: 'card', label: 'Terminal (tarjeta)' },
  { key: 'transfer', label: 'Transferencia' },
  { key: 'other', label: 'Otros métodos' },
]);

const PROVIDER_COLORS = Object.freeze({
  ...Object.fromEntries(PLATFORM_PROVIDERS.map((provider) => [provider.id, provider.color])),
  other: '#94a3b8',
});
const PROVIDER_LABELS = Object.freeze({
  ...Object.fromEntries(PLATFORM_PROVIDERS.map((provider) => [provider.id, provider.label])),
  other: 'Otra plataforma / sin indicar',
});

// Un canal domina una sucursal cuando concentra al menos esta parte de sus ventas.
const DOMINANT_SHARE = 50;
// Si las plataformas pasan de este porcentaje del total se avisa de la dependencia.
const PLATFORM_ALERT_SHARE = 40;
// Diferencias menores a un centavo son redondeo, no descuadre.
const RECONCILE_TOLERANCE = 0.01;

const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
};
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const pct = (part, whole) => (num(whole) > 0 ? round((num(part) / num(whole)) * 100, 1) : 0);
// Variación porcentual contra el periodo anterior; null cuando no hay base para comparar.
const change = (current, previous) => (num(previous) > 0 ? round(((num(current) - num(previous)) / num(previous)) * 100, 1) : null);
const moneyToken = (value) => `{money:${round(value, 2)}}`;

// ───────────────────────── Clasificación ─────────────────────────

/**
 * Misma regla que CHANNEL_SQL, sobre un pedido ya leído. Sirve para probar la regla sin base de
 * datos y para validar la consulta contra una base real.
 */
function classifyOrder(order = {}) {
  const method = String(order.payment_method ?? order.paymentMethod ?? '').trim().toLowerCase();
  let breakdown = order.payment_breakdown ?? order.paymentBreakdown ?? null;
  if (typeof breakdown === 'string') {
    try { breakdown = JSON.parse(breakdown); } catch { breakdown = null; }
  }
  if (!breakdown || typeof breakdown !== 'object') breakdown = {};

  if (method === 'platform' || num(breakdown.platform) > 0) return 'platform';
  const behavior = String(order.receiving_mode_behavior ?? order.receivingModeBehavior ?? '').trim().toLowerCase();
  const delivery = String(order.delivery ?? '').trim().toLowerCase();
  if (behavior === 'delivery' || delivery === 'domicilio') return 'delivery';
  return 'local';
}

// Expresiones SQL de la regla. `bd` es la alias del jsonb del desglose (NULL si no es JSON).
const BREAKDOWN_SQL = (alias = 'o') => `CASE WHEN ${alias}.payment_breakdown ~ '^\\s*\\{.*\\}\\s*$' THEN ${alias}.payment_breakdown::jsonb ELSE NULL END`;
const CHANNEL_SQL = (alias = 'o', bd = 'bd') => `CASE
    WHEN ${alias}.payment_method = 'platform' OR COALESCE((${bd} ->> 'platform')::numeric, 0) > 0 THEN 'platform'
    WHEN COALESCE(${alias}.receiving_mode_behavior, '') = 'delivery' OR COALESCE(${alias}.delivery, '') = 'domicilio' THEN 'delivery'
    ELSE 'local'
  END`;

// ───────────────────────── Periodos ─────────────────────────

function listDays(start, end) {
  const out = [];
  const total = diffDays(start, end) + 1;
  for (let i = 0; i < total; i += 1) out.push(addDays(start, i));
  return out;
}

// ───────────────────────── Agregados ─────────────────────────

function emptyBucket() {
  return { sales: 0, tickets: 0, cogs: 0, deliveryFee: 0, cash: 0, card: 0, transfer: 0, other: 0 };
}

function addInto(bucket, row) {
  bucket.sales += num(row.sales);
  bucket.tickets += num(row.tickets);
  bucket.cogs += num(row.cogs);
  bucket.deliveryFee += num(row.delivery_fee ?? row.deliveryFee);
  bucket.cash += num(row.cash);
  bucket.card += num(row.card);
  bucket.transfer += num(row.transfer);
  // Lo cobrado por plataforma dentro de un pedido de otro canal (pagos mixtos) y los métodos
  // propios del negocio se muestran juntos como "otros": el desglose debe sumar el canal.
  bucket.other += num(row.other) + (row.channel === 'platform' ? 0 : num(row.platform));
}

function sumRows(rows, predicate = () => true) {
  const out = Object.fromEntries(CHANNEL_KEYS.map((key) => [key, emptyBucket()]));
  for (const row of rows || []) {
    if (!out[row.channel] || !predicate(row)) continue;
    addInto(out[row.channel], row);
  }
  return out;
}

const totalOf = (buckets) => {
  const total = emptyBucket();
  for (const key of CHANNEL_KEYS) {
    for (const field of Object.keys(total)) total[field] += buckets[key][field];
  }
  return total;
};

function metrics(bucket, grand) {
  const sales = round(bucket.sales);
  const cogs = round(bucket.cogs);
  const grossProfit = round(sales - cogs);
  return {
    sales,
    tickets: bucket.tickets,
    avgTicket: bucket.tickets > 0 ? round(sales / bucket.tickets) : 0,
    share: pct(sales, grand.sales),
    ticketShare: pct(bucket.tickets, grand.tickets),
    cogs,
    grossProfit,
    margin: sales > 0 ? round((grossProfit / sales) * 100, 1) : 0,
    deliveryFee: round(bucket.deliveryFee),
  };
}

function methodRows(bucket, channelSales) {
  const rows = METHODS.map((method) => ({
    key: method.key,
    label: method.label,
    sales: round(bucket[method.key]),
    share: pct(bucket[method.key], channelSales),
  }));
  return rows;
}

function buildProviders(rows) {
  const byProvider = new Map();
  for (const row of rows || []) {
    if (row.channel !== 'platform') continue;
    const key = normalizePlatformProvider(row.provider) || 'other';
    const cur = byProvider.get(key) || { sales: 0, tickets: 0, cogs: 0 };
    cur.sales += num(row.sales);
    cur.tickets += num(row.tickets);
    cur.cogs += num(row.cogs);
    byProvider.set(key, cur);
  }
  const total = [...byProvider.values()].reduce((sum, row) => sum + row.sales, 0);
  return [...byProvider.entries()]
    .map(([key, row]) => ({
      key,
      label: PROVIDER_LABELS[key] || PROVIDER_LABELS.other,
      color: PROVIDER_COLORS[key] || PROVIDER_COLORS.other,
      sales: round(row.sales),
      tickets: row.tickets,
      avgTicket: row.tickets > 0 ? round(row.sales / row.tickets) : 0,
      share: pct(row.sales, total),
      grossProfit: round(row.sales - row.cogs),
    }))
    .sort((a, b) => b.sales - a.sales);
}

function buildChannels(buckets, prevBuckets) {
  const grand = totalOf(buckets);
  const prevGrand = prevBuckets ? totalOf(prevBuckets) : null;
  const prevMetrics = prevBuckets ? Object.fromEntries(CHANNEL_KEYS.map((key) => [key, metrics(prevBuckets[key], prevGrand)])) : null;

  const channels = CHANNELS.map((channel) => {
    const current = metrics(buckets[channel.key], grand);
    const entry = {
      key: channel.key,
      label: channel.label,
      color: channel.color,
      description: channel.description,
      ...current,
      methods: channel.key === 'platform' ? [] : methodRows(buckets[channel.key], current.sales),
    };
    if (prevMetrics) {
      const before = prevMetrics[channel.key];
      entry.previous = before;
      entry.delta = {
        sales: change(current.sales, before.sales),
        tickets: change(current.tickets, before.tickets),
        avgTicket: change(current.avgTicket, before.avgTicket),
        sharePoints: round(current.share - before.share, 1),
      };
    }
    return entry;
  });

  const total = {
    ...metrics(grand, grand),
    share: grand.sales > 0 ? 100 : 0,
    ticketShare: grand.tickets > 0 ? 100 : 0,
  };
  if (prevGrand) {
    const before = metrics(prevGrand, prevGrand);
    total.previous = before;
    total.delta = {
      sales: change(total.sales, before.sales),
      tickets: change(total.tickets, before.tickets),
      avgTicket: change(total.avgTicket, before.avgTicket),
    };
  }
  return { channels, total };
}

function buildBranches(rows, branches) {
  const names = new Map((branches || []).map((branch) => [Number(branch.id), branch.name]));
  const ids = new Set();
  for (const row of rows || []) ids.add(num(row.branch_id ?? row.branchId));
  const channelTotals = Object.fromEntries(CHANNEL_KEYS.map((key) => [key, 0]));
  for (const row of rows || []) if (channelTotals[row.channel] !== undefined) channelTotals[row.channel] += num(row.sales);

  const out = [];
  for (const id of ids) {
    const buckets = sumRows(rows, (row) => num(row.branch_id ?? row.branchId) === id);
    const grand = totalOf(buckets);
    if (grand.tickets <= 0 && grand.sales === 0) continue;
    const mix = {};
    let dominant = null;
    for (const key of CHANNEL_KEYS) {
      const m = metrics(buckets[key], grand);
      mix[key] = {
        sales: m.sales,
        tickets: m.tickets,
        share: m.share,
        avgTicket: m.avgTicket,
        grossProfit: m.grossProfit,
        // Qué parte de TODO lo que vendió el canal viene de esta sucursal.
        contribution: pct(buckets[key].sales, channelTotals[key]),
      };
      if (!dominant || m.sales > mix[dominant].sales) dominant = key;
    }
    const overall = metrics(grand, grand);
    out.push({
      id,
      name: id === 0 ? 'Sin sucursal asignada' : (names.get(id) || `Sucursal ${id}`),
      sales: overall.sales,
      tickets: overall.tickets,
      avgTicket: overall.avgTicket,
      grossProfit: overall.grossProfit,
      margin: overall.margin,
      mix,
      dominant: grand.sales > 0 ? dominant : null,
      dominantShare: grand.sales > 0 ? mix[dominant].share : 0,
      balanced: grand.sales > 0 ? mix[dominant].share < DOMINANT_SHARE : false,
    });
  }
  return out.sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name, 'es'));
}

function buildDaily(rows, range) {
  const days = listDays(range.start, range.end);
  const index = new Map(days.map((day, i) => [day, i]));
  const series = Object.fromEntries(CHANNEL_KEYS.map((key) => [key, days.map(() => 0)]));
  const tickets = Object.fromEntries(CHANNEL_KEYS.map((key) => [key, days.map(() => 0)]));
  for (const row of rows || []) {
    const i = index.get(row.day);
    if (i === undefined || !series[row.channel]) continue;
    series[row.channel][i] += num(row.sales);
    tickets[row.channel][i] += num(row.tickets);
  }
  for (const key of CHANNEL_KEYS) series[key] = series[key].map((value) => round(value));
  return { days, sales: series, tickets };
}

// ───────────────────────── Conciliación ─────────────────────────

/**
 * Compara la suma de los tres canales contra un total calculado aparte, sin clasificar.
 * Si no coinciden, el reporte se marca descuadrado y se muestra la diferencia.
 */
function reconcile(total, control) {
  const channelsSales = round(total.sales);
  const controlSales = round(num(control?.sales));
  const diff = round(channelsSales - controlSales);
  const diffTickets = num(total.tickets) - num(control?.tickets);
  return {
    channelsSales,
    controlSales,
    diff,
    channelsTickets: num(total.tickets),
    controlTickets: num(control?.tickets),
    diffTickets,
    ok: Math.abs(diff) < RECONCILE_TOLERANCE && diffTickets === 0,
  };
}

// ───────────────────────── Lecturas ─────────────────────────

function buildInsights({ channels, total, branches, providers, compare, scope }) {
  const insights = [];
  if (!total.sales) return insights;
  const byKey = Object.fromEntries(channels.map((channel) => [channel.key, channel]));
  const ranked = [...channels].sort((a, b) => b.sales - a.sales);
  const top = ranked[0];

  insights.push({
    id: 'dominant',
    tone: 'info',
    icon: 'ph-chart-pie-slice',
    title: `${top.label} concentra la mayor parte de la venta`,
    text: `${top.label} aporta ${top.share}% de las ventas (${moneyToken(top.sales)} en ${top.tickets} ticket${top.tickets === 1 ? '' : 's'}). `
      + ranked.slice(1).filter((channel) => channel.sales > 0).map((channel) => `${channel.label} ${channel.share}%`).join(' · ') + '.',
  });

  const ticketed = channels.filter((channel) => channel.tickets >= 3);
  if (ticketed.length >= 2) {
    const high = [...ticketed].sort((a, b) => b.avgTicket - a.avgTicket)[0];
    const low = [...ticketed].sort((a, b) => a.avgTicket - b.avgTicket)[0];
    if (high.key !== low.key && low.avgTicket > 0) {
      const gap = round(((high.avgTicket - low.avgTicket) / low.avgTicket) * 100, 0);
      insights.push({
        id: 'ticket',
        tone: 'info',
        icon: 'ph-receipt',
        title: 'Ticket promedio por canal',
        text: `El ticket promedio más alto es en ${high.label} (${moneyToken(high.avgTicket)}), ${gap}% por encima de ${low.label} (${moneyToken(low.avgTicket)}).`,
      });
    }
  }

  const withMargin = channels.filter((channel) => channel.sales > 0 && channel.cogs > 0);
  if (withMargin.length >= 2) {
    const best = [...withMargin].sort((a, b) => b.margin - a.margin)[0];
    const worst = [...withMargin].sort((a, b) => a.margin - b.margin)[0];
    if (best.key !== worst.key && best.margin - worst.margin >= 2) {
      insights.push({
        id: 'margin',
        tone: 'info',
        icon: 'ph-percent',
        title: 'Margen bruto por canal',
        text: `${best.label} deja ${best.margin}% de margen bruto y ${worst.label} ${worst.margin}%. `
          + 'El margen es ventas menos costo de ventas; no descuenta comisiones de plataforma ni gastos de reparto.',
      });
    }
  }

  const platform = byKey.platform;
  if (platform.share >= PLATFORM_ALERT_SHARE) {
    insights.push({
      id: 'platform-dependency',
      tone: 'warn',
      icon: 'ph-warning',
      title: 'Alta dependencia de plataformas',
      text: `Las plataformas representan ${platform.share}% de la venta. Cada pedido paga comisión a la plataforma: conviene revisar el margen y mover clientes a venta directa.`,
    });
  }

  if (providers.length > 1 && platform.sales > 0) {
    insights.push({
      id: 'provider',
      tone: 'info',
      icon: 'ph-storefront',
      title: 'Plataforma principal',
      text: `${providers[0].label} es la plataforma que más vende: ${providers[0].share}% de lo vendido por plataformas (${moneyToken(providers[0].sales)}).`,
    });
  }

  if (compare) {
    const movers = channels.filter((channel) => channel.delta && channel.delta.sales !== null && channel.previous?.sales > 0);
    if (movers.length) {
      const up = [...movers].sort((a, b) => b.delta.sales - a.delta.sales)[0];
      const down = [...movers].sort((a, b) => a.delta.sales - b.delta.sales)[0];
      if (up.delta.sales > 0) {
        insights.push({
          id: 'growth',
          tone: 'good',
          icon: 'ph-trend-up',
          title: `${up.label} es el canal que más crece`,
          text: `${up.label} sube ${up.delta.sales}% frente a ${compare.label} (de ${moneyToken(up.previous.sales)} a ${moneyToken(up.sales)}).`,
        });
      }
      if (down.key !== up.key && down.delta.sales < 0) {
        insights.push({
          id: 'decline',
          tone: 'bad',
          icon: 'ph-trend-down',
          title: `${down.label} va a la baja`,
          text: `${down.label} baja ${Math.abs(down.delta.sales)}% frente a ${compare.label} (de ${moneyToken(down.previous.sales)} a ${moneyToken(down.sales)}).`,
        });
      }
    }
  }

  if (scope?.branch === 'all' && branches.length > 1) {
    for (const key of ['delivery', 'platform']) {
      const label = CHANNEL_MAP.get(key).label;
      const leader = [...branches].filter((row) => row.mix[key].sales > 0).sort((a, b) => b.mix[key].share - a.mix[key].share)[0];
      if (leader && leader.mix[key].share >= 15) {
        insights.push({
          id: `branch-${key}`,
          tone: 'info',
          icon: 'ph-buildings',
          title: `${leader.name} es la que más depende de ${label}`,
          text: `En ${leader.name}, ${label} es ${leader.mix[key].share}% de su venta (${moneyToken(leader.mix[key].sales)}).`,
        });
      }
    }
    const bigLocal = [...branches].sort((a, b) => b.mix.local.contribution - a.mix.local.contribution)[0];
    if (bigLocal && bigLocal.mix.local.sales > 0) {
      insights.push({
        id: 'branch-local',
        tone: 'info',
        icon: 'ph-map-pin',
        title: 'Dónde se concentra la venta local',
        text: `${bigLocal.name} genera ${bigLocal.mix.local.contribution}% de toda la venta local (${moneyToken(bigLocal.mix.local.sales)}).`,
      });
    }
  }

  return insights;
}

// ───────────────────────── Armado final ─────────────────────────

function buildChannelMix({ rows = [], prevRows = null, branches = [], range, compare = null, control = null, scope = {} } = {}) {
  const buckets = sumRows(rows);
  const prevBuckets = prevRows ? sumRows(prevRows) : null;
  const { channels, total } = buildChannels(buckets, prevBuckets);
  const providers = buildProviders(rows);
  const branchRows = buildBranches(rows, branches);
  const daily = buildDaily(rows, range);

  return {
    range,
    compare,
    scope,
    hasData: total.tickets > 0 || total.sales !== 0,
    channels,
    total,
    providers,
    branches: branchRows,
    daily,
    reconciliation: reconcile(total, control ?? { sales: total.sales, tickets: total.tickets }),
    insights: buildInsights({ channels, total, branches: branchRows, providers, compare, scope }),
  };
}

module.exports = {
  CHANNELS, CHANNEL_KEYS, METHODS, DOMINANT_SHARE, PLATFORM_ALERT_SHARE, RECONCILE_TOLERANCE,
  CHANNEL_SQL, BREAKDOWN_SQL,
  classifyOrder, listDays, sumRows, buildChannels, buildProviders, buildBranches, buildDaily,
  reconcile, buildInsights, buildChannelMix,
};
