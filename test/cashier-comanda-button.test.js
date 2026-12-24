const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8').replace(/\r\n/g, '\n');
const app = read('public', 'js', 'app.js');

function comandaEnabled(cashier, value) {
  const source = app.match(/function ordersComandaEnabled\(\) \{[\s\S]+?\n\}/)[0];
  const context = { isCashierUser: () => cashier, SETTINGS: { pos_cashier_comanda_button: value } };
  return vm.runInNewContext(`${source}; ordersComandaEnabled();`, context);
}

test('la comanda en Pedidos está prendida mientras el tenant no la apague', () => {
  assert.equal(comandaEnabled(true, ''), true);
  assert.equal(comandaEnabled(true, '1'), true);
  assert.equal(comandaEnabled(true, '0'), false);
});

test('apagarla sólo afecta a las cajas', () => {
  assert.equal(comandaEnabled(false, '0'), true);
});

test('la opción se guarda desde Tickets e impresoras y sólo la cambia el dueño', () => {
  const settings = read('src', 'routes', 'settings.js');
  assert.match(read('public', 'app.html'), /id="cfgCashierComandaButton" checked/);
  assert.match(app, /checked = SETTINGS\.pos_cashier_comanda_button !== '0'/);
  assert.match(app, /ME\?\.role === 'owner'\) fd\.append\('pos_cashier_comanda_button'/);
  assert.match(settings, /'pos_cashier_comanda_button',\n\];/);
  assert.match(settings, /body\.pos_cashier_comanda_button !== undefined\) \{\n\s+if \(req\.user\.role !== 'owner'\) return res\.status\(403\)/);
});
