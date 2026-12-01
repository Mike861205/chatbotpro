const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// ---- Database stub: these tests never open a connection ---------------------------
const dbPath = require.resolve('../src/db');
const writeListeners = new Set();
const dbCalls = { auth: 0, branch: 0 };
let authRow;
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    q: async (sql) => {
      if (/FROM users u/.test(sql)) { dbCalls.auth++; return { rows: authRow ? [JSON.parse(JSON.stringify(authRow))] : [] }; }
      return { rows: [], rowCount: 0 };
    },
    tdb: () => ({ get: async () => { dbCalls.branch++; return { id: 3, name: 'Sucursal Centro' }; } }),
    onDataWrite: (listener) => { writeListeners.add(listener); return () => writeListeners.delete(listener); },
    slugForSchema: () => '',
  },
};
const notifyWrite = (change) => writeListeners.forEach((listener) => listener({ auth: false, kdsSchemas: [], droppedSchemas: [], ...change }));

const { classifyWrite, mergeChanges, instrumentClient } = require('../src/utils/writeEvents');
const { createTtlCache } = require('../src/utils/ttlCache');
const { createCachedRead } = require('../src/utils/cachedRead');
const { startKdsLiveUpdates } = require('../src/utils/kdsLiveUpdates');
const { isBranchStockInitialized, forgetBranchStockInitialized } = require('../src/utils/branchStock');
const { requireAuth, signToken, authCache } = require('../src/middleware/auth');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

// ---- writeEvents: which statements matter -------------------------------------------
test('classifyWrite detecta escrituras que importan y ignora lecturas y tablas parecidas', () => {
  assert.equal(classifyWrite('SELECT * FROM tenants'), null);
  assert.equal(classifyWrite('SELECT id FROM "t_a".orders WHERE id=$1 FOR UPDATE'), null);
  assert.equal(classifyWrite('UPDATE tenant_payments SET note=$1'), null);
  assert.equal(classifyWrite('UPDATE superadmin_users SET active=0'), null);
  assert.equal(classifyWrite('INSERT INTO "t_a".settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value'), null);
  assert.deepEqual(classifyWrite("UPDATE tenants SET billing_status='suspended' WHERE id=$1"), { auth: true, kdsSchemas: [], droppedSchemas: [] });
  assert.equal(classifyWrite('UPDATE public.users SET active=0 WHERE id=$1').auth, true);
  assert.equal(classifyWrite('INSERT INTO users (tenant_id) VALUES ($1)').auth, true);
  assert.equal(classifyWrite('DELETE FROM tenants WHERE id=$1').auth, true);
  assert.equal(classifyWrite('UPDATE "t_a".branches SET name=$1').auth, true);
  assert.deepEqual(classifyWrite('INSERT INTO "t_el_pollo_loco".orders (items) VALUES ($1)'), { auth: false, kdsSchemas: ['t_el_pollo_loco'], droppedSchemas: [] });
  assert.deepEqual(classifyWrite('UPDATE "t_a".kds_ticket_states SET status=$1').kdsSchemas, ['t_a']);
  assert.deepEqual(classifyWrite('INSERT INTO "t_a".table_rounds (items) VALUES ($1)').kdsSchemas, ['t_a']);
  assert.deepEqual(classifyWrite('WITH moved AS (UPDATE "t_b".orders SET status=$1 RETURNING id) SELECT * FROM moved').kdsSchemas, ['t_b']);
  assert.deepEqual(classifyWrite('DROP SCHEMA IF EXISTS "t_gone" CASCADE').droppedSchemas, ['t_gone']);
  // A write to an unrelated tenant table must not wake any KDS screen.
  assert.equal(classifyWrite('UPDATE "t_a".branch_inventory SET quantity=quantity-1'), null);
  assert.deepEqual(mergeChanges({ auth: false, kdsSchemas: ['t_a'], droppedSchemas: [] }, { auth: true, kdsSchemas: ['t_a', 't_b'], droppedSchemas: [] }), { auth: true, kdsSchemas: ['t_a', 't_b'], droppedSchemas: [] });
});

function fakeClient() {
  const sent = [];
  return {
    sent,
    query(first, ...rest) {
      const text = typeof first === 'string' ? first : first.text;
      sent.push(text);
      const callback = typeof rest.at(-1) === 'function' ? rest.at(-1) : null;
      const failing = text.includes('BOOM');
      if (callback) { process.nextTick(() => callback(failing ? new Error('boom') : null, { rows: [] })); return undefined; }
      return failing ? Promise.reject(new Error('boom')) : Promise.resolve({ rows: [] });
    },
  };
}

