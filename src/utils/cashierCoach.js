/*
 * Lectura del turno para la propia caja: qué decirle en apertura, operación y cierre.
 * Lógica pura. Todo lo que afirma sale de datos reales (ventas, bitácora y cortes) y el
 * tono es amable: recuerda que el turno queda registrado sin acusar a nadie.
 */

const SLOT_HOURS = 2;
const OPENING_HOURS = 1;
const DEFAULT_SHIFT_HOURS = 8;
const MIN_TICKETS = 6;
const MIN_USUAL_DAYS = 3;
const SHARE_DROP_PTS = 10;
const LOW_CASH_RATIO = 0.75;

const HEADLINES = Object.freeze({
  opening: [
    'Arranca tu turno: cuenta bien tu fondo antes del primer cobro.',
    'Turno nuevo, cuentas claras: cada venta queda a tu nombre y te respalda.',
  ],
  good: [
    '¡Vas muy bien! Tu caja se ve ordenada.',
    'Buen ritmo: así se ve un turno bien cuidado.',
    'Excelente trabajo, lo que registras habla por ti.',
    'Sigue así: tu turno va en verde.',
  ],
  warn: [
    'Vamos bien, sólo cuida estos detalles.',
    'Un momento para revisar tu caja: hay algo que conviene cuidar.',
    'Todavía es buen momento para dejar todo claro antes del corte.',
  ],
  closing: [
    'Se acerca el corte: cuenta el efectivo con calma, billete por billete.',
    'Recta final: revisa tus movimientos antes de cerrar la caja.',
  ],
  closed: ['Turno cerrado. ¡Gracias por tu trabajo de hoy!'],
});

const PHASE_LABELS = Object.freeze({ opening: 'Apertura', operation: 'Operación', closing: 'Cierre', closed: 'Turno cerrado' });

const num = (value) => Number(value) || 0;
const pct = (part, total) => (total > 0 ? Math.round((part / total) * 100) : null);
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function median(values) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  const middle = Math.floor(list.length / 2);
  return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
}

/** Duración normal del turno de esta caja: sirve para saber cuándo ya toca cerrar. */
function typicalShiftHours(durations) {
  const valid = (durations || []).map(Number).filter((hours) => hours > 0.5 && hours < 18);
  return valid.length >= 3 ? median(valid) : DEFAULT_SHIFT_HOURS;
}

function shiftPhase({ session, closedToday, shiftHours }) {
  if (!session) return { phase: closedToday ? 'closed' : 'opening', slot: 0, nextChangeHours: null };
  const hours = Math.max(num(session.hoursOpen), 0);
  const closingAt = Math.max(SLOT_HOURS, shiftHours - 1);
  const phase = hours < OPENING_HOURS ? 'opening' : hours >= closingAt ? 'closing' : 'operation';
  const slot = Math.floor(hours / SLOT_HOURS);
  // El mensaje cambia cada 2 horas y también al pasar de una etapa a la siguiente.
  const marks = [OPENING_HOURS, closingAt, (slot + 1) * SLOT_HOURS].filter((mark) => mark > hours);
  return { phase, slot, nextChangeHours: Math.min(...marks) - hours };
}

/**
 * Cómo va la sucursal a esta hora contra otros días. days: [{ day, weekday, cash, collected, tickets }]
 * Se prefiere el mismo día de la semana; si hay poco historial se usan todos.
 */
function usualAtThisHour(days, today, weekday) {
  const past = (days || []).filter((row) => row.day < today && num(row.collected) > 0);
  const sameWeekday = past.filter((row) => Number(row.weekday) === weekday);
  const pool = sameWeekday.length >= MIN_USUAL_DAYS ? sameWeekday : past;
  if (pool.length < MIN_USUAL_DAYS) return null;
  return {
    days: pool.length,
    sameWeekday: pool === sameWeekday,
    cash: median(pool.map((row) => num(row.cash))),
    cashShare: pct(pool.reduce((sum, row) => sum + num(row.cash), 0), pool.reduce((sum, row) => sum + num(row.collected), 0)),
  };
}

function cashTile({ own, branchToday, usual }) {
  const share = pct(num(own.cash), num(own.collected));
  const tile = { id: 'cash', icon: 'ph-money', title: 'Efectivo', amount: num(own.cash), value: share === null ? null : `${share}% de tus ventas` };
  const tickets = num(own.tickets);
  if (usual && tickets >= MIN_TICKETS && usual.cashShare !== null && share !== null && usual.cashShare - share >= SHARE_DROP_PTS) {
    return { ...tile, tone: 'warn', text: `A esta hora el efectivo suele ser ${usual.cashShare}% de la venta. Confirma que cada cobro quede con su forma de pago correcta.` };
  }
  if (usual && num(branchToday?.tickets) >= MIN_TICKETS && usual.cash > 0) {
    const ratio = num(branchToday.cash) / usual.cash;
    if (ratio < LOW_CASH_RATIO) {
      return { ...tile, tone: 'warn', text: `El efectivo de la sucursal va ${Math.round((1 - ratio) * 100)}% abajo de otros días a esta hora. Cada billete cuenta: regístralo al momento.` };
    }
    if (ratio >= 1) return { ...tile, tone: 'good', text: '¡Muy bien! El efectivo va igual o arriba que otros días a esta hora.' };
    return { ...tile, tone: 'good', text: 'El efectivo va dentro de lo normal para esta hora. Sigue así.' };
  }
  return { ...tile, tone: 'info', text: 'El efectivo es lo primero que se revisa en el corte: cuenta y registra cada billete.' };
}

