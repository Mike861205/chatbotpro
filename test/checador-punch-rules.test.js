const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const router = require('../src/routes/checador');
const { buildAttendance, earlyPunchBlock, exitWithoutEntryDate, normalizeConfig } = require('../src/utils/timeClock');

const DAY = { is_rest: false, start_time: '12:00', end_time: '21:00', break_minutes: 0 };
const NIGHT = { is_rest: false, start_time: '22:00', end_time: '06:00', break_minutes: 0 };
const at = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const block = (type, time, cfg = {}, extra = {}) => earlyPunchBlock({
  type, scheduleDay: DAY, nowMinutes: at(time),
  config: normalizeConfig({ block_early_in: 1, block_early_out: 1, ...cfg }), ...extra,
});

test('los candados nacen apagados', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.block_early_in + cfg.block_early_out + cfg.credit_missing_punch, 0);
  assert.equal(earlyPunchBlock({ type: 'in', config: cfg, scheduleDay: DAY, nowMinutes: 0 }), '');
});

test('no deja checar antes de la hora del horario, con margen configurable', () => {
  assert.match(block('in', '11:59'), /entrada es a las 12:00.*a partir de las 12:00/);
  assert.equal(block('in', '12:00'), '');
  assert.equal(block('in', '11:50', { early_in_margin_min: 10 }), '');
  assert.match(block('in', '11:49', { early_in_margin_min: 10 }), /a partir de las 11:50/);
  assert.match(block('out', '20:59'), /salida es a las 21:00/);
  assert.equal(block('out', '21:00'), '');
  assert.equal(block('out', '20:45', { early_out_margin_min: 15 }), '');
  assert.equal(block('in', '08:00', { block_early_in: 0 }), '');
  assert.equal(block('in', '08:00', {}, { scheduleDay: { ...DAY, is_rest: true } }), '', 'en descanso no hay hora');
  assert.equal(block('in', '08:00', {}, { scheduleDay: null }), '', 'sin horario tampoco');
});

test('turnos nocturnos: la salida del día siguiente y la entrada tardía no se bloquean mal', () => {
  const night = { scheduleDay: NIGHT };
  assert.match(block('out', '05:00', {}, { ...night, dayOffset: 1 }), /salida es a las 06:00/);
  assert.equal(block('out', '06:00', {}, { ...night, dayOffset: 1 }), '');
  assert.equal(block('in', '00:30', {}, { ...night, previousDay: NIGHT }), '');
  assert.match(block('in', '21:00', {}, { ...night, previousDay: NIGHT }), /22:00/);
});

test('la salida sin entrada sólo procede pasada la mitad del turno', () => {
  const base = { today: '2026-12-21', scheduleDay: DAY };
  assert.equal(exitWithoutEntryDate({ ...base, nowMinutes: at('12:05') }), null);
  assert.equal(exitWithoutEntryDate({ ...base, nowMinutes: at('21:05') }), '2026-12-21');
  assert.equal(exitWithoutEntryDate({ ...base, scheduleDay: NIGHT, previousDay: NIGHT, nowMinutes: at('06:10') }), '2026-12-20');
});

/* ── Jornada promedio ── */
const SCHEDULE = { id: 1, name: 'Tarde', days: Object.fromEntries([0, 1, 2, 3, 4, 5, 6]
  .map((weekday) => [weekday, { ...DAY, is_rest: weekday === 0 }])) };
const punch = (date, type, time) => ({ employee_id: 7, business_date: date, punch_type: type, status: 'valid',
  epoch: Date.parse(`${date}T${time}:00Z`) / 1000, punched_at: `${date}T${time}:00Z`, local_minutes: at(time) });
const week = (punches, cfg = {}, employee = {}) => buildAttendance({
  employees: [{ id: 7, name: 'Ana', schedule_id: 1, pay_type: 'hourly', pay_rate: 50, ...employee }],
  punches, schedules: [SCHEDULE], from: '2026-12-14', to: '2026-12-20',
  config: { standard_weekly_hours: 44, default_payroll_period: 'weekly', credit_missing_punch: 1, ...cfg },
  nowEpoch: Date.parse('2026-12-22T12:00:00Z') / 1000,
}).rows[0];

