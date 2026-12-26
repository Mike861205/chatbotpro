/**
 * Núcleo de cálculo del reloj checador.
 *
 * Todo el módulo razona con dos magnitudes distintas y nunca las mezcla:
 *  - duraciones: diferencia de epoch (segundos) entre checadas, exacta y
 *    ajena a husos horarios o cambios de horario de verano;
 *  - comparaciones contra el horario (entradas tarde, salidas antes):
 *    minutos transcurridos desde la medianoche local, que Postgres ya
 *    entrega convertidos a la zona horaria del negocio.
 *
 * Así no hace falta convertir husos horarios en JavaScript.
 */

const PUNCH_TYPES = ['in', 'out', 'break_start', 'break_end'];
const PUNCH_METHODS = ['pin', 'qr', 'biometric', 'photo', 'device', 'manual'];
const PAY_TYPES = ['monthly', 'biweekly', 'weekly', 'daily', 'hourly'];
const GROUPINGS = ['day', 'week', 'biweek', 'month'];

const INCIDENCE_TYPES = Object.freeze({
  falta: { label: 'Falta injustificada', payFactor: 0, countsAbsent: true },
  permiso_sin_goce: { label: 'Permiso sin goce', payFactor: 0, countsAbsent: false },
  permiso_con_goce: { label: 'Permiso con goce', payFactor: 1, countsAbsent: false },
  vacaciones: { label: 'Vacaciones', payFactor: 1, countsAbsent: false },
  incapacidad: { label: 'Incapacidad', payFactor: 0.6, countsAbsent: false },
  descanso: { label: 'Descanso otorgado', payFactor: 0, countsAbsent: false },
  festivo: { label: 'Día festivo', payFactor: 1, countsAbsent: false },
  suspension: { label: 'Suspensión', payFactor: 0, countsAbsent: false },
});

const DEFAULT_CONFIG = Object.freeze({
  standard_daily_hours: 8,
  standard_weekly_hours: 48,          // jornada de la semana (meta de horas)
  goal_biweekly_hours: 0,            // jornada de la quincena; 0 = 2 semanas
  goal_monthly_hours: 0,             // jornada del mes; 0 = 4 semanas
  week_starts_on: 1,                 // 0 domingo … 6 sábado
  late_tolerance_min: 10,
  early_leave_tolerance_min: 10,
  overtime_mode: 'mx_lft',           // mx_lft | flat | none
  overtime_multiplier: 2,            // solo para overtime_mode = flat
  overtime_double_weekly_hours: 9,   // LFT: las primeras 9 h extra semanales van al doble
  overtime_daily_grace_min: 15,      // minutos de cortesía antes de contar tiempo extra
  overtime_max_daily_min: 240,
  rest_day_counts_as_overtime: 1,
  late_mode: 'none',                 // none | per_minute | per_incident | per_day_each_three
  late_amount: 0,
  absence_deduction: 1,              // descontar los días no laborados al personal asalariado
  absence_extra_days: 0,             // días adicionales castigados por cada falta
  sunday_premium: 0,
  sunday_premium_pct: 25,
  holiday_multiplier: 2,
  auto_close_hours: 14,              // cierra turnos olvidados tras N horas
  min_punch_gap_min: 1,              // evita dobles checadas accidentales
  round_minutes: 0,                  // redondeo de la jornada (0 = sin redondeo)
  default_payroll_period: 'biweekly',
  attendance_start_enabled: 0,       // excluir del seguimiento los días anteriores al arranque
  attendance_start_date: '',
  attendance_period_mode: 'calendar', // calendar | closed_30 (31 fuera de metas de quincena/mes)
  attendance_proration_basis: 'period_workdays', // period_workdays | weekly_daily (arranque parcial)
  attendance_reference_workdays: 6,
  allow_open_shift_pay: 0,           // pagar turnos sin salida registrada
  block_early_in: 0,                 // no dejar checar la entrada antes de la hora del horario
  early_in_margin_min: 0,            // minutos de anticipación que sí se permiten
  block_early_out: 0,                // no dejar checar la salida antes de la hora del horario
  early_out_margin_min: 0,
  credit_missing_punch: 0,           // falta entrada o salida: contar la jornada promedio, sin extra
  show_progress_to_employees: 1,     // el empleado ve su avance en el periodo configurado
  warn_late_entry: 1,                // advertir al empleado sobre retardos de entrada
  warn_early_leave: 1,               // advertir al empleado sobre salidas anticipadas
  warning_note: '',                  // nota del negocio que acompaña a las advertencias
});

const WARNING_NOTE_MAX = 160;

/* ─────────────────────────────────────────────
   Helpers básicos
───────────────────────────────────────────── */
const clampNumber = (value, min, max, fallback = 0) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const positiveInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

function normalizePunchType(value) {
  const type = String(value || '').trim().toLowerCase();
  return PUNCH_TYPES.includes(type) ? type : 'in';
}

function normalizePunchMethod(value) {
  const method = String(value || '').trim().toLowerCase();
  return PUNCH_METHODS.includes(method) ? method : 'pin';
}

function normalizePayType(value) {
  const type = String(value || '').trim().toLowerCase();
  return PAY_TYPES.includes(type) ? type : 'monthly';
}

function normalizeGrouping(value) {
  const group = String(value || '').trim().toLowerCase();
  return GROUPINGS.includes(group) ? group : 'day';
}

/** 'HH:MM' → minutos desde medianoche. Devuelve null si no es una hora válida. */
function timeToMinutes(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function minutesToTime(minutes) {
  const total = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))
    && utcToDate(dateToUtc(value)) === value;
}

