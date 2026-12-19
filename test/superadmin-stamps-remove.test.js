const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const route = read('src/routes/superadmin.js');
const client = read('public/js/superadmin.js');
const html = read('public/superadmin.html');
const handler = route.slice(route.indexOf("router.post('/tenants/:id/stamps'"));

test('el servidor permite quitar timbres con motivo, sólo lo disponible y sin tocar los reservados', () => {
  assert.match(handler, /Math\.abs\(quantity\) > 1000000/);
  assert.match(handler, /quantity < 0 && String\(req\.body\?\.note \|\| ''\)\.trim\(\)\.length < 3/);
  assert.match(handler, /Indica el motivo para quitar timbres/);
  assert.match(handler, /-quantity > available/);
  assert.match(handler, /Sólo hay \$\{available\} timbres disponibles para quitar/);
  assert.match(handler, /timbres ilimitados; no hay saldo que quitar/);
  assert.match(handler, /quantity > 0 \? 'credit' : 'adjustment'/, 'queda como Ajuste en la bitácora');
});

test('agregar exige facturación activa pero quitar (corregir un error) se permite siempre', () => {
  assert.match(handler, /quantity > 0 && !Number\(tenant\.invoicing_enabled\)/);
  assert.doesNotMatch(handler, /\n    if \(!Number\(tenant\.invoicing_enabled\)\)/);
});

test('el modal de timbres tiene modo Agregar/Quitar y el envío manda la cantidad negativa', () => {
  assert.match(html, /id="saStampMode"/);
  assert.match(html, /data-sa-stamp-mode="remove"/);
  assert.match(client, /quantity: remove \? -quantity : quantity/);
  assert.match(client, /window\.confirm\(`¿Quitar \$\{quantity\} timbres/);
  assert.match(client, /Sólo hay \$\{available\} timbres disponibles para quitar/);
  assert.match(client, /setStampMode\('add'\);\n  renderStampControl\(\);/, 'tras guardar vuelve al modo Agregar');
});

test('cada recarga manual del historial ofrece "Revertir esta recarga"', () => {
  assert.match(client, /movement\.movement_type === 'credit' && quantity > 0/);
  assert.match(client, /data-sa-stamp-reverse/);
  assert.match(client, /function reverseStampCredit\(movementId\)/);
  assert.match(client, /Reversa de recarga del/);
  // la cantidad sugerida nunca excede lo disponible
  assert.match(client, /Math\.min\(credited, available\)/);
});
