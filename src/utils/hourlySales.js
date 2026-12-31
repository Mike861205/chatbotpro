/**
 * Ventas por hora: cómo se reparten las ventas durante el horario en que la caja estuvo abierta.
 *
 * Lógica pura (sin base de datos) para poder probarla: la ruta sólo trae celdas
 * (sucursal × día de la semana × hora) y llama a buildHourly.
 *
 * Idea central: una hora sólo se juzga si el negocio estuvo operando en ella (caja abierta o
 * con ventas). El promedio se calcula por "unidad abierta" (un día de una sucursal), no por
 * día del calendario, para que abrir más tarde un par de días o tener más sucursales no
 * distorsione la comparación entre horas. El semáforo compara cada hora contra el promedio
 * de las horas abiertas: así una mejora (p. ej. tras una promoción) sí cambia de color.
 */
const { parseIso, addDays, diffDays } = require('./cashSemaphore');

const MAX_RANGE_DAYS = 366;
const PERIOD_KEYS = Object.freeze(['today', 'yesterday', '7d', '30d', 'month', 'custom']);
const METRICS = Object.freeze(['sales', 'tickets']);

// Fuerte: ≥115% del promedio por hora abierta · Crítica: <60% · Media: lo demás.
const STRONG_RATIO = 1.15;
const WEAK_RATIO = 0.6;
// Una hora cuenta como "de operación" si estuvo abierta al menos esta fracción de las veces que
// lo estuvo la hora más operada; el resto es horario ocasional (una apertura temprana aislada
// no debe aparecer como hora crítica).
const MIN_COVERAGE = 0.2;
const HEATMAP_MIN_DAYS = 7;
const DOW_LABELS = Object.freeze(['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo']);

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// ───────────────────────── Periodos ─────────────────────────

function resolveRange(input = {}, today) {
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
    if (diffDays(start, end) + 1 > MAX_RANGE_DAYS) throw httpError(`El periodo máximo es de ${MAX_RANGE_DAYS} días`);
  }
  return { key, start, end, days: diffDays(start, end) + 1 };
}

// Contra qué se compara: un solo día contra el mismo día de la semana anterior (los lunes se
// parecen a los lunes); varios días contra el tramo inmediato anterior de la misma duración.
function compareRange(range) {
  if (range.days === 1) {
    const day = addDays(range.start, -7);
    return { mode: 'weekday', start: day, end: day, days: 1, label: 'el mismo día de la semana pasada' };
  }
  const end = addDays(range.start, -1);
  const start = addDays(end, -(range.days - 1));
  return { mode: 'previous', start, end, days: range.days, label: 'el periodo anterior' };
}

// ───────────────────────── Formato ─────────────────────────

function hourLabel(hour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  return `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? 'a.m.' : 'p.m.'}`;
}

function spanLabel(from, toExclusive) {
  return `${hourLabel(from)} – ${hourLabel(toExclusive)}`;
}

const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
};

// El texto lleva el monto como marca; la pantalla lo pinta con la moneda del negocio.
const moneyToken = (value) => `{money:${round(value, 2)}}`;
const plural = (n, one, many) => (n === 1 ? one : many);
// Cierra una frase con punto sin duplicarlo cuando el texto ya termina en "p.m." / "a.m.".
const closeSentence = (text) => (text.endsWith('.') ? text : `${text}.`);
// "el periodo anterior" → "al periodo anterior"
const versus = (label) => (label.startsWith('el ') ? `al ${label.slice(3)}` : `a ${label}`);

// ───────────────────────── Agregados ─────────────────────────

function emptyHours() {
  return Array.from({ length: 24 }, (_, hour) => ({ hour, units: 0, sales: 0, tickets: 0 }));
}

// celdas { dow, hour, units, sales, tickets } → 24 horas
function aggregateHours(cells) {
  const rows = emptyHours();
  for (const cell of cells || []) {
    const row = rows[Number(cell.hour)];
    if (!row) continue;
    row.units += Number(cell.units) || 0;
    row.sales += Number(cell.sales) || 0;
    row.tickets += Number(cell.tickets) || 0;
  }
  return rows;
}

const metricValue = (row, metric) => (metric === 'tickets' ? row.tickets : row.sales);