test('instrumentClient avisa al confirmar: autocommit al instante, transacciones solo en COMMIT, nunca en ROLLBACK', async () => {
  const client = fakeClient();
  const seen = [];
  instrumentClient(client, (change) => seen.push(change));
  assert.equal(instrumentClient(client, () => seen.push('twice')), client, 'instrumenting twice is a no-op');

  await client.query('SELECT 1');
  assert.equal(seen.length, 0);

  await client.query('UPDATE "t_a".orders SET status=$1', ['x']);
  assert.equal(seen.length, 1, 'the listener runs before the caller continues');
  assert.deepEqual(seen[0].kdsSchemas, ['t_a']);

  seen.length = 0;
  await client.query('BEGIN');
  await client.query('INSERT INTO "t_a".orders (items) VALUES ($1)', ['x']);
  await client.query('UPDATE "t_a".kds_ticket_states SET status=$1', ['x']);
  await client.query('UPDATE tenants SET plan_name=$1', ['x']);
  assert.equal(seen.length, 0, 'nothing is reported while the transaction is open');
  await client.query('COMMIT');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { auth: true, kdsSchemas: ['t_a'], droppedSchemas: [] });

  seen.length = 0;
  await client.query('BEGIN');
  await client.query('UPDATE "t_a".orders SET status=$1', ['x']);
  await client.query('ROLLBACK');
  await client.query('COMMIT');
  assert.equal(seen.length, 0, 'rolled-back work is never reported');

  await client.query('BEGIN');
  await client.query('UPDATE "t_a".orders SET status=$1', ['x']);
  await client.query('ROLLBACK TO SAVEPOINT sp1');
  await client.query('COMMIT');
  assert.equal(seen.length, 1, 'a savepoint rollback keeps the earlier writes');

  seen.length = 0;
  await assert.rejects(client.query('UPDATE "t_a".orders SET status=$1 /* BOOM */'), /boom/);
  assert.equal(seen.length, 0, 'failed statements are not reported');
});

test('instrumentClient también funciona con callbacks (Pool#query los usa internamente)', async () => {
  const client = fakeClient();
  const seen = [];
  instrumentClient(client, (change) => seen.push(change));
  const result = await new Promise((resolve, reject) => client.query('INSERT INTO "t_a".table_rounds (items) VALUES ($1)', ['x'], (error, value) => (error ? reject(error) : resolve(value))));
  assert.deepEqual(result, { rows: [] });
  assert.deepEqual(seen[0].kdsSchemas, ['t_a']);
  await assert.rejects(new Promise((resolve, reject) => client.query('UPDATE "t_a".orders /* BOOM */', (error, value) => (error ? reject(error) : resolve(value)))), /boom/);
  assert.equal(seen.length, 1);
});

// ---- ttlCache (auth) ---------------------------------------------------------------
test('ttlCache comparte cargas simultáneas, expira, no guarda lo que no debe y respeta clear()', async () => {
  let clock = 1000;
  const cache = createTtlCache({ ttlMs: 100, maxEntries: 2, now: () => clock });
  let loads = 0;
  const gate = deferred();
  const slow = () => { loads++; return gate.promise; };
  const burst = [cache.load('a', slow), cache.load('a', slow), cache.load('a', slow)];
  gate.resolve({ v: 1 });
  assert.deepEqual(await Promise.all(burst), [{ v: 1 }, { v: 1 }, { v: 1 }]);
  assert.equal(loads, 1, 'parallel callers share one load');
  assert.deepEqual(await cache.load('a', async () => { loads++; return { v: 2 }; }), { v: 1 });
  clock += 101;
  assert.deepEqual(await cache.load('a', async () => { loads++; return { v: 2 }; }), { v: 2 }, 'expired entries reload');

  await cache.load('empty', async () => null);
  assert.equal(await cache.load('empty', async () => 'now there is data'), 'now there is data', 'null results are not cached');

  // A load that started before clear() may hold pre-write data: it is neither stored nor shared.
  const old = deferred();
  const pending = cache.load('b', () => old.promise);
  cache.clear();
  assert.equal(await cache.load('b', async () => 'fresh'), 'fresh', 'a caller after clear() does not join the old load');
  old.resolve('stale');
  assert.equal(await pending, 'stale');
  assert.equal(await cache.load('b', async () => 'unused'), 'fresh', 'the stale result was not stored');

  cache.clear();
  await cache.load('x', async () => 1); await cache.load('y', async () => 2); await cache.load('z', async () => 3);
  assert.ok(cache.size <= 2, 'bounded size');
});

