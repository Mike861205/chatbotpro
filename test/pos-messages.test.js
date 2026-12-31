const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pm = require('../src/utils/posMessages');
const { MODULE_KEYS, CASHIER_GRANTABLE_KEYS } = require('../src/utils/modules');
const { AREAS, pickDue } = require('../public/js/pos-message-board.js');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const TZ = 'America/Mexico_City'; // UTC-6 todo el año
const base = { area: 'caja', title: 'Deja tu caja en orden', tasks: ['Limpia la caja', 'Acomoda bolsitas'], times: ['12:30'], days: [0, 1, 2, 3, 4, 5, 6] };
const msg = (extra = {}) => ({ id: 1, ...pm.readMessage({ ...base }, []), sentAt: null, scheduleSince: '2026-01-01T00:00:00.000Z', ...extra });
const at = (iso) => new Date(iso);

test('valida el mensaje y explica qué falta', () => {
  assert.throws(() => pm.readMessage({ ...base, title: ' ' }), /título/);
  assert.throws(() => pm.readMessage({ ...base, tasks: [' '], note: '' }), /tarea o una nota/);
  assert.throws(() => pm.readMessage({ ...base, times: [] }), /una hora/);
  assert.throws(() => pm.readMessage({ ...base, times: ['12:30', ''] }), /horas/);
  assert.throws(() => pm.readMessage({ ...base, times: ['24:00'] }), /horas/);
  assert.throws(() => pm.readMessage({ ...base, days: [9] }), /un día/);
  assert.throws(() => pm.readMessage({ ...base, startDate: '2026-02-30' }), /fechas/);
  assert.throws(() => pm.readMessage({ ...base, startDate: '2026-02-10', endDate: '2026-02-01' }), /posterior/);
  const clean = pm.readMessage({ ...base, area: 'x', times: ['20:00', '08:00', '20:00'], branches: [7, 99], tasks: ['  a   b '] }, [7]);
  assert.deepEqual([clean.area, clean.times, clean.branches, clean.tasks], ['aviso', ['08:00', '20:00'], [7], ['a b']]);
});

test('perder todas las sucursales elegidas no convierte el mensaje en «para todas»', () => {
  assert.throws(() => pm.readMessage({ ...base, branches: [99] }, [7]), /ya no existen/);
});

test('respeta hora local, día de la semana y vigencia', () => {
  const [slot] = pm.slotsOnDate(msg(), '2026-12-31', TZ);
  assert.equal(slot.at.toISOString(), '2026-12-31T18:30:00.000Z');
  assert.equal(slot.key, '1|2026-12-31|12:30');
  assert.equal(pm.slotsOnDate(msg({ days: [1] }), '2026-12-31', TZ).length, 0, 'el 31 es jueves');
  assert.equal(pm.slotsOnDate(msg({ active: false }), '2026-12-31', TZ).length, 0);
  assert.equal(pm.slotsOnDate(msg({ endDate: '2026-12-30' }), '2026-12-31', TZ).length, 0);
  assert.equal(pm.slotsOnDate(msg({ startDate: '2026-12-31', endDate: '2026-12-31' }), '2026-12-31', TZ).length, 1);
});

test('encender o programar a la 1:00 no dispara el de las 12:30', () => {
  assert.equal(pm.slotsOnDate(msg({ scheduleSince: '2026-12-31T19:00:00Z' }), '2026-12-31', TZ).length, 0);
  assert.equal(pm.slotsOnDate(msg({ scheduleSince: '2026-12-31T18:30:40Z' }), '2026-12-31', TZ).length, 1, 'guardado en ese mismo minuto sí sale');
  assert.equal(pm.slotsOnDate(msg(), '2026-12-31', TZ, '2026-12-31T19:00:00Z').length, 0, 'tampoco al volver a encender el módulo');
});

test('cada caja recibe sólo lo de su sucursal; «Enviar ahora» sale aunque esté apagado', () => {
  const now = at('2026-12-31T18:40:00Z');
  const keys = (list, options) => pm.dueSlots(list, { now, timeZone: TZ, ...options }).map((slot) => slot.key);
  assert.deepEqual(keys([msg({ branches: [2] })], { branchId: 1 }), []);
  assert.deepEqual(keys([msg({ branches: [2] })], { branchId: 2 }), ['1|2026-12-31|12:30', '1|2027-01-01|12:30']);
  assert.deepEqual(keys([msg()], { branchId: null }).length, 2, 'una caja sin sucursal recibe los que van a todas');
  assert.deepEqual(keys([msg()], { branchId: 1, config: { paused: true } }), []);
  const sent = msg({ active: false, sentAt: '2026-12-31T18:35:00.000Z' });
  assert.deepEqual(keys([sent], { branchId: 1, config: { paused: true } }), [`1|envio|${Date.parse('2026-12-31T18:35:00Z')}`]);
  assert.deepEqual(pm.dueSlots([sent], { now: at('2026-12-31T23:00:00Z'), timeZone: TZ, branchId: 1 }), [], 'un envío viejo ya no sale');
});