/**
 * Clasifica las 24 horas. Devuelve por hora:
 *   state  — closed (sin actividad) · occasional (poca operación) · live (hora en curso) · open
 *   status — green | yellow | red | gray | live
 *   avg    — promedio por unidad abierta de la métrica
 *   ratio  — avg / promedio de las horas abiertas (null si no hay con qué comparar)
 */
function classifyHours(rows, metric, { liveHour = null } = {}) {
  const maxUnits = Math.max(0, ...rows.map((row) => row.units));
  const minUnits = Math.max(1, Math.ceil(maxUnits * MIN_COVERAGE));
  const states = rows.map((row) => {
    if (row.units <= 0) return 'closed';
    if (row.hour === liveHour) return 'live';
    return row.units >= minUnits ? 'open' : 'occasional';
  });

  let sum = 0;
  let units = 0;
  rows.forEach((row, index) => {
    if (states[index] !== 'open') return;
    sum += metricValue(row, metric);
    units += row.units;
  });
  const mean = units > 0 ? sum / units : 0;

  const hours = rows.map((row, index) => {
    const state = states[index];
    const avg = row.units > 0 ? metricValue(row, metric) / row.units : 0;
    const ratio = state === 'open' && mean > 0 ? avg / mean : null;
    let status = 'gray';
    if (state === 'live') status = 'live';
    else if (state === 'open' && ratio !== null) status = ratio >= STRONG_RATIO ? 'green' : ratio < WEAK_RATIO ? 'red' : 'yellow';
    return { hour: row.hour, state, status, avg, ratio };
  });
  return { hours, mean, openCount: states.filter((state) => state === 'open').length };
}

// Tramos seguidos de horas con el mismo color (para decir "de 4 p.m. a 7 p.m.").
function buildBands(rows, classification, totalSales, mean) {
  const bands = [];
  let current = null;
  for (const info of classification.hours) {
    const colored = info.state === 'open' && ['green', 'yellow', 'red'].includes(info.status);
    if (!colored || (current && current.status !== info.status)) {
      if (current) bands.push(current);
      current = null;
    }
    if (!colored) continue;
    if (!current) current = { status: info.status, from: info.hour, to: info.hour + 1, hours: 0, sales: 0, units: 0 };
    current.to = info.hour + 1;
    current.hours += 1;
    current.sales += rows[info.hour].sales;
    current.units += rows[info.hour].units;
  }
  if (current) bands.push(current);
  return bands.map((band) => ({
    status: band.status,
    from: band.from,
    to: band.to,
    label: spanLabel(band.from, band.to),
    hours: band.hours,
    sales: round(band.sales),
    share: totalSales > 0 ? round((band.sales / totalSales) * 100, 1) : 0,
    ratio: mean > 0 && band.units > 0 ? round(band.sales / band.units / mean, 2) : null,
  }));
}

const pctChange = (current, previous) => (previous > 0 ? round(((current - previous) / previous) * 100, 1) : null);

// ───────────────────────── Mapa de calor ─────────────────────────

function buildHeatmap(cells, hourStates, means, range) {
  const show = range.days >= HEATMAP_MIN_DAYS;
  const byKey = new Map();
  for (const cell of cells || []) {
    const key = `${Number(cell.dow)}:${Number(cell.hour)}`;
    const agg = byKey.get(key) || { units: 0, sales: 0, tickets: 0 };
    agg.units += Number(cell.units) || 0;
    agg.sales += Number(cell.sales) || 0;
    agg.tickets += Number(cell.tickets) || 0;
    byKey.set(key, agg);
  }
  const statusFor = (metric, hour, avg) => {
    if (hourStates[hour] !== 'open' || !(means[metric] > 0)) return 'gray';
    const ratio = avg / means[metric];
    return ratio >= STRONG_RATIO ? 'green' : ratio < WEAK_RATIO ? 'red' : 'yellow';
  };
  const rows = DOW_LABELS.map((label, index) => {
    const dow = index + 1;
    const hours = [];
    for (let hour = 0; hour < 24; hour += 1) {
      const agg = byKey.get(`${dow}:${hour}`);
      if (!agg || agg.units <= 0) { hours.push(null); continue; }
      const avgSales = agg.sales / agg.units;
      const avgTickets = agg.tickets / agg.units;
      hours.push({
        hour,
        units: agg.units,
        sales: round(agg.sales),
        tickets: agg.tickets,
        avgSales: round(avgSales),
        avgTickets: round(avgTickets, 2),
        status: { sales: statusFor('sales', hour, avgSales), tickets: statusFor('tickets', hour, avgTickets) },
      });
    }
    return { dow, label, hours };
  });
  return { show, minDays: HEATMAP_MIN_DAYS, rows };
}

