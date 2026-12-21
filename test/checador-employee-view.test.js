const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const router = require('../src/routes/checador');
const { normalizeConfig } = require('../src/utils/timeClock');

const TODAY = '2026-12-20';
const CONFIG = { standard_weekly_hours: 46, goal_biweekly_hours: 92, goal_monthly_hours: 184,
  attendance_start_enabled: 1, attendance_start_date: '2026-12-18', attendance_period_mode: 'closed_30',
  attendance_proration_basis: 'weekly_daily', attendance_reference_workdays: 6, default_payroll_period: 'biweekly',
  late_tolerance_min: 0, late_mode: 'per_day_each_three', warning_note: 'PRIVATE_RULE', show_progress_to_employees: 1 };
const EMPLOYEES = [
  { id: 7, name: 'Ana', branch_id: 1, branch_ids: [1], rest_weekday: 1 },
  { id: 8, name: 'Luis', branch_id: 1, branch_ids: [1], rest_weekday: 2 },
  { id: 9, name: 'Otro empleado', branch_id: 2, branch_ids: [2], rest_weekday: 0 },
  { id: 10, name: 'Rotativo', branch_id: 2, branch_ids: [2, 1], rest_weekday: 3 },
].map(row => ({ ...row, emp_code: String(row.id), schedule_id: 1, active: 1, clock_enabled: 1,
  pay_rate: 15000, salary_base: 15000, pay_type: 'monthly', phone: 'PRIVATE_PHONE', notes: 'PRIVATE_EMPLOYEE' }));
const DAYS = [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ schedule_id: 1, weekday, is_rest: 0,
  start_time: '12:00', end_time: '21:00', break_minutes: 30 }));
function punch(id, date, type, time, branch_id = 1) {
  return { employee_id: id, business_date: date, punch_type: type, branch_id, status: 'valid',
    epoch: Date.parse(`${date}T${time}:00Z`) / 1000, punched_at: `${date}T${time}:00Z`,
    local_minutes: Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), notes: 'PRIVATE_PUNCH' };
}
const PUNCHES = [punch(7, '2026-12-18', 'in', '12:10'), punch(7, '2026-12-18', 'out', '21:00'),
  punch(8, '2026-12-18', 'in', '12:00'), punch(8, '2026-12-18', 'out', '17:00'), punch(8, '2026-12-19', 'in', '12:00'),
  punch(9, '2026-12-18', 'in', '12:00', 2), punch(9, '2026-12-18', 'out', '14:00', 2),
  punch(10, '2026-12-19', 'in', '12:00', 1), punch(10, '2026-12-19', 'out', '21:00', 2)];

function fixture(overrides = {}, punches = PUNCHES) {
  const config = { ...CONFIG, ...overrides };
  const calls = [];
  function scoped(sql, params) {
    const where = sql.slice(sql.lastIndexOf('WHERE'));
    const branch = where.match(/eb\.branch_id = \$(\d+)/);
    const individual = where.match(/(?:e\.id|p\.employee_id) = \$(\d+)/);
    return EMPLOYEES.filter(row => (!branch || row.branch_ids.includes(Number(params[Number(branch[1]) - 1])))
      && (!individual || row.id === Number(params[Number(individual[1]) - 1])));
  }
  const db = {
    async get(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('settings')) return { value: JSON.stringify(config) };
      if (sql.includes('AS today')) return { today: TODAY, now_minutes: 22 * 60 };
      if (sql.includes('AS now_minutes')) return { now_minutes: 22 * 60 };
      if (sql.includes('FROM {s}.employees e')) return EMPLOYEES[0];
      return undefined;
    },
    async all(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM {s}.employees e')) return scoped(sql, params);
      if (sql.includes('FROM {s}.work_schedule_days')) return DAYS;
      if (sql.includes('FROM {s}.work_schedules')) return [{ id: 1, name: 'PRIVATE_SCHEDULE', active: 1 }];
      if (sql.includes('FROM {s}.attendance_incidences')) return [{ id: 1, employee_id: 7, incidence_type: 'permiso_con_goce',
        date_from: '2026-12-19', date_to: '2026-12-19', pay_factor: 1, notes: 'PRIVATE_INCIDENCE' }];
      if (sql.includes('FROM {s}.time_clock_punches p')) {
        const allowed = new Set(scoped(sql, params).map(row => row.id));
        return punches.filter(row => allowed.has(row.employee_id) && row.business_date >= params[0] && row.business_date <= params[1]);
      }
      if (sql.includes('FROM {s}.time_clock_punches')) return punches.filter(row => row.employee_id === params[0] && row.business_date >= '2026-12-19');
      return [];
    },
  };
  return { db, calls, config };
}

