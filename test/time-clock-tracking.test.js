const test = require('node:test');
const assert = require('node:assert/strict');
const {
  attendanceNotices, buildAttendance, computePayroll, dateRange,
  isIsoDate, measurementPeriod, normalizeConfig, periodPreset, weekdayOf,
} = require('../src/utils/timeClock');
const router = require('../src/routes/checador');

const EMPLOYEE = { id: 7, name: 'Ana', schedule_id: 1, pay_type: 'monthly', pay_rate: 10000, active: 1, clock_enabled: 1 };
const SCHEDULE = { id: 1, name: 'Turno único', days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((weekday) => [weekday,
  { weekday, is_rest: weekday === 0, start_time: '09:00', end_time: '17:00', break_minutes: 0 },
])) };
const CONFIG = { standard_weekly_hours: 46, goal_biweekly_hours: 92, goal_monthly_hours: 184,
  default_payroll_period: 'biweekly', attendance_start_enabled: 1, attendance_start_date: '2026-12-18' };

function punch(date, type, time) {
  const epoch = Date.parse(`${date}T${time}:00Z`) / 1000;
  return { employee_id: 7, business_date: date, punch_type: type, epoch,
    punched_at: new Date(epoch * 1000).toISOString(), local_minutes: Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), status: 'valid' };
}

function attendance(overrides = {}) {
  return buildAttendance({ employees: [EMPLOYEE], schedules: [SCHEDULE], config: CONFIG,
    from: '2026-12-16', to: '2026-12-31', today: '2026-12-17', nowMinutes: 18 * 60, ...overrides });
}

test('el arranque es opcional y valida fechas reales, incluido febrero bisiesto', () => {
  assert.equal(normalizeConfig({}).attendance_start_enabled, 0);
  assert.equal(normalizeConfig({}).attendance_start_date, '');
  assert.equal(isIsoDate('2028-02-29'), true);
  for (const date of ['2026-02-29', '2026-02-31', '2026-13-01', 'mañana', '2026-12-00']) {
    assert.equal(isIsoDate(date), false);
    assert.equal(normalizeConfig({ attendance_start_date: date }).attendance_start_date, '');
  }
  assert.equal(normalizeConfig({ ...CONFIG, attendance_start_enabled: '0' }).attendance_start_enabled, 0);
  assert.equal(normalizeConfig({ ...CONFIG, attendance_start_enabled: 0 }).attendance_start_date, '2026-12-18');
});

test('las quincenas son del 1 al 15 y del 16 al fin real del mes, sin periodos móviles de 14 días', () => {
  for (const [month, end] of [['2026-12', '31'], ['2026-11', '30'], ['2026-02', '28'], ['2028-02', '29']]) {
    assert.deepEqual(periodPreset('biweek', `${month}-01`), { from: `${month}-01`, to: `${month}-15` });
    assert.deepEqual(periodPreset('biweek', `${month}-15`), { from: `${month}-01`, to: `${month}-15` });
    assert.deepEqual(periodPreset('biweek', `${month}-16`), { from: `${month}-16`, to: `${month}-${end}` });
    assert.deepEqual(periodPreset('biweek', `${month}-${end}`), { from: `${month}-16`, to: `${month}-${end}` });
    const full = attendance({ from: `${month}-16`, to: `${month}-${end}`, config: { ...CONFIG, attendance_start_enabled: 0 } });
    assert.equal(full.rows[0].progress.goal_minutes, 92 * 60);
  }
  assert.deepEqual(periodPreset('last_biweek', '2027-01-01'), { from: '2026-12-16', to: '2026-12-31' });
});

