const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const router = require('../src/routes/checador');
const { normalizeConfig } = require('../src/utils/timeClock');

const TODAY = '2026-12-17';
const EMPLOYEE = { id: 7, name: 'Mike', emp_code: '0001', branch_id: 1, clock_enabled: 1, active: 1 };
const API_KEY = 'k'.repeat(32);

function handler(path) {
  const kiosk = router.stack.find((layer) => layer.handle?.stack)?.handle;
  const route = kiosk?.stack.find((layer) => layer.route?.path === path)?.route;
  assert.ok(route, `Falta la ruta ${path}`);
  return route.stack.at(-1).handle;
}

const hhmm = (epoch) => new Date(epoch * 1000).toISOString().slice(11, 16);

/**
 * Base en memoria con lo mínimo que tocan las checadas del kiosco. El candado
 * consultivo se emula con una fila por clave para comprobar que dos checadas
 * simultáneas no se cuelan.
 */
function fakeDb(initial = []) {
  const punches = initial.map((punch, index) => ({ id: index + 1, status: 'valid', ...punch }));
  const locks = new Map();
  let lockRelease = null;

  const db = {
    schema: 't_demo',
    punches,
    async get(sql, params = []) {
      if (/pg_advisory_xact_lock/.test(sql)) {
        const key = params[0];
        while (locks.has(key)) await locks.get(key);
        let release;
        locks.set(key, new Promise((resolve) => { release = resolve; }));
        lockRelease = () => { locks.delete(key); release(); };
        return { locked: true };
      }
      if (/AS today/.test(sql)) return { today: TODAY, now_minutes: 600 };
      if (/AS now_minutes/.test(sql)) return { now_minutes: 600 };
      if (/SELECT api_key/.test(sql)) return { api_key: API_KEY };
      if (/FROM \{s\}\.employees e/.test(sql)) return EMPLOYEE;
      if (/ORDER BY punched_at DESC LIMIT 1/.test(sql)) {
        const last = punches.filter((punch) => punch.employee_id === params[0] && punch.status === 'valid').at(-1);
        return last ? { ...last, local_time: hhmm(last.epoch) } : undefined;
      }
      if (/INSERT INTO \{s\}\.time_clock_punches/.test(sql)) {
        // Cede el turno a otras checadas en curso: si no hubiera candado, ambas pasarían la validación.
        await new Promise((resolve) => setImmediate(resolve));
        const epoch = Math.floor(Date.now() / 1000);
        const row = { id: punches.length + 1, employee_id: params[0], punch_type: params[3], business_date: params[4], method: params[5], epoch, status: 'valid' };
        punches.push(row);
        return { id: row.id, punched_at: new Date(epoch * 1000).toISOString() };
      }
      return undefined;
    },
    async all(sql, params = []) {
      if (/punch_type IN \('in', 'out'\) AND id <> \$4/.test(sql)) {
        return punches
          .filter((punch) => punch.employee_id === params[0] && punch.business_date === params[1]
            && punch.status === 'valid' && ['in', 'out'].includes(punch.punch_type) && punch.id !== params[3])
          .map((punch) => ({ id: punch.id, punch_type: punch.punch_type, local_time: hhmm(punch.epoch) }));
      }
      if (/business_date >= \(\$2::date - 1\)/.test(sql)) {
        return punches
          .filter((punch) => punch.employee_id === params[0] && punch.status === 'valid')
          .map((punch) => ({ ...punch, punched_at: new Date(punch.epoch * 1000).toISOString(), local_minutes: 600 }));
      }
      return [];
    },
    async run() { return { rowCount: 1 }; },
    async tx(callback) {
      try {
        return await callback(db);
      } finally {
        if (lockRelease) { const release = lockRelease; lockRelease = null; release(); }
      }
    },
  };
  return db;
}

function context(db, cfg = {}) {
  return {
    tenant: { slug: 'demo', business_name: 'Demo' },
    device: { id: 3, branch_id: 1, methods_json: '["pin","qr","biometric"]', require_photo: 0, require_geo: 0 },
    tenantDb: db,
    timezone: 'UTC',
    config: normalizeConfig({ min_punch_gap_min: 0, ...cfg }),
  };
}

function session(method) {
  return jwt.sign({ slug: 'demo', did: 3, eid: EMPLOYEE.id, mth: method }, config.JWT_SECRET, {
    expiresIn: 120, issuer: 'chatbotpro', audience: 'cbp:timeclock',
  });
}

async function call(path, kiosk, body, headers = {}) {
  const result = { status: 200, body: null };
  const req = {
    body,
    kiosk,
    ip: '127.0.0.1',
    get: (name) => headers[name.toLowerCase()] || '',
  };
  const res = {
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
  };
  await handler(path)(req, res, (error) => {
    result.status = error.status || 500;
    result.body = { error: error.message };
  });
  return result;
}

const punch = (kiosk, method, type) => call('/:slug/:token/punch', kiosk, { session: session(method), type });

