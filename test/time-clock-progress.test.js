const test = require('node:test');
const assert = require('node:assert/strict');
const {
  attendanceNotices,
  buildAttendance,
  hoursProgress,
  normalizeConfig,
} = require('../src/utils/timeClock');

// Lunes 14 → domingo 20 de diciembre de 2026; descanso el domingo (6 días laborables).
const WEEK = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'];
const SCHEDULE = {
  id: 1,
  name: 'Turno único',
  days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((weekday) => [weekday, {
    weekday,
    is_rest: weekday === 0,
    start_time: '09:00',
    end_time: '17:00',
    break_minutes: 0,
  }])),
};

function punch(date, type, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const epoch = Date.UTC(...date.split('-').map((v, i) => (i === 1 ? Number(v) - 1 : Number(v))), h, m) / 1000;
  return { employee_id: 7, business_date: date, punch_type: type, status: 'valid', epoch, local_minutes: h * 60 + m, punched_at: new Date(epoch * 1000).toISOString() };
}

function weekAttendance({ punches = [], config = {}, today = '2026-12-17', incidences = [] } = {}) {
  return buildAttendance({
    employees: [{ id: 7, name: 'Mike', schedule_id: 1 }],
    punches,
    schedules: [SCHEDULE],
    incidences,
    config: { standard_weekly_hours: 46, ...config },
    from: WEEK[0],
    to: WEEK[6],
    today,
    nowEpoch: Date.UTC(2026, 11, 21) / 1000,
  });
}

test('la meta semanal se reparte entre los días laborables del horario', () => {
  const { rows } = weekAttendance();
  const progress = rows[0].progress;
  assert.equal(progress.weekly_goal_minutes, 46 * 60);
  assert.equal(progress.work_days_per_week, 6);
  assert.equal(progress.goal_minutes, 46 * 60);
  assert.equal(progress.per_day_goal_minutes, 460);
  // Al cierre del jueves 17 debería llevar 4 de 6 días.
  assert.equal(progress.pace_minutes, Math.round((46 * 60 / 6) * 4));
  assert.equal(progress.status, 'behind');
  assert.equal(progress.days_left, 3);
  assert.equal(progress.scheduled_minutes, 6 * 8 * 60);
});

test('el ritmo distingue adelantado, en ritmo, atrasado y meta cumplida', () => {
  const day = (date, worked) => ({ date, expected_minutes: 480, worked_minutes: worked, incidence: null });
  const days = WEEK.slice(0, 6).map((date) => day(date, 0));
  const cfg = normalizeConfig({ standard_weekly_hours: 48 });
  const at = (worked) => hoursProgress(days.map((item, index) => ({ ...item, worked_minutes: worked[index] || 0 })), cfg, { today: '2026-12-16', workDaysPerWeek: 6 });

  assert.equal(at([480, 480, 480]).status, 'ahead');       // ya cubrió hasta hoy
  assert.equal(at([480, 480, 100]).status, 'on_track');    // cubrió hasta ayer, hoy va a medias
  assert.equal(at([480, 100]).status, 'behind');
  const done = at([600, 600, 600, 600, 600]);
  assert.equal(done.status, 'done');
  assert.equal(done.extra_minutes, 3000 - 48 * 60);
  assert.equal(done.remaining_minutes, 0);
});

test('las incidencias sin horas trabajadas no cuentan para la meta', () => {
  const { rows } = weekAttendance({
    incidences: [{ id: 1, employee_id: 7, incidence_type: 'vacaciones', date_from: '2026-12-14', date_to: '2026-12-15', pay_factor: 1 }],
  });
  assert.equal(rows[0].progress.goal_days, 4);
  assert.equal(rows[0].progress.goal_minutes, Math.round((46 * 60 / 6) * 4));
});

test('sin horario la meta se reparte entre los 7 días del calendario', () => {
  const progress = buildAttendance({
    employees: [{ id: 7, name: 'Mike', schedule_id: null }],
    punches: [],
    schedules: [],
    config: { standard_weekly_hours: 42 },
    from: WEEK[0],
    to: WEEK[6],
    today: WEEK[6],
  }).rows[0].progress;
  assert.equal(progress.goal_minutes, 42 * 60);
  assert.equal(progress.per_day_goal_minutes, 360);
});

test('las advertencias de entrada cuentan retardos y avisan del descuento por cada 3', () => {
  const punches = [
    punch('2026-12-14', 'in', '09:30'), punch('2026-12-14', 'out', '17:00'),
    punch('2026-12-15', 'in', '09:25'), punch('2026-12-15', 'out', '17:00'),
    punch('2026-12-17', 'in', '09:20'),
  ];
  const { rows, config } = weekAttendance({ punches, config: { late_mode: 'per_day_each_three', warning_note: '3 retardos = 1 falta' } });
  const notices = attendanceNotices(rows[0], config, { today: '2026-12-17', scopeLabel: 'esta semana' });
  const kinds = notices.map((notice) => notice.kind);
  assert.deepEqual(kinds, ['late_today', 'late_count', 'note']);
  assert.match(notices[0].text, /20 min tarde/);
  assert.match(notices[1].text, /3 retardos esta semana/);
  assert.match(notices[1].text, /Cada 3 retardos/);
});

