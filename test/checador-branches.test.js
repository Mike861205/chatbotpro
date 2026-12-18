const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const router = require('../src/routes/checador');
const { normalizeConfig } = require('../src/utils/timeClock');
const { employeeBranchValues, saveEmployeeBranches } = require('../src/utils/employeeBranches');

const TODAY = '2026-12-17';
const EMPLOYEE = { id: 7, name: 'Ana', emp_code: '0007', branch_id: 1, active: 1, clock_enabled: 1, pay_type: 'monthly', pay_rate: 10000 };

function handler(path, method = 'post', kiosk = false) {
  const surface = kiosk ? router.stack.find((layer) => layer.handle?.stack).handle : router;
  const route = surface.stack.find((layer) => layer.route?.path === path && layer.route.methods[method])?.route;
  assert.ok(route, `Falta ${method} ${path}`);
  return route.stack.at(-1).handle;
}

async function invoke(path, db, body = {}, { kiosk, method = 'post', query = {} } = {}) {
  const result = { status: 200 };
  const req = { body, params: { id: '7' }, query, tdb: db, timezone: 'UTC', user: { role: 'owner' },
    kiosk, ip: '127.0.0.1', get: (name) => name === 'host' ? 'example.test' : name === 'x-checador-key' ? 'key' : '' };
  const res = { status(code) { result.status = code; return this; }, json(value) { result.body = value; return this; } };
  await handler(path, method, Boolean(kiosk))(req, res, (error) => {
    result.status = error.status || 500;
    result.body = { error: error.message };
  });
  return result;
}

function dbFixture(additional = [2]) {
  const db = {
    employee: { ...EMPLOYEE, pin_hash: bcrypt.hashSync('2468', 4) },
    additional: [...additional], punches: [], calls: [], rolledBack: false,
    async all(sql, params = []) {
      db.calls.push({ sql, params });
      if (sql.includes('id = ANY($1::int[])')) return params[0].filter((id) => [1, 2, 3].includes(id)).map((id) => ({ id }));
      if (sql.startsWith('SELECT branch_id FROM')) return db.additional.map((branch_id) => ({ branch_id }));
      if (sql.includes('FROM {s}.employees e')) {
        const branch = params[0];
        if (branch && !sql.includes('e.id = $1')) {
          const primaryOnly = !sql.slice(sql.indexOf('WHERE e.active')).includes('employee_branches');
          if (primaryOnly ? branch !== db.employee.branch_id : ![db.employee.branch_id, ...db.additional].includes(branch)) return [];
        }
        return [{ ...db.employee, branch_ids: [db.employee.branch_id, ...db.additional], branch_names: ['Centro', 'Norte'] }];
      }
      if (sql.includes('FROM {s}.time_clock_punches')) {
        if (sql.includes("punch_type IN ('in', 'out')")) return db.punches.filter((row) => row.id !== params[3]);
        return db.punches;
      }
      if (sql.includes('FROM {s}.time_clock_credentials')) return [{ credential_id: 'credential-7' }];
      return [];
    },
    async get(sql, params = []) {
      db.calls.push({ sql, params });
      if (sql.includes('AS today')) return { today: TODAY, now_minutes: 600 };
      if (sql.includes('AS now_minutes')) return { now_minutes: 600 };
      if (sql.includes('SELECT api_key')) return { api_key: 'key' };
      if (sql.includes('FOR UPDATE')) return { id: 7 };
      if (sql.includes('FROM {s}.employees e')) {
        if (sql.includes('LIMIT 1')) {
          if (params.length > 1) {
            assert.match(sql, /eb\.employee_id = e\.id AND eb\.branch_id = \$2/);
            if (![db.employee.branch_id, ...db.additional].includes(params[1])) return undefined;
          }
        } else if (sql.includes('JOIN {s}.branches')) {
          if (![db.employee.branch_id, ...db.additional].includes(params[1])) return undefined;
        }
        return db.employee;
      }
      if (sql.includes('FROM {s}.employees')) return db.employee;
      if (sql.includes('ORDER BY punched_at DESC LIMIT 1')) return db.punches.at(-1);
      if (sql.includes('INSERT INTO {s}.employees')) {
        db.employee = { ...db.employee, name: params[0], branch_id: params[8] };
        return { id: 7, emp_code: params[1], qr_token: 'qr-token' };
      }
      if (sql.includes('RETURNING emp_code')) return { emp_code: '0007' };
      if (sql.includes('INSERT INTO {s}.time_clock_punches')) {
        const manual = sql.includes("'manual'");
        const epoch = Math.floor(Date.now() / 1000);
        const row = { id: db.punches.length + 1, employee_id: 7, branch_id: params[manual ? 1 : 2],
          punch_type: params[manual ? 2 : 3], business_date: TODAY, epoch, local_minutes: 600, local_time: '10:00',
          punched_at: new Date(epoch * 1000).toISOString(), status: 'valid' };
        db.punches.push(row);
        return row;
      }
      return undefined;
    },
    async run(sql, params = []) {
      db.calls.push({ sql, params });
      if (sql.startsWith('DELETE FROM {s}.employee_branches')) db.additional = [];
      if (sql.includes('INSERT INTO {s}.employee_branches')) {
        if (db.failAssignments) throw new Error('Fallo al guardar sucursales');
        db.additional = [...params[1]];
      }
      if (sql.includes('UPDATE {s}.employees SET name=')) db.employee = { ...db.employee, name: params[0], branch_id: params[7] };
      return { rowCount: 1 };
    },
    async tx(callback) {
      const before = structuredClone({ employee: db.employee, additional: db.additional });
      try { return await callback(db); } catch (error) {
        Object.assign(db, before, { rolledBack: true });
        throw error;
      }
    },
  };
  return db;
}

