const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ISSUED_VIA, ISSUED_VIA_SQL, PORTAL_ACTORS, saleOriginLabel, normalizeBranchFilter, normalizeViaFilter } = require('../src/utils/cfdiOrigin');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');

test('el origen de la venta distingue tienda, chatbot, plataforma, mesa y mostrador', () => {
  const sale = (extra) => saleOriginLabel({ sale_channel: 'pos', sale_source: 'pos', ...extra });
  assert.equal(sale({}), 'Mostrador');
  assert.equal(sale({ sale_source: 'web' }), 'Tienda web');
  assert.equal(sale({ sale_source: 'whatsapp_bot' }), 'Chatbot');
  assert.equal(sale({ sale_source: 'vendedor' }), 'Vendedor externo');
  assert.equal(sale({ sale_table: '4' }), 'Mesa');
  assert.equal(sale({ sale_self_service: 'A-12' }), 'Autoservicio');
  assert.equal(sale({ sale_payment_method: 'platform', sale_payment_breakdown: '{"platform":538,"platformLabel":"Uber Eats"}' }), 'Uber Eats');
  assert.equal(sale({ sale_payment_method: 'platform', sale_payment_breakdown: 'dañado' }), 'Plataforma');
});

test('los filtros sólo aceptan valores conocidos', () => {
  assert.equal(normalizeBranchFilter('3'), 3);
  assert.equal(normalizeBranchFilter('none'), 'none');
  for (const value of ['all', '', '0', '-1', '1.5', '99999999999', "1' OR 1=1"]) assert.equal(normalizeBranchFilter(value), null);
  assert.equal(normalizeViaFilter('portal'), 'portal');
  for (const value of ['all', '', 'toString', '__proto__']) assert.equal(normalizeViaFilter(value), null);
});

test('la regla de quién facturó usa los mismos actores que guarda el portal', () => {
  const route = read('src/routes/invoicing.js');
  for (const actor of PORTAL_ACTORS) {
    assert.ok(route.includes(`actor: '${actor}'`), actor);
    assert.ok(ISSUED_VIA_SQL.includes(`'${actor}'`));
  }
  const html = read('public/app.html');
  for (const via of Object.keys(ISSUED_VIA)) assert.ok(html.includes(`<option value="${via}">${ISSUED_VIA[via]}</option>`), via);
  assert.match(html, /id="cfdiBranch"/);
});