test('falta la salida o la entrada: el día vale 44 h / 6 = 7 h 20 y no genera extra', () => {
  const row = week([punch('2026-12-14', 'in', '12:00'), punch('2026-12-15', 'out', '23:30')]);
  for (const [index, missing] of [[0, 'out'], [1, 'in']]) {
    const day = row.days[index];
    assert.equal(day.missing_punch, missing);
    assert.equal(day.worked_minutes, 440);
    assert.equal(day.overtime_minutes, 0);
    assert.equal(day.regular_minutes, 440);
    assert.equal(day.status, 'trabajado');
    assert.equal(day.counts_absent, false);
    assert.equal(day.open_shift, false);
  }
  assert.equal(row.totals.worked_minutes, 880);
});

test('manda sobre «pagar turnos sin salida», que daba hasta el auto-cierre como extra', () => {
  const punches = [punch('2026-12-14', 'in', '12:00')];
  const paid = week(punches, { allow_open_shift_pay: 1, credit_missing_punch: 0 }).days[0];
  assert.ok(paid.overtime_minutes > 0);
  const credited = week(punches, { allow_open_shift_pay: 1 }).days[0];
  assert.equal(credited.worked_minutes, 440);
  assert.equal(credited.overtime_minutes, 0);
});

test('apagado, con las dos checadas o sin ninguna, todo queda como antes', () => {
  assert.equal(week([punch('2026-12-14', 'in', '12:00')], { credit_missing_punch: 0 }).days[0].worked_minutes, 0);
  const complete = week([punch('2026-12-14', 'in', '12:00'), punch('2026-12-14', 'out', '21:00')]).days[0];
  assert.equal(complete.worked_minutes, 540);
  assert.equal(complete.missing_punch, '');
  const absent = week([]).days[0];
  assert.equal(absent.worked_minutes, 0);
  assert.equal(absent.counts_absent, true);
});

test('un turno todavía dentro del auto-cierre no se acredita', () => {
  const row = buildAttendance({ employees: [{ id: 7, schedule_id: 1 }], punches: [punch('2026-12-14', 'in', '12:00')],
    schedules: [SCHEDULE], from: '2026-12-14', to: '2026-12-14', config: { credit_missing_punch: 1 },
    nowEpoch: Date.parse('2026-12-14T18:00:00Z') / 1000 }).rows[0];
  assert.equal(row.days[0].missing_punch, '');
  assert.equal(row.days[0].open_shift, true);
});

test('la meta quincenal se reparte entre los días laborables de la quincena', () => {
  // 1–15 dic 2026 con domingo de descanso: 13 días; 92 h / 13.
  const row = week([punch('2026-12-14', 'in', '12:00')], { default_payroll_period: 'biweekly', goal_biweekly_hours: 92 });
  assert.equal(row.days[0].worked_minutes, Math.round((92 * 60) / 13));
});