/** Fechas de negocio: siempre se manipulan como texto YYYY-MM-DD en UTC puro. */
function dateToUtc(dateStr) {
  const [year, month, day] = String(dateStr).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function utcToDate(ms) {
  const date = new Date(ms);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function addDays(dateStr, days) {
  return utcToDate(dateToUtc(dateStr) + days * 86400000);
}

function weekdayOf(dateStr) {
  return new Date(dateToUtc(dateStr)).getUTCDay();
}

function daysBetween(fromDate, toDate) {
  return Math.round((dateToUtc(toDate) - dateToUtc(fromDate)) / 86400000);
}

/** Lista inclusiva de fechas entre dos extremos; tope duro para no explotar en memoria. */
function dateRange(fromDate, toDate, maxDays = 400) {
  const out = [];
  const span = daysBetween(fromDate, toDate);
  if (span < 0) return out;
  for (let i = 0; i <= Math.min(span, maxDays - 1); i++) out.push(addDays(fromDate, i));
  return out;
}

/* ─────────────────────────────────────────────
   Configuración del módulo
───────────────────────────────────────────── */
/** Interruptor 0/1 que respeta el valor por omisión cuando la llave no existe (configs anteriores). */
function flag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return value === 0 || value === false || value === '0' ? 0 : 1;
}

function normalizeConfig(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw || '{}'); } catch { parsed = {}; }
  }
  if (!parsed || typeof parsed !== 'object') parsed = {};

  const weeklyHours = clampNumber(parsed.standard_weekly_hours, 1, 168, DEFAULT_CONFIG.standard_weekly_hours);
  const overtimeMode = ['mx_lft', 'flat', 'none'].includes(parsed.overtime_mode) ? parsed.overtime_mode : DEFAULT_CONFIG.overtime_mode;
  const lateMode = ['none', 'per_minute', 'per_incident', 'per_day_each_three'].includes(parsed.late_mode)
    ? parsed.late_mode
    : DEFAULT_CONFIG.late_mode;

  return {
    standard_daily_hours: clampNumber(parsed.standard_daily_hours, 1, 24, DEFAULT_CONFIG.standard_daily_hours),
    standard_weekly_hours: weeklyHours,
    goal_biweekly_hours: clampNumber(parsed.goal_biweekly_hours, 1, 372, weeklyHours * 2),
    goal_monthly_hours: clampNumber(parsed.goal_monthly_hours, 1, 744, weeklyHours * 4),
    week_starts_on: Math.round(clampNumber(parsed.week_starts_on, 0, 6, DEFAULT_CONFIG.week_starts_on)),
    late_tolerance_min: clampNumber(parsed.late_tolerance_min, 0, 240, DEFAULT_CONFIG.late_tolerance_min),
    early_leave_tolerance_min: clampNumber(parsed.early_leave_tolerance_min, 0, 240, DEFAULT_CONFIG.early_leave_tolerance_min),
    overtime_mode: overtimeMode,
    overtime_multiplier: clampNumber(parsed.overtime_multiplier, 1, 5, DEFAULT_CONFIG.overtime_multiplier),
    overtime_double_weekly_hours: clampNumber(parsed.overtime_double_weekly_hours, 0, 40, DEFAULT_CONFIG.overtime_double_weekly_hours),
    overtime_daily_grace_min: clampNumber(parsed.overtime_daily_grace_min, 0, 240, DEFAULT_CONFIG.overtime_daily_grace_min),
    overtime_max_daily_min: clampNumber(parsed.overtime_max_daily_min, 0, 1440, DEFAULT_CONFIG.overtime_max_daily_min),
    rest_day_counts_as_overtime: parsed.rest_day_counts_as_overtime ? 1 : 0,
    late_mode: lateMode,
    late_amount: clampNumber(parsed.late_amount, 0, 1000000, DEFAULT_CONFIG.late_amount),
    absence_deduction: parsed.absence_deduction === 0 || parsed.absence_deduction === false ? 0 : 1,
    absence_extra_days: clampNumber(parsed.absence_extra_days, 0, 5, DEFAULT_CONFIG.absence_extra_days),
    sunday_premium: parsed.sunday_premium ? 1 : 0,
    sunday_premium_pct: clampNumber(parsed.sunday_premium_pct, 0, 100, DEFAULT_CONFIG.sunday_premium_pct),
    holiday_multiplier: clampNumber(parsed.holiday_multiplier, 1, 5, DEFAULT_CONFIG.holiday_multiplier),
    auto_close_hours: clampNumber(parsed.auto_close_hours, 1, 48, DEFAULT_CONFIG.auto_close_hours),
    min_punch_gap_min: clampNumber(parsed.min_punch_gap_min, 0, 120, DEFAULT_CONFIG.min_punch_gap_min),
    round_minutes: [0, 5, 10, 15, 30].includes(Number(parsed.round_minutes)) ? Number(parsed.round_minutes) : 0,
    default_payroll_period: ['weekly', 'biweekly', 'monthly'].includes(parsed.default_payroll_period)
      ? parsed.default_payroll_period
      : DEFAULT_CONFIG.default_payroll_period,
    attendance_start_enabled: flag(parsed.attendance_start_enabled, DEFAULT_CONFIG.attendance_start_enabled),
    attendance_start_date: isIsoDate(parsed.attendance_start_date) ? parsed.attendance_start_date : '',
    attendance_period_mode: parsed.attendance_period_mode === 'closed_30' ? 'closed_30' : 'calendar',
    attendance_proration_basis: parsed.attendance_proration_basis === 'weekly_daily' ? 'weekly_daily' : 'period_workdays',
    attendance_reference_workdays: Math.round(clampNumber(parsed.attendance_reference_workdays, 1, 7, DEFAULT_CONFIG.attendance_reference_workdays)),
    allow_open_shift_pay: parsed.allow_open_shift_pay ? 1 : 0,
    block_early_in: flag(parsed.block_early_in, DEFAULT_CONFIG.block_early_in),
    early_in_margin_min: Math.round(clampNumber(parsed.early_in_margin_min, 0, 240, DEFAULT_CONFIG.early_in_margin_min)),
    block_early_out: flag(parsed.block_early_out, DEFAULT_CONFIG.block_early_out),
    early_out_margin_min: Math.round(clampNumber(parsed.early_out_margin_min, 0, 240, DEFAULT_CONFIG.early_out_margin_min)),
    credit_missing_punch: flag(parsed.credit_missing_punch, DEFAULT_CONFIG.credit_missing_punch),
    show_progress_to_employees: flag(parsed.show_progress_to_employees, DEFAULT_CONFIG.show_progress_to_employees),
    warn_late_entry: flag(parsed.warn_late_entry, DEFAULT_CONFIG.warn_late_entry),
    warn_early_leave: flag(parsed.warn_early_leave, DEFAULT_CONFIG.warn_early_leave),
    warning_note: String(parsed.warning_note ?? '').replace(/\s+/g, ' ').trim().slice(0, WARNING_NOTE_MAX),
  };
}

/* ─────────────────────────────────────────────
   Tarifas
───────────────────────────────────────────── */
/**
 * Convierte el sueldo contratado a tarifa diaria y por hora.
 * Convención mexicana: el sueldo mensual se divide entre 30 días.
 */
function payRates(employee, config) {
  const payType = normalizePayType(employee?.pay_type);
  const rate = Math.max(0, Number(employee?.pay_rate) || 0);
  const dailyHours = config.standard_daily_hours || 8;

  let dailyRate = 0;
  let hourlyRate = 0;
  switch (payType) {
    case 'hourly':
      hourlyRate = rate;
      dailyRate = rate * dailyHours;
      break;
    case 'daily':
      dailyRate = rate;
      hourlyRate = rate / dailyHours;
      break;
    case 'weekly':
      dailyRate = rate / 7;
      hourlyRate = dailyRate / dailyHours;
      break;
    case 'biweekly':
      dailyRate = rate / 15;
      hourlyRate = dailyRate / dailyHours;
      break;
    case 'monthly':
    default:
      dailyRate = rate / 30;
      hourlyRate = dailyRate / dailyHours;
      break;
  }
  return { payType, rate, dailyRate: round2(dailyRate), hourlyRate: round2(hourlyRate), isSalaried: ['monthly', 'biweekly', 'weekly'].includes(payType) };
}

/* ─────────────────────────────────────────────
   Horarios
───────────────────────────────────────────── */
/**
 * Minutos esperados de un día de horario.
 * Un turno que termina antes de la hora de entrada se interpreta nocturno
 * (cruza la medianoche) y suma 24 h.
 */
function scheduledMinutes(day) {
  if (!day || day.is_rest) return 0;
  const start = timeToMinutes(day.start_time);
  const end = timeToMinutes(day.end_time);
  if (start === null || end === null) return 0;
  const span = end > start ? end - start : end + 1440 - start;
  return Math.max(0, span - Math.max(0, Number(day.break_minutes) || 0));
}

function scheduleDayFor(scheduleMap, scheduleId, dateStr) {
  const schedule = scheduleMap.get(positiveInt(scheduleId));
  if (!schedule) return null;
  return schedule.days[weekdayOf(dateStr)] || null;
}

/** El descanso personal sustituye los descansos de la plantilla sin cambiarla para otros empleados. */
function employeeSchedule(schedule, employee) {
  if (!schedule || employee.rest_weekday === null || employee.rest_weekday === undefined || employee.rest_weekday === '') return schedule;
  const weekday = Number(employee.rest_weekday);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return schedule;
  return { ...schedule, days: Object.fromEntries(Object.entries(schedule.days).map(([key, day]) =>
    [key, { ...day, is_rest: Number(key) === weekday }])) };
}

function measurementEnd(year, month, config) {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return utcToDate(Date.UTC(year, month - 1, config.attendance_period_mode === 'closed_30' ? Math.min(30, last) : last));
}

function outsideMeasurement(date, config, period) {
  return config.attendance_period_mode === 'closed_30' && date.endsWith('-31') && period !== 'week';
}

/* ─────────────────────────────────────────────
   Candados de hora al checar
───────────────────────────────────────────── */
/** Extremos del turno de un día en minutos; la salida de un turno nocturno queda arriba de 1440. */
function shiftBounds(day) {
  if (!day || day.is_rest) return null;
  const start = timeToMinutes(day.start_time);
  const end = timeToMinutes(day.end_time);
  if (start === null || end === null) return null;
  return { start, end: end > start ? end : end + 1440 };
}

/**
 * Motivo por el que todavía no se puede checar, o '' si procede.
 * `dayOffset` son los días entre la jornada y hoy (1 = salida de un turno que empezó ayer).
 * Sin horario o en descanso no hay hora contra la cual bloquear.
 */
