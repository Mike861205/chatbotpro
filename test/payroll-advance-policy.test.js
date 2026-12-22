const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizePolicy, validatePolicyInput, periodRange, periodSalary, evaluateAdvance, newAuthCode, hashAuthCode, codeMatches,
  visibleStatus, gateAdvance, MAX_CODE_ATTEMPTS,
} = require('../src/utils/advancePolicy');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const on = normalizePolicy({ enabled: true });

test('la política de fábrica está apagada y limpia valores dañados', () => {
  const factory = normalizePolicy('');
  assert.equal(factory.enabled, false);
  assert.deepEqual([factory.period, factory.alert_percent, factory.limit_percent], ['biweekly', 50, 100]);
  assert.equal(normalizePolicy('no-json').enabled, false);
  const odd = normalizePolicy({ enabled: '1', period: 'diario', alert_percent: -5, limit_percent: 9999, alert_enabled: 'false' });
  assert.equal(odd.enabled, true);
  assert.equal(odd.period, 'biweekly');
  assert.equal(odd.alert_percent, 1);
  assert.equal(odd.limit_percent, 300);
  assert.equal(odd.alert_enabled, false);
});

test('lo que manda el panel se valida: periodo, porcentajes y alerta no mayor que el límite', () => {
  assert.match(validatePolicyInput({ period: 'diario' }).error, /quincena, semana o mes/);
  assert.match(validatePolicyInput({ alert_percent: 0 }).error, /entre 1 y 300/);
  assert.match(validatePolicyInput({ limit_percent: 'x' }).error, /entre 1 y 300/);
  assert.match(validatePolicyInput({ enabled: true, alert_percent: 120, limit_percent: 100 }).error, /alerta/);
  // Con la alerta apagada ese orden ya no importa.
  assert.equal(validatePolicyInput({ enabled: true, alert_enabled: false, alert_percent: 120, limit_percent: 100 }).error, undefined);
  assert.equal(validatePolicyInput({ enabled: true, alert_percent: 50, limit_percent: 100 }).policy.enabled, true);
});

test('el periodo: quincena 1–15 y 16–fin de mes, semana desde el día elegido, mes completo', () => {
  assert.deepEqual(periodRange('2026-12-15', 'biweekly'), { from: '2026-12-01', to: '2026-12-15' });
  assert.deepEqual(periodRange('2026-12-16', 'biweekly'), { from: '2026-12-16', to: '2026-12-31' });
  assert.deepEqual(periodRange('2026-11-30', 'biweekly'), { from: '2026-11-16', to: '2026-11-30' });
  assert.deepEqual(periodRange('2026-02-20', 'biweekly'), { from: '2026-02-16', to: '2026-02-28' });
  assert.deepEqual(periodRange('2028-02-20', 'biweekly'), { from: '2028-02-16', to: '2028-02-29' });
  assert.deepEqual(periodRange('2026-12-21', 'monthly'), { from: '2026-12-01', to: '2026-12-31' });
  // 21 dic 2026 es lunes: la semana arranca ese día con inicio en lunes y el domingo anterior con inicio en domingo.
  assert.deepEqual(periodRange('2026-12-21', 'weekly', 1), { from: '2026-12-21', to: '2026-12-27' });
  assert.deepEqual(periodRange('2026-12-23', 'weekly', 1), { from: '2026-12-21', to: '2026-12-27' });
  assert.deepEqual(periodRange('2026-12-21', 'weekly', 0), { from: '2026-12-20', to: '2026-12-26' });
  assert.equal(periodRange('no-fecha', 'biweekly'), null);
});

