const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { suggestions, cashState } = require('../public/js/pos-cash-modal');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const app = read('public/js/app.js');
const html = read('public/app.html');

test('los billetes sugeridos siguen la escala del importe y siempre cubren el total', () => {
  assert.deepEqual(suggestions(544.04), [550, 600, 1000]);
  assert.deepEqual(suggestions(45000), [50000, 60000, 100000]);
  assert.deepEqual(suggestions(15), [20, 50, 100]);
  assert.ok(suggestions(500).every((value) => value > 500));
  assert.deepEqual(suggestions(0), []);
});

test('el cambio se calcula en centavos y distingue falta, exacto e incoherente', () => {
  assert.deepEqual(cashState(544.04, 1000), { kind: 'change', amount: 455.96 });
  assert.deepEqual(cashState(544.04, '544.04'), { kind: 'exact', amount: 0 });
  assert.deepEqual(cashState(544.04, 500), { kind: 'short', amount: 44.04 });
  assert.equal(cashState(100, '').kind, 'empty');
  assert.equal(cashState(152, '75012345').kind, 'invalid');
});

test('el modal sólo sale al cobrar en efectivo y antes de registrar la venta', () => {
  const submit = app.slice(app.indexOf("$('#posCheckoutForm')?.addEventListener('submit'"));
  const head = submit.slice(0, submit.indexOf('POS_CHECKOUT_IN_FLIGHT = true;'));
  assert.match(head, /if \(POS_PAYMENT_METHOD === 'cash' && window\.CbpCashModal\) \{\s*if \(!await confirmPosCash\(\)\) return;/);
  for (const id of ['posCashModal', 'posCashForm', 'posCashInput', 'posCashChips', 'posCashChange', 'posCashConfirm', 'posChangeReminder']) {
    assert.ok(html.includes(`id="${id}"`), `falta #${id}`);
  }
  assert.match(html, /\/static\/js\/pos-cash-modal\.js/);
});