function context(db, branch = 2) {
  return { tenantDb: db, tenant: { slug: 'demo' }, timezone: 'UTC', config: normalizeConfig({ min_punch_gap_min: 0 }),
    device: { id: branch + 10, branch_id: branch, lock_to_branch: 1, methods_json: '["pin","qr","biometric"]' } };
}

function session(kiosk, claims = {}) {
  return jwt.sign({ slug: 'demo', did: kiosk.device.id, eid: 7, mth: 'pin', ...claims }, config.JWT_SECRET,
    { expiresIn: 120, issuer: 'chatbotpro', audience: 'cbp:timeclock' });
}

test('valida todas las sucursales y normaliza duplicados sin aceptar listas vacías ni IDs inválidos', async () => {
  const db = dbFixture();
  assert.deepEqual(await employeeBranchValues(db, { branch_id: '1', branch_ids: [1, '2', 2] }), { branchId: 1, branchIds: [1, 2] });
  for (const body of [
    {}, { branch_id: 1, branch_ids: [] }, { branch_ids: '1,2' }, { branch_id: 1, branch_ids: [2] },
    { branch_ids: [true] }, { branch_ids: [[1]] }, { branch_ids: [1, 1.5] }, { branch_ids: [1, 999] }, { branch_ids: [1, 4] },
  ]) await assert.rejects(employeeBranchValues(db, body), { status: 400 });
});

test('crear y editar guardan la rotación, y volver a fijo elimina los permisos adicionales', async () => {
  const db = dbFixture([]);
  assert.equal((await invoke('/employees', db, { name: 'Ana', branch_id: 1, branch_ids: [1, 2] })).status, 200);
  assert.deepEqual(db.additional, [2]);
  const edited = await invoke('/employees/:id', db, { name: 'Ana', branch_id: 2, branch_ids: [2, 3] }, { method: 'put' });
  assert.equal(edited.status, 200);
  assert.equal(db.employee.branch_id, 2);
  assert.deepEqual(db.additional, [3]);
  assert.equal((await invoke('/employees/:id', db, { name: 'Ana', branch_id: 2, branch_ids: [2] }, { method: 'put' })).status, 200);
  assert.deepEqual(db.additional, []);
});

test('los clientes anteriores conservan las sucursales adicionales al editar', async () => {
  const db = dbFixture();
  const values = await employeeBranchValues(db, { branch_id: 1 }, 7);
  await saveEmployeeBranches(db, 7, values);
  assert.deepEqual(db.additional, [2]);
});

test('un fallo al guardar asignaciones revierte también los datos del empleado', async () => {
  const db = dbFixture();
  db.failAssignments = true;
  const result = await invoke('/employees/:id', db, { name: 'Cambio', branch_id: 3, branch_ids: [3, 2] }, { method: 'put' });
  assert.equal(result.status, 500);
  assert.equal(db.rolledBack, true);
  assert.equal(db.employee.name, 'Ana');
  assert.equal(db.employee.branch_id, 1);
  assert.deepEqual(db.additional, [2]);
});

