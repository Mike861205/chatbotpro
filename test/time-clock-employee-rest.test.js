const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAttendance, attendanceNotices, normalizeConfig, periodPreset, weekdayOf } = require('../src/utils/timeClock');
const router = require('../src/routes/checador');

const CONFIG = { standard_weekly_hours: 46, goal_biweekly_hours: 92, goal_monthly_hours: 184,
  attendance_period_mode: 'closed_30', default_payroll_period: 'biweekly' };
const SCHEDULE = { id: 1, name: 'Compartido', days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(weekday =>
  [weekday, { weekday, is_rest: false, start_time: '09:00', end_time: '17:00', break_minutes: 0 }])) };
const employee = rest_weekday => ({ id: 7, name: 'Ana', schedule_id: 1, rest_weekday });
function attendance(overrides = {}) {
  return buildAttendance({ employees: [employee(0)], schedules: [SCHEDULE], config: CONFIG,
    from: '2026-12-16', to: '2026-12-30', today: '2027-01-01', ...overrides });
}
function punch(date, type, time) {
  return { employee_id: 7, business_date: date, punch_type: type, epoch: Date.parse(`${date}T${time}:00Z`) / 1000,
    local_minutes: Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), status: 'valid' };
}

test('el cierre al 30 es por negocio, incluye febrero y funciona al consultar el día 31', () => {
  assert.equal(normalizeConfig({}).attendance_period_mode, 'calendar');
  for (const [date, end] of [['2026-12-31', '2026-12-30'], ['2026-11-18', '2026-11-30'], ['2026-02-18', '2026-02-28'], ['2028-02-18', '2028-02-29']]) {
    assert.deepEqual(periodPreset('biweek', date, CONFIG), { from: `${date.slice(0, 7)}-16`, to: end });
    assert.deepEqual(periodPreset('month', date, CONFIG), { from: `${date.slice(0, 7)}-01`, to: end });
    assert.equal(attendance({ from: `${date.slice(0, 7)}-16`, to: end }).rows[0].progress.goal_minutes, 92 * 60);
  }
  assert.deepEqual(periodPreset('last_biweek', '2027-01-01', CONFIG), { from: '2026-12-16', to: '2026-12-30' });
  assert.deepEqual(periodPreset('last_month', '2027-01-01', CONFIG), { from: '2026-12-01', to: '2026-12-30' });
  assert.equal(periodPreset('biweek', '2026-12-31').to, '2026-12-31');
});

test('dos empleados comparten turno y descansan días distintos, sin modificar la plantilla', () => {
  const before = structuredClone(SCHEDULE);
  const result = attendance({ employees: [employee(1), { ...employee(0), id: 8, name: 'Luis' }], from: '2026-12-14', to: '2026-12-20' });
  const [monday, sunday] = result.rows;
  for (const row of result.rows) {
    assert.equal(row.progress.goal_minutes, 46 * 60);
    assert.equal(row.progress.work_days_per_week, 6);
    assert.equal(row.totals.rest_days, 1);
    assert.equal(row.totals.absent_days, 6);
    assert.equal(row.employee.rest_weekday, row === monday ? 1 : 0);
  }
  assert.equal(monday.days[0].status, 'descanso');
  assert.equal(sunday.days[0].status, 'falta');
  assert.equal(sunday.days.at(-1).status, 'descanso');
  assert.deepEqual(SCHEDULE, before);
});

test('el descanso personal sustituye al de la plantilla y el modo heredado lo conserva', () => {
  const template = { ...SCHEDULE, days: { ...SCHEDULE.days, 0: { ...SCHEDULE.days[0], is_rest: true } } };
  const personal = attendance({ schedules: [template], employees: [employee(2)], from: '2026-12-14', to: '2026-12-20' }).rows[0];
  assert.equal(personal.days[1].status, 'descanso');
  assert.equal(personal.days.at(-1).status, 'falta');
  const inherited = attendance({ schedules: [template], employees: [employee(null)], from: '2026-12-14', to: '2026-12-20' }).rows[0];
  assert.equal(inherited.days.at(-1).status, 'descanso');
});