function earlyPunchBlock({ type, config, scheduleDay, previousDay = null, nowMinutes, dayOffset = 0 }) {
  const isEntry = type === 'in';
  if (isEntry ? !config.block_early_in : !config.block_early_out) return '';
  const bounds = shiftBounds(scheduleDay);
  if (!bounds || nowMinutes === null || !Number.isFinite(Number(nowMinutes))) return '';
  const now = Number(nowMinutes) + 1440 * dayOffset;
  // Quien llega tarde a un turno nocturno de ayer no está «antes» del turno de hoy.
  if (isEntry) {
    const previous = shiftBounds(previousDay);
    if (previous && previous.end > 1440 && now < previous.end - 1440) return '';
  }
  const limit = (isEntry ? bounds.start : bounds.end) - (isEntry ? config.early_in_margin_min : config.early_out_margin_min);
  if (now >= limit) return '';
  const scheduled = minutesToTime(isEntry ? bounds.start : bounds.end);
  return `Tu ${isEntry ? 'entrada' : 'salida'} es a las ${scheduled}; podrás checarla a partir de las ${minutesToTime(limit)}`;
}

/**
 * Jornada a la que pertenece una salida sin entrada, o null si todavía no procede.
 * Sólo se acepta pasada la mitad del turno, para que un toque equivocado al llegar
 * no cierre el día.
 */
function exitWithoutEntryDate({ today, nowMinutes, scheduleDay, previousDay = null }) {
  const previous = shiftBounds(previousDay);
  if (previous && previous.end > 1440 && Number(nowMinutes) <= previous.end - 1440 + 240) return addDays(today, -1);
  const bounds = shiftBounds(scheduleDay);
  if (bounds && Number(nowMinutes) < (bounds.start + bounds.end) / 2) return null;
  return today;
}

/* ─────────────────────────────────────────────
   Jornada: emparejado de checadas
───────────────────────────────────────────── */
/**
 * Convierte la secuencia cronológica de checadas de un día en minutos
 * trabajados y de descanso. Tolera secuencias incompletas (salida sin
 * entrada, turnos sin cerrar) porque en campo siempre ocurren.
 *
 * `punches` deben venir ordenadas ascendentemente y traer `epoch` (segundos).
 */
function buildDaySessions(punches, config, nowEpoch = Math.floor(Date.now() / 1000)) {
  const sessions = [];
  const autoCloseSeconds = config.auto_close_hours * 3600;
  let workedSeconds = 0;
  let breakSeconds = 0;
  let openIn = null;
  let openBreak = null;
  let openShift = false;
  let missingOut = false;

  for (const punch of punches) {
    if (punch.status && punch.status !== 'valid') continue;
    const epoch = Number(punch.epoch);
    if (!Number.isFinite(epoch)) continue;

    switch (normalizePunchType(punch.punch_type)) {
      case 'in':
        // Dos entradas seguidas: la segunda abre un turno nuevo y la primera
        // queda sin salida, así que se cierra con el tope de auto-cierre.
        if (openIn !== null) {
          const capped = Math.min(epoch, openIn + autoCloseSeconds);
          workedSeconds += Math.max(0, capped - openIn);
          sessions.push({ in: openIn, out: capped, auto_closed: true });
          missingOut = true;
        }
        openIn = epoch;
        break;
      case 'out':
        if (openIn !== null) {
          workedSeconds += Math.max(0, epoch - openIn);
          sessions.push({ in: openIn, out: epoch, auto_closed: false });
          openIn = null;
        }
        if (openBreak !== null) {
          breakSeconds += Math.max(0, epoch - openBreak);
          openBreak = null;
        }
        break;
      case 'break_start':
        if (openIn !== null) {
          workedSeconds += Math.max(0, epoch - openIn);
          sessions.push({ in: openIn, out: epoch, auto_closed: false });
          openIn = null;
        }
        if (openBreak === null) openBreak = epoch;
        break;
      case 'break_end':
        if (openBreak !== null) {
          breakSeconds += Math.max(0, epoch - openBreak);
          openBreak = null;
        }
        if (openIn === null) openIn = epoch;
        break;
      default:
        break;
    }
  }

  if (openIn !== null) {
    openShift = true;
    const limit = Math.min(nowEpoch, openIn + autoCloseSeconds);
    if (limit > openIn && config.allow_open_shift_pay) {
      workedSeconds += limit - openIn;
      sessions.push({ in: openIn, out: limit, auto_closed: true });
    } else {
      sessions.push({ in: openIn, out: null, auto_closed: false });
      missingOut = true;
    }
  }
  if (openBreak !== null) {
    const limit = Math.min(nowEpoch, openBreak + autoCloseSeconds);
    breakSeconds += Math.max(0, limit - openBreak);
  }

  let workedMinutes = Math.round(workedSeconds / 60);
  if (config.round_minutes > 0) {
    workedMinutes = Math.round(workedMinutes / config.round_minutes) * config.round_minutes;
  }

  return {
    sessions,
    worked_minutes: workedMinutes,
    break_minutes: Math.round(breakSeconds / 60),
    open_shift: openShift,
    missing_out: missingOut,
  };
}

/* ─────────────────────────────────────────────
   Resumen diario
───────────────────────────────────────────── */
/**
 * Estado del día: trabajado, falta, descanso, incidencia o sin horario.
 * Devuelve siempre la misma forma para que el front renderice sin ramificar.
 */
/**
 * Un día programado sin checadas sólo es falta cuando ya transcurrió:
 * - días posteriores a hoy → `pendiente`;
 * - hoy, antes de la entrada (más tolerancia) → `pendiente`;
 * - hoy, ya pasada la entrada pero antes de la salida → `sin_entrada` (aún puede llegar);
 * - hoy, pasada la hora de salida → falta. Un turno nocturno no se da por perdido el mismo día.
 * Sin `today` todo el rango se considera transcurrido (comportamiento histórico).
 */
function pendingStatus({ date, scheduleDay, config, today, nowMinutes }) {
  if (!isIsoDate(today) || date < today) return '';
  if (date > today) return 'pendiente';
  const start = timeToMinutes(scheduleDay?.start_time);
  const end = timeToMinutes(scheduleDay?.end_time);
  if (start === null || end === null || nowMinutes === null || !Number.isFinite(Number(nowMinutes))) return '';
  const now = Number(nowMinutes);
  const crossesMidnight = end <= start;
  if (!crossesMidnight && now >= end) return '';
  return now > start + config.late_tolerance_min ? 'sin_entrada' : 'pendiente';
}