test('el sueldo del periodo sigue la convención del checador (mensual ÷ 30, quincena = 15 días)', () => {
  const cfg = { standard_daily_hours: 8 };
  assert.equal(periodSalary({ pay_type: 'biweekly', pay_rate: 6000 }, cfg, 'biweekly'), 6000);
  assert.equal(periodSalary({ pay_type: 'monthly', pay_rate: 12000 }, cfg, 'biweekly'), 6000);
  assert.equal(periodSalary({ pay_type: 'monthly', pay_rate: 12000 }, cfg, 'monthly'), 12000);
  assert.equal(periodSalary({ pay_type: 'weekly', pay_rate: 1400 }, cfg, 'biweekly'), 3000);
  assert.equal(periodSalary({ pay_type: 'weekly', pay_rate: 1400 }, cfg, 'weekly'), 1400);
  assert.equal(periodSalary({ pay_type: 'daily', pay_rate: 400 }, cfg, 'biweekly'), 6000);
  assert.equal(periodSalary({ pay_type: 'hourly', pay_rate: 50 }, cfg, 'weekly'), 2800);
  assert.equal(periodSalary({ pay_type: 'monthly', pay_rate: 0 }, cfg, 'biweekly'), 0, 'sin sueldo registrado no hay con qué comparar');
  assert.equal(periodSalary({}, cfg, 'biweekly'), 0);
});

test('el ejemplo del dueño: 8 adelantos de 100 no avisan, 3000 de 6000 avisan y pasar de 6000 pide autorización', () => {
  const verdict = (accumulated, amount, salary = 6000, policy = on) => evaluateAdvance({ policy, salary, accumulated, amount }).status;
  for (let i = 0; i < 8; i += 1) assert.equal(verdict(i * 100, 100), 'ok', `adelanto ${i + 1} de 100`);
  assert.equal(verdict(2900, 100), 'alert', 'al llegar justo al 50 %');
  assert.equal(verdict(2899.99, 0.01), 'ok', 'faltan 3000 para el aviso');
  assert.equal(verdict(2999.99, 0.01), 'alert');
  assert.equal(verdict(2899, 100), 'ok', 'todavía no llega al 50 %');
  assert.equal(verdict(3000, 100), 'alert', 'cada adelanto posterior sigue avisando con su acumulado');
  assert.equal(verdict(5900, 100), 'alert', 'justo el 100 % todavía pasa (avisa)');
  assert.equal(verdict(5900, 100.01), 'blocked');
  assert.equal(verdict(6000, 1), 'blocked');
  assert.equal(verdict(0, 7000), 'blocked', 'un solo adelanto mayor al sueldo');
  // Configurable por el negocio.
  const strict = normalizePolicy({ enabled: true, alert_percent: 30, limit_percent: 80 });
  assert.equal(verdict(1700, 100, 6000, strict), 'alert');
  assert.equal(verdict(4700, 101, 6000, strict), 'blocked');
  const noLimit = normalizePolicy({ enabled: true, limit_enabled: false });
  assert.equal(verdict(9000, 5000, 6000, noLimit), 'alert', 'sin límite sólo avisa');
  const noAlert = normalizePolicy({ enabled: true, alert_enabled: false });
  assert.equal(verdict(3000, 100, 6000, noAlert), 'ok', 'sin alerta no avisa antes del límite');
  // Apagado o sin sueldo: pasa.
  assert.equal(verdict(9000, 5000, 6000, normalizePolicy({ enabled: false })), 'ok');
  assert.equal(evaluateAdvance({ policy: on, salary: 0, accumulated: 9000, amount: 5000 }).reason, 'no_salary');
  assert.equal(verdict(9000, 5000, 0), 'ok');
});

test('la clave es de 6 dígitos, se guarda sólo su huella y no sirve para otra solicitud', () => {
  const code = newAuthCode();
  assert.match(code, /^\d{6}$/);
  const hash = hashAuthCode('t_demo', 7, code);
  assert.notEqual(hash, code);
  assert.equal(codeMatches('t_demo', 7, code, hash), true);
  assert.equal(codeMatches('t_demo', 7, ` ${code} `, hash), true);
  assert.equal(codeMatches('t_demo', 8, code, hash), false, 'otra solicitud');
  assert.equal(codeMatches('t_otro', 7, code, hash), false, 'otro negocio');
  assert.equal(codeMatches('t_demo', 7, code === '000000' ? '000001' : '000000', hash), false);
  assert.equal(codeMatches('t_demo', 7, 'abc', hash), false);
  assert.equal(codeMatches('t_demo', 7, code, null), false);
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 60000).toISOString();
  assert.equal(visibleStatus({ status: 'pending', expires_at: past }), 'expired');
  assert.equal(visibleStatus({ status: 'approved', expires_at: past }), 'expired');
  assert.equal(visibleStatus({ status: 'approved', expires_at: future }), 'approved');
  assert.equal(visibleStatus({ status: 'used', expires_at: past }), 'used', 'una usada no se vuelve vencida');
});