test('cada descanso semanal conserva 46/92/184 por periodo completo y prorratea el inicio del 18 por fechas reales', () => {
  for (let rest = 0; rest < 7; rest++) {
    for (const [from, to, hours] of [['2026-12-14', '2026-12-20', 46], ['2026-12-16', '2026-12-30', 92], ['2026-12-01', '2026-12-30', 184]]) {
      const full = attendance({ employees: [employee(rest)], from, to });
      assert.equal(full.rows[0].progress.goal_minutes, hours * 60);
      const partial = attendance({ employees: [employee(rest)], from, to,
        config: { ...CONFIG, attendance_start_enabled: 1, attendance_start_date: '2026-12-18' } });
      const all = full.rows[0].days.filter(day => weekdayOf(day.date) !== rest);
      const remaining = all.filter(day => day.date >= '2026-12-18');
      assert.equal(partial.rows[0].progress.goal_minutes, Math.round(hours * 60 * remaining.length / all.length));
      assert.equal(partial.rows[0].totals.absent_days, remaining.length);
    }
  }
  const sunday = attendance({ config: { ...CONFIG, attendance_start_enabled: 1, attendance_start_date: '2026-12-18' } });
  assert.equal(sunday.rows[0].progress.goal_minutes, 77 * 60 + 51); // 92 * 11 / 13
  assert.equal(sunday.rows[0].progress.calculation.period_rest_days, 2);
  assert.equal(sunday.rows[0].progress.goal_days, 11);
  const custom = attendance({ from: '2026-12-18', config: { ...CONFIG, attendance_start_enabled: 1, attendance_start_date: '2026-12-18' } });
  assert.equal(custom.rows[0].progress.goal_minutes, sunday.rows[0].progress.goal_minutes);
});

test('el día 31 conserva checadas y horas registradas pero no aporta a las metas quincenal y mensual', () => {
  const punches = [punch('2026-12-30', 'in', '09:00'), punch('2026-12-30', 'out', '17:00'), punch('2026-12-31', 'in', '09:00'), punch('2026-12-31', 'out', '17:00')];
  const before = structuredClone(punches);
  for (const from of ['2026-12-01', '2026-12-16', '2026-12-18']) {
    const result = attendance({ from, to: '2026-12-31', punches });
    assert.equal(result.rows[0].progress.worked_minutes, 480);
    assert.equal(result.rows[0].totals.worked_minutes, 960);
    assert.equal(result.rows[0].days.at(-1).worked_minutes, 480);
    assert.equal(result.rows[0].days.at(-1).measurement_active, false);
    assert.equal(result.rows[0].days.at(-1).counts_absent, false);
    assert.equal(result.rows[0].progress.calculation.excluded_calendar_days, 1);
  }
  assert.deepEqual(punches, before);
  const noPunch = attendance({ from: '2026-12-31', to: '2026-12-31', today: '2026-12-31', nowMinutes: 600 });
  assert.equal(noPunch.rows[0].days[0].status, 'fuera_medicion');
  assert.equal(noPunch.rows[0].progress.goal_minutes, 0);
  assert.equal(noPunch.totals.absent_days, 0);
  assert.deepEqual(attendanceNotices(noPunch.rows[0], noPunch.config, { today: '2026-12-31', nowMinutes: 600 }), []);
  const week = attendance({ from: '2026-12-28', to: '2027-01-03', punches });
  assert.equal(week.rows[0].progress.worked_minutes, 960);
  assert.equal(week.rows[0].progress.goal_minutes, 46 * 60);
});

test('trabajar el descanso personal activa sus reglas de extra y no genera retardo', () => {
  const result = attendance({ employees: [employee(5)], from: '2026-12-18', to: '2026-12-18',
    punches: [punch('2026-12-18', 'in', '10:00'), punch('2026-12-18', 'out', '17:00')],
    config: { ...CONFIG, overtime_mode: 'mx_lft', rest_day_counts_as_overtime: 1, overtime_max_daily_min: 0 } });
  const day = result.rows[0].days[0];
  assert.equal(day.is_rest, true);
  assert.equal(day.overtime_minutes, 420);
  assert.equal(day.late_minutes, 0);
  assert.equal(day.counts_absent, false);
});