/* ── Kiosco ── */
const EMPLOYEE = { id: 7, name: 'Ana', schedule_id: 1, branch_id: 1, clock_enabled: 1, active: 1 };
function kiosk(cfg, nowMinutes, rows = []) {
  const punches = rows.map((row, index) => ({ id: index + 1, status: 'valid', employee_id: 7, ...row }));
  const db = {
    schema: 't_demo', punches,
    async get(sql, params = []) {
      if (/pg_advisory_xact_lock/.test(sql)) return {};
      if (/AS today/.test(sql)) return { today: '2026-12-21', now_minutes: nowMinutes };
      if (/AS now_minutes/.test(sql)) return { now_minutes: nowMinutes };
      if (/FROM \{s\}\.employees e/.test(sql)) return EMPLOYEE;
      if (/ORDER BY punched_at DESC LIMIT 1/.test(sql)) {
        const last = punches.at(-1);
        return last ? { ...last, local_time: '12:00' } : undefined;
      }
      if (/INSERT INTO \{s\}\.time_clock_punches/.test(sql)) {
        punches.push({ id: punches.length + 1, status: 'valid', employee_id: 7, punch_type: params[3], business_date: params[4], epoch: Math.floor(Date.now() / 1000) });
        return { id: punches.length, punched_at: new Date().toISOString() };
      }
      return undefined;
    },
    async all(sql, params = []) {
      if (/punch_type IN \('in', 'out'\) AND id <> \$4/.test(sql)) {
        return punches.filter((row) => row.business_date === params[1]);
      }
      if (/business_date >= \(\$2::date - 1\)/.test(sql)) {
        return punches.map((row) => ({ ...row, punched_at: new Date(row.epoch * 1000).toISOString(), local_minutes: nowMinutes }));
      }
      if (/FROM \{s\}\.work_schedule_days/.test(sql)) return Object.entries(SCHEDULE.days).map(([weekday, day]) => ({ ...day, schedule_id: 1, weekday: Number(weekday), is_rest: day.is_rest ? 1 : 0 }));
      if (/FROM \{s\}\.work_schedules/.test(sql)) return [{ id: 1, name: 'Tarde', active: 1 }];
      return [];
    },
    async run() { return { rowCount: 1 }; },
    async tx(callback) { return callback(db); },
  };
  return { tenant: { slug: 'demo' }, device: { id: 3, branch_id: 1, methods_json: '["pin"]' }, tenantDb: db,
    timezone: 'UTC', config: normalizeConfig({ min_punch_gap_min: 0, ...cfg }) };
}
async function send(context, type) {
  const surface = router.stack.find((layer) => layer.handle?.stack).handle;
  const route = surface.stack.find((layer) => layer.route?.path === '/:slug/:token/punch').route;
  const session = jwt.sign({ slug: 'demo', did: 3, eid: 7, mth: 'pin' }, config.JWT_SECRET, { expiresIn: 60, issuer: 'chatbotpro', audience: 'cbp:timeclock' });
  const result = { status: 200 };
  const res = { status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; } };
  await route.stack.at(-1).handle({ body: { session, type }, kiosk: context, ip: '', get: () => '' }, res,
    (error) => { result.status = error.status || 500; result.body = { error: error.message }; });
  return result;
}

test('el kiosco rechaza la entrada antes de hora y la acepta a tiempo', async () => {
  const early = kiosk({ block_early_in: 1 }, at('11:30'));
  const rejected = await send(early, 'in');
  assert.equal(rejected.status, 409);
  assert.match(rejected.body.error, /entrada es a las 12:00/);
  assert.equal(early.tenantDb.punches.length, 0);
  assert.equal((await send(kiosk({ block_early_in: 1 }, at('12:00')), 'in')).status, 200);
});

test('el kiosco rechaza la salida antes de hora', async () => {
  const open = [{ punch_type: 'in', business_date: '2026-12-21', epoch: Math.floor(Date.now() / 1000) - 3600 }];
  const rejected = await send(kiosk({ block_early_out: 1 }, at('18:00'), open), 'out');
  assert.equal(rejected.status, 409);
  assert.match(rejected.body.error, /salida es a las 21:00/);
});

test('con jornada promedio se puede registrar la salida aunque falte la entrada', async () => {
  const context = kiosk({ credit_missing_punch: 1 }, at('21:05'));
  const result = await send(context, 'out');
  assert.equal(result.status, 200);
  assert.equal(result.body.punch.business_date, '2026-12-21');
  assert.deepEqual(result.body.state.available, [], 'la jornada queda cerrada');
  assert.equal((await send(context, 'in')).status, 409);
  assert.equal((await send(kiosk({ credit_missing_punch: 1 }, at('12:05')), 'out')).status, 409, 'recién llegado no cierra el día');
  assert.equal((await send(kiosk({}, at('21:05')), 'out')).status, 409, 'apagado sigue igual');
});