/* Base de datos de mentira con lo justo para el candado. */
function fakeTx({ policy = { enabled: true }, accumulated = 0, count = 0, pay = { pay_type: 'biweekly', pay_rate: 6000 }, auth = null } = {}) {
  const calls = { attempts: 0, used: false, locks: 0 };
  const row = auth ? { ...auth } : null;
  return {
    calls,
    schema: 't_demo',
    async get(sql, params) {
      if (sql.includes('FROM {s}.settings')) {
        if (params[0] === 'payroll_advance_policy_json') return policy ? { value: JSON.stringify(policy) } : undefined;
        return undefined;
      }
      if (sql.includes('FROM {s}.employees')) return { id: 3, name: 'Gerardo', ...pay };
      if (sql.includes('AT TIME ZONE')) return { today: '2026-12-21' };
      if (sql.includes('FROM {s}.payroll_advances')) return { total: accumulated, count };
      if (sql.includes('FROM {s}.payroll_advance_authorizations')) return row ? { ...row } : row;
      return {};
    },
    async run(sql) {
      if (sql.includes('pg_advisory_xact_lock')) calls.locks += 1;
      if (sql.includes('SET attempts = attempts + 1')) { calls.attempts += 1; if (row) row.attempts = Number(row.attempts) + 1; }
      if (sql.includes("SET status = 'used'")) calls.used = true;
      return { rowCount: 1 };
    },
  };
}

const gerardo = { id: 3, name: 'Gerardo' };
const cashier = { role: 'cashier', username: 'caja1' };
const gate = (tx, extra = {}) => gateAdvance(tx, { user: cashier, employee: gerardo, amount: 100, timezone: 'America/Mazatlan', branchId: 7, ...extra });

test('el candado: apagado, dueño y empleados sin sueldo pasan sin preguntar', async () => {
  assert.deepEqual(await gate(fakeTx({ policy: { enabled: false }, accumulated: 9000 })), { pass: true });
  assert.deepEqual(await gate(fakeTx({ policy: null, accumulated: 9000 })), { pass: true });
  assert.deepEqual(await gate(fakeTx({ accumulated: 9000 }), { user: { role: 'owner', username: 'dueño' } }), { pass: true });
  assert.deepEqual(await gate(fakeTx({ accumulated: 9000, pay: { pay_type: 'monthly', pay_rate: 0 } })), { pass: true });
  assert.deepEqual(await gate(fakeTx({ accumulated: 100 })), { pass: true }, 'poco acumulado: sin avisos');
  assert.deepEqual(await gate(fakeTx({ accumulated: 900 }), { employee: null }), { pass: true }, 'sin empleado no hay adelanto');
});

test('el candado: la alerta pide confirmar y sólo enseña acumulados, nunca el sueldo', async () => {
  const tx = fakeTx({ accumulated: 2900, count: 4 });
  const first = await gate(tx);
  assert.equal(first.stop.status, 409);
  assert.equal(first.stop.body.advance.status, 'alert');
  assert.equal(first.stop.body.advance.accumulated, 2900);
  assert.equal(first.stop.body.advance.total, 3000);
  assert.equal(first.stop.body.advance.count, 4);
  assert.equal(first.stop.body.advance.periodName, 'la quincena');
  const text = JSON.stringify(first.stop.body);
  assert.doesNotMatch(text, /6000|salary|sueldo|percent|50/, 'la caja no recibe sueldo ni porcentajes');
  assert.equal(tx.calls.locks, 1, 'se serializa por empleado');
  assert.deepEqual(await gate(fakeTx({ accumulated: 2900 }), { ack: true }), { pass: true });
});

test('el candado: pasar del límite bloquea y sin clave no hay manera de registrarlo', async () => {
  const blocked = await gate(fakeTx({ accumulated: 5950 }));
  assert.equal(blocked.stop.status, 409);
  assert.equal(blocked.stop.body.advance.status, 'blocked');
  assert.match(blocked.stop.body.error, /autorización del administrador/);
  assert.doesNotMatch(JSON.stringify(blocked.stop.body), /6000|salary|sueldo|percent/);
  // Confirmar la alerta no sirve de nada cuando ya rebasó el límite.
  assert.equal((await gate(fakeTx({ accumulated: 5950 }), { ack: true })).stop.body.advance.status, 'blocked');
  // Con id pero sin clave tampoco.
  assert.equal((await gate(fakeTx({ accumulated: 5950 }), { authId: 5 })).stop.body.advance.status, 'blocked');
});

