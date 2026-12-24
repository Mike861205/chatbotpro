const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildCategoryReport, comparisonPeriods, timeBuckets, changePercent } = require('../src/utils/categoryReport');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const categories = [{ id: 1, name: 'Alitas' }, { id: 2, name: 'Bebidas' }, { id: 3, name: 'Postres' }];
const product = (id, category_id, name, extra = {}) => ({ id, category_id, name, item_type: 'product', active: 1, pos_active: 1, ...extra });
const products = [
  product(10, 1, 'Alitas BBQ'),
  product(11, 1, 'Alitas Mango'),
  product(20, 2, 'Refresco'),
  product(30, 3, 'Pastel'),
  product(40, 1, 'Pollo crudo', { item_type: 'supply' }),
];
const order = (sale_date, items, branch_id = 1) => ({ sale_date, branch_id, branch_name: `Sucursal ${branch_id}`, items: JSON.stringify(items) });
const costs = { 10: 40, 11: 40, 20: 5, 30: 20 };
const build = (orders, extra = {}) => buildCategoryReport({
  orders, products, categories,
  costOf: (productId) => costs[productId] || 0,
  startDate: '2026-12-15', endDate: '2026-12-21', today: '2026-12-21',
  ...extra,
});

test('el periodo anterior dura lo mismo y no cuenta días futuros', () => {
  assert.deepEqual(comparisonPeriods('2026-12-15', '2026-12-21', '2026-12-23'), {
    period: { startDate: '2026-12-15', endDate: '2026-12-21', effectiveEnd: '2026-12-21', days: 7 },
    previous: { startDate: '2026-12-08', endDate: '2026-12-14' },
  });
  const month = comparisonPeriods('2026-12-01', '2026-12-31', '2026-12-10');
  assert.equal(month.period.days, 10);
  assert.deepEqual(month.previous, { startDate: '2026-11-21', endDate: '2026-11-30' });
});

test('la tendencia se agrupa por día, semana (lunes) o mes según el largo', () => {
  assert.equal(timeBuckets('2026-12-01', '2026-12-31').granularity, 'day');
  const weeks = timeBuckets('2026-10-01', '2026-12-20');
  assert.equal(weeks.granularity, 'week');
  assert.equal(weeks.keys[0], '2026-09-28');
  assert.equal(weeks.keyOf('2026-10-04'), '2026-09-28');
  const months = timeBuckets('2026-01-01', '2026-12-31');
  assert.equal(months.granularity, 'month');
  assert.equal(months.keys.length, 12);
  assert.equal(changePercent(150, 100), 50);
  assert.equal(changePercent(10, 0), null);
});

test('suma ventas, costo, tickets, penetración y cambio por categoría', () => {
  const report = build([
    order('2026-12-15', [{ id: 10, qty: 2, price: 100 }, { id: 20, qty: 1, price: 30 }]),
    order('2026-12-16', [{ id: 11, qty: 1, price: 100 }], 2),
    order('2026-12-10', [{ id: 10, qty: 1, price: 100 }]),            // periodo anterior
    order('2026-11-01', [{ id: 30, qty: 9, price: 50 }]),             // fuera de ambos
  ]);
  const [alitas, bebidas, postres] = report.categories;
  assert.equal(alitas.name, 'Alitas');
  assert.equal(alitas.sales, 300);
  assert.equal(alitas.profit, 180);
  assert.equal(alitas.tickets, 2);
  assert.equal(alitas.penetrationPercent, 100);
  assert.equal(alitas.previousSales, 100);
  assert.equal(alitas.changePercent, 200);
  assert.equal(alitas.series.length, 7);
  assert.equal(alitas.series[0], 200);
  assert.deepEqual(alitas.branches.map((b) => b.sales), [200, 100]);
  assert.equal(bebidas.changePercent, null);
  assert.equal(bebidas.penetrationPercent, 50);
  // Una categoría a la venta sin ventas aparece, y sus productos como "sin venderse".
  assert.equal(postres.sales, 0);
  assert.deepEqual(postres.unsold, ['Pastel']);
  assert.equal(report.summary.sales, 330);
  assert.equal(report.summary.tickets, 2);
  assert.equal(report.summary.categoriesWithSales, 2);
  assert.equal(report.summary.avgPerCategory, 165);
  assert.deepEqual(report.pairs, [{ a: 'Bebidas', b: 'Alitas', tickets: 1, percentOfA: 100, percentOfTickets: 50 }]);
});

test('un insumo no cuenta como producto sin vender y un producto borrado conserva su categoría', () => {
  const report = build([
    order('2026-12-15', [{ id: 99, qty: 1, price: 10, categoryId: 2, name: 'Agua vieja' }, { id: 10, qty: 0, price: 100 }]),
    { sale_date: '2026-12-15', branch_id: 0, items: 'no es json' },
  ]);
  const bebidas = report.categories.find((c) => c.name === 'Bebidas');
  assert.equal(bebidas.sales, 10);
  assert.deepEqual(bebidas.unsold, ['Refresco']);
  const alitas = report.categories.find((c) => c.name === 'Alitas');
  assert.deepEqual(alitas.unsold, ['Alitas BBQ', 'Alitas Mango']);
  assert.equal(report.summary.tickets, 1);
});

test('las recomendaciones salen de las cifras', () => {
  const report = build([
    order('2026-12-15', [{ id: 10, qty: 10, price: 100 }]),
    order('2026-12-16', [{ id: 20, qty: 1, price: 30 }]),
    order('2026-12-09', [{ id: 20, qty: 20, price: 30 }]),
  ]);
  const kinds = report.insights.map((i) => i.kind);
  assert.ok(kinds.includes('leader'));
  assert.ok(kinds.includes('promote'), 'bebidas: margen alto y poca venta');
  assert.ok(kinds.includes('falling'), 'bebidas cayó contra el periodo anterior');
  assert.ok(kinds.includes('silent'), 'postres sin ventas');
  assert.deepEqual(build([]).insights, []);
});

test('la pestaña está conectada y es sólo de dueño/personal', () => {
  const html = read('public/app.html');
  assert.match(html, /data-sbp-tab="categories"/);
  assert.match(html, /id="sbpCategoryPane"/);
  assert.match(html, /category-report\.js\?v=/);
  assert.match(html, /category-report\.css\?v=/);
  const route = read('src/routes/sales.js');
  assert.match(route, /router\.get\('\/by-category', requireModules\('ventas-productos'\)/);
  assert.doesNotMatch(route.match(/const CASHIER_SALES_MODULE = \{[^}]*\}/)[0], /by-category/);
  assert.match(read('public/js/cost-history.js'), /CategoryReport\?\.load\(\)/);
});