// ───────────────────────── Hallazgos ─────────────────────────

function buildInsights({ hours, bands, openCount, heatmap, compare, prevAvailable, meanDelta }) {
  const insights = [];
  const open = hours.filter((row) => row.state === 'open');
  const totalTickets = hours.reduce((sum, row) => sum + row.tickets, 0);
  const compareLabel = compare?.label || 'el periodo anterior';

  // Fortaleza
  const strong = bands.filter((band) => band.status === 'green').sort((a, b) => b.sales - a.sales);
  if (strong.length) {
    const top = strong[0];
    const others = strong.slice(1).map((band) => band.label);
    insights.push({
      tone: 'good',
      title: `Franja fuerte: ${top.label}`,
      text: `Concentra ${top.share}% de las ventas en ${top.hours} ${plural(top.hours, 'hora', 'horas')} de las ${openCount} con caja abierta`
        + `${top.ratio ? ` y vende ${top.ratio.toFixed(1)} veces tu promedio por hora` : ''}. Cuida aquí el surtido, el personal y los tiempos de entrega.`
        + `${others.length ? ` ${closeSentence(`También destacan: ${others.join(', ')}`)}` : ''}`,
    });
  } else if (open.length >= 2) {
    insights.push({
      tone: 'info',
      title: 'Sin una franja claramente fuerte',
      text: `Ninguna hora supera ${Math.round(STRONG_RATIO * 100)}% de tu promedio por hora: tus ventas están repartidas de forma pareja.`,
    });
  }

  // Debilidad
  const weak = bands.filter((band) => band.status === 'red')
    .sort((a, b) => (b.hours - a.hours) || ((a.ratio ?? 0) - (b.ratio ?? 0)));
  if (weak.length) {
    const top = weak[0];
    const others = weak.slice(1).map((band) => band.label);
    insights.push({
      tone: 'bad',
      title: `Franja crítica: ${top.label}`,
      text: `Con la caja abierta vende ${top.ratio !== null ? `solo ${Math.round(top.ratio * 100)}% de tu promedio por hora` : 'muy por debajo de tu promedio'}. `
        + `Es el mejor momento para probar una promoción (combo, 2×1, envío gratis) y medirla contra ${compareLabel}.`
        + `${others.length ? ` ${closeSentence(`También flojas: ${others.join(', ')}`)}` : ''}`,
    });
  } else if (open.length >= 2) {
    insights.push({
      tone: 'good',
      title: 'Sin horas críticas',
      text: `Todas tus horas con caja abierta venden al menos ${Math.round(WEAK_RATIO * 100)}% de tu promedio por hora.`,
    });
  }

  // Caja abierta sin una sola venta
  const idle = open.filter((row) => row.sales <= 0);
  if (idle.length) {
    const list = idle.slice(0, 3).map((row) => `${hourLabel(row.hour)} (${row.units} ${plural(row.units, 'vez', 'veces')})`).join(', ');
    insights.push({
      tone: 'bad',
      title: 'Caja abierta sin ventas',
      text: `La caja estuvo abierta a las ${list}${idle.length > 3 ? ' y otras horas' : ''} sin registrar una sola venta. `
        + 'Valora abrir más tarde o empujar esa hora con una oferta.',
    });
  }

  // Ticket promedio por hora
  const minTickets = Math.max(3, Math.ceil(totalTickets * 0.02));
  const ticketRows = open.filter((row) => row.tickets >= minTickets).map((row) => ({ hour: row.hour, ticket: row.sales / row.tickets }));
  if (ticketRows.length >= 3) {
    const high = ticketRows.reduce((best, row) => (row.ticket > best.ticket ? row : best));
    const low = ticketRows.reduce((best, row) => (row.ticket < best.ticket ? row : best));
    if (low.ticket > 0 && high.ticket / low.ticket >= 1.25) {
      insights.push({
        tone: 'info',
        title: 'El ticket cambia según la hora',
        text: `Ticket promedio más alto a las ${hourLabel(high.hour)} (${moneyToken(high.ticket)}) y más bajo a las ${hourLabel(low.hour)} (${moneyToken(low.ticket)}). `
          + 'En las horas de ticket bajo, un combo o un complemento puede subirlo.',
      });
    }
  }

  // Mejor y peor momento de la semana
  if (heatmap.show) {
    const cells = [];
    for (const row of heatmap.rows) {
      for (const cell of row.hours) {
        if (cell && cell.status.sales !== 'gray' && cell.tickets >= 3) cells.push({ ...cell, dow: row.label.toLowerCase() });
      }
    }
    if (cells.length >= 4) {
      const best = cells.reduce((acc, cell) => (cell.avgSales > acc.avgSales ? cell : acc));
      const worst = cells.reduce((acc, cell) => (cell.avgSales < acc.avgSales ? cell : acc));
      if (best !== worst) {
        insights.push({
          tone: 'info',
          title: 'Cómo se reparte en la semana',
          text: `Tu mejor momento: ${best.dow} a las ${hourLabel(best.hour)} (promedio ${moneyToken(best.avgSales)}). `
            + `El más flojo: ${worst.dow} a las ${hourLabel(worst.hour)} (promedio ${moneyToken(worst.avgSales)}).`,
        });
      }
    }
  }

  // Frente al periodo anterior
  if (prevAvailable) {
    const movers = hours
      .filter((row) => row.state === 'open' && row.prev && row.prev.units > 0 && row.delta.sales !== null)
      .sort((a, b) => b.delta.sales - a.delta.sales);
    const best = movers[0];
    const worst = movers[movers.length - 1];
    const parts = [];
    if (meanDelta !== null) parts.push(`Venta promedio por hora abierta: ${meanDelta >= 0 ? '▲' : '▼'} ${Math.abs(meanDelta)}%.`);
    if (best && best.delta.sales > 0) parts.push(`Mayor mejora: ${hourLabel(best.hour)} (+${best.delta.sales}%).`);
    if (worst && worst !== best && worst.delta.sales < 0) parts.push(`Mayor caída: ${hourLabel(worst.hour)} (${worst.delta.sales}%).`);
    insights.push({
      tone: meanDelta !== null && meanDelta < 0 ? 'warn' : 'good',
      title: `Frente ${versus(compareLabel)}`,
      text: parts.length ? parts.join(' ') : 'Sin cambios relevantes por hora.',
    });
  } else if (compare) {
    insights.push({
      tone: 'info',
      title: `Sin datos en ${compareLabel}`,
      text: 'No hay ventas en ese tramo para comparar. Cuando haya, verás aquí qué horas mejoraron y cuáles cayeron.',
    });
  }

  return insights;
}