const future = () => new Date(Date.now() + 10 * 60000).toISOString();
const approved = (code, extra = {}) => ({
  id: 5, employee_id: 3, amount: 500, branch_id: 7, requested_by: 'caja1', status: 'approved', attempts: 0, expires_at: future(),
  code_hash: hashAuthCode('t_demo', 5, code), ...extra,
});

test('con la clave correcta pasa aunque rebase el 100 % y la clave queda usada', async () => {
  const tx = fakeTx({ accumulated: 5950, auth: approved('483920') });
  const result = await gate(tx, { amount: 400, authId: 5, authCode: '483920' });
  assert.deepEqual(result, { pass: true, authorizationId: 5 });
  assert.equal(tx.calls.used, true);
});

test('la clave se rechaza si no es de esa caja, empleado, sucursal o monto, está pendiente o se acabaron los intentos', async () => {
  const run = (auth, extra = {}) => gate(fakeTx({ accumulated: 5950, auth }), { amount: 400, authId: 5, authCode: '483920', ...extra });
  assert.equal((await run(approved('483920', { requested_by: 'caja2' }))).stop.status, 404, 'otra caja');
  assert.match((await run(approved('483920', { employee_id: 9 }))).stop.body.error, /otro empleado/);
  assert.match((await run(approved('483920', { branch_id: 8 }))).stop.body.error, /otra sucursal/);
  assert.match((await run(approved('483920', { amount: 300 }))).stop.body.error, /otro monto/);
  assert.equal((await run(approved('483920'), { amount: 500 })).pass, true, 'monto igual al autorizado');
  assert.equal((await run(approved('483920', { status: 'pending', code_hash: null }))).stop.status, 409);
  assert.match((await run(approved('483920', { status: 'rejected' }))).stop.body.error, /rechazó/);
  assert.match((await run(approved('483920', { status: 'used' }))).stop.body.error, /ya se usó/);
  assert.match((await run(approved('483920', { expires_at: new Date(Date.now() - 1000).toISOString() }))).stop.body.error, /venció/);
  const spent = await run(approved('483920', { attempts: MAX_CODE_ATTEMPTS }));
  assert.equal(spent.stop.status, 429);
  assert.equal((await run(null)).stop.status, 404);
});

test('una clave equivocada suma un intento y avisa cuántos quedan', async () => {
  const tx = fakeTx({ accumulated: 5950, auth: approved('483920') });
  const wrong = await gate(tx, { amount: 400, authId: 5, authCode: '111111' });
  assert.equal(wrong.stop.status, 403);
  assert.match(wrong.stop.body.error, /Clave incorrecta\. Te quedan 4 intentos/);
  assert.equal(wrong.stop.body.advance.authError, true);
  assert.equal(tx.calls.attempts, 1);
  assert.equal(tx.calls.used, false);
  const last = await gate(fakeTx({ accumulated: 5950, auth: approved('483920', { attempts: MAX_CODE_ATTEMPTS - 1 }) }), { amount: 400, authId: 5, authCode: '111111' });
  assert.match(last.stop.body.error, /Se agotaron los intentos/);
});

/* ── Cableado de rutas y pantallas ── */
const posJs = read('src/routes/pos.js');
const costsJs = read('src/routes/costs.js');
const checadorJs = read('src/routes/checador.js');
const appJs = read('public/js/app.js');
const chkJs = read('public/js/checador.js');
const appHtml = read('public/app.html');