function summarizeDay({ date, punches = [], scheduleDay = null, incidence = null, config, nowEpoch, today = '', nowMinutes = null, averageMinutes = 0 }) {
  const plannedMinutes = scheduledMinutes(scheduleDay);
  const trackingActive = !config.attendance_start_enabled || !isIsoDate(config.attendance_start_date)
    || date >= config.attendance_start_date;
  let recorded = null;
  if (!trackingActive) {
    // Conservar las checadas para consulta sin incorporarlas a metas ni nómina.
    const valid = punches.filter((punch) => !punch.status || punch.status === 'valid');
    if (valid.length) {
      const sessions = buildDaySessions(valid, config, nowEpoch);
      const entry = valid.find((punch) => normalizePunchType(punch.punch_type) === 'in');
      const exit = [...valid].reverse().find((punch) => normalizePunchType(punch.punch_type) === 'out');
      recorded = {
        first_in: entry?.punched_at || null,
        first_in_minutes: entry ? Number(entry.local_minutes) : null,
        last_out: exit?.punched_at || null,
        last_out_minutes: exit ? Number(exit.local_minutes) : null,
        worked_minutes: sessions.worked_minutes,
        break_minutes: sessions.break_minutes,
        open_shift: sessions.open_shift,
      };
    }
    punches = [];
    scheduleDay = null;
    incidence = null;
  }
  const sessionData = buildDaySessions(punches, config, nowEpoch);
  const expectedMinutes = scheduledMinutes(scheduleDay);
  const isRest = !scheduleDay || Boolean(scheduleDay.is_rest);
  const validPunches = punches.filter((punch) => !punch.status || punch.status === 'valid');
  const firstIn = validPunches.find((punch) => normalizePunchType(punch.punch_type) === 'in') || null;
  const lastOut = [...validPunches].reverse().find((punch) => normalizePunchType(punch.punch_type) === 'out') || null;

  let lateMinutes = 0;
  let earlyLeaveMinutes = 0;
  if (!isRest && scheduleDay) {
    const startMinutes = timeToMinutes(scheduleDay.start_time);
    const endMinutes = timeToMinutes(scheduleDay.end_time);
    if (startMinutes !== null && firstIn && Number.isFinite(Number(firstIn.local_minutes))) {
      const delta = Number(firstIn.local_minutes) - startMinutes;
      // Una entrada muy anterior a la hora pactada no es retardo negativo.
      if (delta > config.late_tolerance_min) lateMinutes = Math.round(delta);
    }
    if (endMinutes !== null && lastOut && Number.isFinite(Number(lastOut.local_minutes)) && !sessionData.open_shift) {
      // En turnos nocturnos la salida cae en el día siguiente: no es salida anticipada.
      const crossesMidnight = startMinutes !== null && endMinutes <= startMinutes;
      if (!crossesMidnight) {
        const delta = endMinutes - Number(lastOut.local_minutes);
        if (delta > config.early_leave_tolerance_min) earlyLeaveMinutes = Math.round(delta);
      }
    }
  }

  // Tiempo extra diario: lo que excede la jornada pactada más la cortesía.
  let overtimeMinutes = 0;
  if (config.overtime_mode !== 'none') {
    if (expectedMinutes > 0) {
      const excess = sessionData.worked_minutes - expectedMinutes - config.overtime_daily_grace_min;
      if (excess > 0) overtimeMinutes = excess;
    } else if (isRest && config.rest_day_counts_as_overtime && sessionData.worked_minutes > 0) {
      overtimeMinutes = sessionData.worked_minutes;
    }
    if (config.overtime_max_daily_min > 0) overtimeMinutes = Math.min(overtimeMinutes, config.overtime_max_daily_min);
  }

  // Falta la entrada o la salida: el día vale la jornada promedio, ni más ni menos.
  // Un turno todavía dentro del auto-cierre no se da por olvidado.
  let missingPunch = '';
  if (config.credit_missing_punch && averageMinutes > 0) {
    if (!firstIn && lastOut) missingPunch = 'in';
    else if (firstIn && !lastOut && (nowEpoch ?? Math.floor(Date.now() / 1000)) - Number(firstIn.epoch) >= config.auto_close_hours * 3600) missingPunch = 'out';
  }
  const workedMinutes = missingPunch ? Math.round(averageMinutes) : sessionData.worked_minutes;
  if (missingPunch) overtimeMinutes = 0;

  const incidenceType = incidence ? String(incidence.incidence_type || 'falta') : '';
  const incidenceMeta = INCIDENCE_TYPES[incidenceType] || null;
  const payFactor = incidence
    ? clampNumber(incidence.pay_factor, 0, 2, incidenceMeta?.payFactor ?? 0)
    : 0;

  let status = 'sin_horario';
  let pending = '';
  // Una entrada registrada nunca es falta, aunque el turno siga abierto o sin salida.
  if (workedMinutes > 0 || firstIn) status = 'trabajado';
  else if (incidence) status = incidenceType;
  else if (isRest) status = 'descanso';
  else if (expectedMinutes > 0) {
    pending = pendingStatus({ date, scheduleDay, config, today, nowMinutes });
    status = pending || 'falta';
  }

  return {
    date,
    tracking_active: trackingActive,
    recorded,
    planned_minutes: plannedMinutes,
    weekday: weekdayOf(date),
    is_rest: isRest,
    expected_minutes: expectedMinutes,
    worked_minutes: workedMinutes,
    break_minutes: sessionData.break_minutes,
    overtime_minutes: overtimeMinutes,
    regular_minutes: Math.max(0, workedMinutes - overtimeMinutes),
    late_minutes: lateMinutes,
    early_leave_minutes: earlyLeaveMinutes,
    balance_minutes: workedMinutes - expectedMinutes,
    missing_punch: missingPunch,
    first_in: firstIn ? firstIn.punched_at : null,
    first_in_minutes: firstIn ? Number(firstIn.local_minutes) : null,
    last_out: lastOut ? lastOut.punched_at : null,
    last_out_minutes: lastOut ? Number(lastOut.local_minutes) : null,
    open_shift: missingPunch ? false : sessionData.open_shift,
    missing_out: sessionData.missing_out,
    punch_count: validPunches.length,
    schedule: scheduleDay ? { start: scheduleDay.start_time, end: scheduleDay.end_time, break_minutes: Number(scheduleDay.break_minutes) || 0 } : null,
    incidence: incidence
      ? { id: incidence.id, type: incidenceType, label: incidenceMeta?.label || incidenceType, pay_factor: payFactor, notes: incidence.notes || '' }
      : null,
    counts_absent: Boolean(!pending && !firstIn && !isRest && expectedMinutes > 0 && workedMinutes === 0 && (!incidence || incidenceMeta?.countsAbsent)),
    pending: Boolean(pending),
    status: trackingActive ? status : 'antes_inicio',
  };
}

/* ─────────────────────────────────────────────
   Tiempo extra semanal (LFT: 9 h al doble, el resto al triple)
───────────────────────────────────────────── */
function weekKeyFor(dateStr, weekStartsOn) {
  const weekday = weekdayOf(dateStr);
  const offset = (weekday - weekStartsOn + 7) % 7;
  return addDays(dateStr, -offset);
}

/**
 * Reparte el tiempo extra de cada día entre tarifa doble y triple según el
 * acumulado de su semana. En modo `flat` todo se paga al mismo múltiplo.
 */
function splitOvertime(days, config) {
  const doubleCapMinutes = config.overtime_double_weekly_hours * 60;
  const weeklyUsed = new Map();
  let doubleMinutes = 0;
  let tripleMinutes = 0;

  for (const day of days) {
    if (!day.overtime_minutes) {
      day.double_overtime_minutes = 0;
      day.triple_overtime_minutes = 0;
      continue;
    }
    if (config.overtime_mode === 'flat') {
      day.double_overtime_minutes = day.overtime_minutes;
      day.triple_overtime_minutes = 0;
      doubleMinutes += day.overtime_minutes;
      continue;
    }
    const key = weekKeyFor(day.date, config.week_starts_on);
    const used = weeklyUsed.get(key) || 0;
    const atDouble = Math.max(0, Math.min(day.overtime_minutes, doubleCapMinutes - used));
    const atTriple = day.overtime_minutes - atDouble;
    weeklyUsed.set(key, used + day.overtime_minutes);
    day.double_overtime_minutes = atDouble;
    day.triple_overtime_minutes = atTriple;
    doubleMinutes += atDouble;
    tripleMinutes += atTriple;
  }

  return { doubleMinutes, tripleMinutes };
}

/* ─────────────────────────────────────────────
   Agrupación de horas por periodo
───────────────────────────────────────────── */
function bucketFor(dateStr, grouping, config) {
  switch (grouping) {
    case 'week': {
      const start = weekKeyFor(dateStr, config.week_starts_on);
      return { key: start, label: `Semana del ${formatShort(start)}`, start, end: addDays(start, 6) };
    }
    case 'biweek': {
      const [year, month, day] = dateStr.split('-').map(Number);
      const firstHalf = day <= 15;
      const start = `${year}-${String(month).padStart(2, '0')}-${firstHalf ? '01' : '16'}`;
      const end = firstHalf
        ? `${year}-${String(month).padStart(2, '0')}-15`
        : measurementEnd(year, month, config);
      return { key: start, label: `${firstHalf ? '1ª' : '2ª'} quincena ${monthLabel(month)} ${year}`, start, end };
    }
    case 'month': {
      const [year, month] = dateStr.split('-').map(Number);
      const start = `${year}-${String(month).padStart(2, '0')}-01`;
      return { key: start, label: `${monthLabel(month)} ${year}`, start, end: measurementEnd(year, month, config) };
    }
    case 'day':
    default:
      return { key: dateStr, label: formatShort(dateStr), start: dateStr, end: dateStr };
  }
}

const MONTH_LABELS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
function monthLabel(month) {
  return MONTH_LABELS[Math.max(0, Math.min(11, Number(month) - 1))];
}
function formatShort(dateStr) {
  const [year, month, day] = String(dateStr).split('-');
  return `${day}/${month}/${year}`;
}

function emptyTotals() {
  return {
    expected_minutes: 0,
    worked_minutes: 0,
    regular_minutes: 0,
    break_minutes: 0,
    overtime_minutes: 0,
    double_overtime_minutes: 0,
    triple_overtime_minutes: 0,
    late_minutes: 0,
    early_leave_minutes: 0,
    late_count: 0,
    early_leave_count: 0,
    worked_days: 0,
    scheduled_days: 0,
    absent_days: 0,
    rest_days: 0,
    incidence_days: 0,
    open_shifts: 0,
  };
}

