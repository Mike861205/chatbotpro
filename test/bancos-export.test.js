const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const be = require('../src/utils/bancosExport');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const session = {
  id: 41, branch_id: 2, branch_name: 'Lomas', opened_at: '2026-12-19T15:00:00Z', closed_at: '2026-12-20T06:30:00Z',
  opened_by: 'caja.lomas', closed_by: 'caja.lomas', opening_amount: 500, expected_amount: 3280,
  closing_amount: 3260, difference_amount: -20, opened_date: '2026-12-19', closed_date: '2026-12-19',
};
const totals = {
  tickets: 31,
  totalSales: 12550,
  collected: { cash: 4000, card: 5000, transfer: 750, platform: 2300 },
  platformBreakdown: {
    uber: { total: 1500 }, didi: { total: 800 }, rappi: { total: 0 }, other: { total: 0 },
  },
  customPayments: [{ id: 'custom_vales', label: 'Vales', total: 500, tickets: 2 }, { id: 'custom_x', label: 'X', total: 0 }],
  movements: { income: 0, withdrawal: 600, expense: 620 },
  openCredit: { total: 180 },
};
const expenseRows = [
  { category: 'COCA COLA', category_id: 4, count: 1, amount: 420 },
  { category: 'Sin categoría', category_id: null, count: 2, amount: 200 },
];

test('el corte exportado lleva las cifras del cierre de caja', () => {
  const cut = be.buildCutExport(session, totals, expenseRows);
  assert.equal(cut.id, 41);
  assert.equal(cut.branchId, 2);
  assert.deepEqual(cut.income, {
    cash: 4000, card: 5000, transfer: 750,
    platform: { uber: 1500, didi: 800, rappi: 0, other: 0 },
    custom: [{ id: 'custom_vales', label: 'Vales', total: 500, tickets: 2 }],
  });
  assert.deepEqual(cut.movements, { cashIn: 0, withdrawal: 600, expense: 620 });
  assert.equal(cut.differenceAmount, -20);
  assert.equal(cut.closedDate, '2026-12-19');
  // Todas las ventas quedan clasificadas en una forma de pago.
  assert.equal(cut.unclassifiedSales, 0);
  // Los gastos suman lo mismo que el corte y van ordenados por categoría.
  assert.equal(cut.expenses.reduce((sum, row) => sum + row.amount, 0), cut.movements.expense);
  assert.deepEqual(cut.expenses.map((row) => row.category), ['COCA COLA', 'Sin categoría']);
  assert.match(cut.hash, /^[a-f0-9]{64}$/);
});

const expenseLineRows = [
  { id: 903, category: 'Sin categoría', category_id: null, amount: 80, note: '  ', created_by: 'caja.lomas', created_at: '2026-12-19T20:10:00Z' },
  { id: 901, category: 'COCA COLA', category_id: 4, amount: 420, note: 'Coca auroras', created_by: 'mike1000', created_at: '2026-12-19T18:00:00Z' },
  { id: 902, category: 'Sin categoría', category_id: null, amount: 120, note: 'Bolsas', created_by: 'caja.lomas', created_at: '2026-12-19T19:00:00Z' },
  { id: 904, category: 'COCA COLA', category_id: 4, amount: 0, note: 'ajuste en cero', created_by: 'x', created_at: null },
];

test('cada gasto de caja se exporta con su concepto, monto, quién lo capturó y su hora local', () => {
  const cut = be.buildCutExport(session, totals, expenseRows, expenseLineRows, [], { timezone: 'America/Mexico_City' });
  assert.deepEqual(cut.expenseLines.map((line) => line.id), [901, 902, 903], 'ordenados y sin montos en cero');
  assert.deepEqual(cut.expenseLines[0], {
    id: 901, category: 'COCA COLA', categoryId: 4, amount: 420, note: 'Coca auroras', createdBy: 'mike1000',
    createdAt: '2026-12-19T18:00:00.000Z', createdDate: '2026-12-19', createdTime: '12:00',
  });
  assert.equal(cut.openedTime, '09:00');
  assert.equal(cut.closedTime, '00:30');
  assert.equal(cut.expenseLines[2].note, '', 'la nota en blanco se limpia');
  // Los renglones suman lo mismo que los gastos agrupados por categoría.
  assert.equal(cut.expenseLines.reduce((sum, line) => sum + line.amount, 0), cut.expenses.reduce((sum, row) => sum + row.amount, 0));
  // Si cambia un renglón (por ejemplo se borra un gasto), el corte cambia de hash.
  const without = be.buildCutExport(session, totals, expenseRows, expenseLineRows.filter((r) => r.id !== 902), [], { timezone: 'America/Mexico_City' });
  assert.notEqual(cut.hash, without.hash);
  // Un corte sin renglones sigue siendo válido.
  assert.deepEqual(be.buildCutExport(session, totals, expenseRows).expenseLines, []);
});

test('los ingresos y retiros manuales de caja también se exportan con su hora exacta', () => {
  const movementRows = [
    { id: 105, kind: 'withdrawal', amount: 600, note: 'Retiro parcial bóveda', created_by: 'caja.lomas', created_at: '2026-12-19T22:15:00Z' },
    { id: 102, kind: 'income', amount: 350, note: 'Cambio morralla', created_by: 'mike1000', created_at: '2026-12-19T16:45:00Z' },
    { id: 108, kind: 'income', amount: 0, note: 'En cero', created_by: 'x', created_at: '2026-12-19T17:00:00Z' },
  ];
  const cut = be.buildCutExport(session, totals, expenseRows, expenseLineRows, movementRows, { timezone: 'America/Mexico_City' });
  assert.deepEqual(cut.incomeLines, [{
    id: 102, kind: 'income', amount: 350, note: 'Cambio morralla', createdBy: 'mike1000',
    createdAt: '2026-12-19T16:45:00.000Z', createdDate: '2026-12-19', createdTime: '10:45',
  }]);
  assert.deepEqual(cut.withdrawalLines, [{
    id: 105, kind: 'withdrawal', amount: 600, note: 'Retiro parcial bóveda', createdBy: 'caja.lomas',
    createdAt: '2026-12-19T22:15:00.000Z', createdDate: '2026-12-19', createdTime: '16:15',
  }]);
});

