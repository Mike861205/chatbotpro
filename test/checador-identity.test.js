const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const router = require('../src/routes/checador');

function handler(path) {
  const kiosk = router.stack.find((layer) => layer.handle?.stack)?.handle;
  const route = kiosk?.stack.find((layer) => layer.route?.path === path)?.route;
  assert.ok(route, `Falta la ruta ${path}`);
  return route.stack.at(-1).handle;
}

async function invoke(path, body, db) {
  const req = {
    body,
    get: (name) => name === 'host' ? 'example.test' : '',
    kiosk: {
      tenant: { slug: 'restaurante', business_name: 'Restaurante' },
      device: { id: 3, methods_json: '["pin","biometric"]' },
      tenantDb: db,
    },
  };
  const result = { status: 200, body: null };
  const res = {
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
  };
  await handler(path)(req, res, (error) => { throw error; });
  return result;
}

test('la biometría ofrece sólo credenciales del número de empleado y la liga', async () => {
  const db = {
    async get(sql, params) {
      assert.match(sql, /lower\(e\.emp_code\)/);
      return params[0] === '0007' ? { id: 7, name: 'Empleado', emp_code: '0007' } : null;
    },
    async all(sql, params) {
      assert.match(sql, /c\.employee_id = \$1/);
      assert.deepEqual(params, [7, 3]);
      return [{ credential_id: 'cred-7' }];
    },
  };
  const result = await invoke('/:slug/:token/webauthn/options', { mode: 'login', code: '0007' }, db);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.publicKey.allowCredentials, [{ type: 'public-key', id: 'cred-7' }]);
  const claims = jwt.verify(result.body.challenge_token, config.JWT_SECRET, {
    issuer: 'chatbotpro', audience: 'cbp:timeclock',
  });
  assert.equal(claims.eid, 7);
  assert.equal(claims.did, 3);
});

test('rechaza una credencial perteneciente a otro empleado antes de validar la firma', async () => {
  const token = jwt.sign({ slug: 'restaurante', did: 3, eid: 7, chl: 'challenge', mode: 'login' }, config.JWT_SECRET, {
    expiresIn: 120, issuer: 'chatbotpro', audience: 'cbp:timeclock',
  });
  const db = {
    async get(sql, params) {
      assert.match(sql, /c\.device_id = \$2/);
      assert.deepEqual(params, ['cred-8', 3]);
      return { id: 8, employee_id: 8, public_key: '', algorithm: -7, sign_count: 0 };
    },
  };
  const result = await invoke('/:slug/:token/webauthn/login', {
    challenge_token: token, credential_id: 'cred-8',
  }, db);
  assert.equal(result.status, 401);
  assert.match(result.body.error, /este empleado/);
});