// ---- requireAuth with the cache ----------------------------------------------------
function authFixture(overrides = {}) {
  return {
    auth_user: { id: 5, username: 'caja1', role: 'cashier', active: 1, branch_id: 3, permissions_json: '[]', display_name: 'Caja 1', ...overrides.user },
    tenant: { id: 9, slug: 'demo-tienda', account_status: 'active', billing_status: 'active', timezone: 'America/Mexico_City', customer_since: '2026-01-01', trial_status: 'not_applicable', ...overrides.tenant },
  };
}
function authRequest() {
  const token = signToken({ id: 5, username: 'caja1' }, { id: 9, slug: 'demo-tienda' }, 'cashier');
  const req = { get: () => '', cookies: { cbp_cashier_token: token } };
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  return { req, res, run: () => new Promise((resolve) => { requireAuth(req, res, (error) => resolve({ error, passed: true })).then(() => resolve({ passed: false })); }) };
}

test('requireAuth reutiliza usuario y tenant unos segundos, copia por request e invalida con cada escritura', async () => {
  authCache.clear();
  authRow = authFixture();
  dbCalls.auth = 0; dbCalls.branch = 0;

  const burst = await Promise.all([1, 2, 3, 4, 5].map(() => { const call = authRequest(); return call.run().then((r) => ({ ...r, req: call.req })); }));
  assert.ok(burst.every((r) => r.passed && !r.error));
  assert.equal(dbCalls.auth, 1, 'a burst of parallel requests costs one query');
  assert.equal(dbCalls.branch, 1, 'the cashier branch name is part of the same cached context');
  assert.equal(burst[0].req.user.branchName, 'Sucursal Centro');
  assert.equal(burst[0].req.user.slug, 'demo-tienda');

  burst[0].req.tenant.business_name = 'mutated by a route';
  burst[0].req.user.permissions.push('x');
  const next = authRequest(); await next.run();
  assert.equal(dbCalls.auth, 1, 'served from the cache');
  assert.equal(next.req.tenant.business_name, undefined, 'routes cannot leak mutations to other requests');

  // Suspending a tenant must take effect immediately, not after the TTL.
  authRow = authFixture({ tenant: { billing_status: 'suspended' } });
  notifyWrite({ auth: true });
  const suspended = authRequest(); await suspended.run();
  assert.equal(dbCalls.auth, 2);
  assert.equal(suspended.res.statusCode, 403);
  assert.equal(suspended.res.body.errorCode, 'BILLING_SUSPENDED');

  // So must deactivating a user.
  authRow = authFixture({ user: { active: 0 } });
  notifyWrite({ auth: true });
  const inactive = authRequest(); await inactive.run();
  assert.equal(inactive.res.statusCode, 401);

  // Unrelated writes keep the cache; dropping a schema clears it.
  authRow = authFixture();
  notifyWrite({ auth: true });
  await authRequest().run();
  const before = dbCalls.auth;
  notifyWrite({ kdsSchemas: ['t_demo_tienda'] });
  await authRequest().run();
  assert.equal(dbCalls.auth, before, 'a KDS-only write does not clear the auth cache');
  notifyWrite({ droppedSchemas: ['t_demo_tienda'] });
  await authRequest().run();
  assert.equal(dbCalls.auth, before + 1);

  // Missing users are never cached.
  authRow = undefined; authCache.clear();
  const ghost = authRequest(); await ghost.run();
  assert.equal(ghost.res.statusCode, 401);
  authRow = authFixture();
  const back = authRequest(); await back.run();
  assert.equal(back.res.statusCode, 200);
});