const WEEKLY_START = { ...CONFIG, attendance_proration_basis: 'weekly_daily', attendance_reference_workdays: 6,
  attendance_start_enabled: 1, attendance_start_date: '2026-12-18' };

test('el tenant puede usar 46/6 por día al arrancar el 18 con descanso lunes: 11 días son 84:20, no 77:51', () => {
  const row = attendance({ employees: [employee(1)], config: WEEKLY_START, today: '2026-12-17' }).rows[0];
  assert.equal(row.progress.goal_minutes, 84 * 60 + 20);
  assert.equal(row.progress.per_day_goal_minutes, 7 * 60 + 40);
  assert.equal(row.progress.goal_days, 11);
  assert.equal(row.progress.status, 'pending');
  assert.equal(row.totals.absent_days, 0);
  assert.equal(row.progress.calculation.basis, 'weekly_daily');
  assert.equal(row.progress.calculation.reference_weekly_minutes, 46 * 60);
  assert.equal(row.progress.calculation.reference_work_days, 6);
  assert.equal(row.progress.calculation.period_minutes, 92 * 60);
  assert.equal(row.progress.calculation.capped_to_period, false);
  const previous = attendance({ employees: [employee(1)], config: { ...WEEKLY_START, attendance_proration_basis: 'period_workdays' } });
  assert.equal(previous.rows[0].progress.goal_minutes, 77 * 60 + 51);
});

test('los días y rangos personalizados conservan la misma base semanal del periodo inicial', () => {
  const params = { employees: [employee(1)], config: WEEKLY_START };
  const full = attendance(params);
  const partial = attendance({ ...params, from: '2026-12-18' });
  assert.equal(partial.rows[0].progress.goal_minutes, full.rows[0].progress.goal_minutes);
  let daySum = 0;
  for (const day of full.rows[0].days.filter(day => day.tracking_active)) {
    const daily = attendance({ ...params, from: day.date, to: day.date }).rows[0].progress;
    daySum += daily.goal_minutes;
    assert.equal(daily.goal_minutes, day.is_rest ? 0 : 460);
  }
  assert.equal(daySum, full.rows[0].progress.goal_minutes);
  assert.equal(attendance({ ...params, from: '2026-12-31', to: '2026-12-31' }).rows[0].progress.goal_minutes, 0);
});

test('la nueva base no reduce las metas completas de 46/92/184, incluso con tres descansos quincenales', () => {
  let threeRestDays = 0;
  for (let rest = 0; rest < 7; rest++) {
    for (const [from, to, expected] of [['2026-12-14', '2026-12-20', 46], ['2026-12-01', '2026-12-15', 92], ['2026-12-16', '2026-12-30', 92], ['2026-12-01', '2026-12-30', 184]]) {
      const row = attendance({ employees: [employee(rest)], from, to, config: { ...WEEKLY_START, attendance_start_enabled: 0 } }).rows[0];
      assert.equal(row.progress.goal_minutes, expected * 60);
      if (expected === 92 && row.totals.rest_days === 3) threeRestDays++;
    }
  }
  assert.ok(threeRestDays > 0);
  const next = attendance({ employees: [employee(1)], config: WEEKLY_START, from: '2027-01-01', to: '2027-01-15' });
  assert.equal(next.rows[0].progress.goal_minutes, 92 * 60);
});

test('el divisor semanal es configurable, respeta incidencias y no aumenta la meta por encima del periodo completo', () => {
  const adjusted = attendance({ employees: [employee(1)], config: { ...WEEKLY_START, standard_weekly_hours: 40, goal_biweekly_hours: 80 } });
  assert.equal(adjusted.rows[0].progress.goal_minutes, 73 * 60 + 20);
  const fiveDays = attendance({ employees: [employee(1)], config: { ...WEEKLY_START, attendance_reference_workdays: 5 } });
  assert.equal(fiveDays.rows[0].progress.goal_minutes, 92 * 60);
  assert.equal(fiveDays.rows[0].progress.calculation.capped_to_period, true);
  const leave = attendance({ employees: [employee(1)], config: WEEKLY_START,
    incidences: [{ id: 1, employee_id: 7, incidence_type: 'vacaciones', date_from: '2026-12-22', date_to: '2026-12-22', pay_factor: 1 }] });
  assert.equal(leave.rows[0].progress.goal_minutes, 10 * 460);
  const before = attendance({ config: WEEKLY_START, from: '2026-12-01', to: '2026-12-15' });
  assert.equal(before.rows[0].progress.goal_minutes, 0);
  assert.equal(before.totals.absent_days, 0);
});

