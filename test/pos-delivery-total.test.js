'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8').replace(/\r\n/g, '\n');

// El cajero veía $538 en pantalla y el ticket salía con $578: el envío sólo llegaba al total al redibujar.
test('al escribir el costo de envío el total de la caja se repinta en ese momento', () => {
  const start = app.indexOf("$('#posDeliveryFee')?.addEventListener('input'");
  const handler = app.slice(start, app.indexOf('updatePosChangeHint();', start));
  assert.match(handler, /\$\('#posTotals'\)\.innerHTML = posTotalsHtml\(\);/);
  assert.match(handler, /\$\('#posDeliveryTotal'\)\.innerHTML = posDeliveryTotalHtml\(\);/);
  assert.doesNotMatch(handler, /renderPosCart\(\)/, 'redibujar el formulario quitaría el cursor del campo');
  assert.match(app, /<div id="posTotals">\$\{posTotalsHtml\(\)\}<\/div>/);
  assert.match(app, /id="posDeliveryTotal"[^>]*>\$\{posDeliveryTotalHtml\(\)\}/);
});