function accumulate(totals, day) {
  if (day.tracking_active === false) return totals;
  totals.expected_minutes += day.expected_minutes;
  totals.worked_minutes += day.worked_minutes;
  totals.regular_minutes += day.regular_minutes;
  totals.break_minutes += day.break_minutes;
  totals.overtime_minutes += day.overtime_minutes;
  totals.double_overtime_minutes += day.double_overtime_minutes || 0;
  totals.triple_overtime_minutes += day.triple_overtime_minutes || 0;
  totals.late_minutes += day.late_minutes;
  totals.early_leave_minutes += day.early_leave_minutes;
  if (day.late_minutes > 0) totals.late_count += 1;
  if (day.early_leave_minutes > 0) totals.early_leave_count += 1;
  if (day.worked_minutes > 0) totals.worked_days += 1;
  if (day.expected_minutes > 0) totals.scheduled_days += 1;
  if (day.counts_absent) totals.absent_days += 1;
  if (day.is_rest) totals.rest_days += 1;
  if (day.incidence) totals.incidence_days += 1;
  if (day.open_shift) totals.open_shifts += 1;
  return totals;
}

/**
 * Construye la asistencia completa de un rango: días, cubetas de agrupación y
 * totales por empleado. Es la fuente única que alimentan reportes y nómina.
 */
function buildAttendance({
  employees = [],
  punches = [],
  schedules = [],
  incidences = [],
  config,
  from,
  to,
  grouping = 'day',
  nowEpoch = Math.floor(Date.now() / 1000),
  today = '',
  nowMinutes = null,
}) {
  const cfg = normalizeConfig(config);
  // Sin «hoy» explícito el rango se considera transcurrido completo.
  const progressToday = isIsoDate(today) ? today : to;
  const goal = periodGoal(from, to, cfg);
  const group = normalizeGrouping(grouping);
  const dates = dateRange(from, to);

  const scheduleMap = new Map();
  for (const schedule of schedules) {
    scheduleMap.set(Number(schedule.id), {
      id: Number(schedule.id),
      name: schedule.name,
      color: schedule.color,
      days: schedule.days || {},
    });
  }

  const punchesByEmployeeDate = new Map();
  for (const punch of punches) {
    const key = `${punch.employee_id}|${punch.business_date}`;
    if (!punchesByEmployeeDate.has(key)) punchesByEmployeeDate.set(key, []);
    punchesByEmployeeDate.get(key).push(punch);
  }
  for (const list of punchesByEmployeeDate.values()) list.sort((a, b) => Number(a.epoch) - Number(b.epoch));

  // Una incidencia cubre un rango; se expande a un índice por empleado y día.
  const incidenceByEmployeeDate = new Map();
  for (const incidence of incidences) {
    for (const date of dateRange(incidence.date_from, incidence.date_to, 400)) {
      if (date < from || date > to) continue;
      const employeeKey = positiveInt(incidence.employee_id) || 'all';
      incidenceByEmployeeDate.set(`${employeeKey}|${date}`, incidence);
    }
  }

  const rows = employees.map((employee) => {
    const employeeId = Number(employee.id);
    const personalSchedule = employeeSchedule(scheduleMap.get(positiveInt(employee.schedule_id)), employee);
    const personalSchedules = new Map(scheduleMap);
    if (personalSchedule) personalSchedules.set(positiveInt(employee.schedule_id), personalSchedule);
    const referencePeriod = goal.period === 'custom' || goal.period === 'day' ? measurementPeriod(cfg).preset : goal.period;
    // Jornada promedio de cada día: la meta del periodo entre sus días laborables.
    const workDaysPerWeek = scheduleWorkDays(personalSchedule);
    const averages = cfg.credit_missing_punch
      ? averageDailyMinutes(dates, cfg, personalSchedules, employee.schedule_id, workDaysPerWeek)
      : null;
    const days = dates.map((date) => {
      const incidence = incidenceByEmployeeDate.get(`${employeeId}|${date}`)
        || incidenceByEmployeeDate.get(`all|${date}`)
        || null;
      const day = summarizeDay({
        date,
        punches: punchesByEmployeeDate.get(`${employeeId}|${date}`) || [],
        scheduleDay: scheduleDayFor(personalSchedules, employee.schedule_id, date),
        incidence,
        config: cfg,
        nowEpoch,
        today: isIsoDate(today) ? today : '',
        nowMinutes,
        averageMinutes: averages?.get(date) || 0,
      });
      day.measurement_active = !outsideMeasurement(date, cfg, referencePeriod);
      if (!day.measurement_active) {
        day.counts_absent = false;
        day.late_minutes = 0;
        day.early_leave_minutes = 0;
        if (!day.first_in) day.status = day.tracking_active === false ? 'antes_inicio' : 'fuera_medicion';
      }
      return day;
    });

    const overtime = splitOvertime(days, cfg);
    const totals = days.reduce(accumulate, emptyTotals());
    const goalPlan = goal.minutes === null || cfg.attendance_proration_basis === 'weekly_daily'
      ? periodDailyGoals(days, cfg, personalSchedules, employee.schedule_id, workDaysPerWeek, goal.minutes === null ? null : goal.period)
      : null;
    const progress = hoursProgress(days, cfg, { today: progressToday, workDaysPerWeek, periodGoalMinutes: goal.minutes,
      dailyGoals: goalPlan?.days || null, goalCalculation: goalPlan?.calculation || null });

    const bucketMap = new Map();
    for (const day of days) {
      const bucket = day.measurement_active === false
        ? { key: `${day.date}:outside`, label: `${formatShort(day.date)} · fuera de medición`, start: day.date, end: day.date }
        : bucketFor(day.date, group, cfg);
      if (!bucketMap.has(bucket.key)) {
        bucketMap.set(bucket.key, { ...bucket, totals: emptyTotals(), days: [] });
      }
      const entry = bucketMap.get(bucket.key);
      accumulate(entry.totals, day);
      entry.days.push(day.date);
    }

    return {
      employee: {
        id: employeeId,
        name: employee.name,
        emp_code: employee.emp_code || '',
        position: employee.position || '',
        branch_id: employee.branch_id || null,
        branch_name: employee.branch_name || '',
        avatar_color: employee.avatar_color || '#6c47ff',
        photo_url: employee.photo_url || '',
        schedule_id: employee.schedule_id || null,
        rest_weekday: employee.rest_weekday ?? null,
        schedule_name: scheduleMap.get(positiveInt(employee.schedule_id))?.name || '',
        pay_type: normalizePayType(employee.pay_type),
        pay_rate: Number(employee.pay_rate) || 0,
      },
      days,
      buckets: [...bucketMap.values()],
      totals: { ...totals, double_overtime_minutes: overtime.doubleMinutes, triple_overtime_minutes: overtime.tripleMinutes },
      progress,
    };
  });

  const grandTotals = rows.reduce((acc, row) => {
    for (const key of Object.keys(acc)) acc[key] += row.totals[key] || 0;
    return acc;
  }, emptyTotals());

  return {
    from, to, today: progressToday, grouping: group, config: cfg, period_goal: goal, rows, totals: grandTotals,
    measurement_period: measurementPeriod(cfg).preset,
    tracking: { enabled: Boolean(cfg.attendance_start_enabled), start_date: cfg.attendance_start_date, period_mode: cfg.attendance_period_mode },
  };
}

/* ─────────────────────────────────────────────
   Avance contra la jornada semanal
───────────────────────────────────────────── */
const PERIOD_LABELS = { week: 'semana', biweek: 'quincena', month: 'mes', day: 'día', custom: 'periodo' };

/**
 * Jornada que aplica al rango consultado. Una semana completa (según el día de inicio
 * configurado), una quincena (1–15 o 16–fin) o un mes completo usan la jornada que el
 * negocio configuró para ese periodo; cualquier otro rango (un día, un rango libre) se
 * prorratea desde el periodo de referencia del negocio y `minutes` queda en null.
 */