function counterTile({ id, icon, title, count, clean, idle, flagged, hasSales }) {
  if (count > 0) return { id, icon, title, tone: 'warn', value: String(count), text: flagged };
  return { id, icon, title, tone: hasSales ? 'good' : 'info', value: '0', text: hasSales ? clean : idle };
}

function closeTile({ streak, tolerance, phase }) {
  const s = streak || {};
  const tile = { id: 'closes', icon: 'ph-scales', title: 'Cortes', value: plural(num(s.streak), 'seguido bien', 'seguidos bien') };
  if (phase === 'closing') {
    return { ...tile, tone: 'info', text: s.streak >= 3 ? `Llevas ${s.streak} cortes sin faltante. Cuenta con calma y suma uno más.` : 'Cuenta todo el dinero físico antes de capturar el cierre. Ese corte lleva tu nombre.' };
  }
  if (!s.closes) return { ...tile, value: 'Primer corte', tone: 'info', text: 'Tu primer corte marca tu historial. Hazlo con calma.' };
  if (s.streak >= 3) {
    const goal = s.next ? ` Te faltan ${s.next.remaining} para ser ${s.next.label}.` : '';
    return { ...tile, tone: 'good', text: `¡Bien hecho! ${s.streak} cortes seguidos sin faltante.${goal}` };
  }
  if (s.lastDifference !== null && s.lastDifference < -Math.abs(tolerance)) {
    return { ...tile, tone: 'warn', difference: s.lastDifference, text: 'Tu último corte tuvo faltante. Hoy es buena oportunidad de cerrar exacto.' };
  }
  return { ...tile, tone: 'good', text: 'Tu último corte quedó dentro de lo normal. Vamos por otro igual.' };
}

function buildCoach({ session, closedToday, durations, own, corrections, branchToday, usual, streak, tolerance = 0, variant = 0 }) {
  const { phase, slot, nextChangeHours } = shiftPhase({ session, closedToday, shiftHours: typicalShiftHours(durations) });
  const mine = own || {};
  const fixes = corrections || {};
  const hasSales = num(mine.tickets) > 0;
  const tiles = [
    cashTile({ own: mine, branchToday, usual }),
    counterTile({
      id: 'cancellations', icon: 'ph-x-circle', title: 'Cancelaciones', count: num(mine.cancelled), hasSales,
      clean: '¡Bien hecho! Ninguna cancelación en tu turno.',
      idle: 'Antes de cobrar, confirma el pedido con tu cliente.',
      flagged: 'Cada una queda registrada con hora, monto y motivo.',
    }),
    counterTile({
      id: 'payments', icon: 'ph-arrows-left-right', title: 'Cambios de pago', count: num(fixes.paymentEdits), hasSales,
      clean: 'Ningún cambio de medio de pago. Así se hace.',
      idle: 'Pregunta cómo va a pagar antes de cerrar la venta.',
      flagged: 'La bitácora guarda quién y cuándo cambió cada pago. Confirma el medio antes de cobrar.',
    }),
    counterTile({
      id: 'products', icon: 'ph-package', title: 'Productos quitados', count: num(fixes.productRemovals), hasSales,
      clean: 'Ningún producto quitado de cuentas. ¡Perfecto!',
      idle: 'Captura cada producto antes de entregarlo.',
      flagged: 'Los cambios en cuentas quedan guardados con el antes y el después.',
    }),
    counterTile({
      id: 'reprints', icon: 'ph-printer', title: 'Reimpresiones', count: num(fixes.reprints), hasSales,
      clean: 'Sin reimpresiones: un ticket por cada venta.',
      idle: 'Entrega el ticket en cada venta: es tu comprobante.',
      flagged: 'Cada copia queda marcada como reimpresión y registrada.',
    }),
    closeTile({ streak, tolerance, phase }),
  ];

  const warnings = tiles.filter((tile) => tile.tone === 'warn').length;
  const mood = phase === 'operation' ? (warnings ? 'warn' : 'good') : phase;
  const headlines = HEADLINES[mood];
  return {
    phase,
    phaseLabel: PHASE_LABELS[phase],
    mood,
    warnings,
    headline: headlines[Math.abs(slot + variant) % headlines.length],
    tiles,
    key: `${session?.id || 'sin-caja'}:${phase}:${slot}`,
    refreshInSeconds: nextChangeHours === null ? null : Math.max(60, Math.ceil(nextChangeHours * 3600)),
  };
}

module.exports = { SLOT_HOURS, buildCoach, shiftPhase, typicalShiftHours, usualAtThisHour };