// ---- cachedRead (sales ranking) -----------------------------------------------------
test('cachedRead sirve de memoria, refresca en segundo plano una sola vez y aísla tenants', async () => {
  let clock = 0;
  const read = createCachedRead({ ttlMs: 100, maxStaleMs: 1000, now: () => clock });
  const a = { schema: 't_a' };
  const b = { schema: 't_b' };
  let loads = 0;
  const loader = async () => [{ product_id: 7, sold_qty: ++loads }];

  const first = await read(a, 'ranking', loader);
  first[0].sold_qty = 999;
  clock = 50;
  assert.equal((await read(a, 'ranking', loader))[0].sold_qty, 1, 'fresh hit, protected from caller mutation');
  assert.equal((await read(b, 'ranking', loader))[0].sold_qty, 2, 'tenants are isolated');

  clock = 200;
  const gate = deferred();
  let refreshes = 0;
  const slowLoader = async () => { refreshes++; await gate.promise; return [{ product_id: 7, sold_qty: 50 }]; };
  const staleReads = await Promise.all([read(a, 'ranking', slowLoader), read(a, 'ranking', slowLoader), read(a, 'ranking', slowLoader)]);
  assert.ok(staleReads.every((rows) => rows[0].sold_qty === 1), 'stale value is served immediately, nobody waits');
  assert.equal(refreshes, 1, 'one shared background refresh');
  gate.resolve();
  await tick();
  assert.equal((await read(a, 'ranking', loader))[0].sold_qty, 50, 'the refreshed value is used afterwards');

  clock = 5000;
  assert.equal((await read(a, 'ranking', async () => [{ product_id: 7, sold_qty: 77 }]))[0].sold_qty, 77, 'beyond maxStale the caller waits for a fresh load');
});

test('cachedRead no cachea transacciones, conserva el valor viejo si falla el refresco e invalida por tenant', async () => {
  let clock = 0;
  const read = createCachedRead({ ttlMs: 100, maxStaleMs: 1000, now: () => clock });
  const tx = { schema: 't_a', inTransaction: true };
  assert.equal(await read(tx, 'ranking', async () => 1), 1);
  assert.equal(await read(tx, 'ranking', async () => 2), 2, 'a transaction may see its own writes');
  assert.equal(await read({}, 'ranking', async () => 3), 3, 'no schema, no cache');

  const t = { schema: 't_a' };
  assert.equal(await read(t, 'ranking', async () => 'ok'), 'ok');
  clock = 200;
  assert.equal(await read(t, 'ranking', async () => { throw new Error('database unavailable'); }), 'ok', 'a failing refresh keeps serving the stale value');
  await tick();
  clock = 300;
  assert.equal(await read(t, 'ranking', async () => 'recovered'), 'ok');
  await tick();
  assert.equal(await read(t, 'ranking', async () => 'unused'), 'recovered');
  await assert.rejects(read({ schema: 't_new' }, 'ranking', async () => { throw new Error('first load fails'); }), /first load fails/);

  assert.equal(await read({ schema: 't_b' }, 'ranking', async () => 'b-old'), 'b-old');
  read.invalidate('t_a');
  assert.equal(await read(t, 'ranking', async () => 'a-after-reset'), 'a-after-reset', 'invalidated tenant reloads');
  assert.equal(await read({ schema: 't_b' }, 'ranking', async () => 'b-new'), 'b-old', 'other tenants keep their cache');

  // A load already running when the data was reset must not repopulate the cache with old data.
  const gate = deferred();
  clock = 5000;
  const running = read({ schema: 't_c' }, 'ranking', () => gate.promise);
  read.invalidate('t_c');
  gate.resolve('before-reset');
  assert.equal(await running, 'before-reset');
  assert.equal(await read({ schema: 't_c' }, 'ranking', async () => 'after-reset'), 'after-reset');
});

// ---- branch stock "initialized" memo -----------------------------------------------
test('el chequeo de inventario por sucursal se recuerda solo cuando es true y fuera de transacción', async () => {
  let queries = 0;
  let stored = null;
  const make = (extra = {}) => ({ schema: 't_memo', async get() { queries++; return stored ? { value: stored } : undefined; }, ...extra });
  forgetBranchStockInitialized('t_memo');

  assert.equal(await isBranchStockInitialized(make()), false);
  assert.equal(await isBranchStockInitialized(make()), false);
  assert.equal(queries, 2, 'false is never remembered: initialization must still be detected');

  stored = '2026-12-01T00:00:00Z';
  assert.equal(await isBranchStockInitialized(make({ inTransaction: true })), true);
  assert.equal(queries, 3);
  assert.equal(await isBranchStockInitialized(make()), true);
  assert.equal(queries, 4, 'a value read inside a transaction (which could roll back) is not remembered');

  assert.equal(await isBranchStockInitialized(make()), true);
  assert.equal(await isBranchStockInitialized(make({ inTransaction: true })), true);
  assert.equal(queries, 4, 'once remembered, no query is needed (also inside transactions)');

  forgetBranchStockInitialized('t_memo');
  stored = null;
  assert.equal(await isBranchStockInitialized(make()), false);
  assert.equal(queries, 5, 'forgetting a schema forces a fresh read');

  notifyWrite({ droppedSchemas: ['t_memo'] });
  stored = 'again';
  await isBranchStockInitialized(make());
  notifyWrite({ droppedSchemas: ['t_memo'] });
  stored = null;
  assert.equal(await isBranchStockInitialized(make()), false, 'a dropped schema is forgotten through the write listener');
});