function periodGoal(from, to, config) {
  const cfg = normalizeConfig(config);
  const weekly = Math.round(cfg.standard_weekly_hours * 60);
  const base = { weekly_minutes: weekly };
  if (!isIsoDate(from) || !isIsoDate(to)) return { ...base, period: 'custom', label: PERIOD_LABELS.custom, minutes: null };
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
  const [toYear, toMonth, toDay] = to.split('-').map(Number);
  const sameMonth = fromYear === toYear && fromMonth === toMonth;
  const lastDay = Number(measurementEnd(toYear, toMonth, cfg).slice(-2));
  const closesPeriod = toDay === lastDay || (cfg.attendance_period_mode === 'closed_30' && toDay === 31);
  const make = (period, hours) => ({ ...base, period, label: PERIOD_LABELS[period], minutes: Math.round(hours * 60) });

  if (daysBetween(from, to) === 6 && weekdayOf(from) === cfg.week_starts_on) return make('week', cfg.standard_weekly_hours);
  if (sameMonth && fromDay === 1 && closesPeriod) return make('month', cfg.goal_monthly_hours);
  if (sameMonth && ((fromDay === 1 && toDay === 15) || (fromDay === 16 && closesPeriod))) return make('biweek', cfg.goal_biweekly_hours);
  const period = from === to ? 'day' : 'custom';
  const reference = measurementPeriod(cfg);
  const referenceHours = { week: cfg.standard_weekly_hours, biweek: cfg.goal_biweekly_hours, month: cfg.goal_monthly_hours }[reference.preset];
  return { ...base, period, label: PERIOD_LABELS[period], minutes: null,
    reference_period: reference.preset, reference_label: reference.label, reference_minutes: Math.round(referenceHours * 60) };
}

/** Valor diario anclado al periodo completo; el arranque admite una base semanal configurable. */
function periodDailyGoals(days, config, scheduleMap, scheduleId, workDaysPerWeek, fullPeriod = null) {
  const reference = fullPeriod || measurementPeriod(config).preset;
  const minutes = Math.round({ week: config.standard_weekly_hours, biweek: config.goal_biweekly_hours, month: config.goal_monthly_hours }[reference] * 60);
  const weeklyMinutes = Math.round(config.standard_weekly_hours * 60);
  const weeklyDaily = weeklyMinutes / config.attendance_reference_workdays;
  const cache = new Map();
  const dailyGoals = new Map(days.map((day) => {
    if (outsideMeasurement(day.date, config, reference)) return [day.date, 0];
    const range = periodPreset(reference, day.date, config);
    if (!cache.has(range.from)) {
      const planned = dateRange(range.from, range.to).filter((date) => !workDaysPerWeek
        || scheduledMinutes(scheduleDayFor(scheduleMap, scheduleId, date)) > 0);
      const weeklyStart = config.attendance_proration_basis === 'weekly_daily' && config.attendance_start_enabled
        && isIsoDate(config.attendance_start_date) && config.attendance_start_date > range.from && config.attendance_start_date <= range.to;
      const remainingDays = planned.filter((date) => date >= config.attendance_start_date).length;
      const perDay = weeklyStart
        ? (remainingDays ? Math.min(weeklyDaily, minutes / remainingDays) : 0)
        : (planned.length ? minutes / planned.length : 0);
      cache.set(range.from, { perDay, calculation: weeklyStart ? {
        basis: 'weekly_daily', period_minutes: minutes, reference_weekly_minutes: weeklyMinutes,
        reference_work_days: config.attendance_reference_workdays, reference_daily_minutes: weeklyDaily,
        applied_daily_minutes: perDay, capped_to_period: perDay < weeklyDaily,
      } : { basis: fullPeriod ? 'period_goal' : 'calendar_reference', period_minutes: fullPeriod ? minutes : null } });
    }
    return [day.date, cache.get(range.from).perDay];
  }));
  return { days: dailyGoals, calculation: config.attendance_proration_basis === 'weekly_daily' && cache.size === 1
    ? [...cache.values()][0].calculation : null };
}

/**
 * Jornada promedio de un día: horas del periodo de medición (semana, quincena o mes) entre los
 * días laborables de ese periodo. Sin horario no se sabe cuáles son, así que se usan las horas
 * semanales entre los días de referencia.
 */
function averageDailyMinutes(dates, config, scheduleMap, scheduleId, workDaysPerWeek) {
  if (!workDaysPerWeek) {
    const perDay = (config.standard_weekly_hours * 60) / config.attendance_reference_workdays;
    return new Map(dates.map((date) => [date, perDay]));
  }
  // El 31 fuera de medición no tiene meta propia: vale lo mismo que el 30.
  const measured = dates.map((date) => ({ date: outsideMeasurement(date, config, measurementPeriod(config).preset) ? addDays(date, -1) : date }));
  const goals = periodDailyGoals(measured, config, scheduleMap, scheduleId, workDaysPerWeek).days;
  return new Map(dates.map((date, index) => [date, goals.get(measured[index].date) || 0]));
}

/** Días de la semana con jornada programada en el horario del empleado (0 si no tiene horario). */
function scheduleWorkDays(schedule) {
  if (!schedule) return 0;
  let count = 0;
  for (let weekday = 0; weekday < 7; weekday++) {
    if (scheduledMinutes(schedule.days?.[weekday]) > 0) count += 1;
  }
  return count;
}

/**
 * Avance de las horas trabajadas contra la jornada semanal configurada
 * (`standard_weekly_hours`, p. ej. 48 o 46 h). La meta semanal se reparte
 * entre los días laborables del horario del empleado, así un rango de un día,
 * una semana o una quincena tiene una meta proporcional y comparable.
 *
 * - Los días cubiertos por una incidencia sin horas trabajadas (vacaciones,
 *   incapacidad, festivo…) no suman a la meta.
 * - Sin horario asignado la meta se reparte entre los 7 días del calendario.
 * - `pace_minutes` es lo que debería llevar acumulado al cierre de `today`;
 *   compararlo contra lo trabajado da el ritmo (adelantado, en ritmo, atrasado).
 */
function hoursProgress(days, config, { today, workDaysPerWeek = 0, periodGoalMinutes = null, dailyGoals = null, goalCalculation = null } = {}) {
  const weeklyGoal = Math.round((Number(config.standard_weekly_hours) || 0) * 60);
  const coveredByIncidence = (day) => Boolean(day.incidence) && day.worked_minutes === 0;
  const workingDay = (day) => (workDaysPerWeek > 0 ? (day.planned_minutes ?? day.expected_minutes) > 0 : true);
  // Con jornada del periodo (semana/quincena/mes configurada) ésta se reparte entre los días
  // laborables del rango; si no, cada día laborable vale su parte de la jornada semanal.
  const measuredDays = days.filter((day) => day.measurement_active !== false);
  const baseDays = measuredDays.filter(workingDay).length;
  const perDay = Number.isFinite(periodGoalMinutes) && periodGoalMinutes > 0 && baseDays > 0
    ? periodGoalMinutes / baseDays
    : weeklyGoal / (workDaysPerWeek > 0 ? workDaysPerWeek : 7);
  const goalDays = measuredDays.filter((day) => day.tracking_active !== false && workingDay(day) && !coveredByIncidence(day));
  const trackingDays = measuredDays.filter((day) => day.tracking_active !== false);
  const goalForDay = (day) => dailyGoals?.get(day.date) ?? perDay;
  const sumGoal = (list) => list.reduce((sum, day) => sum + goalForDay(day), 0);
  const cutoff = isIsoDate(today) ? today : (days[days.length - 1]?.date || '');

  const worked = measuredDays.reduce((sum, day) => sum + (day.tracking_active === false ? 0 : (Number(day.worked_minutes) || 0)), 0);
  const goal = Math.round(sumGoal(goalDays));
  const pace = Math.round(sumGoal(goalDays.filter((day) => day.date <= cutoff)));
  const paceBeforeToday = Math.round(sumGoal(goalDays.filter((day) => day.date < cutoff)));
  const remaining = Math.max(0, goal - worked);
  // Días en los que aún puede reponer: los futuros y hoy, si todavía no cubre su parte del día.
  const daysLeft = goalDays.filter((day) => (
    day.date > cutoff || (day.date === cutoff && day.worked_minutes < goalForDay(day))
  )).length;

  let status = 'none';
  if (goal > 0) {
    if (config.attendance_start_enabled && config.attendance_start_date > cutoff) status = 'pending';
    else if (worked >= goal) status = 'done';
    else if (worked >= pace) status = 'ahead';
    else if (worked >= paceBeforeToday) status = 'on_track';
    else status = 'behind';
  }
  const percentOf = (value) => (goal > 0 ? Math.round((value / goal) * 1000) / 10 : 0);

  return {
    weekly_goal_minutes: weeklyGoal,
    per_day_goal_minutes: Math.round(dailyGoals && goalDays.length ? sumGoal(goalDays) / goalDays.length : perDay),
    work_days_per_week: workDaysPerWeek,
    goal_days: goalDays.length,
    goal_minutes: goal,
    worked_minutes: worked,
    pace_minutes: pace,
    percent: percentOf(worked),
    pace_percent: percentOf(pace),
    remaining_minutes: remaining,
    extra_minutes: Math.max(0, worked - goal),
    days_left: daysLeft,
    needed_per_day_minutes: daysLeft > 0 ? Math.ceil(remaining / daysLeft) : 0,
    // Horas que programa el horario en esos mismos días, para compararlas con la meta del negocio.
    scheduled_minutes: goalDays.reduce((sum, day) => sum + (Number(day.expected_minutes) || 0), 0),
    calculation: {
      basis: dailyGoals ? 'calendar_reference' : 'period_goal',
      period_minutes: Number.isFinite(periodGoalMinutes) ? periodGoalMinutes : null,
      ...goalCalculation,
      calendar_days: days.length,
      period_work_days: baseDays,
      period_rest_days: measuredDays.length - baseDays,
      excluded_calendar_days: days.length - measuredDays.length,
      excluded_calendar_worked_minutes: days.filter((day) => day.measurement_active === false && day.tracking_active !== false)
        .reduce((sum, day) => sum + day.worked_minutes, 0),
      tracking_calendar_days: trackingDays.length,
      tracking_work_days: trackingDays.filter(workingDay).length,
      excluded_start_work_days: measuredDays.filter((day) => day.tracking_active === false && workingDay(day)).length,
      excluded_incidence_work_days: trackingDays.filter((day) => workingDay(day) && coveredByIncidence(day)).length,
      goal_days: goalDays.length,
      tracking_from: trackingDays[0]?.date || null,
      tracking_to: trackingDays.at(-1)?.date || null,
    },
    status,
  };
}