test('el avance acumula checadas largas y cortas del mismo periodo sin recortar al objetivo diario', () => {
  const schedule = { ...SCHEDULE, days: Object.fromEntries(Object.entries(SCHEDULE.days).map(([key, day]) =>
    [key, { ...day, start_time: '12:00', end_time: '21:00', break_minutes: 30 }])) };
  const punches = [punch('2026-12-18', 'in', '12:00'), punch('2026-12-18', 'break_start', '16:00'),
    punch('2026-12-18', 'break_end', '16:30'), punch('2026-12-18', 'out', '21:00'),
    punch('2026-12-19', 'in', '12:00'), punch('2026-12-19', 'out', '18:00')];
  const row = attendance({ employees: [employee(1)], schedules: [schedule], config: WEEKLY_START, punches }).rows[0];
  assert.equal(row.days.find(day => day.date === '2026-12-18').worked_minutes, 510);
  assert.equal(row.days.find(day => day.date === '2026-12-19').worked_minutes, 360);
  assert.equal(row.progress.worked_minutes, 870); // 8:30 + 6:00 = 14:30
  assert.equal(row.progress.remaining_minutes, 5060 - 870);
  assert.equal(row.progress.extra_minutes, 0);
  assert.ok(row.days.find(day => day.date === '2026-12-19').early_leave_minutes > 0);
});

async function employeeRequest(method, body, existing = null) {
  const calls = [];
  const db = {
    async get(sql) { return sql.includes('FOR UPDATE') ? { id: 7, rest_weekday: existing } : { id: 7, emp_code: '0007' }; },
    async all(sql, params) { return sql.includes('ANY') ? params[0].map(id => ({ id })) : []; },
    async run(sql, params) { calls.push({ sql, params }); return { rowCount: 1 }; },
    async tx(callback) { return callback(db); },
  };
  db.get = async (sql, params) => { calls.push({ sql, params }); return sql.includes('FOR UPDATE') ? { id: 7, rest_weekday: existing } : { id: 7, emp_code: '0007' }; };
  const path = method === 'post' ? '/employees' : '/employees/:id';
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route;
  const result = { status: 200, calls };
  const res = { status(code) { result.status = code; return this; }, json(value) { result.body = value; return this; } };
  await route.stack.at(-1).handle({ tdb: db, params: { id: 7 }, body: { name: 'Ana', branch_id: 1, schedule_id: 1, ...body } }, res,
    error => { result.status = error.status || 500; result.body = { error: error.message }; });
  return result;
}

test('crear/editar valida y persiste el descanso, incluyendo domingo, y permite volver al horario', async () => {
  const created = await employeeRequest('post', { rest_weekday: 0 });
  assert.equal(created.status, 200);
  assert.equal(created.calls.find(call => call.sql.includes('INSERT INTO {s}.employees')).params[19], 0);
  for (const value of [0, 4, null]) {
    const result = await employeeRequest('put', { rest_weekday: value });
    assert.equal(result.status, 200);
    const update = result.calls.find(call => call.sql.includes('UPDATE {s}.employees SET name='));
    assert.equal(update.params[17], true);
    assert.equal(update.params[18], value);
  }
  const legacy = await employeeRequest('put', {}, 3);
  assert.equal(legacy.calls.find(call => call.sql.includes('UPDATE {s}.employees SET name=')).params[17], false);
  for (const value of [-1, 7, 1.5, true, [], 'Monday']) {
    const result = await employeeRequest('put', { rest_weekday: value });
    assert.equal(result.status, 400);
    assert.equal(result.calls.length, 0);
  }
  assert.equal((await employeeRequest('put', { schedule_id: null, rest_weekday: 1 })).status, 400);
});