async function report({ role = 'cashier', branchId = 1, query = {}, config = {}, punches } = {}) {
  const f = fixture(config, punches);
  const route = router.stack.find(layer => layer.route?.path === '/reports/attendance').route;
  const result = { status: 200, calls: f.calls };
  const res = { status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; } };
  await route.stack.at(-1).handle({ tdb: f.db, timezone: 'UTC', query, user: { role, branchId } }, res,
    error => { throw error; });
  return result;
}

function assertBasic(body) {
  assert.deepEqual(Object.keys(body).sort(), ['from', 'to', 'grouping', 'today', 'measurement_period', 'rows'].sort());
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_|calculation|reference_work|period_goal|tracking|pay_rate|salary|incidence|schedule|notes|late_mode|tolerance/);
  for (const row of body.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['employee', 'progress', 'days'].sort());
    assert.deepEqual(Object.keys(row.employee).sort(), ['id', 'name', 'emp_code', 'avatar_color'].sort());
    if (row.progress) assert.deepEqual(Object.keys(row.progress).sort(), ['goal_minutes', 'worked_minutes', 'remaining_minutes', 'percent', 'status'].sort());
    for (const day of row.days) assert.deepEqual(Object.keys(day).sort(), ['date', 'entry_minutes', 'exit_minutes', 'worked_minutes', 'late_minutes', 'open_shift', 'counts_toward_progress'].sort());
  }
}

test('la caja recibe únicamente entradas, salidas, retardos, horas diarias y avance individual de su sucursal', async () => {
  const result = await report({ query: { branch_id: '2', group: 'month' } });
  assert.equal(result.status, 200);
  assertBasic(result.body);
  assert.equal(result.body.grouping, 'day');
  assert.deepEqual(result.body.rows.map(row => row.employee.id), [7, 8, 10]);
  const [ana, luis, rotativo] = result.body.rows;
  assert.deepEqual(ana.days, [{ date: '2026-12-18', entry_minutes: 730, exit_minutes: 1260, worked_minutes: 530, late_minutes: 10, open_shift: false, counts_toward_progress: true }]);
  assert.equal(ana.progress.worked_minutes, 530);
  assert.equal(luis.progress.worked_minutes, 300);
  assert.equal(luis.days[1].entry_minutes, 720);
  assert.equal(luis.days[1].exit_minutes, null);
  assert.equal(luis.days[1].open_shift, true);
  assert.equal(rotativo.progress.worked_minutes, 540);
  assert.equal(rotativo.days[0].exit_minutes, 1260);
});

test('la caja y el administrador pueden consultar checadas previas al inicio sin sumarlas al avance', async () => {
  const punches = [punch(7, '2026-12-17', 'in', '21:40'), punch(7, '2026-12-17', 'out', '21:50'), ...PUNCHES];
  const result = (await report({ punches })).body;
  assertBasic(result);
  assert.deepEqual(result.rows[0].days[0], { date: '2026-12-17', entry_minutes: 1300, exit_minutes: 1310,
    worked_minutes: 10, late_minutes: 0, open_shift: false, counts_toward_progress: false });
  assert.equal(result.rows[0].progress.worked_minutes, 530);
  assert.deepEqual(result.rows[0].progress, (await report()).body.rows[0].progress);
  const owner = (await report({ role: 'owner', punches, query: { from: '2026-12-17', to: '2026-12-17' } })).body;
  assert.equal(owner.totals.worked_minutes, 0);
  assert.equal(owner.totals.late_count, 0);
  assert.equal(owner.rows[0].days[0].status, 'antes_inicio');
  assert.equal(owner.rows[0].days[0].recorded.worked_minutes, 10);
  assert.equal(owner.rows[0].progress.goal_minutes, 0);
});