test('un gasto del módulo Gastos se exporta con sucursal, fecha, hora local, categoría y monto', () => {
  const row = {
    id: 77, branch_id: 3, branch_name: ' Auroras ', expense_date: '2026-12-18', concept: ' Coca auroras ', notes: '',
    amount: '420.5', category_id: 4, category_name: 'COCA COLA', created_by: 'mike1000', created_at: '2026-12-18T17:35:00Z',
  };
  const expense = be.buildExpenseExport(row, { timezone: 'America/Mexico_City' });
  assert.deepEqual({ ...expense, hash: undefined }, {
    id: 77, branchId: 3, branchName: 'Auroras', expenseDate: '2026-12-18', concept: 'Coca auroras', notes: '', amount: 420.5,
    categoryId: 4, category: 'COCA COLA', createdBy: 'mike1000', createdAt: '2026-12-18T17:35:00.000Z',
    createdDate: '2026-12-18', createdTime: '11:35', hash: undefined,
  });
  assert.match(expense.hash, /^[a-f0-9]{64}$/);
  assert.equal(be.buildExpenseExport({ ...row }, { timezone: 'America/Mexico_City' }).hash, expense.hash, 'mismo gasto, mismo hash');
  assert.notEqual(be.buildExpenseExport({ ...row, amount: 400 }, { timezone: 'America/Mexico_City' }).hash, expense.hash);
  // Sin sucursal ni categoría.
  const loose = be.buildExpenseExport({ ...row, branch_id: null, branch_name: '', category_id: null, category_name: '' });
  assert.equal(loose.branchId, null);
  assert.equal(loose.category, 'Sin categoría');
});

test('el hash cambia sólo si cambian las cifras del corte', () => {
  const a = be.buildCutExport(session, totals, expenseRows);
  const b = be.buildCutExport(session, totals, [...expenseRows].reverse());
  assert.equal(a.hash, b.hash, 'el orden de las filas no altera el hash');
  const c = be.buildCutExport(session, totals, [expenseRows[0]]);
  assert.notEqual(a.hash, c.hash, 'borrar un gasto después del cierre sí lo altera');
});

test('las ventas sin forma de pago reconocida se reportan para que Bancos avise', () => {
  const cut = be.buildCutExport(session, { ...totals, totalSales: 12600 }, expenseRows);
  assert.equal(cut.unclassifiedSales, 50);
});

test('la clave se guarda como hash y sólo coincide la exacta', () => {
  const key = be.generateKey();
  assert.match(key, /^cbpb_[a-f0-9]{64}$/);
  const stored = be.hashKey(key);
  assert.notEqual(stored, key);
  assert.equal(be.keyMatches(key, stored), true);
  assert.equal(be.keyMatches(`${key.slice(0, -1)}0`, stored), key.endsWith('0'));
  assert.equal(be.keyMatches(key, ''), false, 'sin clave configurada nadie entra');
  assert.equal(be.keyMatches('otra', stored), false);
  assert.equal(be.bearerToken(`Bearer ${key}`), key);
  assert.equal(be.bearerToken('Basic abc'), '');
});

test('los ids y fechas de la consulta se validan', () => {
  assert.deepEqual(be.parseIds('3, 3,x,-1,8'), [3, 8]);
  assert.equal(be.parseIds(Array.from({ length: 50 }, (_, i) => i + 1).join(',')).length, 30);
  assert.equal(be.isIsoDate('2026-12-01'), true);
  assert.equal(be.isIsoDate('2026-13-01'), false);
  assert.equal(be.isIsoDate('01/12/2026'), false);
});

test('la integración sólo lee datos de caja (su única escritura son los gastos externos) y usa el mismo cálculo del corte', () => {
  const routes = read('src/routes/integrations.js');
  assert.match(routes, /getSessionTotals/);
  const machine = routes.slice(routes.indexOf('const machine'));
  // La única escritura permitida: la foto de gastos externos que manda Bancos, en su propia tabla.
  const writes = machine.match(/machine\.(post|put|patch|delete)\(/g) || [];
  assert.deepEqual(writes, ['machine.put(']);
  const putStart = machine.indexOf("machine.put('/external-expenses'");
  assert.ok(putStart > 0);
  const putHandler = machine.slice(putStart, machine.indexOf('\n});', putStart));
  assert.match(putHandler, /replaceBancosExpenses\(tx, snapshot\.rows\)/);
  assert.doesNotMatch(putHandler, /\{s\}\.(orders|pos_|business_expenses)/);
  assert.doesNotMatch(machine, /\b(INSERT|UPDATE|DELETE)\s/i);
  // El reemplazo sólo toca las filas que vinieron de Bancos, nunca las manuales.
  assert.match(read('src/utils/externalExpenses.js'), /DELETE FROM \{s\}\.external_expenses WHERE source = 'bancos'/);
  assert.match(read('src/routes/pos.js'), /router\.getSessionTotals = getSessionTotals;/);
  assert.match(read('server.js'), /app\.use\('\/api\/integrations', require\('\.\/src\/routes\/integrations'\)\)/);
  // Sólo el dueño administra la clave.
  assert.match(routes, /req\.user\?\.role !== 'owner'/);
});