// ---- KDS live updates (server side event) ------------------------------------------
test('startKdsLiveUpdates junta las escrituras de una venta en un solo kds_update por tenant', async () => {
  const listeners = new Set();
  const emitted = [];
  const stop = startKdsLiveUpdates({
    onDataWrite: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    slugForSchema: (schema) => ({ t_el_pollo_loco: 'el-pollo-loco', t_asadero: 'asadero-la-joya' }[schema] || ''),
    emit: (slug, payload) => emitted.push([slug, payload]),
    debounceMs: 15,
  });
  const fire = (change) => listeners.forEach((fn) => fn(change));
  fire({ kdsSchemas: ['t_el_pollo_loco'] });
  fire({ kdsSchemas: ['t_el_pollo_loco'] });
  fire({ kdsSchemas: ['t_el_pollo_loco', 't_asadero'] });
  fire({ kdsSchemas: ['t_unknown'] });
  fire({ auth: true, kdsSchemas: [] });
  assert.equal(emitted.length, 0, 'nothing is emitted before the data settles');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(emitted.map(([slug]) => slug).sort(), ['asadero-la-joya', 'el-pollo-loco']);
  assert.deepEqual(emitted[0][1], { reason: 'data_change' });
  fire({ kdsSchemas: ['t_el_pollo_loco'] });
  stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(emitted.length, 2, 'stopping cancels pending events');
  assert.equal(listeners.size, 0);
});

// ---- KDS screen: real behaviour in a simulated browser ------------------------------
function stub() {
  const store = {};
  return new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop in store) return store[prop];
      if (prop === 'length') return 0;
      return stub();
    },
    set(_target, prop, value) { store[prop] = value; return true; },
    apply() { return stub(); },
  });
}

function boardPayload({ tickets = 0, serverTime, nextScheduledAt = null, timezone = 'America/Mexico_City' } = {}) {
  return {
    tenant: { slug: 'demo', businessName: 'Demo', logo: '', primaryColor: '#ff6b35', currency: 'MXN', timezone },
    area: { id: 1, name: 'Cocina', type: 'preparation', branchId: null, branchName: '', color: '#ff6b35' },
    serverTime,
    nextScheduledAt,
    tickets: Array.from({ length: tickets }, (_, index) => ({
      id: index + 1, status: 'pending', channel: 'pos', createdAt: serverTime, total: 100, areaItems: [], otherItems: [], routedAreas: [], preparationProgress: [], isMixed: false,
    })),
  };
}

async function openKds({ payloads, socket = true, now = '2026-12-01T18:00:00Z' }) {
  const timers = [];
  const intervals = [];
  const fetchCalls = [];
  const socketHandlers = {};
  const documentHandlers = {};
  let fakeNow = Date.parse(now);
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(fakeNow); else super(...args); }
    static now() { return fakeNow; }
  }
  const fakeSocket = { connected: false, on(event, handler) { socketHandlers[event] = handler; return this; } };
  const queue = [...payloads];
  const sandbox = {
    console, Intl, Math, JSON, Promise, Number, String, Set, Map, Array, Object, parseInt, parseFloat, Date: FakeDate,
    location: { pathname: '/kds/demo/token_token_token_token' },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { onLine: true },
    document: {
      hidden: false, title: '', fullscreenElement: null, exitFullscreen() {},
      documentElement: { style: { setProperty() {} }, requestFullscreen() {} },
      querySelector: () => stub(), querySelectorAll: () => stub(),
      addEventListener: (event, handler) => { (documentHandlers[event] ||= []).push(handler); },
    },
    window: { addEventListener() {}, io: socket ? () => fakeSocket : undefined },
    fetch: async (url) => { fetchCalls.push(url); const body = queue.length > 1 ? queue.shift() : queue[0]; return { ok: true, status: 200, json: async () => body }; },
    setTimeout: (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { if (timer) timer.cleared = true; },
    setInterval: (fn, delay) => { const timer = { fn, delay }; intervals.push(timer); return timer; },
  };
  vm.runInNewContext(read('public', 'js', 'kds.js'), sandbox, { filename: 'kds.js' });
  for (let i = 0; i < 5; i++) await tick();
  const pollers = () => timers.filter((timer) => !timer.cleared).map((timer) => timer.delay);
  return {
    timers, pollers, fetchCalls, socketHandlers, documentHandlers, intervals, fakeSocket,
    setNow: (value) => { fakeNow = Date.parse(value); },
    setHidden: (value) => { sandbox.document.hidden = value; },
    settle: async () => { for (let i = 0; i < 5; i++) await tick(); },
  };
}