test('los registros del 31 excluidos de la meta se conservan para consulta en la caja', async () => {
  const result = (await report({ punches: [punch(7, '2026-12-31', 'in', '12:00'), punch(7, '2026-12-31', 'out', '21:00')],
    query: { from: '2026-12-31', to: '2026-12-31', employee_id: '7' } })).body;
  assertBasic(result);
  assert.equal(result.rows[0].days[0].worked_minutes, 540);
  assert.equal(result.rows[0].days[0].counts_toward_progress, false);
  assert.equal(result.rows[0].progress.worked_minutes, 0);
});

test('seleccionar un empleado mantiene el aislamiento de sucursal y nunca mezcla sus horas', async () => {
  const own = await report({ query: { employee_id: '8', branch_id: '2' } });
  assert.deepEqual(own.body.rows.map(row => row.employee.id), [8]);
  assert.equal(own.body.rows[0].progress.worked_minutes, 300);
  const other = await report({ query: { employee_id: '9', branch_id: '2' } });
  assert.deepEqual(other.body.rows, []);
  assert.equal((await report({ branchId: null })).status, 403);
});

test('la cuenta administradora conserva las reglas; el personal recibe la vista básica y el interruptor de progreso se respeta', async () => {
  const admin = await report({ role: 'owner' });
  assert.ok(admin.body.config);
  assert.ok(admin.body.rows[0].progress.calculation);
  assert.equal(admin.body.rows[0].employee.pay_rate, 15000);
  assertBasic((await report({ role: 'staff' })).body);
  const hidden = await report({ config: { show_progress_to_employees: 0 } });
  assert.ok(hidden.body.rows.every(row => row.progress === null));
  assert.equal(hidden.body.rows[0].days[0].entry_minutes, 730);
});

test('el servidor bloquea reglas, nómina, empleados y exportaciones para cajas y personal aunque escriban la URL', () => {
  const guard = router.stack.find(layer => !layer.route && layer.handle.toString().includes('NON_OWNER_READ_PATHS')).handle;
  function invoke(role, method, url, branchId = 1) {
    const result = {};
    const res = { status(code) { result.status = code; return this; }, json() { return this; } };
    guard({ user: { role, branchId }, method, path: url }, res, () => { result.allowed = true; });
    return result;
  }
  for (const role of ['cashier', 'staff']) {
    for (const [method, url] of [['GET', '/config'], ['PUT', '/config'], ['GET', '/employees'], ['POST', '/punches'], ['GET', '/payroll/preview'], ['GET', '/reports/export'], ['GET', '/overview']]) {
      assert.equal(invoke(role, method, url).status, 403);
    }
    assert.equal(invoke(role, 'GET', '/reports/attendance').allowed, true);
    assert.equal(invoke(role, 'GET', '/reports/progress').allowed, true);
    assert.equal(invoke(role, 'POST', '/reports/progress').status, 403);
  }
  for (const branch of [null, 0, -1, 1.5, 'abc']) {
    assert.equal(invoke('cashier', 'GET', '/reports/attendance', branch).status, 403);
    assert.equal(invoke('cashier', 'GET', '/reports/progress', branch).status, 403);
  }
  assert.equal(invoke('owner', 'PUT', '/config').allowed, true);
});

test('el kiosco entrega el avance propio sin fórmulas ni reglas de descuento', async () => {
  const f = fixture();
  const surface = router.stack.find(layer => layer.handle?.stack).handle;
  const route = surface.stack.find(layer => layer.route?.path === '/:slug/:token/identify').route;
  const result = {};
  const res = { status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; } };
  await route.stack.at(-1).handle({ body: { method: 'qr', qr: 'CBP:abcdefgh1234' },
    kiosk: { tenantDb: f.db, config: normalizeConfig(f.config), timezone: 'UTC', tenant: { slug: 'demo' }, device: { id: 1, methods_json: '["qr"]' } } }, res, error => { throw error; });
  assert.equal(result.body.employee.id, 7);
  assert.deepEqual(Object.keys(result.body.state.period.progress).sort(), ['goal_minutes', 'worked_minutes', 'remaining_minutes', 'percent', 'status'].sort());
  assert.doesNotMatch(JSON.stringify(result.body.state.period), /calculation|reference_work|weekly_goal|scheduled_minutes/);
  assert.doesNotMatch(JSON.stringify(result.body.state.notices), /descuent|sueldo|PRIVATE_|cada 3/i);
  assert.match(result.body.state.notices[0].text, /1/);
});