// ───────────────────────── Ritmo de tickets ─────────────────────────

const DAY_MIN = 1440;
// Con la caja recién abierta, un solo ticket daría un ritmo disparatado.
const PACE_MIN_MINUTES = 30;
const dayNumber = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const dayIso = (number) => new Date(number * 86400000).toISOString().slice(0, 10);

/**
 * Cuántos tickets salen por hora de operación y por día trabajado.
 *   days      { day: 'YYYY-MM-DD', tickets, hours: [12, 13] }  tickets del día y en qué horas hubo
 *   sessions  { start, end }  turnos de caja en minutos locales desde 1970
 *
 * Las horas son reloj del negocio: dos cajas (o sucursales) abiertas a la vez cuentan una sola vez.
 * Un día sin turno de caja usa las horas en que vendió. El promedio diario no incluye el día de hoy
 * si hay otros días que promediar, porque va a la mitad y lo bajaría.
 */
function buildPace({ days = [], sessions = [], range, today = null }) {
  const first = dayNumber(range.start);
  const last = dayNumber(range.end);
  const sales = new Map();
  for (const row of days) {
    const number = dayNumber(row.day);
    const agg = sales.get(number) || { tickets: 0, hours: new Set() };
    agg.tickets += Number(row.tickets) || 0;
    for (const hour of row.hours || []) agg.hours.add(hour);
    sales.set(number, agg);
  }

  // Minutos abiertos por día, juntando los turnos que se enciman.
  const openMinutes = new Map();
  const openedDays = new Set();
  let until = -Infinity;
  for (const session of [...sessions].sort((a, b) => a.start - b.start)) {
    const opened = Math.floor(session.start / DAY_MIN);
    if (opened >= first && opened <= last) openedDays.add(opened);
    let from = Math.max(session.start, until, first * DAY_MIN);
    const to = Math.min(session.end, (last + 1) * DAY_MIN);
    until = Math.max(until, session.end);
    while (from < to) {
      const number = Math.floor(from / DAY_MIN);
      const stop = Math.min(to, (number + 1) * DAY_MIN);
      openMinutes.set(number, (openMinutes.get(number) || 0) + stop - from);
      from = stop;
    }
  }

  let tickets = 0;
  let minutes = 0;
  for (const value of openMinutes.values()) minutes += value;
  const worked = new Set(openedDays);
  for (const [number, row] of sales) {
    tickets += row.tickets;
    if (openMinutes.has(number)) continue; // con caja: sus horas ya cuentan (o es la madrugada del turno anterior)
    minutes += row.hours.size * 60;
    if (row.tickets > 0) worked.add(number);
  }

  const todayNumber = today ? dayNumber(today) : null;
  const excludesToday = worked.has(todayNumber) && worked.size > 1;
  const counted = [...worked].filter((number) => !(excludesToday && number === todayNumber)).sort((a, b) => a - b);
  const ticketsOf = (number) => sales.get(number)?.tickets || 0;
  const countedTickets = tickets - (excludesToday ? ticketsOf(todayNumber) : 0);
  const best = counted.length > 1 ? counted.reduce((acc, number) => (ticketsOf(number) > ticketsOf(acc) ? number : acc)) : null;
  const low = counted.length > 1 ? counted.reduce((acc, number) => (ticketsOf(number) < ticketsOf(acc) ? number : acc)) : null;
  const pack = (number) => (number === null ? null : { date: dayIso(number), tickets: ticketsOf(number) });

  return {
    tickets,
    hours: round(minutes / 60, 1),
    perHour: minutes >= PACE_MIN_MINUTES ? round(tickets / (minutes / 60), 2) : null,
    days: counted.length,
    dayTickets: countedTickets,
    perDay: counted.length ? round(countedTickets / counted.length, 2) : null,
    excludesToday,
    onlyToday: worked.size === 1 && worked.has(todayNumber),
    best: pack(best),
    low: pack(low),
  };
}