test('KDS con socket sano no consulta la base de datos por temporizador', async () => {
  const payload = boardPayload({ tickets: 2, serverTime: '2026-12-01T18:00:00Z' });
  const kds = await openKds({ payloads: [payload] });
  assert.equal(kds.fetchCalls.length, 1, 'initial load');
  assert.deepEqual(kds.pollers(), [60000], 'while connecting, the fallback is armed');

  kds.fakeSocket.connected = true;
  kds.socketHandlers.connect();
  await kds.settle();
  assert.equal(kds.fetchCalls.length, 2, 'the socket connection reloads once');
  assert.deepEqual(kds.pollers(), [], 'a healthy socket leaves no polling timer, even with active tickets');

  kds.socketHandlers.kds_update();
  await kds.settle();
  assert.equal(kds.fetchCalls.length, 3, 'kds_update reloads the board');
  kds.socketHandlers.new_order();
  await kds.settle();
  assert.equal(kds.fetchCalls.length, 4, 'new_order reloads the board');
  assert.deepEqual(kds.pollers(), []);
});

test('KDS vuelve al polling de respaldo cuando el socket cae o no existe', async () => {
  const busy = await openKds({ payloads: [boardPayload({ tickets: 1, serverTime: '2026-12-01T18:00:00Z' })] });
  busy.fakeSocket.connected = true; busy.socketHandlers.connect(); await busy.settle();
  assert.deepEqual(busy.pollers(), []);
  busy.fakeSocket.connected = false; busy.socketHandlers.disconnect();
  assert.deepEqual(busy.pollers(), [60000], 'with tickets: every minute');

  const idle = await openKds({ payloads: [boardPayload({ tickets: 0, serverTime: '2026-12-01T18:00:00Z' })] });
  idle.fakeSocket.connected = true; idle.socketHandlers.connect(); await idle.settle();
  idle.fakeSocket.connected = false; idle.socketHandlers.disconnect();
  assert.deepEqual(idle.pollers(), [30 * 60 * 1000], 'without tickets: every 30 minutes');

  const noSocket = await openKds({ socket: false, payloads: [boardPayload({ tickets: 1, serverTime: '2026-12-01T18:00:00Z' })] });
  assert.deepEqual(noSocket.pollers(), [60000], 'no socket library: keeps polling as before');
});

test('KDS agenda un único refresco exacto para pedidos programados', async () => {
  const payload = boardPayload({ tickets: 0, serverTime: '2026-12-01T18:00:00Z', nextScheduledAt: '2026-12-01T20:00:00Z' });
  const kds = await openKds({ payloads: [payload] });
  kds.fakeSocket.connected = true; kds.socketHandlers.connect(); await kds.settle();
  // Visible 30 min before 20:00 => 19:30, plus 5 s of slack.
  assert.deepEqual(kds.pollers(), [90 * 60 * 1000 + 5000]);

  const skewed = boardPayload({ tickets: 0, serverTime: '2026-12-01T18:10:00Z', nextScheduledAt: '2026-12-01T20:00:00Z' });
  const other = await openKds({ payloads: [skewed] });
  other.fakeSocket.connected = true; other.socketHandlers.connect(); await other.settle();
  assert.deepEqual(other.pollers(), [80 * 60 * 1000 + 5000], 'uses the server clock, not the tablet clock');

  const due = boardPayload({ tickets: 0, serverTime: '2026-12-01T18:00:00Z', nextScheduledAt: '2026-12-01T18:20:00Z' });
  const soon = await openKds({ payloads: [due] });
  soon.fakeSocket.connected = true; soon.socketHandlers.connect(); await soon.settle();
  // 18:20 minus the 30 min lead is already behind us: the delay is clamped to 1 s, never negative.
  assert.deepEqual(soon.pollers(), [1000], 'never schedules in the past');
});