/* ─────────────────────────────────────────────
   Advertencias de entrada y salida para el empleado
───────────────────────────────────────────── */
const plural = (count, singular, pluralForm) => `${count} ${count === 1 ? singular : pluralForm}`;

/** Duración legible para el empleado: «25 min», «2 h», «9 h 10 min». */
function formatDuration(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  if (total < 60) return `${total} min`;
  const rest = total % 60;
  return rest ? `${Math.floor(total / 60)} h ${rest} min` : `${Math.floor(total / 60)} h`;
}

/**
 * Avisos que ve el empleado sobre su asistencia: retardos, salidas anticipadas
 * y recordatorios de su horario de hoy. Respeta los interruptores
 * `warn_late_entry` y `warn_early_leave` de la configuración.
 *
 * `nowMinutes` (minutos locales desde medianoche) sólo se envía desde el
 * kiosco: habilita los recordatorios en vivo («vas tarde», «tu salida es…»).
 */
function attendanceNotices(row, config, { today = '', nowMinutes = null, scopeLabel = 'en el periodo' } = {}) {
  const cfg = normalizeConfig(config);
  const notices = [];
  const totals = row?.totals || emptyTotals();
  const day = (row?.days || []).find((item) => item.date === today) || null;
  const start = day?.schedule ? timeToMinutes(day.schedule.start) : null;
  const end = day?.schedule ? timeToMinutes(day.schedule.end) : null;
  const scheduledToday = Boolean(day && day.measurement_active !== false && !day.is_rest && day.expected_minutes > 0 && !day.incidence);
  const live = Number.isFinite(Number(nowMinutes)) && nowMinutes !== null;

  if (cfg.warn_late_entry) {
    if (day?.late_minutes > 0) {
      notices.push({ kind: 'late_today', tone: 'warn', icon: 'ph-alarm', text: `Hoy registraste tu entrada ${formatDuration(day.late_minutes)} tarde (tu horario es a las ${day.schedule?.start}).` });
    } else if (live && scheduledToday && start !== null && !day.first_in) {
      if (nowMinutes > start + cfg.late_tolerance_min && (end === null || end <= start || nowMinutes < end)) {
        notices.push({ kind: 'running_late', tone: 'bad', icon: 'ph-alarm', text: `Vas tarde: tu entrada era a las ${day.schedule.start} (tolerancia de ${cfg.late_tolerance_min} min).` });
      } else if (nowMinutes <= start + cfg.late_tolerance_min) {
        notices.push({ kind: 'entry_reminder', tone: 'info', icon: 'ph-sign-in', text: `Tu entrada de hoy es a las ${day.schedule.start}; tienes ${cfg.late_tolerance_min} min de tolerancia.` });
      }
    }
    if (totals.late_count > 0) {
      let text = `Llevas ${plural(totals.late_count, 'retardo', 'retardos')} ${scopeLabel} (${formatDuration(totals.late_minutes)}).`;
      let tone = 'warn';
      if (cfg.late_mode === 'per_day_each_three') {
        const toNext = 3 - (totals.late_count % 3);
        text += toNext === 1
          ? ' Un retardo más y se descuenta un día de sueldo.'
          : ' Cada 3 retardos se descuenta un día de sueldo.';
        if (toNext === 1) tone = 'bad';
      } else if (['per_minute', 'per_incident'].includes(cfg.late_mode)) {
        text += ' Los retardos se descuentan de tu nómina.';
      }
      notices.push({ kind: 'late_count', tone, icon: 'ph-timer', text });
    }
  }

  if (cfg.warn_early_leave) {
    if (day?.early_leave_minutes > 0) {
      notices.push({ kind: 'early_today', tone: 'warn', icon: 'ph-sign-out', text: `Hoy registraste tu salida ${formatDuration(day.early_leave_minutes)} antes (tu horario termina a las ${day.schedule?.end}).` });
    } else if (live && scheduledToday && day.open_shift && start !== null && end !== null && end > start
      && nowMinutes < end - cfg.early_leave_tolerance_min) {
      notices.push({ kind: 'exit_reminder', tone: 'info', icon: 'ph-sign-out', text: `Tu salida es a las ${day.schedule.end}; si sales antes se registra como salida anticipada.` });
    }
    if (totals.early_leave_count > 0) {
      notices.push({ kind: 'early_count', tone: 'warn', icon: 'ph-door-open', text: `Llevas ${plural(totals.early_leave_count, 'salida anticipada', 'salidas anticipadas')} ${scopeLabel} (${formatDuration(totals.early_leave_minutes)}).` });
    }
  }

  if (cfg.warning_note && notices.some((notice) => notice.tone !== 'info')) {
    notices.push({ kind: 'note', tone: 'info', icon: 'ph-info', text: cfg.warning_note });
  }
  return notices;
}

/* ─────────────────────────────────────────────
   Nómina
───────────────────────────────────────────── */
/**
 * Calcula el recibo de un empleado a partir de su asistencia ya resumida.
 *
 * Asalariados (mensual/quincenal/semanal): se paga el periodo completo
 * —incluidos descansos— y las faltas se descuentan.
 * Por día: se pagan únicamente los días efectivamente laborados o cubiertos
 * por una incidencia pagada, así que no hay descuento adicional.
 * Por hora: se pagan las horas ordinarias registradas.
 */
/** DATE de pg llega como Date a medianoche local; se formatea sin pasar por UTC. */
function dateOnly(value) {
  if (!value) return '';
  if (value instanceof Date) return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  return String(value).slice(0, 10);
}