test('NIP y QR identifican en una sucursal adicional y rechazan sucursales sin asignación', async () => {
  for (const body of [{ method: 'pin', code: '0007', pin: '2468' }, { method: 'qr', qr: 'CBP:abcdefgh1234' }]) {
    const db = dbFixture();
    assert.equal((await invoke('/:slug/:token/identify', db, body, { kiosk: context(db, 2) })).status, 200);
    assert.equal((await invoke('/:slug/:token/identify', db, body, { kiosk: context(db, 3) })).status, 401);
    db.additional = [];
    assert.equal((await invoke('/:slug/:token/identify', db, body, { kiosk: context(db, 2) })).status, 401);
    assert.equal((await invoke('/:slug/:token/identify', db, body, { kiosk: context(db, 1) })).status, 200);
  }
});

test('la biometría ofrece credenciales en la sucursal adicional y revalida los permisos antes del alta', async () => {
  const db = dbFixture();
  const kiosk = context(db);
  const options = await invoke('/:slug/:token/webauthn/options', db, { mode: 'login', code: '0007' }, { kiosk });
  assert.equal(options.status, 200);
  assert.equal(jwt.verify(options.body.challenge_token, config.JWT_SECRET).eid, 7);
  db.additional = [];
  const registerOptions = await invoke('/:slug/:token/webauthn/options', db, { mode: 'register', session: session(kiosk) }, { kiosk });
  assert.equal(registerOptions.status, 404);
  const registration = await invoke('/:slug/:token/webauthn/register', db,
    { challenge_token: session(kiosk, { mode: 'register', chl: 'challenge' }) }, { kiosk });
  assert.equal(registration.status, 404);
});

test('las checadas registran la sucursal del dispositivo y la jornada es única entre sucursales', async () => {
  const db = dbFixture();
  for (const [branch, type, expected] of [[2, 'in', 200], [1, 'in', 409], [1, 'out', 200], [2, 'in', 409]]) {
    const kiosk = context(db, branch);
    const result = await invoke('/:slug/:token/punch', db, { session: session(kiosk), type }, { kiosk });
    assert.equal(result.status, expected);
  }
  assert.deepEqual(db.punches.map((row) => row.branch_id), [2, 1]);
  db.additional = [];
  const kiosk = context(db);
  assert.equal((await invoke('/:slug/:token/punch', db, { session: session(kiosk), type: 'in' }, { kiosk })).status, 403);
});

test('el lector externo sólo permite las sucursales asignadas y guarda la sucursal utilizada', async () => {
  const db = dbFixture();
  assert.equal((await invoke('/:slug/:token/device-punch', db, { external_id: 'finger-7', type: 'in' }, { kiosk: context(db, 3) })).status, 404);
  assert.equal((await invoke('/:slug/:token/device-punch', db, { external_id: 'finger-7', type: 'in' }, { kiosk: context(db, 2) })).status, 200);
  assert.equal(db.punches[0].branch_id, 2);
});

test('las capturas manuales aceptan sucursales adicionales y rechazan sucursales ajenas', async () => {
  const db = dbFixture();
  const body = { employee_id: 7, branch_id: 3, type: 'in', date: TODAY, time: '10:00' };
  assert.equal((await invoke('/punches', db, body)).status, 400);
  assert.equal((await invoke('/punches', db, { ...body, branch_id: 2 })).status, 200);
  assert.equal(db.punches[0].branch_id, 2);
});

test('asistencia incluye rotación; nómina agrupa sólo por la principal e incluye todas las horas', async () => {
  const db = dbFixture();
  const epoch = Date.parse(`${TODAY}T10:00:00Z`) / 1000;
  db.punches.push(
    { id: 1, employee_id: 7, branch_id: 2, punch_type: 'in', business_date: TODAY, epoch, local_minutes: 600, status: 'valid' },
    { id: 2, employee_id: 7, branch_id: 1, punch_type: 'out', business_date: TODAY, epoch: epoch + 8 * 3600, local_minutes: 1080, status: 'valid' },
  );
  const query = { branch_id: '2', from: TODAY, to: TODAY };
  const attendance = await invoke('/reports/attendance', db, {}, { method: 'get', query });
  assert.equal(attendance.status, 200);
  assert.equal(attendance.body.rows.length, 1);
  assert.equal(attendance.body.rows[0].totals.worked_minutes, 480);
  assert.equal((await invoke('/payroll/preview', db, {}, { method: 'get', query })).body.items.length, 0);
  const payroll = await invoke('/payroll/preview', db, {}, { method: 'get', query: { ...query, branch_id: '1' } });
  assert.equal(payroll.status, 200);
  assert.equal(payroll.body.items.length, 1);
  assert.equal(payroll.body.items[0].worked_minutes, 480);
});
