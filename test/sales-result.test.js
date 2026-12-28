const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  expenseKind, isRentCategoryName, emptyCosts, addCost, groupExpenseRows, salesResult,
} = require('../src/utils/salesResult');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

test('nómina y renta se reconocen por la categoría; lo demás es gasto de operación', () => {
  for (const name of ['NOMINA', 'Nómina', 'nominas', 'NOMINA ADELANTOS']) {
    assert.equal(expenseKind({ categoryName: name }), 'payroll', name);
  }
  for (const name of ['Renta', 'RENTA LOCAL', 'Alquiler', 'Arrendamiento del local']) {
    assert.equal(expenseKind({ categoryName: name }), 'rent', name);
  }
  for (const name of ['Servicios', 'PAN PERLA', 'Insumos', 'Mantenimiento']) {
    assert.equal(expenseKind({ categoryName: name }), 'operating', name);
  }
  // no confundir palabras parecidas
  assert.equal(isRentCategoryName('Renta'), true);
  assert.equal(isRentCategoryName('Rentabilidad'), false);
  assert.equal(isRentCategoryName('Parrenta'), false);
});

test('la categoría manda; sin categoría se apoya en el concepto', () => {
  // categoría de operación + concepto que dice "renta" => sigue siendo gasto
  assert.equal(expenseKind({ categoryName: 'Servicios', concept: 'Pago de renta de equipo' }), 'operating');
  // sin categoría (registros anteriores) usa el concepto
  assert.equal(expenseKind({ categoryName: '', concept: 'Renta del local diciembre' }), 'rent');
  assert.equal(expenseKind({ categoryName: '  ', concept: 'Adelanto de nómina · Juan' }), 'payroll');
  assert.equal(expenseKind({ categoryName: '', concept: 'Bolsas y servilletas' }), 'operating');
  assert.equal(expenseKind(), 'operating');
});

test('utilidad neta = ventas − costo − gastos − nómina y renta (las compras no se restan)', () => {
  const result = salesResult({ sales: 10000, cogs: 3000, expenses: 1500, payroll: 2000, rent: 1000 });
  assert.equal(result.grossProfit, 7000);
  assert.equal(result.fixedCosts, 3000);
  assert.equal(result.netProfit, 2500);
  assert.equal(result.marginPercent, 25);
  // aunque llegara el dato de compras, la fórmula no lo usa
  const withPurchases = salesResult({ sales: 10000, cogs: 3000, expenses: 1500, payroll: 2000, rent: 1000, purchases: 9999 });
  assert.equal(withPurchases.netProfit, 2500);
});

test('un periodo sin ventas con costos fijos es pérdida y no divide entre cero', () => {
  const result = salesResult({ sales: 0, cogs: 0, expenses: 0, payroll: 0, rent: 5000 });
  assert.equal(result.netProfit, -5000);
  assert.equal(result.marginPercent, 0);
  assert.deepEqual(salesResult(), { expenses: 0, payroll: 0, rent: 0, fixedCosts: 0, grossProfit: 0, netProfit: 0, marginPercent: 0 });
});

test('separar nómina y renta de los gastos no cambia la utilidad total del periodo', () => {
  const rows = [
    { date: '2026-12-01', branch_key: '1', branch_name: 'Auroras', category_name: 'RENTA', concept: 'Local', amount: 5000 },
    { date: '2026-12-01', branch_key: '1', branch_name: 'Auroras', category_name: 'Servicios', concept: 'Luz', amount: 800 },
    { date: '2026-12-05', branch_key: '2', branch_name: 'Lomas', category_name: 'NOMINA', concept: 'Adelanto', amount: 1200 },
    { date: '2026-11-20', branch_key: '1', branch_name: 'Auroras', category_name: 'NOMINA', concept: 'Adelanto', amount: 999 },
  ];
  const grouped = groupExpenseRows(rows, 12);
  assert.deepEqual(grouped.daily.get('2026-12-01'), { expenses: 800, payroll: 0, rent: 5000 });
  assert.deepEqual(grouped.daily.get('2026-12-05'), { expenses: 0, payroll: 1200, rent: 0 });
  assert.equal(grouped.daily.has('2026-11-20'), false, 'un día de otro mes no entra al calendario');
  assert.deepEqual(grouped.monthly.get(12), { expenses: 800, payroll: 1200, rent: 5000 });
  assert.deepEqual(grouped.monthly.get(11), { expenses: 0, payroll: 999, rent: 0 });
  assert.deepEqual(grouped.branches.get('1').costs, { expenses: 800, payroll: 0, rent: 5000 });
  assert.deepEqual(grouped.branches.get('2').costs, { expenses: 0, payroll: 1200, rent: 0 });
  assert.equal(grouped.branches.get('2').name, 'Lomas');

  // lo que antes se llamaba "gastos" (7,000) es exactamente gastos + nómina + renta
  const dec = grouped.monthly.get(12);
  const oldNet = 20000 - 6000 - (dec.expenses + dec.payroll + dec.rent);
  const newNet = salesResult({ sales: 20000, cogs: 6000, ...dec }).netProfit;
  assert.equal(newNet, oldNet);
});