test('una sola entrada por día aunque se use otro método (credencial y luego NIP)', async () => {
  const kiosk = context(fakeDb());
  const first = await punch(kiosk, 'qr', 'in');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.state.available, ['out']);

  const second = await punch(kiosk, 'pin', 'in');
  assert.equal(second.status, 409);
  assert.match(second.body.error, /Ya tienes una entrada abierta/);

  const third = await punch(kiosk, 'biometric', 'in');
  assert.equal(third.status, 409);
  assert.equal(kiosk.tenantDb.punches.filter((item) => item.punch_type === 'in').length, 1);
});

test('tras la salida la jornada queda cerrada para cualquier método', async () => {
  const kiosk = context(fakeDb());
  assert.equal((await punch(kiosk, 'pin', 'in')).status, 200);
  const out = await punch(kiosk, 'biometric', 'out');
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.state.available, []);
  assert.equal(out.body.state.day_closed, true);

  const again = await punch(kiosk, 'qr', 'in');
  assert.equal(again.status, 409);
  assert.match(again.body.error, /jornada de hoy ya está completa/);

  const outAgain = await punch(kiosk, 'pin', 'out');
  assert.equal(outAgain.status, 409);
  assert.match(outAgain.body.error, /Ya registraste tu salida de hoy/);
  assert.equal(kiosk.tenantDb.punches.length, 2);
});

test('empezar el seguimiento mañana no impide guardar hoy y tampoco permite otra jornada duplicada', async () => {
  const kiosk = context(fakeDb(), { attendance_start_enabled: 1, attendance_start_date: '2026-12-18' });
  assert.equal((await punch(kiosk, 'qr', 'in')).status, 200);
  assert.equal((await punch(kiosk, 'pin', 'out')).status, 200);
  const duplicate = await punch(kiosk, 'qr', 'in');
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.body.error, /jornada de hoy ya está completa/);
  assert.deepEqual(kiosk.tenantDb.punches.map(row => [row.punch_type, row.business_date, row.status]),
    [['in', TODAY, 'valid'], ['out', TODAY, 'valid']]);
});

test('no hay salida sin entrada ni movimientos de comida', async () => {
  const kiosk = context(fakeDb());
  const out = await punch(kiosk, 'pin', 'out');
  assert.equal(out.status, 409);
  assert.match(out.body.error, /registra primero tu entrada/);

  for (const type of ['break_start', 'break_end']) {
    const meal = await punch(kiosk, 'pin', type);
    assert.equal(meal.status, 400);
    assert.match(meal.body.error, /sólo registra entrada y salida/);
  }
  assert.equal(kiosk.tenantDb.punches.length, 0);
});

test('quien quedó en comida por una checada anterior sólo puede registrar su salida', async () => {
  const now = Math.floor(Date.now() / 1000);
  const db = fakeDb([
    { employee_id: 7, punch_type: 'in', business_date: TODAY, epoch: now - 3 * 3600 },
    { employee_id: 7, punch_type: 'break_start', business_date: TODAY, epoch: now - 3600 },
  ]);
  const kiosk = context(db);
  const entry = await punch(kiosk, 'pin', 'in');
  assert.equal(entry.status, 409);
  const out = await punch(kiosk, 'pin', 'out');
  assert.equal(out.status, 200);
  assert.equal(out.body.punch.business_date, TODAY);
});

test('dos checadas simultáneas (credencial y NIP a la vez) registran una sola entrada', async () => {
  const kiosk = context(fakeDb());
  const results = await Promise.all([punch(kiosk, 'qr', 'in'), punch(kiosk, 'pin', 'in')]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(kiosk.tenantDb.punches.length, 1);
});

test('el lector externo sigue la misma regla y no pasa de la salida', async () => {
  const kiosk = context(fakeDb());
  const device = (body) => call('/:slug/:token/device-punch', kiosk, { employee_ref: '0001', ...body }, { 'x-checador-key': API_KEY });

  assert.equal((await device({})).body.punch.business_date, TODAY);           // sin tipo: entrada
  assert.equal(kiosk.tenantDb.punches.at(-1).punch_type, 'in');
  assert.equal((await device({})).status, 200);                               // sin tipo: salida
  assert.equal(kiosk.tenantDb.punches.at(-1).punch_type, 'out');
  const third = await device({});
  assert.equal(third.status, 409);
  assert.match(third.body.error, /jornada de hoy ya está completa/);
  assert.equal((await device({ type: 'in' })).status, 409);
  assert.equal(kiosk.tenantDb.punches.length, 2);
});

test('el anti doble checada sigue aplicando entre entrada y salida', async () => {
  const kiosk = context(fakeDb(), { min_punch_gap_min: 1 });
  assert.equal((await punch(kiosk, 'pin', 'in')).status, 200);
  const out = await punch(kiosk, 'qr', 'out');
  assert.equal(out.status, 409);
  assert.match(out.body.error, /espera 1 min/);
});