test('con un retardo más para el descuento la advertencia sube de tono', () => {
  const punches = [punch('2026-12-14', 'in', '09:30'), punch('2026-12-15', 'in', '09:40')];
  const { rows, config } = weekAttendance({ punches, config: { late_mode: 'per_day_each_three' } });
  const count = attendanceNotices(rows[0], config, { today: '2026-12-17' }).find((notice) => notice.kind === 'late_count');
  assert.equal(count.tone, 'bad');
  assert.match(count.text, /Un retardo más/);
});

test('el kiosco recuerda la entrada, avisa si va tarde y recuerda la salida', () => {
  const { rows, config } = weekAttendance();
  const before = attendanceNotices(rows[0], config, { today: '2026-12-17', nowMinutes: 8 * 60 + 50 });
  assert.equal(before[0].kind, 'entry_reminder');
  const late = attendanceNotices(rows[0], config, { today: '2026-12-17', nowMinutes: 9 * 60 + 30 });
  assert.equal(late[0].kind, 'running_late');

  const open = weekAttendance({ punches: [punch('2026-12-17', 'in', '08:55')], config: { allow_open_shift_pay: 0 } });
  const exit = attendanceNotices(open.rows[0], open.config, { today: '2026-12-17', nowMinutes: 12 * 60 });
  assert.deepEqual(exit.map((notice) => notice.kind), ['exit_reminder']);
});

test('las salidas anticipadas se cuentan y se advierten', () => {
  const punches = [punch('2026-12-17', 'in', '09:00'), punch('2026-12-17', 'out', '16:00')];
  const { rows, config } = weekAttendance({ punches });
  assert.equal(rows[0].totals.early_leave_count, 1);
  const kinds = attendanceNotices(rows[0], config, { today: '2026-12-17' }).map((notice) => notice.kind);
  assert.deepEqual(kinds, ['early_today', 'early_count']);
});

test('los interruptores apagan las advertencias y las configs viejas las conservan activas', () => {
  const legacy = normalizeConfig({ standard_weekly_hours: 48 });
  assert.equal(legacy.show_progress_to_employees, 1);
  assert.equal(legacy.warn_late_entry, 1);
  assert.equal(legacy.warn_early_leave, 1);

  const punches = [punch('2026-12-17', 'in', '09:40'), punch('2026-12-17', 'out', '16:00')];
  const { rows } = weekAttendance({ punches });
  const off = normalizeConfig({ warn_late_entry: 0, warn_early_leave: 0, warning_note: 'nota' });
  assert.deepEqual(attendanceNotices(rows[0], off, { today: '2026-12-17', nowMinutes: 600 }), []);
  assert.equal(normalizeConfig({ warning_note: 'x'.repeat(400) }).warning_note.length, 160);
});

test('los días futuros quedan pendientes y no cuentan como falta', () => {
  const { rows } = weekAttendance({ today: '2026-12-17' });
  const byDate = Object.fromEntries(rows[0].days.map((day) => [day.date, day]));
  assert.equal(byDate['2026-12-16'].status, 'falta');
  assert.equal(byDate['2026-12-18'].status, 'pendiente');
  assert.equal(byDate['2026-12-19'].counts_absent, false);
  assert.equal(byDate['2026-12-20'].status, 'descanso');
  // Lun–mié transcurridos; hoy, sin la hora actual, se considera transcurrido (comportamiento histórico).
  assert.equal(rows[0].totals.absent_days, 4);
});

test('hoy sólo es falta cuando ya pasó la hora de salida sin checar', () => {
  const at = (nowMinutes) => buildAttendance({
    employees: [{ id: 7, name: 'Mike', schedule_id: 1 }],
    schedules: [SCHEDULE],
    config: { standard_weekly_hours: 46, late_tolerance_min: 10 },
    from: '2026-12-17',
    to: '2026-12-17',
    today: '2026-12-17',
    nowMinutes,
  }).rows[0].days[0];

  assert.equal(at(8 * 60 + 30).status, 'pendiente');
  assert.equal(at(9 * 60 + 5).status, 'pendiente');      // dentro de la tolerancia
  assert.equal(at(9 * 60 + 30).status, 'sin_entrada');
  assert.equal(at(9 * 60 + 30).counts_absent, false);
  assert.equal(at(17 * 60).status, 'falta');
  assert.equal(at(17 * 60).counts_absent, true);
});

