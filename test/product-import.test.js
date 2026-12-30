'use strict';

// Alta masiva desde Excel/CSV: el sistema reconoce las columnas y decide qué crear.
const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const { readImportSheet, parseImportRows, parseAmount, planImport } = require('../src/utils/productImport');

function workbook(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Lista');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

test('reconoce las columnas aunque haya título, sección y clave del SAT', () => {
  const sheet = readImportSheet(workbook([
    ['LISTA DE PRECIOS 2026'],
    ['Clave SAT', 'Código de barras', 'Producto', 'Marca', 'Presentación', 'Unidad', 'Precio venta', 'Precio costo'],
    ['BEBIDAS'],
    ['50202306', '7501055300013', 'Refresco cola', 'Coca', '600 ml', 'pieza', '$18.50', 12],
    ['50101700', '', 'Frijol bayo', '', '', 'kg', '1,250.50', '800'],
  ]));
  assert.equal(sheet.mapping.barcode, 1);
  assert.equal(sheet.mapping.name, 2);
  assert.equal(sheet.mapping.price, 6);
  assert.equal(sheet.mapping.cost, 7);

  const { products, ignored } = parseImportRows(sheet, sheet.mapping);
  assert.equal(products.length, 2);
  assert.equal(ignored, 1);
  assert.deepEqual(
    products.map((p) => [p.name, p.barcode, p.unit, p.price, p.cost]),
    [['Refresco cola', '7501055300013', 'piece', 18.5, 12], ['Frijol bayo', '', 'kg', 1250.5, 800]],
  );
});

test('lee un CSV en UTF-8 sin romper los acentos', () => {
  const csv = Buffer.from('Nombre;Descripción;Precio\nJalapeño;En escabeche;25\n', 'utf8');
  const sheet = readImportSheet(csv);
  const { products } = parseImportRows(sheet, sheet.mapping);
  assert.equal(products[0].name, 'Jalapeño');
  assert.equal(products[0].description, 'En escabeche');
  assert.equal(products[0].price, 25);
});

test('entiende precios con separadores y descarta códigos inservibles', () => {
  assert.equal(parseAmount({ v: '1.250,75' }), 1250.75);
  assert.equal(parseAmount({ v: '$1,250' }), 1250);
  assert.equal(parseAmount({ v: 'consultar' }), null);
  const sheet = readImportSheet(workbook([['Producto', 'Código de barras'], ['Refresco', '7.50106E+12']]));
  const { products } = parseImportRows(sheet, sheet.mapping);
  assert.equal(products[0].barcode, '');
  assert.equal(products[0].warnings.length, 1);
});

test('no duplica: repetidos en el archivo se omiten y los existentes sólo se actualizan si se pide', () => {
  const row = (name, barcode, price) => ({ name, barcode, price, cost: null, unit: 'piece', brand: '', presentation: '', description: '', category: '', warnings: [] });
  const rows = [row('Refresco', '7501055300013', 18), row('Refresco otra vez', '7501055300013', 19), row('Galletas', '', 10)];
  const existing = [{ id: 1, name: 'Galletas', barcode: '', item_type: 'finished', price: 9, unit_cost: 0, grocery_brand: '', grocery_presentation: '', description: '' }];

  const onlyNew = planImport(rows, existing, { grocery: true });
  assert.deepEqual(onlyNew.map((p) => p.action), ['create', 'skip', 'skip']);

  const updating = planImport(rows, existing, { grocery: true, updateExisting: true });
  assert.deepEqual(updating.map((p) => p.action), ['create', 'skip', 'update']);
});