test('cruza la medianoche sin perder el mensaje de las 11:50 p.m.', () => {
  const slots = pm.dueSlots([msg({ times: ['23:50'] })], { now: at('2027-01-01T06:10:00Z'), timeZone: TZ, branchId: 1 });
  assert.equal(slots[0].key, '1|2026-12-31|23:50');
});

test('la caja lo muestra a su hora, hasta una hora después, y respeta posponer y confirmar', () => {
  const MIN = 60000; const item = { key: 'a', at: 1000 * MIN };
  const due = (minute, extra) => pickDue([item], { now: (1000 + minute) * MIN, ...extra }).length;
  assert.deepEqual([due(-1), due(0), due(59), due(60)], [0, 1, 1, 0]);
  const snoozed = { a: 1065 * MIN };
  assert.deepEqual([due(60, { snoozed }), due(65, { snoozed }), due(180, { snoozed })], [0, 1, 0], 'pospuesto vuelve aunque ya pasó la hora');
  assert.equal(due(5, { confirmed: { a: 1 } }), 0);
});

test('el seguimiento distingue confirmado, sin confirmar, en espera y caja cerrada', () => {
  const branches = [{ id: 1, name: 'Centro', active: 1 }, { id: 2, name: 'Norte', active: 1 }, { id: 3, name: 'Sur', active: 1 }];
  const sessions = [{ branch_id: 1, opened_at: '2026-12-31T15:00:00Z', closed_at: null }, { branch_id: 2, opened_at: '2026-12-31T15:00:00Z', closed_at: null }];
  const reads = [{ slot_key: '1|2026-12-31|12:30', username: 'ana', reader_name: 'Ana', branch_id: 1, due_at: '2026-12-31T18:30:00Z', read_at: '2026-12-31T18:33:00Z', area: 'caja', title: 'Deja tu caja en orden', tasks_total: 2, tasks_done: 2 }];
  const build = (now, messages = [msg()]) => pm.buildFollowUp({ messages, reads, sessions, branches, dateKey: '2026-12-31', timeZone: TZ, now: at(now) });
  assert.deepEqual(build('2026-12-31T20:00:00Z')[0].branches.map((row) => row.status), ['read', 'missing', 'closed']);
  assert.equal(build('2026-12-31T18:45:00Z')[0].branches[1].status, 'waiting');
  const deleted = build('2026-12-31T20:00:00Z', []);
  assert.deepEqual([deleted.length, deleted[0].branches.length, deleted[0].title], [1, 1, 'Deja tu caja en orden'], 'borrar el mensaje conserva lo confirmado');
});

test('los recordatorios sugeridos son válidos y el de cocina sólo va en restaurantes', () => {
  assert.deepEqual(pm.starterMessages(true).map((item) => `${item.area} ${item.times[0]}`), ['caja 12:30', 'cocina 12:30', 'sucursal 16:00', 'cierre 20:00']);
  assert.ok(!pm.starterMessages(false).some((item) => item.area === 'cocina'));
});

test('el módulo está conectado y la caja no puede administrarlo', () => {
  assert.ok(MODULE_KEYS.has('mensajes-caja'));
  assert.ok(!CASHIER_GRANTABLE_KEYS.has('mensajes-caja'));
  assert.match(read('src/routes/auth.js'), /'mensajes-caja',/);
  assert.match(read('server.js'), /app\.use\('\/api\/pos-messages'/);
  const route = read('src/routes/posMessages.js');
  const gate = route.indexOf("router.use(requireModules('mensajes-caja'));\nrouter.use(requireOwner);");
  assert.ok(gate > 0);
  const open = [...route.slice(0, gate).matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)].map((match) => match[2]);
  assert.deepEqual(open, ['/due', '/confirm'], 'antes del candado sólo va lo de la caja');
  assert.doesNotMatch(route.slice(0, gate), /req\.(body|query)\??\.branch/);
  const html = read('public/app.html');
  assert.match(html, /data-view="mensajes-caja"/);
  assert.match(html, /id="view-mensajes-caja"/);
  assert.ok(html.indexOf('pos-message-board.js') < html.indexOf('pos-messages.js?'));
  assert.match(read('public/css/styles.css'), /body\.cashier-mode #view-mensajes-caja,/);
  for (const area of pm.AREAS) { assert.ok(AREAS[area], area); assert.match(read('public/css/pos-messages.css'), new RegExp(`\\.pm-${area} \\{ --pm`)); }
});