const forBranch = (rows, id) => rows.filter((row) => (Number(row.branchId) || 0) === id);

// ───────────────────────── Armado ─────────────────────────

function minutesLabel(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(Number(minutes))) return null;
  const total = ((Math.round(Number(minutes)) % 1440) + 1440) % 1440;
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  return `${hour % 12 === 0 ? 12 : hour % 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'a.m.' : 'p.m.'}`;
}

function sumRows(rows) {
  return rows.reduce((acc, row) => ({ units: acc.units + row.units, sales: acc.sales + row.sales, tickets: acc.tickets + row.tickets }),
    { units: 0, sales: 0, tickets: 0 });
}

function extremes(rows, classification) {
  const open = classification.hours.filter((info) => info.state === 'open' && info.ratio !== null);
  if (!open.length) return { peak: null, weak: null };
  const peak = open.reduce((best, info) => (info.avg > best.avg ? info : best));
  const weak = open.reduce((best, info) => (info.avg < best.avg ? info : best));
  const pack = (info) => ({ hour: info.hour, label: hourLabel(info.hour), avg: round(info.avg), ratio: round(info.ratio, 2), status: info.status });
  return { peak: pack(peak), weak: open.length > 1 ? pack(weak) : null };
}

function buildBranchRows({ cells, sessionRows, branches, now, liveHour, totalSales, operation, range }) {
  const names = new Map(branches.map((branch) => [Number(branch.id), branch.name]));
  const ids = new Set([...cells.map((cell) => Number(cell.branchId) || 0), ...sessionRows.map((row) => Number(row.branchId) || 0)]);
  const sessions = new Map(sessionRows.map((row) => [Number(row.branchId) || 0, row]));
  const out = [];
  for (const id of ids) {
    const rows = aggregateHours(cells.filter((cell) => (Number(cell.branchId) || 0) === id));
    const totals = sumRows(rows);
    const session = sessions.get(id) || null;
    const bySales = classifyHours(rows, 'sales', { liveHour });
    const byTickets = classifyHours(rows, 'tickets', { liveHour });
    const { peak, weak } = extremes(rows, bySales);
    const openHours = session ? round(session.openHours, 1) : 0;
    const pace = operation
      ? buildPace({ days: forBranch(operation.days, id), sessions: forBranch(operation.sessions, id), range, today: now.date })
      : null;
    out.push({
      id,
      name: id ? (names.get(id) || `Sucursal ${id}`) : 'Sin sucursal asignada',
      sales: round(totals.sales),
      tickets: totals.tickets,
      share: totalSales > 0 ? round((totals.sales / totalSales) * 100, 1) : 0,
      avgTicket: totals.tickets > 0 ? round(totals.sales / totals.tickets) : 0,
      workedDays: session ? session.days : 0,
      openHours,
      salesPerOpenHour: openHours > 0 ? round(totals.sales / openHours) : null,
      ticketsPerHour: pace ? pace.perHour : null,
      ticketsPerDay: pace ? pace.perDay : null,
      opensAt: session ? minutesLabel(session.avgOpenMin) : null,
      closesAt: session ? minutesLabel(session.avgCloseMin) : null,
      peak,
      weak,
      strip: { sales: bySales.hours.map((info) => info.status), tickets: byTickets.hours.map((info) => info.status) },
    });
  }
  return out.sort((a, b) => b.sales - a.sales);
}