test('la vista de caja muestra una tarjeta y tabla por empleado sin fórmulas, reglas ni totales conjuntos', async () => {
  const attendance = (await report({ punches: [punch(7, '2026-12-17', 'in', '21:40'), punch(7, '2026-12-17', 'out', '21:50'), ...PUNCHES] })).body;
  const source = fs.readFileSync(path.join(__dirname, '../public/js/checador.js'), 'utf8');
  const definitions = [...source.matchAll(/^  (?:async )?function (\w+)\(/gm)];
  function fragment(name) { const n = definitions.findIndex(match => match[1] === name); return source.slice(definitions[n].index, definitions[n + 1].index); }
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false }); return nodes.get(id); };
  const context = vm.createContext({ ATTENDANCE: attendance, $c: node, employeeViewMode: () => true,
    esc: text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    pad: value => String(value).padStart(2, '0'), emptyState: () => '<p>Sin empleados</p>' });
  for (const name of ['hours', 'pct', 'dayLabel', 'initials', 'employeeClockTime', 'employeeProgressBar', 'renderEmployeeAttendance', 'renderAttendance', 'goalCalculation', 'renderTrackingNotice']) {
    vm.runInContext(fragment(name), context);
  }
  context.renderAttendance();
  const html = node('#chkAttendanceTable').innerHTML;
  assert.equal((html.match(/data-chk-employee=/g) || []).length, 3);
  for (const word of ['Ana', 'Luis', 'Rotativo', 'Entrada', 'Salida', 'Retardo', 'Horas del día', '12:10', '21:00', '8:50 h', '5:00 h', '9:00 h', 'En turno', '21:40', '21:50', '0:10 h', 'Solo consulta']) assert.ok(html.includes(word), word);
  assert.doesNotMatch(html, /Cómo se calcula|Jornada|Totales|Faltas|descanso|92:00|46:00|PRIVATE_/i);
  assert.equal(node('#chkAttendanceTotals').hidden, true);
  assert.equal(context.employeeClockTime(0), '00:00');
  assert.equal(context.employeeClockTime(null), '—');
  assert.equal(context.goalCalculation({ calculation: { basis: 'weekly_daily' } }), '');
  context.renderTrackingNotice();
  assert.equal(node('#chkTrackingNotice').hidden, true);
  assert.equal(node('#chkTrackingNotice').innerHTML, '');
});

test('el detalle del administrador muestra las horas previas al inicio en la hora del negocio', async () => {
  const attendance = (await report({ role: 'owner', punches: [punch(7, '2026-12-17', 'in', '21:40'), punch(7, '2026-12-17', 'out', '21:50')],
    query: { from: '2026-12-17', to: '2026-12-17', employee_id: '7' } })).body;
  const source = fs.readFileSync(path.join(__dirname, '../public/js/checador.js'), 'utf8');
  const definitions = [...source.matchAll(/^  (?:async )?function (\w+)\(/gm)];
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', scrollIntoView() {} }); return nodes.get(id); };
  const context = vm.createContext({ ATTENDANCE: attendance, $c: node, employeeViewMode: () => false,
    esc: String, pad: value => String(value).padStart(2, '0'), STATUS_META: { antes_inicio: ['Antes del inicio', 'rest'] } });
  for (const name of ['hours', 'dayLabel', 'employeeClockTime', 'renderDetail']) {
    const index = definitions.findIndex(match => match[1] === name);
    vm.runInContext(source.slice(definitions[index].index, definitions[index + 1].index), context);
  }
  context.renderDetail(7);
  const html = node('#chkDetailTable').innerHTML;
  for (const word of ['21:40', '21:50', '0:10', 'Solo consulta', 'Antes del inicio']) assert.ok(html.includes(word), word);
  assert.equal(node('#chkDetailCard').hidden, false);
});

test('el kiosco distingue una identificación sin nuevo registro y usa la hora del negocio', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/checador-kiosk.js'), 'utf8');
  const definitions = [...source.matchAll(/^  (?:async )?function (\w+)\(/gm)];
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', style: {} }); return nodes.get(id); };
  const context = vm.createContext({ $: node, DEVICE: { timezone: 'America/Jamaica', device: { methods: ['pin'] } },
    EMPLOYEE: { name: 'Mike' }, STATE: { available: [], worked_minutes_today: 27,
      day_entry_at: '2026-12-18T02:10:21Z', day_exit_at: '2026-12-18T02:36:58Z' },
    window: {}, location: { protocol: 'http:' }, esc: String, pad: value => String(value).padStart(2, '0'), renderWeek() {} });
  for (const name of ['formatMinutes', 'formatClock', 'tickClock', 'renderEmployee']) {
    const index = definitions.findIndex(match => match[1] === name);
    vm.runInContext(source.slice(definitions[index].index, definitions[index + 1].index), context);
  }
  vm.runInContext('renderEmployee()', context);
  const html = node('#ckActions').innerHTML;
  assert.match(html, /No se registró una nueva checada/);
  assert.match(html, /Entrada 21:10 · Salida 21:36/);
  assert.doesNotMatch(html, /data-punch=/);
  assert.equal(vm.runInContext("formatClock(new Date('2026-12-18T02:40:05Z'))", context), '21:40');
  assert.equal(vm.runInContext("formatClock(new Date('2026-12-18T02:40:05Z'), {seconds: true})", context), '21:40:05');
});

/* ── Avance de horas en las cajas (/reports/progress) ── */
async function progressReport({ role = 'cashier', branchId = 1, query = {}, config = {}, punches } = {}) {
  const f = fixture(config, punches);
  const route = router.stack.find(layer => layer.route?.path === '/reports/progress').route;
  const result = { status: 200 };
  const res = { status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; } };
  await route.stack.at(-1).handle({ tdb: f.db, timezone: 'UTC', query, user: { role, branchId } }, res, error => { throw error; });
  return result;
}