test('KDS recarga al cambiar de día y no antes', async () => {
  const payload = boardPayload({ tickets: 1, serverTime: '2026-12-01T18:00:00Z' }); // 12:00 in Mexico City
  const kds = await openKds({ payloads: [payload] });
  kds.fakeSocket.connected = true; kds.socketHandlers.connect(); await kds.settle();
  const base = kds.fetchCalls.length;
  const dayCheck = kds.intervals.find((timer) => timer.delay === 30000);
  assert.ok(dayCheck, 'the 30 s board check exists');

  kds.setNow('2026-12-02T05:00:00Z'); // 23:00 on the same local day
  dayCheck.fn(); await kds.settle();
  assert.equal(kds.fetchCalls.length, base, 'same local day: only re-renders');

  kds.setNow('2026-12-02T07:00:00Z'); // 01:00 next local day
  dayCheck.fn(); await kds.settle();
  assert.equal(kds.fetchCalls.length, base + 1, 'new local day: reloads so yesterday\'s tickets disappear');
  dayCheck.fn(); await kds.settle();
  assert.equal(kds.fetchCalls.length, base + 1, 'the reload re-arms the day marker: no reload loop');
});

test('KDS oculto no consulta y al volver a mostrarse se actualiza', async () => {
  const kds = await openKds({ payloads: [boardPayload({ tickets: 1, serverTime: '2026-12-01T18:00:00Z' })] });
  kds.fakeSocket.connected = true; kds.socketHandlers.connect(); await kds.settle();
  const before = kds.fetchCalls.length;
  const onVisibility = kds.documentHandlers.visibilitychange;
  assert.ok(onVisibility && onVisibility.length, 'visibilitychange listener present');

  kds.setHidden(true);
  onVisibility.forEach((handler) => handler());
  kds.socketHandlers.kds_update(); kds.socketHandlers.new_order(); await kds.settle();
  assert.equal(kds.fetchCalls.length, before, 'a hidden screen ignores events and does not poll');
  assert.deepEqual(kds.pollers(), []);

  kds.setHidden(false);
  onVisibility.forEach((handler) => handler()); await kds.settle();
  assert.equal(kds.fetchCalls.length, before + 1, 'becoming visible catches up with whatever was missed');
});

// ---- wiring: the source keeps the guarantees ---------------------------------------
test('el cableado conserva las garantías (BD, servidor, KDS y ranking)', () => {
  const db = read('src', 'db', 'index.js');
  const server = read('server.js');
  const kdsRoute = read('src', 'routes', 'kds.js');
  const pos = read('src', 'routes', 'pos.js');
  const engine = read('src', 'chatbot', 'engine.js');
  const reset = read('src', 'utils', 'tenantOperationReset.js');
  const kdsPage = read('public', 'kds.html');

  assert.match(db, /pool\.on\('connect', \(client\) => instrumentClient\(client, emitDataWrite\)\)/);
  assert.match(db, /onDataWrite,\s+slugForSchema,/);
  assert.match(server, /startKdsLiveUpdates\(\{ onDataWrite, slugForSchema, emit: emitKdsUpdate \}\)/);
  assert.match(kdsRoute, /nextScheduledAt:/);
  assert.match(kdsRoute, /o\.scheduled_for > now\(\) \+ INTERVAL '30 minutes'/);
  assert.match(pos, /salesRankingRead: readSalesRanking/);
  assert.match(engine, /salesRankingRead: readSalesRanking/);
  assert.doesNotMatch(pos + engine, /createVersionedRead/);
  assert.match(reset, /salesRankingRead\.invalidate\(tenantDb\.schema\)/);
  assert.match(kdsPage, /kds\.js\?v=20261201-socket/, 'tablets that reload get the new script');
  // The migration version hashes these functions: touching them would re-migrate all schemas on deploy.
  for (const name of ['createTenantSchema', 'ensureTenantDefaults', 'ensureTenantCourtesyStamps', 'migrateExistingTenant']) {
    assert.ok(db.includes(`async function ${name}(`), `${name} still exists`);
  }
});
