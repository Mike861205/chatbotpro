'use strict';

// "Receta" sólo existe en restaurantes: en los demás giros los textos hablan de insumos.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { convert } = require('../public/js/recipe-wording');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('cambia los textos del catálogo y de insumos a lenguaje de tienda', () => {
  assert.equal(convert('Recetas masivas'), 'Insumos masivos');
  assert.equal(convert('Receta / Insumos'), 'Insumos');
  assert.equal(convert(' Receta'), ' Insumos');
  assert.equal(convert('Receta (3) · $12.00'), 'Insumos (3) · $12.00');
  assert.equal(convert('Sin receta'), 'Sin insumos');
  assert.equal(convert('Con receta'), 'Con insumos');
  assert.equal(convert('En 2 recetas'), 'En 2 productos');
  assert.equal(convert('3 recetas guardadas'), '3 listas de insumos guardadas');
  assert.equal(convert('Recálculo de receta'), 'Recálculo de insumos');
});

test('ningún texto fijo de la página queda con la palabra receta en otros giros', () => {
  const html = read('public/app.html')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
  const texts = [
    ...[...html.matchAll(/>([^<]*)</g)].map((match) => match[1]),
    ...[...html.matchAll(/(?:title|aria-label|placeholder)="([^"]*)"/g)].map((match) => match[1]),
  ].filter((text) => /receta|platillo|escandallo/i.test(text));
  assert.ok(texts.length > 10);
  for (const text of texts) assert.doesNotMatch(convert(text), /receta|platillo|escandallo/i, text);
});

test('se carga antes de las pantallas que lo usan y se aplica con el giro', () => {
  const html = read('public/app.html');
  const at = (name) => html.indexOf(`src="/static/js/${name}`);
  assert.ok(at('recipe-wording.js') > 0);
  for (const name of ['app.js', 'insumos.js', 'recipe-bulk.js', 'cost-history.js', 'channel-mix.js', 'sales-products.js', 'category-report.js']) {
    assert.ok(at('recipe-wording.js') < at(name), name);
  }
  assert.match(read('public/js/app.js'), /applyRecipeWording\(\);/);
});