test('la caja recibe sólo el avance de horas de los empleados de su sucursal, sin días, retardos ni reglas', async () => {
  const { status, body } = await progressReport({ query: { branch_id: '2' } });
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ['enabled', 'from', 'period', 'rows', 'to', 'today']);
  assert.equal(body.enabled, true);
  assert.equal(body.period.label, 'quincena');
  assert.deepEqual(body.rows.map(row => row.employee.id), [7, 8, 10], 'ignora el branch_id de la URL: sólo su sucursal');
  for (const row of body.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['employee', 'live_minutes', 'progress']);
    assert.deepEqual(Object.keys(row.employee).sort(), ['avatar_color', 'emp_code', 'id', 'name']);
    assert.deepEqual(Object.keys(row.progress).sort(), ['extra_minutes', 'goal_minutes', 'percent', 'remaining_minutes', 'status', 'worked_minutes']);
    assert.ok(row.progress.goal_minutes > 0);
  }
  assert.deepEqual(body.rows.map(row => row.progress.worked_minutes), [530, 300, 540]);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_|calculation|late|pay_rate|salary|schedule|notes|incidence|entry_minutes/);
});

test('el avance respeta el interruptor «mostrar avance a los empleados» y el aislamiento de sucursal', async () => {
  const hidden = (await progressReport({ config: { show_progress_to_employees: 0 } })).body;
  assert.equal(hidden.enabled, false);
  assert.deepEqual(hidden.rows, []);
  assert.equal((await progressReport({ branchId: null })).status, 403);
  const rest = (await progressReport({ branchId: 2 })).body;
  assert.deepEqual(rest.rows.map(row => row.employee.id), [9, 10]);
  assert.equal((await progressReport({ role: 'owner' })).body.rows.length, 4);
});

test('el turno en curso se muestra aparte y no se suma a las horas registradas', async () => {
  const now = mock.method(Date, 'now', () => Date.parse('2026-12-20T15:30:00Z'));
  try {
    const open = [...PUNCHES, punch(7, '2026-12-20', 'in', '12:00')];
    const rows = (await progressReport({ punches: open })).body.rows;
    const byId = Object.fromEntries(rows.map(row => [row.employee.id, row]));
    assert.equal(byId[7].live_minutes, 210, '12:00 → 15:30');
    assert.equal(byId[7].progress.worked_minutes, 530, 'las horas registradas no cambian hasta checar salida');
    assert.equal(byId[8].live_minutes, 0, 'una entrada de ayer sin salida es un turno olvidado, no un turno en curso');
    assert.equal(byId[10].live_minutes, 0);
    // Con «pagar turnos sin salida» el turno abierto ya cuenta en las horas: no se duplica.
    const paid = (await progressReport({ punches: open, config: { allow_open_shift_pay: 1 } })).body.rows;
    assert.equal(paid.find(row => row.employee.id === 7).live_minutes, 0);
    // Al checar salida deja de ser «en curso» y pasa a horas registradas.
    const closed = (await progressReport({ punches: [...open, punch(7, '2026-12-20', 'out', '15:00')] })).body.rows;
    assert.equal(closed.find(row => row.employee.id === 7).live_minutes, 0);
    assert.equal(closed.find(row => row.employee.id === 7).progress.worked_minutes, 530 + 180);
  } finally { now.mock.restore(); }
});