/* ── Liga para la caja ── */
async function cashierKiosk(devices, user = { role: 'cashier', branchId: 2 }) {
  const inserted = [];
  const tx = {
    schema: 't_demo',
    async get(sql, params) {
      if (/INSERT INTO/.test(sql)) { inserted.push(params); return { id: 9, name: params[0], access_token: params[2] }; }
      return /FROM \{s\}\.branches/.test(sql) ? { name: 'Centro' } : {};
    },
    async all() { return devices; },
  };
  const route = router.stack.find((layer) => layer.route?.path === '/cashier-kiosk').route;
  const result = { status: 200, inserted };
  const res = { set() {}, status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; } };
  await route.stack.at(-1).handle({ tdb: { tx: (callback) => callback(tx) }, tenant: { slug: 'demo' }, user }, res, (error) => { throw error; });
  return result;
}

test('la caja recibe la liga de su sucursal; se crea sólo si nunca hubo una', async () => {
  const existing = await cashierKiosk([{ name: 'Mostrador', access_token: 'abc', active: 1 }]);
  assert.deepEqual(existing.body, { name: 'Mostrador', path: '/checador/demo/abc' });
  assert.equal(existing.inserted.length, 0);

  const created = await cashierKiosk([]);
  assert.equal(created.inserted.length, 1);
  assert.equal(created.inserted[0][1], 2, 'queda en la sucursal de la caja');
  assert.match(created.body.path, /^\/checador\/demo\/.{20,}/);

  const paused = await cashierKiosk([{ name: 'Mostrador', access_token: 'abc', active: 0 }]);
  assert.equal(paused.status, 409);
  assert.equal(paused.inserted.length, 0);
  assert.equal((await cashierKiosk([], { role: 'staff' })).status, 403);
});

test('el candado de cajas sólo abre la petición de la liga', () => {
  const guard = router.stack.find((layer) => !layer.route && layer.handle.toString().includes('NON_OWNER_READ_PATHS')).handle;
  const invoke = (role, method, path) => {
    const result = {};
    guard({ user: { role, branchId: 1 }, method, path }, { status(code) { result.status = code; return this; }, json() {} }, () => { result.ok = true; });
    return result;
  };
  assert.equal(invoke('cashier', 'POST', '/cashier-kiosk').ok, true);
  assert.equal(invoke('staff', 'POST', '/cashier-kiosk').status, 403);
  assert.equal(invoke('cashier', 'POST', '/devices').status, 403);
});

test('mientras guarda, el kiosco lo dice, no se reinicia y luego deja los botones como estaban', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/js/checador-kiosk.js'), 'utf8');
  const definitions = [...source.matchAll(/^  (?:async )?function (\w+)\(/gm)];
  const index = definitions.findIndex((match) => match[1] === 'showSaving');
  const icon = { className: 'ph-fill ph-sign-in' };
  const label = { textContent: 'Entrada' };
  const classes = new Set();
  const button = { disabled: false, classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    querySelector: (tag) => (tag === 'i' ? icon : label) };
  const nodes = { '#ckCancelBtn': { disabled: false }, '#ckCountdown': { textContent: 'La pantalla se reinicia en 15 s' } };
  const cleared = [];
  const context = require('node:vm').createContext({ idleTimer: 1, countdownTimer: 2, $: (id) => nodes[id],
    clearTimeout: (id) => cleared.push(id), clearInterval: (id) => cleared.push(id),
    document: { querySelectorAll: () => [button], querySelector: () => button } });
  require('node:vm').runInContext(source.slice(definitions[index].index, definitions[index + 1].index), context);
  const restore = context.showSaving('in');
  assert.deepEqual(cleared, [1, 2]);
  assert.equal(label.textContent, 'Registrando tu entrada…');
  assert.ok(classes.has('working') && button.disabled && nodes['#ckCancelBtn'].disabled);
  restore();
  assert.equal(label.textContent, 'Entrada');
  assert.equal(icon.className, 'ph-fill ph-sign-in');
  assert.ok(!classes.has('working') && !button.disabled && !nodes['#ckCancelBtn'].disabled);
});