test('el periodo configurado resuelve semana, quincena y mes; la semana admite su propio día inicial', () => {
  assert.deepEqual(periodPreset('current', '2026-12-17', { default_payroll_period: 'weekly' }), { from: '2026-12-14', to: '2026-12-20' });
  assert.deepEqual(periodPreset('current', '2026-12-17', CONFIG), { from: '2026-12-16', to: '2026-12-31' });
  assert.deepEqual(periodPreset('current', '2026-12-17', { default_payroll_period: 'monthly' }), { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(periodPreset('current', '2027-01-01', { default_payroll_period: 'weekly', week_starts_on: 0 }), { from: '2026-12-27', to: '2027-01-02' });
  assert.equal(measurementPeriod(CONFIG).scope_label, 'esta quincena');
});

test('iniciar mañana elimina las faltas previas y no borra las checadas de prueba', () => {
  const punches = [punch('2026-12-16', 'in', '09:30'), punch('2026-12-16', 'out', '16:00')];
  const before = structuredClone(punches);
  const result = attendance({ punches });
  assert.deepEqual(punches, before);
  assert.equal(result.totals.absent_days, 0);
  assert.equal(result.totals.worked_minutes, 0);
  assert.equal(result.totals.late_count, 0);
  assert.equal(result.totals.early_leave_count, 0);
  assert.equal(result.rows[0].days[0].status, 'antes_inicio');
  assert.deepEqual(result.rows[0].days[0].recorded, {
    first_in: punches[0].punched_at, first_in_minutes: 570,
    last_out: punches[1].punched_at, last_out_minutes: 960,
    worked_minutes: 390, break_minutes: 0, open_shift: false,
  });
  assert.equal(result.rows[0].days[0].worked_minutes, 0);
  assert.equal(result.rows[0].days[1].recorded, null);
  assert.equal(result.rows[0].days[1].status, 'antes_inicio');
  assert.equal(result.rows[0].progress.pace_minutes, 0);
  assert.equal(result.rows[0].progress.status, 'pending');
  assert.deepEqual(attendanceNotices(result.rows[0], result.config, { today: '2026-12-17', nowMinutes: 600 }), []);
  assert.equal(result.measurement_period, 'biweek');
  assert.deepEqual(result.tracking, { enabled: true, start_date: '2026-12-18', period_mode: 'calendar' });
});

test('el historial previo permite consultar turnos abiertos y omite checadas anuladas sin generar pagos ni descuentos', () => {
  const result = attendance({ from: '2026-12-13', to: '2026-12-17',
    config: { ...CONFIG, sunday_premium: 1, holiday_multiplier: 3, overtime_mode: 'flat', late_mode: 'per_minute', late_amount: 5 },
    incidences: [{ employee_id: 7, date_from: '2026-12-13', date_to: '2026-12-13', incidence_type: 'festivo', pay_factor: 1 }],
    punches: [punch('2026-12-13', 'in', '12:00'), punch('2026-12-13', 'out', '21:00'),
      punch('2026-12-16', 'in', '22:00'), { ...punch('2026-12-17', 'in', '22:00'), status: 'void' }],
  });
  assert.equal(result.rows[0].days[0].recorded.worked_minutes, 540);
  assert.equal(result.rows[0].days[3].recorded.open_shift, true);
  assert.equal(result.rows[0].days[4].recorded, null);
  assert.equal(result.rows[0].progress.goal_minutes, 0);
  const item = computePayroll({ attendance: result, from: result.from, to: result.to }).items[0];
  for (const key of ['worked_minutes', 'overtime_pay', 'premium_pay', 'late_deduction', 'absence_deduction']) assert.equal(item[key], 0, key);
  assert.equal(item.detail.sundays_worked, 0);
  assert.equal(item.detail.holidays_worked, 0);
});

test('checar después del horario conserva la duración real; el inicio sólo cambia si cuenta en la medición', () => {
  const schedule = { ...SCHEDULE, days: Object.fromEntries(Object.entries(SCHEDULE.days).map(([key, day]) =>
    [key, { ...day, start_time: '12:00', end_time: '21:00', break_minutes: 30 }])) };
  const punches = [punch('2026-12-17', 'in', '21:40'), punch('2026-12-17', 'out', '21:50')];
  const options = { schedules: [schedule], punches, from: '2026-12-17', to: '2026-12-17', nowMinutes: 22 * 60 };
  const before = attendance(options).rows[0];
  assert.equal(before.days[0].recorded.first_in_minutes, 1300);
  assert.equal(before.days[0].recorded.last_out_minutes, 1310);
  assert.equal(before.days[0].recorded.worked_minutes, 10);
  assert.equal(before.totals.worked_minutes, 0);
  const active = attendance({ ...options, config: { ...CONFIG, attendance_start_date: '2026-12-17' } }).rows[0];
  assert.equal(active.days[0].recorded, null);
  assert.equal(active.days[0].status, 'trabajado');
  assert.equal(active.days[0].worked_minutes, 10);
  assert.equal(active.totals.worked_minutes, 10);
  assert.equal(active.progress.worked_minutes, 10);
});

test('la meta inicial se prorratea por los días de trabajo restantes, conservando los límites de la quincena', () => {
  const result = attendance();
  const planned = dateRange('2026-12-16', '2026-12-31').filter((date) => weekdayOf(date) !== 0);
  const active = planned.filter((date) => date >= '2026-12-18');
  assert.equal(result.from, '2026-12-16');
  assert.equal(result.to, '2026-12-31');
  assert.equal(result.period_goal.minutes, 92 * 60);
  assert.equal(result.rows[0].progress.goal_minutes, Math.round(92 * 60 * active.length / planned.length));
  assert.equal(result.rows[0].progress.goal_days, active.length);
  assert.equal(result.totals.scheduled_days, active.length);
  assert.equal(result.totals.expected_minutes, active.length * 480);
});

test('92 horas con inicio el 18 de diciembre y siete días laborables producen 80 horas 30 minutos, incluido el día 31', () => {
  const schedule = { ...SCHEDULE, days: Object.fromEntries(Object.entries(SCHEDULE.days).map(([weekday, day]) =>
    [weekday, { ...day, is_rest: false, start_time: '12:00', end_time: '21:00', break_minutes: 30 }])) };
  const result = attendance({ schedules: [schedule] });
  const row = result.rows[0];
  assert.equal(row.progress.goal_minutes, 80 * 60 + 30);
  assert.equal(row.progress.work_days_per_week, 7);
  assert.equal(row.totals.scheduled_days, 14);
  assert.equal(row.totals.expected_minutes, 14 * 510);
  assert.deepEqual(row.progress.calculation, {
    basis: 'period_goal', period_minutes: 92 * 60, calendar_days: 16,
    period_work_days: 16, period_rest_days: 0, excluded_calendar_days: 0, excluded_calendar_worked_minutes: 0, tracking_calendar_days: 14, tracking_work_days: 14,
    excluded_start_work_days: 2, excluded_incidence_work_days: 0, goal_days: 14,
    tracking_from: '2026-12-18', tracking_to: '2026-12-31',
  });
  assert.equal(row.days.at(-1).date, '2026-12-31');
  assert.equal(row.days.at(-1).tracking_active, true);
  const flagged = attendance({ schedules: [schedule], config: { ...CONFIG, rest_day_counts_as_overtime: 1 } });
  assert.deepEqual(flagged.rows[0].progress, row.progress);
  const previous = attendance({ schedules: [schedule], config: { ...CONFIG, standard_weekly_hours: 48, goal_biweekly_hours: 96 } });
  assert.equal(previous.rows[0].progress.goal_minutes, 84 * 60);
});

test('el descanso real del horario cambia el divisor; pagar descanso como extra no asigna días libres', () => {
  const result = attendance();
  const calculation = result.rows[0].progress.calculation;
  assert.equal(calculation.calendar_days, 16);
  assert.equal(calculation.period_work_days, 14);
  assert.equal(calculation.period_rest_days, 2);
  assert.equal(calculation.tracking_calendar_days, 14);
  assert.equal(calculation.tracking_work_days, 12);
  assert.equal(calculation.goal_days, 12);
  assert.equal(result.rows[0].progress.goal_minutes, 78 * 60 + 51);
  assert.equal(result.totals.scheduled_days, 12);
  const flagged = attendance({ config: { ...CONFIG, rest_day_counts_as_overtime: 1, sunday_premium: 1 } });
  assert.deepEqual(flagged.rows[0].progress, result.rows[0].progress);
  const firstHalf = attendance({ from: '2026-12-01', to: '2026-12-15', config: { ...CONFIG, attendance_start_enabled: 0 } });
  assert.equal(firstHalf.rows[0].progress.calculation.period_work_days, 13);
  assert.equal(firstHalf.rows[0].progress.calculation.period_rest_days, 2);
  assert.equal(firstHalf.rows[0].progress.goal_minutes, 92 * 60);
});

test('los rangos personalizados y los días sueltos usan la misma referencia calendario que la quincena', () => {
  const full = attendance();
  const partial = attendance({ from: '2026-12-18', to: '2026-12-31' });
  assert.equal(partial.rows[0].progress.goal_minutes, full.rows[0].progress.goal_minutes);
  assert.equal(partial.period_goal.reference_period, 'biweek');
  const day = attendance({ from: '2026-12-18', to: '2026-12-18' });
  assert.equal(day.rows[0].progress.goal_minutes, Math.round(92 * 60 / 14));
  const month = attendance({ config: { ...CONFIG, default_payroll_period: 'monthly' }, from: '2026-12-18', to: '2026-12-31' });
  const fullMonth = attendance({ config: { ...CONFIG, default_payroll_period: 'monthly' }, from: '2026-12-01', to: '2026-12-31' });
  assert.equal(month.rows[0].progress.goal_minutes, fullMonth.rows[0].progress.goal_minutes);
});

test('la fecha de inicio es inclusiva y las faltas vuelven a contar únicamente desde ella', () => {
  const result = attendance({ today: '2026-12-19' });
  assert.equal(result.totals.absent_days, 2);
  assert.equal(result.rows[0].days.find((day) => day.date === '2026-12-18').status, 'falta');
  const worked = attendance({ today: '2026-12-19', punches: [punch('2026-12-18', 'in', '09:00'), punch('2026-12-18', 'out', '17:00')] });
  assert.equal(worked.totals.worked_minutes, 480);
  assert.equal(worked.totals.absent_days, 1);
  const payroll = computePayroll({ attendance: result, from: result.from, to: result.to });
  assert.equal(payroll.items[0].absent_days, 2);
  assert.equal(payroll.items[0].absence_deduction, 666.66);
});

test('un rango anterior al arranque queda sin metas ni faltas; el siguiente periodo cuenta completo', () => {
  const before = attendance({ from: '2026-12-01', to: '2026-12-15' });
  assert.equal(before.totals.absent_days, 0);
  assert.equal(before.totals.rest_days, 0);
  assert.equal(before.rows[0].progress.goal_minutes, 0);
  assert.equal(before.rows[0].progress.remaining_minutes, 0);
  const next = attendance({ from: '2027-01-01', to: '2027-01-15', today: '2027-01-01', nowMinutes: 480 });
  assert.equal(next.rows[0].progress.goal_minutes, 92 * 60);
  assert.equal(next.rows[0].days[0].tracking_active, true);
  assert.equal(next.totals.absent_days, 0);
});

test('desactivar el interruptor vuelve a incluir el historial sin perder la fecha configurada', () => {
  const result = attendance({ config: { ...CONFIG, attendance_start_enabled: 0 } });
  assert.equal(result.totals.absent_days, 2);
  assert.equal(result.rows[0].progress.goal_minutes, 92 * 60);
  assert.equal(result.rows[0].days[0].status, 'falta');
  assert.equal(result.tracking.start_date, '2026-12-18');
});

test('la fecha inicial también prorratea semanas, meses y empleados sin horario', () => {
  for (const [from, to, minutes] of [['2026-12-14', '2026-12-20', 46 * 60], ['2026-12-01', '2026-12-31', 184 * 60]]) {
    const result = attendance({ from, to, schedules: [], employees: [{ ...EMPLOYEE, schedule_id: null }] });
    const all = dateRange(from, to);
    const active = all.filter((date) => date >= '2026-12-18');
    assert.equal(result.rows[0].progress.goal_minutes, Math.round(minutes * active.length / all.length));
  }
});

function tenantDb() {
  const settings = new Map();
  return {
    settings,
    async get(sql, params) { return settings.has(params[0]) ? { value: settings.get(params[0]) } : undefined; },
    async run(sql, params) { assert.match(sql, /settings/); settings.set(params[0], params[1]); },
  };
}

async function saveConfig(db, body) {
  const route = router.stack.find((layer) => layer.route?.path === '/config' && layer.route.methods.put).route;
  const result = { status: 200 };
  const res = { status(code) { result.status = code; return this; }, json(value) { result.body = value; return this; } };
  await route.stack.at(-1).handle({ tdb: db, body }, res, (error) => { throw error; });
  return result;
}

test('las reglas se guardan por tenant y rechazan una fecha o periodo inválidos antes de escribir', async () => {
  const first = tenantDb();
  const second = tenantDb();
  assert.equal((await saveConfig(first, CONFIG)).status, 200);
  assert.equal((await saveConfig(second, { default_payroll_period: 'weekly' })).status, 200);
  assert.equal(JSON.parse(first.settings.get('time_clock_config')).attendance_start_date, '2026-12-18');
  assert.equal(JSON.parse(second.settings.get('time_clock_config')).attendance_start_enabled, 0);
  const previous = first.settings.get('time_clock_config');
  for (const body of [{ attendance_start_date: '' }, { attendance_start_date: '2026-02-31' }, { default_payroll_period: 'cada_14_dias' }, { attendance_period_mode: 'invalid' },
    { attendance_proration_basis: 'invalid' }, ...[0, 8, 5.5, true, [], 'six'].map(attendance_reference_workdays => ({ attendance_reference_workdays }))]) {
    assert.equal((await saveConfig(first, body)).status, 400);
    assert.equal(first.settings.get('time_clock_config'), previous);
  }
  assert.equal((await saveConfig(first, { attendance_period_mode: 'closed_30', attendance_proration_basis: 'weekly_daily', attendance_reference_workdays: 6 })).status, 200);
  assert.equal(JSON.parse(first.settings.get('time_clock_config')).attendance_period_mode, 'closed_30');
  assert.equal(JSON.parse(first.settings.get('time_clock_config')).attendance_proration_basis, 'weekly_daily');
  assert.equal(JSON.parse(first.settings.get('time_clock_config')).attendance_reference_workdays, 6);
  assert.equal(JSON.parse(second.settings.get('time_clock_config')).attendance_period_mode, 'calendar');
  assert.equal(JSON.parse(second.settings.get('time_clock_config')).attendance_proration_basis, 'period_workdays');
});

function reportDb(config) {
  return {
    async get(sql) {
      if (sql.includes('settings')) return { value: JSON.stringify(config) };
      if (sql.includes('AS today')) return { today: '2026-12-17', now_minutes: 1080 };
      if (sql.includes('AS now_minutes')) return { now_minutes: 1080 };
      if (sql.includes('FROM {s}.employees e')) return EMPLOYEE;
      if (sql.includes('COUNT(*)')) return { total: 1, active: 1 };
      return undefined;
    },
    async all(sql) {
      if (sql.includes('FROM {s}.employees e')) return [EMPLOYEE];
      if (sql.includes('FROM {s}.work_schedule_days')) return Object.values(SCHEDULE.days).map((day) => ({ ...day, schedule_id: 1 }));
      if (sql.includes('FROM {s}.work_schedules')) return [{ id: 1, name: SCHEDULE.name, active: 1 }];
      return [];
    },
  };
}

async function readRoute(path, config, { cashier = false, kiosk = false } = {}) {
  const db = reportDb(config);
  const surface = kiosk ? router.stack.find((layer) => layer.handle?.stack).handle : router;
  const route = surface.stack.find((layer) => layer.route?.path === path && layer.route.methods[kiosk ? 'post' : 'get']).route;
  const req = { tdb: db, timezone: 'UTC', query: {}, user: { role: cashier ? 'cashier' : 'owner', branchId: 1 },
    body: { method: 'qr', qr: 'CBP:abcdefgh1234' },
    kiosk: { tenantDb: db, config: normalizeConfig(config), timezone: 'UTC', tenant: { slug: 'demo' }, device: { id: 1, methods_json: '["qr"]' } } };
  const result = { status: 200 };
  const res = { status(code) { result.status = code; return this; }, json(value) { result.body = value; return this; } };
  await route.stack.at(-1).handle(req, res, (error) => { throw error; });
  assert.equal(result.status, 200);
  return result.body;
}

test('el reporte y la vista del cajero usan el periodo del negocio y no exponen sueldos al cajero', async () => {
  for (const [period, expected] of [['weekly', '2026-12-14'], ['biweekly', '2026-12-16'], ['monthly', '2026-12-01']]) {
    const result = await readRoute('/reports/attendance', { ...CONFIG, default_payroll_period: period });
    assert.equal(result.from, expected);
    assert.equal(result.totals.absent_days, 0);
  }
  const cashier = await readRoute('/reports/attendance', CONFIG, { cashier: true });
  assert.equal(cashier.measurement_period, 'biweek');
  assert.equal(cashier.tracking, undefined);
  assert.equal(cashier.from, '2026-12-16');
  assert.equal(cashier.rows[0].employee.pay_rate, undefined);
  assert.equal(cashier.config, undefined);
});

test('el tablero queda sin faltas antes de la fecha inicial y usa la quincena en sus metas', async () => {
  const result = await readRoute('/overview', CONFIG);
  assert.equal(result.absent_today, 0);
  assert.equal(result.totals_today.absent_days, 0);
  assert.equal(result.totals_week.absent_days, 0);
  assert.equal(result.period.preset, 'biweek');
  assert.equal(result.period.from, '2026-12-16');
  assert.equal(result.period.to, '2026-12-31');
  assert.equal(result.today_rows[0].day.status, 'antes_inicio');
});

test('el kiosco muestra el periodo elegido y no advierte retardos antes del inicio', async () => {
  for (const [period, title] of [['weekly', 'Mi semana'], ['biweekly', 'Mi quincena'], ['monthly', 'Mi mes']]) {
    const result = await readRoute('/:slug/:token/identify', { ...CONFIG, default_payroll_period: period }, { kiosk: true });
    assert.equal(result.state.period.title, title);
    assert.equal(result.state.period.progress.status, 'pending');
    assert.equal(result.state.period.progress.pace_minutes, undefined);
    assert.equal(result.state.period.progress.calculation, undefined);
    assert.deepEqual(result.state.notices, []);
    assert.equal(result.state.schedule_today, null);
  }
});

test('reporte, cajero y kiosco aplican la nueva base semanal del tenant al mismo periodo inicial', async () => {
  const config = { ...CONFIG, attendance_period_mode: 'closed_30', attendance_proration_basis: 'weekly_daily', attendance_reference_workdays: 6 };
  for (const cashier of [false, true]) {
    const result = await readRoute('/reports/attendance', config, { cashier });
    assert.equal(result.to, '2026-12-30');
    assert.equal(result.rows[0].progress.goal_minutes, 84 * 60 + 20);
    assert.equal(result.rows[0].progress.calculation?.basis, cashier ? undefined : 'weekly_daily');
  }
  const kiosk = await readRoute('/:slug/:token/identify', config, { kiosk: true });
  assert.equal(kiosk.state.period.progress.goal_minutes, 84 * 60 + 20);
  assert.equal(kiosk.state.period.progress.calculation, undefined);
});