test('la vista de caja pinta sólo avance: horas, meta, porcentaje, barra y turno en curso', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/checador.js'), 'utf8');
  const definitions = [...source.matchAll(/^  (?:async )?function (\w+)\(/gm)];
  function fragment(name) { const n = definitions.findIndex(match => match[1] === name); return source.slice(definitions[n].index, definitions[n + 1].index); }
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false }); return nodes.get(id); };
  const context = vm.createContext({ $c: node,
    esc: text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    pad: value => String(value).padStart(2, '0'), emptyState: (icon, title, text) => `<p>${title}|${text}</p>` });
  for (const name of ['hours', 'pct', 'dayLabel', 'initials', 'cashierProgressCard', 'renderCashierProgress']) vm.runInContext(fragment(name), context);
  const base = { from: '2026-12-16', to: '2026-12-31', period: { preset: 'biweek', label: 'quincena' }, enabled: true };
  const rows = [
    { employee: { id: 1, name: 'Ana Pérez', emp_code: '0010', avatar_color: '#123456' }, live_minutes: 192,
      progress: { goal_minutes: 5520, worked_minutes: 2790, remaining_minutes: 2730, percent: 50.5, status: 'on_track', extra_minutes: 0 } },
    { employee: { id: 2, name: 'Beto' }, live_minutes: 0,
      progress: { goal_minutes: 5520, worked_minutes: 5600, remaining_minutes: 0, percent: 101.4, status: 'done', extra_minutes: 80 } },
    { employee: { id: 3, name: 'Sin meta' }, live_minutes: 0, progress: null },
  ];
  context.renderCashierProgress({ ...base, rows });
  const html = node('#chkAttendanceTable').innerHTML;
  assert.equal((html.match(/data-chk-employee=/g) || []).length, 3);
  for (const word of ['Ana Pérez', 'No. 0010', '46:30', '/ 92:00 h', '50.5%', 'Faltan', '45:30 h', 'En turno', '3:12 h', 'chk-cprogress-livebar',
    'Meta alcanzada', '+1:20 h extra', '--chk-fill:100%', 'Sin meta de horas asignada']) assert.ok(html.includes(word), word);
  assert.match(html, /--chk-fill:50\.5%;--chk-live:3\.4/);
  assert.equal((html.match(/chk-cprogress-livebar/g) || []).length, 1, 'sólo quien está en turno lleva tramo en vivo');
  assert.doesNotMatch(html, /Entrada|Salida|Retardo|Faltas|Atrasado|Horas del día|<table/);
  assert.match(node('#chkAttendanceTitle').innerHTML, /Avance de horas · esta quincena/);
  context.renderCashierProgress({ ...base, enabled: false, rows: [] });
  assert.match(node('#chkAttendanceTable').innerHTML, /no está disponible/);
  context.renderCashierProgress({ ...base, rows: [] });
  assert.match(node('#chkAttendanceTable').innerHTML, /Sin empleados en esta sucursal/);
});

test('las cajas abren el avance de horas y el administrador conserva su tablero completo', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/checador.js'), 'utf8');
  assert.match(source, /if \(cashierMode\(\)\) \{[\s\S]*?loadCashierProgress\(\);[\s\S]*?return;/);
  assert.match(source, /async function refreshCurrentTab\(\) \{\s+if \(cashierMode\(\)\) \{\s+await loadCashierProgress/);
  const owner = source.slice(source.indexOf('async function loadChecador()'));
  assert.match(owner, /remove\('chk-employee-view', 'chk-progress-only'\)/);
  assert.doesNotMatch(owner.slice(0, owner.indexOf('await openTab(TAB)')), /loadCashierProgress/);
  const css = fs.readFileSync(path.join(__dirname, '../public/css/checador-admin.css'), 'utf8');
  assert.match(css, /\.chk-progress-only \.chk-filters \{ display: none !important; \}/);
});
