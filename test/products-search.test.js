const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const app = read('public/js/app.js');
const html = read('public/app.html');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `no se encontró ${name}`);
  const end = source.indexOf('\n}\n', start) + 2;
  return source.slice(start, end);
}

function loadSearch(extra = {}) {
  const names = ['productSearchFold', 'productSearchTerms', 'productMatchesSearch', 'updateProductSearchUi', 'bindProductSearch'];
  const context = {
    $: () => null,
    businessUi: () => ({ itemSingular: 'producto', itemPlural: 'Productos' }),
    renderProductsGrid: () => {},
    setTimeout: (fn) => { context.pending = fn; return 1; },
    clearTimeout: () => { context.pending = null; },
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(
    `let PRODUCT_SEARCH = '';\nlet PRODUCT_SEARCH_BOUND = false;\nlet PRODUCT_SEARCH_TIMER = null;\nlet PRODUCT_CAT_FILTER = 'all';\n${names.map((name) => functionSource(app, name)).join('\n')}`,
    context
  );
  return context;
}

const catalog = [
  { id: 1, name: '2 papas con pollo chicas + 2 mini cocas', category_id: 10, category_name: 'PAPAS CON POLLO', description: '2 papas con pollo chicas + 2 mini cocas', barcode: '7501000111' },
  { id: 2, name: 'Pozole', category_id: 11, description: 'Caldo de maíz', variants: [{ name: 'Grande' }, { name: 'Chico' }], sat_product_code: '90101501' },
  { id: 3, name: 'Té Frío', category_id: 12, category_name: null },
  { id: 4, name: 'Boneles', description: null, category_id: 13 },
];
const categories = [{ id: 12, name: 'BEBIDAS' }, { id: 13, name: 'Boneles' }];

test('la búsqueda ignora acentos, mayúsculas y espacios de más', () => {
  const ctx = loadSearch();
  const find = (query) => catalog.filter((p) => vm.runInContext(`productMatchesSearch`, ctx)(p, vm.runInContext(`productSearchTerms`, ctx)(query), categories)).map((p) => p.id);
  assert.deepEqual(find('TE FRIO'), [3]);
  assert.deepEqual(find('  pozole  '), [2]);
  assert.deepEqual(find('maiz'), [2]);
  assert.deepEqual(find('café'), []);
});

test('varias palabras deben coincidir todas, en cualquier orden y dentro de una palabra', () => {
  const ctx = loadSearch();
  const matches = vm.runInContext('productMatchesSearch', ctx);
  const terms = vm.runInContext('productSearchTerms', ctx);
  assert.equal(matches(catalog[0], terms('papas coca'), categories), true, '"coca" está dentro de "cocas"');
  assert.equal(matches(catalog[0], terms('coca papas'), categories), true);
  assert.equal(matches(catalog[0], terms('papas pozole'), categories), false);
});

test('busca en categoría, código de barras, código SAT y variantes', () => {
  const ctx = loadSearch();
  const matches = vm.runInContext('productMatchesSearch', ctx);
  const terms = vm.runInContext('productSearchTerms', ctx);
  assert.equal(matches(catalog[2], terms('bebidas'), categories), true, 'categoría tomada de la lista cuando el producto no la trae');
  assert.equal(matches(catalog[0], terms('papas con pollo'), categories), true);
  assert.equal(matches(catalog[0], terms('7501000111'), categories), true);
  assert.equal(matches(catalog[1], terms('90101501'), categories), true);
  assert.equal(matches(catalog[1], terms('grande'), categories), true);
  assert.equal(matches(catalog[3], terms('boneles'), categories), true, 'campos vacíos o nulos no rompen la búsqueda');
});

test('sin texto no filtra nada y no confunde el id con el texto', () => {
  const ctx = loadSearch();
  const matches = vm.runInContext('productMatchesSearch', ctx);
  const terms = vm.runInContext('productSearchTerms', ctx);
  assert.equal(terms('   ').length, 0);
  assert.equal(catalog.every((p) => matches(p, terms(''), categories)), true);
  assert.equal(matches(catalog[1], terms('2'), categories), false, 'el id (2) no cuenta como texto buscable');
});

test('el campo escribe con retardo corto y Esc o la X limpian la búsqueda', () => {
  const handlers = {};
  const input = { value: '', addEventListener: (type, fn) => { handlers[type] = fn; }, focus() { input.focused = true; } };
  const clearButton = { hidden: true, addEventListener: (type, fn) => { handlers.clear = fn; } };
  let renders = 0;
  const ctx = loadSearch({
    $: (selector) => (selector === '#prodSearch' ? input : selector === '#prodSearchClear' ? clearButton : null),
    renderProductsGrid: () => { renders++; },
  });
  vm.runInContext('bindProductSearch()', ctx);
  vm.runInContext('bindProductSearch()', ctx); // sólo se enlaza una vez
  input.value = 'papas';
  handlers.input();
  assert.equal(clearButton.hidden, false, 'la X aparece al instante');
  assert.equal(renders, 0, 'todavía no repinta: espera el retardo');
  assert.equal(typeof ctx.pending, 'function');
  ctx.pending();
  assert.equal(renders, 1);
  assert.equal(vm.runInContext('PRODUCT_SEARCH', ctx), 'papas');

  let prevented = false;
  handlers.keydown({ key: 'Escape', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(input.value, '');
  assert.equal(vm.runInContext('PRODUCT_SEARCH', ctx), '');
  assert.equal(renders, 2);

  input.value = 'pozole';
  handlers.input();
  ctx.pending();
  handlers.clear();
  assert.equal(input.value, '');
  assert.equal(input.focused, true, 'la X devuelve el foco al campo');
  assert.equal(renders, 4);
});

test('el contador muestra cuántos coinciden y se oculta sin búsqueda', () => {
  const count = { hidden: true, textContent: '' };
  const input = { placeholder: '' };
  const clear = { hidden: true };
  const ctx = loadSearch({ $: (selector) => ({ '#prodSearch': input, '#prodSearchCount': count, '#prodSearchClear': clear })[selector] || null });
  vm.runInContext("PRODUCT_SEARCH = 'papas'", ctx);
  vm.runInContext('updateProductSearchUi({ shown: 3, total: 70 })', ctx);
  assert.equal(count.hidden, false);
  assert.equal(count.textContent, '3 de 70 productos');
  assert.equal(clear.hidden, false);
  assert.match(input.placeholder, /^Buscar producto /);
  vm.runInContext("PRODUCT_CAT_FILTER = '10'", ctx);
  vm.runInContext('updateProductSearchUi({ shown: 1, total: 6 })', ctx);
  assert.equal(count.textContent, '1 de 6 productos · en esta categoría');
  vm.runInContext("PRODUCT_SEARCH = ''", ctx);
  vm.runInContext('updateProductSearchUi(null)', ctx);
  assert.equal(count.hidden, true);
  assert.equal(clear.hidden, true);
});

test('el buscador está en el módulo Productos, antes de las categorías, y el catálogo lo usa', () => {
  const section = html.slice(html.indexOf('id="view-productos"'), html.indexOf('id="view-insumos"'));
  assert.match(section, /id="prodSearch"/);
  assert.match(section, /id="prodSearchClear"/);
  assert.match(section, /id="prodSearchCount"/);
  assert.ok(section.indexOf('id="prodSearch"') < section.indexOf('id="catChips"'), 'el buscador va arriba de las categorías');
  const grid = functionSource(app, 'renderProductsGrid');
  assert.match(grid, /productMatchesSearch\(p, searchTerms, CATS\)/);
  assert.match(grid, /updateProductSearchUi\(/);
  assert.match(functionSource(app, 'loadProducts').replace(/^async /, ''), /bindProductSearch\(\)/);
});