test('servidor: la caja y Gastos pasan por el candado dentro de la transacción del movimiento', () => {
  for (const [name, source] of [['pos', posJs], ['costs', costsJs]]) {
    assert.match(source, /await gateAdvance\(tx, \{/, `${name} llama al candado`);
    assert.match(source, /if \(gate\.stop\) return \{ advanceStop: gate\.stop \};/, name);
    assert.match(source, /if \(outcome\.advanceStop\) return res\.status\(outcome\.advanceStop\.status\)\.json\(outcome\.advanceStop\.body\);/, name);
    assert.match(source, /markAuthorizationMovement\(tx, gate\.authorizationId/, name);
  }
  // El candado va después de la huella anti duplicado y antes de insertar el movimiento.
  assert.ok(posJs.indexOf('if (recent) return { blocked: true') < posJs.indexOf('await gateAdvance(tx'));
  assert.ok(posJs.indexOf('await gateAdvance(tx') < posJs.indexOf("'INSERT INTO {s}.pos_cash_movements"));
  assert.ok(costsJs.indexOf('await gateAdvance(tx') < costsJs.indexOf('const created = await insertExpense(tx)'));
  // La caja pide autorización y consulta su estado; el estado nunca devuelve la clave.
  assert.match(posJs, /router\.post\('\/payroll-advance\/request'/);
  assert.match(posJs, /router\.get\('\/payroll-advance\/request\/:id'/);
  assert.match(posJs, /AND requested_by = \$2/);
  assert.match(posJs, /if \(verdict\.status !== 'blocked'\) return res\.status\(409\)/);
  assert.match(posJs, /if \(req\.user\.role === 'owner'\) return res\.status\(400\)/);
});

test('servidor: las reglas y las autorizaciones sólo las maneja el dueño desde el checador', () => {
  for (const route of ["router.get('/advance-policy'", "router.put('/advance-policy'", "router.get('/advance-authorizations'",
    "router.post('/advance-authorizations/:id/approve'", "router.post('/advance-authorizations/:id/reject'"]) {
    assert.ok(checadorJs.includes(route), route);
    assert.ok(checadorJs.indexOf(route) > checadorJs.indexOf('router.use(requireOwner);'), `${route} queda detrás de requireOwner`);
  }
  assert.match(checadorJs, /advance_policy: await loadAdvancePolicy\(req\.tdb\)/);
  // El listado nunca regresa la huella ni la clave.
  const listing = checadorJs.slice(checadorJs.indexOf("router.get('/advance-authorizations'"), checadorJs.indexOf("router.post('/advance-authorizations/:id/approve'"));
  assert.doesNotMatch(listing, /code_hash/);
});

test('pantalla: caja y Gastos reintentan con la alerta o la clave; el checador tiene reglas, aviso y modal', () => {
  assert.match(appJs, /sendWithAdvanceFlow\(\{ employeeId: payload\.employeeId, amount: payload\.amount \}/);
  assert.match(appJs, /sendWithAdvanceFlow\(\{ employeeId: payload\.employeeId, amount: payload\.amount, date: payload\.expenseDate \}/);
  assert.match(appJs, /api\('\/api\/pos\/payroll-advance\/request'/);
  assert.match(appJs, /advanceAck: true/);
  assert.match(appJs, /advanceAuthCode: code/);
  // La caja arma su texto con acumulados: no existe ningún campo de sueldo en lo que lee.
  const flow = appJs.slice(appJs.indexOf('function renderPayrollAdvanceModal()'), appJs.indexOf('async function pollPayrollAdvanceRequest()'));
  assert.doesNotMatch(flow, /salary|sueldo/i);
  for (const id of ['posAdvanceModal', 'posAdvanceConfirm', 'posAdvanceCode', 'chkAdvPolicyCard', 'chkAdvEnabled', 'chkAdvAlertPct',
    'chkAdvLimitPct', 'chkAdvPolicySave', 'chkAdvAuthBanner', 'chkAdvAuthModal', 'chkAdvAuthOpen']) {
    assert.match(appHtml, new RegExp(`id="${id}"`), id);
  }
  assert.ok(appHtml.indexOf('id="posCancelSaleModal"') > appHtml.indexOf('id="posMovementModal"'));
  assert.ok(appHtml.indexOf('id="posAdvanceModal"') > appHtml.indexOf('id="posMovementModal"'), 'el aviso se pinta encima del formulario de movimientos');
  assert.match(chkJs, /api\('\/api\/checador\/advance-policy'/);
  assert.match(chkJs, /advance-authorizations\/\$\{id\}\/approve/);
  assert.match(chkJs, /startAdvAuthPolling\(\);/);
});
