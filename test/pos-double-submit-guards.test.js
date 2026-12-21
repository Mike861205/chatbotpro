const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const pos = read('src/routes/pos.js');
const app = read('public/js/app.js');

/** Código fuente de una función de nivel superior (hasta su llave de cierre en la columna 0). */
function topLevelFunction(source, name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(match, `no se encontró ${name}`);
  const end = source.indexOf('\n}\n', match.index);
  return source.slice(match.index, end + 2);
}

test('cambiar la forma de pago es a prueba de doble clic: bloquea la venta y no repite lo que ya está igual', () => {
  const route = pos.slice(pos.indexOf("router.put('/sales/:id/payment'"), pos.indexOf("router.post('/sales', createPosSale)"));
  assert.match(route, /req\.tdb\.tx\(async \(tx\) => \{/);
  assert.match(route, /FROM \{s\}\.orders WHERE id = \$1 FOR UPDATE/);
  assert.match(route, /if \(!settlingCredit && isSamePaymentChange\(current, payment\)\) return \{ unchanged: true \}/);
  // el cambio y su renglón de auditoría van en la misma transacción
  const tx = route.slice(route.indexOf('req.tdb.tx('), route.indexOf('if (outcome.error)'));
  assert.match(tx, /UPDATE \{s\}\.orders/);
  assert.match(tx, /insertSalesAudit\(tx, req, paymentAuditEvent\)/);
  assert.match(route, /unchanged: Boolean\(outcome\.unchanged\)/);
});

test('isSamePaymentChange sólo reconoce el mismo pago exacto', () => {
  const context = vm.createContext({});
  for (const name of ['n', 'stableJson', 'parseJsonObject', 'stablePaymentJson', 'isSamePaymentChange']) {
    vm.runInContext(topLevelFunction(pos, name), context);
  }
  const same = vm.runInContext('isSamePaymentChange', context);
  const current = { payment_method: 'card', payment_breakdown: '{"cash":0,"card":100,"cardType":"debit"}', cash_received: null, cash_change: null };
  const request = { method: 'card', breakdown: { cardType: 'debit', card: 100, cash: 0 }, cashReceived: 0, cashChange: 0 };
  assert.equal(same(current, request), true, 'mismo pago aunque las llaves vengan en otro orden');
  assert.equal(same(current, { ...request, method: 'cash' }), false, 'otro medio');
  assert.equal(same(current, { ...request, breakdown: { ...request.breakdown, cardType: 'credit' } }), false, 'otro tipo de tarjeta');
  assert.equal(same(current, { ...request, breakdown: { cash: 50, card: 50, cardType: 'debit' } }), false, 'otro reparto');
  assert.equal(same({ ...current, payment_method: 'cash', payment_breakdown: '{"cash":100}', cash_received: 200, cash_change: 100 },
    { method: 'cash', breakdown: { cash: 100 }, cashReceived: 200, cashChange: 100 }), true);
  assert.equal(same({ ...current, payment_method: 'cash', payment_breakdown: '{"cash":100}', cash_received: 200, cash_change: 100 },
    { method: 'cash', breakdown: { cash: 100 }, cashReceived: 150, cashChange: 50 }), false, 'otro efectivo recibido');
});

test('abrir caja y enviar ronda se serializan en el servidor', () => {
  const open = pos.slice(pos.indexOf("router.post('/session/open'"), pos.indexOf("router.post('/session/close-approval'"));
  assert.match(open, /lockSubmission\(tx, \['session-open', tx\.schema,/);
  // las comprobaciones de caja abierta y el alta ocurren dentro del candado
  const tx = open.slice(open.indexOf('req.tdb.tx('));
  assert.ok(tx.indexOf('lockSubmission') < tx.indexOf('getOpenSession(tx'));
  assert.ok(tx.indexOf('getOpenSession(tx') < tx.indexOf('INSERT INTO {s}.pos_sessions'));

  const rounds = pos.slice(pos.indexOf("router.post('/table-accounts/:id/rounds'"), pos.indexOf("router.put('/table-accounts/:accountId/rounds/:roundId'"));
  assert.match(pos, /const ROUND_DUPLICATE_WINDOW_SECONDS = \d+;/);
  assert.match(rounds, /FOR UPDATE/);
  assert.match(rounds, /lastRound\.age_seconds\) <= ROUND_DUPLICATE_WINDOW_SECONDS/);
  assert.match(rounds, /stableJson\(parseJsonArray\(lastRound\.items\)\) === stableJson\(roundItems\)/);
  assert.match(rounds, /String\(lastRound\.created_by\) === String\(req\.user\.username\)/);
  // la guardia corre antes de insertar la ronda y de tocar la cuenta
  assert.ok(rounds.indexOf('lastRound.age_seconds') < rounds.indexOf('INSERT INTO {s}.table_rounds (account_id, round_number, items, subtotal, notes, created_by)'));
});

test('el panel ignora el clic repetido al cambiar pago, cancelar, enviar ronda, corregir ronda y abrir caja', () => {
  const paymentForm = app.slice(app.indexOf("$('#posPaymentEditForm')?.addEventListener('submit'"), app.indexOf("$('#posCancelSaleForm')?.addEventListener('submit'"));
  assert.match(paymentForm, /submitMoneyOnce\(\{\s+slot: 'pos-payment-edit'/);
  assert.match(paymentForm, /if \(result === null\) return;/);
  assert.match(paymentForm, /result\?\.unchanged \? 'La venta ya tenía ese medio de pago'/);
  // el refresco de la lista no se confunde con un error al guardar
  assert.match(paymentForm, /catch \(refreshError\)/);

  const cancel = topLevelFunction(app, 'submitPosCancelSale');
  assert.match(cancel, /submitMoneyOnce\(\{\s+slot: 'pos-cancel-sale'/);
  assert.match(cancel, /if \(result === null\) return;/);

  const send = topLevelFunction(app, 'sendActiveTableRound');
  assert.match(send, /if \(POS_ROUND_IN_FLIGHT\) return null;/);
  assert.match(send, /finally \{\s+POS_ROUND_IN_FLIGHT = false;/);
  assert.match(app, /if \(!roundResult\) throw new Error\('La ronda de la mesa se está enviando/);

  assert.match(app, /runPosActionOnce\('pos-round-edit'/);
  assert.match(app, /runPosActionOnce\('pos-open-session'/);
});

test('runPosActionOnce: la primera ejecución corre, el clic repetido se ignora y el candado se libera', async () => {
  const context = vm.createContext({});
  vm.runInContext(`${app.slice(app.indexOf('const POS_ACTION_LOCKS = new Set();'), app.indexOf('function moneySubmitErrorMessage'))}`, context);
  const run = vm.runInContext('runPosActionOnce', context);
  const button = { disabled: false, isConnected: true };
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = run('slot-a', [button, null], async () => { calls += 1; await gate; return 'listo'; });
  assert.equal(button.disabled, true, 'el botón se bloquea mientras corre');
  assert.equal(await run('slot-a', [button], async () => { calls += 1; return 'otra'; }), undefined, 'el segundo clic se ignora');
  assert.equal(await run('slot-b', [], async () => 'otra acción'), 'otra acción', 'otras acciones no se bloquean entre sí');
  release();
  assert.equal(await first, 'listo');
  assert.equal(calls, 1);
  assert.equal(button.disabled, false, 'el botón se libera al terminar');
  assert.equal(await run('slot-a', [button], async () => { calls += 1; return 'de nuevo'; }), 'de nuevo', 'después de terminar se puede volver a usar');
  await assert.rejects(run('slot-a', [button], async () => { throw new Error('falló'); }), /falló/);
  assert.equal(button.disabled, false);
  assert.equal(await run('slot-a', [button], async () => 'tras el error'), 'tras el error', 'un error también libera el candado');
});