function computePayrollItem({ row, config, from, to, adjustments = [] }) {
  const cfg = normalizeConfig(config);
  const rates = payRates(row.employee, cfg);
  const totals = row.totals;
  const calendarDays = daysBetween(from, to) + 1;

  const paidLeaveDays = row.days.reduce((sum, day) => {
    if (!day.incidence || day.worked_minutes > 0) return sum;
    return sum + (Number(day.incidence.pay_factor) || 0);
  }, 0);
  const absentDays = totals.absent_days;

  let basePay = 0;
  let absenceDeduction = 0;
  if (rates.isSalaried) {
    basePay = rates.dailyRate * calendarDays;
    if (cfg.absence_deduction) {
      absenceDeduction = rates.dailyRate * absentDays * (1 + cfg.absence_extra_days);
    }
  } else if (rates.payType === 'daily') {
    basePay = rates.dailyRate * (totals.worked_days + paidLeaveDays);
  } else {
    basePay = rates.hourlyRate * (totals.regular_minutes / 60) + rates.dailyRate * paidLeaveDays;
  }

  const doubleHours = totals.double_overtime_minutes / 60;
  const tripleHours = totals.triple_overtime_minutes / 60;
  const flatMultiplier = cfg.overtime_mode === 'flat' ? cfg.overtime_multiplier : 2;
  const overtimePay = cfg.overtime_mode === 'none'
    ? 0
    : cfg.overtime_mode === 'flat'
      ? rates.hourlyRate * doubleHours * flatMultiplier
      : rates.hourlyRate * (doubleHours * 2 + tripleHours * 3);

  // Prima dominical y días festivos trabajados.
  let premiumPay = 0;
  const sundaysWorked = row.days.filter((day) => day.weekday === 0 && day.worked_minutes > 0).length;
  if (cfg.sunday_premium && sundaysWorked) {
    premiumPay += rates.dailyRate * (cfg.sunday_premium_pct / 100) * sundaysWorked;
  }
  const holidaysWorked = row.days.filter((day) => day.incidence?.type === 'festivo' && day.worked_minutes > 0).length;
  if (holidaysWorked) {
    premiumPay += rates.dailyRate * Math.max(0, cfg.holiday_multiplier - 1) * holidaysWorked;
  }

  let lateDeduction = 0;
  switch (cfg.late_mode) {
    case 'per_minute':
      lateDeduction = cfg.late_amount * totals.late_minutes;
      break;
    case 'per_incident':
      lateDeduction = cfg.late_amount * totals.late_count;
      break;
    case 'per_day_each_three':
      lateDeduction = rates.dailyRate * Math.floor(totals.late_count / 3);
      break;
    default:
      lateDeduction = 0;
  }

  const otherEarnings = adjustments
    .filter((adjustment) => adjustment.kind === 'earning')
    .reduce((sum, adjustment) => sum + (Number(adjustment.amount) || 0), 0);
  const otherDeductions = adjustments
    .filter((adjustment) => adjustment.kind !== 'earning')
    .reduce((sum, adjustment) => sum + (Number(adjustment.amount) || 0), 0);

  const grossPay = basePay + overtimePay + premiumPay + otherEarnings;
  const netPay = grossPay - absenceDeduction - lateDeduction - otherDeductions;

  return {
    employee_id: row.employee.id,
    employee_name: row.employee.name,
    emp_code: row.employee.emp_code,
    branch_name: row.employee.branch_name,
    position: row.employee.position || '',
    department: row.employee.department || '',
    hire_date: dateOnly(row.employee.hire_date),
    pay_type: rates.payType,
    pay_rate: round2(rates.rate),
    daily_rate: rates.dailyRate,
    hourly_rate: rates.hourlyRate,
    worked_minutes: totals.worked_minutes,
    expected_minutes: totals.expected_minutes,
    overtime_minutes: totals.overtime_minutes,
    double_overtime_minutes: totals.double_overtime_minutes,
    triple_overtime_minutes: totals.triple_overtime_minutes,
    late_minutes: totals.late_minutes,
    late_count: totals.late_count,
    worked_days: totals.worked_days,
    scheduled_days: totals.scheduled_days,
    absent_days: round2(absentDays),
    paid_leave_days: round2(paidLeaveDays),
    rest_days: totals.rest_days,
    calendar_days: calendarDays,
    base_pay: round2(basePay),
    overtime_pay: round2(overtimePay),
    premium_pay: round2(premiumPay),
    other_earnings: round2(otherEarnings),
    absence_deduction: round2(absenceDeduction),
    late_deduction: round2(lateDeduction),
    other_deductions: round2(otherDeductions),
    gross_pay: round2(grossPay),
    net_pay: round2(netPay),
    adjustments,
    detail: {
      sundays_worked: sundaysWorked,
      holidays_worked: holidaysWorked,
      open_shifts: totals.open_shifts,
      early_leave_minutes: totals.early_leave_minutes,
    },
  };
}

function computePayroll({ attendance, from, to, adjustmentsByEmployee = new Map() }) {
  const items = attendance.rows.map((row) => computePayrollItem({
    row,
    config: attendance.config,
    from,
    to,
    adjustments: adjustmentsByEmployee.get(Number(row.employee.id)) || [],
  }));

  const totals = items.reduce((acc, item) => ({
    gross_pay: round2(acc.gross_pay + item.gross_pay),
    net_pay: round2(acc.net_pay + item.net_pay),
    base_pay: round2(acc.base_pay + item.base_pay),
    overtime_pay: round2(acc.overtime_pay + item.overtime_pay),
    premium_pay: round2(acc.premium_pay + item.premium_pay),
    other_earnings: round2(acc.other_earnings + item.other_earnings),
    deductions: round2(acc.deductions + item.absence_deduction + item.late_deduction + item.other_deductions),
    worked_minutes: acc.worked_minutes + item.worked_minutes,
    overtime_minutes: acc.overtime_minutes + item.overtime_minutes,
    absent_days: round2(acc.absent_days + item.absent_days),
  }), {
    gross_pay: 0, net_pay: 0, base_pay: 0, overtime_pay: 0, premium_pay: 0,
    other_earnings: 0, deductions: 0, worked_minutes: 0, overtime_minutes: 0, absent_days: 0,
  });

  return { from, to, items, totals };
}

/* ─────────────────────────────────────────────
   Periodos sugeridos (atajos del panel)
───────────────────────────────────────────── */
function measurementPeriod(config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  return {
    weekly: { preset: 'week', label: 'semana', scope_label: 'esta semana', title: 'Mi semana' },
    biweekly: { preset: 'biweek', label: 'quincena', scope_label: 'esta quincena', title: 'Mi quincena' },
    monthly: { preset: 'month', label: 'mes', scope_label: 'este mes', title: 'Mi mes' },
  }[cfg.default_payroll_period];
}

function periodPreset(preset, todayDate, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  const [year, month, day] = todayDate.split('-').map(Number);
  const key = String(preset || '').toLowerCase();
  switch (key === 'current' ? measurementPeriod(cfg).preset : key) {
    case 'today':
      return { from: todayDate, to: todayDate };
    case 'yesterday': {
      const yesterday = addDays(todayDate, -1);
      return { from: yesterday, to: yesterday };
    }
    case 'week': {
      const start = weekKeyFor(todayDate, cfg.week_starts_on);
      return { from: start, to: addDays(start, 6) };
    }
    case 'last_week': {
      const start = addDays(weekKeyFor(todayDate, cfg.week_starts_on), -7);
      return { from: start, to: addDays(start, 6) };
    }
    case 'biweek': {
      const firstHalf = day <= 15;
      return {
        from: `${year}-${String(month).padStart(2, '0')}-${firstHalf ? '01' : '16'}`,
        to: firstHalf ? `${year}-${String(month).padStart(2, '0')}-15` : measurementEnd(year, month, cfg),
      };
    }
    case 'last_biweek': {
      const firstHalf = day <= 15;
      if (firstHalf) {
        const prevMonthEnd = utcToDate(Date.UTC(year, month - 1, 0));
        return { from: `${prevMonthEnd.slice(0, 7)}-16`, to: measurementEnd(Number(prevMonthEnd.slice(0, 4)), Number(prevMonthEnd.slice(5, 7)), cfg) };
      }
      return { from: `${year}-${String(month).padStart(2, '0')}-01`, to: `${year}-${String(month).padStart(2, '0')}-15` };
    }
    case 'last_month': {
      const start = utcToDate(Date.UTC(year, month - 2, 1));
      return { from: start, to: measurementEnd(Number(start.slice(0, 4)), Number(start.slice(5, 7)), cfg) };
    }
    case 'month':
    default:
      return { from: `${year}-${String(month).padStart(2, '0')}-01`, to: measurementEnd(year, month, cfg) };
  }
}

module.exports = {
  DEFAULT_CONFIG,
  INCIDENCE_TYPES,
  PUNCH_TYPES,
  PUNCH_METHODS,
  PAY_TYPES,
  GROUPINGS,
  addDays,
  attendanceNotices,
  buildAttendance,
  buildDaySessions,
  computePayroll,
  computePayrollItem,
  dateRange,
  earlyPunchBlock,
  exitWithoutEntryDate,
  formatDuration,
  hoursProgress,
  daysBetween,
  periodGoal,
  isIsoDate,
  minutesToTime,
  measurementPeriod,
  normalizeConfig,
  normalizeGrouping,
  normalizePayType,
  normalizePunchMethod,
  normalizePunchType,
  payRates,
  periodPreset,
  scheduleWorkDays,
  scheduledMinutes,
  employeeSchedule,
  summarizeDay,
  timeToMinutes,
  weekdayOf,
  weekKeyFor,
};
