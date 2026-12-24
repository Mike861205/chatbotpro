'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readHandover, loadHandoverReference } = require('../src/utils/cashHandover');

const reference = { sessionId: 12, amount: 1500.5 };
const read = (body) => readHandover(body, reference, 99999999.99);
const ok = { prevSessionId: 12, receivedBy: 'Ana López', openingAmount: 1500.5 };

test('aceptar la cantidad del cierre anterior queda como recibida sin nota', () => {
  assert.deepEqual(read({ ...ok, receivedBy: '  Ana   López  ' }),
    { receivedBy: 'Ana López', openingAmount: 1500.5, accepted: true, note: '' });
});

test('declarar otra cantidad abre con ella y queda como no aceptada, con su motivo', () => {
  const result = read({ ...ok, openingAmount: '1400', handoverNote: ' faltaba  cambio ' });
  assert.equal(result.openingAmount, 1400);
  assert.equal(result.accepted, false);
  assert.equal(result.note, 'faltaba cambio');
  assert.equal(read({ ...ok, openingAmount: 0 }).accepted, false);
});

test('sin firma no se abre: nombre, turno anterior y cantidad son obligatorios', () => {
  assert.throws(() => read({ openingAmount: 1500.5 }), { statusCode: 400, message: /recibir la caja/ });
  assert.throws(() => read({ ...ok, receivedBy: '12 34' }), /nombre/);
  assert.throws(() => read({ ...ok, receivedBy: 'A.' }), /nombre/);
  for (const openingAmount of [undefined, null, '', 'abc', -1, 100000000]) {
    assert.throws(() => read({ ...ok, openingAmount }), /cuánto efectivo/, String(openingAmount));
  }
});

test('si el cierre anterior cambió mientras se miraba la ventana, se vuelve a preguntar', () => {
  assert.throws(() => read({ ...ok, prevSessionId: 11 }), { statusCode: 409, errorCode: 'HANDOVER_CHANGED' });
});

test('la referencia sólo existe con un turno anterior cerrado y contado', async () => {
  const load = (row) => loadHandoverReference({ get: async () => row }, 3, 'America/Mexico_City');
  assert.equal(await load(undefined), null);
  assert.equal(await load({ id: 5, status: 'open', closing_amount: null }), null);
  assert.equal(await load({ id: 5, status: 'closed', closing_amount: null }), null);
  assert.deepEqual(await load({ id: 5, status: 'closed', closing_amount: 0, closed_by: 'caja', closed_at: 'hoy', branch_name: 'Centro' }),
    { sessionId: 5, amount: 0, closedBy: 'caja', closedAt: 'hoy', branchName: 'Centro' });
});

test('la apertura firma dentro del candado y el importe anterior sale del servidor', () => {
  const route = fs.readFileSync(path.join(__dirname, '../src/routes/pos.js'), 'utf8');
  const open = route.slice(route.indexOf("router.post('/session/open'"), route.indexOf("router.post('/session/close-approval'"));
  assert.ok(open.indexOf('lockSubmission(') < open.indexOf('loadHandoverReference(tx'));
  assert.ok(open.indexOf('loadHandoverReference(tx') < open.indexOf('INSERT INTO {s}.pos_sessions'));
  assert.match(open, /if \(handover\) await saveHandover\(tx,/);
});

test('la ventana de entrega no se envía con el Enter de un lector de códigos', () => {
  const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
  assert.match(app, /\$\('#posHandoverModal'\)\?\.addEventListener\('keydown'[\s\S]{0,120}event\.key === 'Enter'[\s\S]{0,80}preventDefault/);
  const html = fs.readFileSync(path.join(__dirname, '../public/app.html'), 'utf8');
  const modal = html.slice(html.indexOf('id="posHandoverModal"'), html.indexOf('Modal cambio de pago POS'));
  assert.doesNotMatch(modal, /<form|type="submit"/);
});