function buildHourly({ cells = [], prevCells = null, sessionRows = [], branches = [], range, compare = null, scope = {}, now = {}, operation = null, prevOperation = null }) {
  const rows = aggregateHours(cells);
  const prevRows = prevCells ? aggregateHours(prevCells) : null;
  const liveHour = range.start === range.end && range.end === now.date && Number.isInteger(now.hour) ? now.hour : null;

  const cls = {
    sales: classifyHours(rows, 'sales', { liveHour }),
    tickets: classifyHours(rows, 'tickets', { liveHour }),
  };
  const totals = sumRows(rows);
  const prevTotals = prevRows ? sumRows(prevRows) : null;
  const prevAvailable = Boolean(prevTotals && prevTotals.units > 0 && prevTotals.sales > 0);

  // Promedio por hora abierta de todo el periodo (para comparar contra el anterior).
  const meanAll = totals.units > 0 ? totals.sales / totals.units : 0;
  const prevMeanAll = prevAvailable ? prevTotals.sales / prevTotals.units : 0;
  const meanDelta = prevAvailable ? pctChange(meanAll, prevMeanAll) : null;

  const hours = rows.map((row, index) => {
    const salesInfo = cls.sales.hours[index];
    const ticketsInfo = cls.tickets.hours[index];
    const prev = prevRows ? prevRows[index] : null;
    const prevAvgSales = prev && prev.units > 0 ? prev.sales / prev.units : null;
    const prevAvgTickets = prev && prev.units > 0 ? prev.tickets / prev.units : null;
    const curAvgTickets = row.units > 0 ? row.tickets / row.units : 0;
    return {
      hour: row.hour,
      label: hourLabel(row.hour),
      state: salesInfo.state,
      units: row.units,
      sales: round(row.sales),
      tickets: row.tickets,
      avgTicket: row.tickets > 0 ? round(row.sales / row.tickets) : 0,
      share: totals.sales > 0 ? round((row.sales / totals.sales) * 100, 1) : 0,
      avg: { sales: round(salesInfo.avg), tickets: round(curAvgTickets, 2) },
      ratio: { sales: salesInfo.ratio === null ? null : round(salesInfo.ratio, 2), tickets: ticketsInfo.ratio === null ? null : round(ticketsInfo.ratio, 2) },
      status: { sales: salesInfo.status, tickets: ticketsInfo.status },
      prev: prev ? { units: prev.units, avgSales: prevAvgSales === null ? null : round(prevAvgSales), avgTickets: prevAvgTickets === null ? null : round(prevAvgTickets, 2) } : null,
      delta: {
        sales: row.units > 0 && prevAvgSales ? pctChange(row.sales / row.units, prevAvgSales) : null,
        tickets: row.units > 0 && prevAvgTickets ? pctChange(curAvgTickets, prevAvgTickets) : null,
      },
    };
  });

  const active = hours.filter((row) => row.state === 'open' || row.state === 'live' || row.sales > 0);
  const window = active.length ? { from: active[0].hour, to: active[active.length - 1].hour } : null;

  const bands = buildBands(rows, cls.sales, totals.sales, cls.sales.mean);
  const hourStates = cls.sales.hours.map((info) => info.state);
  const heatmap = buildHeatmap(cells, hourStates, { sales: cls.sales.mean, tickets: cls.tickets.mean }, range);
  const { peak, weak } = extremes(rows, cls.sales);

  const counts = { green: 0, yellow: 0, red: 0 };
  for (const info of cls.sales.hours) if (counts[info.status] !== undefined) counts[info.status] += 1;
  const greenSales = hours.filter((row) => row.status.sales === 'green').reduce((sum, row) => sum + row.sales, 0);

  const sessionTotals = sessionRows.reduce((acc, row) => ({
    days: acc.days + row.days,
    hours: acc.hours + row.openHours,
    openMin: acc.openMin + (row.avgOpenMin === null ? 0 : row.avgOpenMin * row.days),
    openDays: acc.openDays + (row.avgOpenMin === null ? 0 : row.days),
    closeMin: acc.closeMin + (row.avgCloseMin === null ? 0 : row.avgCloseMin * row.closedDays),
    closeDays: acc.closeDays + (row.avgCloseMin === null ? 0 : row.closedDays),
  }), { days: 0, hours: 0, openMin: 0, openDays: 0, closeMin: 0, closeDays: 0 });

  const kpis = {
    totalSales: round(totals.sales),
    totalTickets: totals.tickets,
    avgTicket: totals.tickets > 0 ? round(totals.sales / totals.tickets) : 0,
    openHoursCount: cls.sales.openCount,
    peak,
    weak,
    counts,
    strongShare: totals.sales > 0 ? round((greenSales / totals.sales) * 100, 1) : 0,
    cashOpenHours: round(sessionTotals.hours, 1),
    salesPerOpenHour: sessionTotals.hours > 0 ? round(totals.sales / sessionTotals.hours) : null,
    opensAt: sessionTotals.openDays > 0 ? minutesLabel(sessionTotals.openMin / sessionTotals.openDays) : null,
    closesAt: sessionTotals.closeDays > 0 ? minutesLabel(sessionTotals.closeMin / sessionTotals.closeDays) : null,
    meanPerOpenHour: round(meanAll),
    prevMeanPerOpenHour: prevAvailable ? round(prevMeanAll) : null,
    meanDelta,
  };

  const pace = operation ? buildPace({ ...operation, range, today: now.date }) : null;
  if (pace) {
    const prevPace = prevOperation && compare && prevAvailable ? buildPace({ ...prevOperation, range: compare, today: now.date }) : null;
    pace.perHourDelta = prevPace?.perHour && pace.perHour !== null ? pctChange(pace.perHour, prevPace.perHour) : null;
    // Hoy a medias contra un día completo no se compara.
    pace.perDayDelta = prevPace?.perDay && pace.perDay !== null && !pace.onlyToday ? pctChange(pace.perDay, prevPace.perDay) : null;
  }

  const insights = totals.sales > 0 || totals.units > 0
    ? buildInsights({ hours, bands, openCount: cls.sales.openCount, heatmap, compare, prevAvailable, meanDelta })
    : [];

  const branchRows = buildBranchRows({ cells, sessionRows, branches, now, liveHour, totalSales: totals.sales, operation, range });

  return {
    scope,
    range,
    compare: compare ? { ...compare, available: prevAvailable } : null,
    thresholds: { strong: STRONG_RATIO, weak: WEAK_RATIO, minCoverage: MIN_COVERAGE },
    liveHour,
    hasData: totals.units > 0 || totals.sales > 0,
    window,
    kpis,
    pace,
    hours,
    mean: { sales: round(cls.sales.mean), tickets: round(cls.tickets.mean, 2) },
    bands,
    heatmap,
    insights,
    branchRows,
  };
}

module.exports = {
  MAX_RANGE_DAYS, PERIOD_KEYS, METRICS, STRONG_RATIO, WEAK_RATIO, MIN_COVERAGE, HEATMAP_MIN_DAYS, DOW_LABELS,
  resolveRange, compareRange, hourLabel, spanLabel, minutesLabel,
  aggregateHours, classifyHours, buildBands, buildHeatmap, buildInsights, buildPace, buildHourly,
};