test('con turno abierto (sin pagar turnos abiertos) el día no es falta', () => {
  const { rows } = weekAttendance({ punches: [punch('2026-12-17', 'in', '09:00')], config: { allow_open_shift_pay: 0 } });
  const day = rows[0].days.find((item) => item.date === '2026-12-17');
  assert.equal(day.worked_minutes, 0);
  assert.equal(day.open_shift, true);
  assert.equal(day.status, 'trabajado');
  assert.equal(day.counts_absent, false);
});

test('cada filtro usa la jornada configurada de su periodo', () => {
  const { periodGoal: goalFor } = require('../src/utils/timeClock');
  const cfg = { standard_weekly_hours: 46, goal_biweekly_hours: 92, goal_monthly_hours: 100, week_starts_on: 1 };
  assert.deepEqual([goalFor('2026-12-14', '2026-12-20', cfg).period, goalFor('2026-12-14', '2026-12-20', cfg).minutes], ['week', 46 * 60]);
  assert.deepEqual([goalFor('2026-12-01', '2026-12-15', cfg).period, goalFor('2026-12-01', '2026-12-15', cfg).minutes], ['biweek', 92 * 60]);
  assert.deepEqual([goalFor('2026-12-16', '2026-12-31', cfg).period, goalFor('2026-12-16', '2026-12-31', cfg).minutes], ['biweek', 92 * 60]);
  assert.deepEqual([goalFor('2026-02-01', '2026-02-28', cfg).period, goalFor('2026-02-01', '2026-02-28', cfg).minutes], ['month', 100 * 60]);
  assert.equal(goalFor('2026-12-17', '2026-12-17', cfg).period, 'day');
  assert.equal(goalFor('2026-12-03', '2026-12-09', { ...cfg, week_starts_on: 1 }).period, 'custom'); // 7 días que no empiezan en lunes
  assert.equal(goalFor('2026-12-17', '2026-12-17', cfg).minutes, null);
});

test('sin jornadas de quincena y mes configuradas se usan 2 y 4 semanas', () => {
  const cfg = normalizeConfig({ standard_weekly_hours: 46 });
  assert.equal(cfg.goal_biweekly_hours, 92);
  assert.equal(cfg.goal_monthly_hours, 184);
});

test('quincena de 92 h: con 94 h trabajadas hay 2 h extra; con menos, horas por completar', () => {
  // 1–15 de diciembre de 2026, horario de lunes a sábado (13 días laborables).
  const biweekDays = Array.from({ length: 15 }, (_, index) => `2026-12-${String(index + 1).padStart(2, '0')}`);
  const workDays = biweekDays.filter((date) => new Date(`${date}T12:00:00Z`).getUTCDay() !== 0);
  const shiftsFor = (totalMinutes) => {
    const each = Math.floor(totalMinutes / workDays.length);
    const extraFirst = totalMinutes - each * workDays.length;
    return workDays.flatMap((date, index) => {
      const minutes = each + (index === 0 ? extraFirst : 0);
      return [punch(date, 'in', '09:00'), { ...punch(date, 'out', '09:00'), epoch: punch(date, 'in', '09:00').epoch + minutes * 60 }];
    });
  };
  const run = (minutes) => buildAttendance({
    employees: [{ id: 7, name: 'Mike', schedule_id: 1 }],
    punches: shiftsFor(minutes),
    schedules: [SCHEDULE],
    config: { standard_weekly_hours: 46, goal_biweekly_hours: 92 },
    from: '2026-12-01',
    to: '2026-12-15',
    today: '2026-12-20',
    nowEpoch: Date.UTC(2026, 11, 21) / 1000,
  });

  const over = run(94 * 60);
  assert.equal(over.period_goal.period, 'biweek');
  assert.equal(over.rows[0].progress.goal_minutes, 92 * 60);
  assert.equal(over.rows[0].progress.extra_minutes, 2 * 60);
  assert.equal(over.rows[0].progress.remaining_minutes, 0);

  const under = run(80 * 60);
  assert.equal(under.rows[0].progress.extra_minutes, 0);
  assert.equal(under.rows[0].progress.remaining_minutes, 12 * 60);
});

test('mes de 100 h: la jornada mensual se reparte entre los días laborables del mes', () => {
  const { rows, period_goal: goal } = buildAttendance({
    employees: [{ id: 7, name: 'Mike', schedule_id: 1 }],
    schedules: [SCHEDULE],
    config: { standard_weekly_hours: 25, goal_monthly_hours: 100 },
    from: '2026-12-01',
    to: '2026-12-31',
    today: '2026-12-31',
  });
  assert.equal(goal.period, 'month');
  assert.equal(rows[0].progress.goal_minutes, 100 * 60);
  assert.equal(rows[0].progress.remaining_minutes, 100 * 60);
});