test('addCost manda lo desconocido a gastos de operación', () => {
  const bucket = emptyCosts();
  addCost(bucket, 'operating', 10);
  addCost(bucket, 'payroll', 20);
  addCost(bucket, 'rent', 30);
  addCost(bucket, 'otra-cosa', 5);
  addCost(bucket, 'payroll', undefined);
  assert.deepEqual(bucket, { expenses: 15, payroll: 20, rent: 30 });
});

test('el endpoint del reporte y el detalle miden con la misma fórmula y ya no restan compras', () => {
  const salesJs = read('src', 'routes', 'sales.js');
  assert.match(salesJs, /require\('\.\.\/utils\/salesResult'\)/);
  assert.match(salesJs, /groupExpenseRows\(yearExpenseRows, month\)/);
  assert.match(salesJs, /selectedMonthPayroll/);
  assert.match(salesJs, /selectedMonthRent/);
  assert.match(salesJs, /selectedMonthFixedCosts/);
  assert.match(salesJs, /yearFixedCosts/);
  assert.match(salesJs, /kind: expenseKind\(/);
  assert.match(salesJs, /category_name/);
  // sin "resultado de efectivo" (ventas − compras − gastos): duplicaba el costo
  assert.doesNotMatch(salesJs, /cashResult/);
  assert.doesNotMatch(salesJs, /CashResult/);
});

test('el panel muestra la cascada ventas − costo − gastos − nómina y renta y no el resultado de efectivo', () => {
  const appJs = read('public', 'js', 'app.js');
  assert.match(appJs, /Nómina y renta/);
  assert.match(appJs, /sales-pnl-flow/);
  assert.match(appJs, /Compras recibidas: \$\{fmtMoney\(purchases\)\}/);
  assert.match(appJs, /no se resta de la utilidad/);
  assert.doesNotMatch(appJs, /Resultado de efectivo/);
  assert.doesNotMatch(appJs, /Resultado efectivo/);
  assert.doesNotMatch(appJs, /cashResult/);
  // la tabla por sucursal (subpestaña Ventas por sucursal) no trae Compras ni Resultado efectivo;
  // a la utilidad operativa se le restan aparte los gastos externos
  const table = appJs.slice(appJs.indexOf('function renderSbrTable'), appJs.indexOf('function sbrBancosStatusText'));
  assert.match(table, /<th>Gastos<\/th><th>Nómina y renta<\/th><th>Utilidad operativa<\/th><th>Gastos externos<\/th><th>Comisiones plat\. y terminal<\/th><th>Utilidad final<\/th>/);
  assert.doesNotMatch(table, /<th>Compras<\/th>/);
  // nómina y renta del detalle (modal, impresión, Excel y PDF) van aparte de los gastos
  assert.match(appJs, /row\.kind !== 'operating'/);
  assert.match(appJs, /'Nómina y renta'\)/);
});

test('el calendario y el resumen mensual comparten el diseño con mapa de calor', () => {
  const appJs = read('public', 'js', 'app.js');
  const html = read('public', 'app.html');
  const css = read('public', 'css', 'styles.css');
  assert.match(appJs, /--heat:\$\{heat\.toFixed\(3\)\}/);
  assert.match(appJs, /salesPaymentsHtml\(row\)/);
  assert.match(html, /class="sales-calendar-legend"/);
  assert.match(css, /\.sales-pnl-flow/);
  assert.match(css, /\.sales-calendar-day\.is-loss/);
  assert.match(css, /\.sales-month-card\.is-loss/);
});
