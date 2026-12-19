const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('el administrador puede salir de la caja que administra y volver a su vista', () => {
  const app = read('public/js/app.js');
  const panel = app.slice(app.indexOf('function renderPosSession()'), app.indexOf('function renderPosCatalog()'));
  // la salida solo existe cuando el dueño/personal está administrando otra caja, nunca para cajeros
  assert.match(panel, /const managingOtherSession = !isCashierUser\(\) && Boolean\(getManagedPosBranchId\(\)\)/);
  assert.match(panel, /managingOtherSession \? `[\s\S]*id="posExitManagedBtn"[\s\S]*Salir de la administración/);
  // al salir: se olvida la caja elegida, se suelta la cuenta de mesa ajena y se recarga el POS
  const handler = panel.slice(panel.indexOf("$('#posExitManagedBtn')"), panel.indexOf("$('#posManagedBranchSelect')"));
  assert.match(handler, /setManagedPosBranchId\(null\)/);
  assert.match(handler, /POS_TABLE_ACCOUNT = null/);
  assert.match(handler, /await loadPos\(\)/);
  assert.match(read('public/css/styles.css'), /\.pos-managed-bar \{/);
});

test('sin caja administrada el servidor resuelve la sesión del propio usuario', () => {
  const pos = read('src/routes/pos.js');
  const ctx = pos.slice(pos.indexOf('function userSessionContext'), pos.indexOf('async function listRestaurantTables'));
  assert.match(ctx, /forUsername: cashierBranchId \|\| selectedBranchId \? null : \(user\?\.username \|\| null\)/);
});
