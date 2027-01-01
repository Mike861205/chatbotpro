const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  holdsOwnStock, parseCounted, parseSeen, buildReportLines, presentReport, countActivity,
} = require('../src/utils/stockCounts');
const {
  cashierModulesForBranch, cashierSelectionToStored, normalizeCashierModuleMap,
} = require('../src/utils/modules');

const read = (...parts) => fs.readFileSync(path.resolve(__dirname, '..', ...parts), 'utf8').replace(/\r\n/g, '\n');

test('el conteo viene encendido para las cajas, también en sucursales ya configuradas', () => {
  assert.ok(cashierModulesForBranch('{}', 1).includes('conteo-fisico'));
  assert.deepEqual(cashierModulesForBranch('{"1":["ventas"]}', 1), ['ventas', 'conteo-fisico']);
});

test('si el dueño lo desmarca se queda apagado, y se puede volver a encender', () => {
  const off = JSON.stringify({ 1: cashierSelectionToStored(['cancelaciones']) });
  assert.deepEqual(cashierModulesForBranch(off, 1), ['cancelaciones']);
  // Sobrevive a guardar otra sucursal (la lectura conserva la marca).
  assert.deepEqual(cashierModulesForBranch(normalizeCashierModuleMap(off), 1), ['cancelaciones']);
  const on = JSON.stringify({ 1: cashierSelectionToStored(['cancelaciones', 'conteo-fisico']) });
  assert.deepEqual(cashierModulesForBranch(on, 1), ['cancelaciones', 'conteo-fisico']);
});

test('sólo se cuenta lo que guarda existencia propia', () => {
  const graph = new Map([
    [1, [{ componentId: 9, quantity: 1 }]],
    [2, [{ componentId: 2, quantity: 1, self: true }, { componentId: 9, quantity: 1 }]],
  ]);
  assert.equal(holdsOwnStock(graph, 1), false); // combo: se descuenta de sus componentes
  assert.equal(holdsOwnStock(graph, 2), true); // reventa con receta
  assert.equal(holdsOwnStock(graph, 3), true);
});

test('las cantidades vacías, negativas o de un escáner no se aceptan', () => {
  for (const qty of ['', null, undefined, -1, 'abc', 7501055300000]) {
    assert.throws(() => parseCounted([{ productId: 1, qty }]), /no es válida/);
  }
  assert.throws(() => parseCounted([]), /al menos una/);
  assert.deepEqual([...parseCounted([{ productId: 1, qty: 0 }, { productId: 2, qty: '2.5' }])], [[1, 0], [2, 2.5]]);
});

const sheet = [
  { productId: 1, name: 'Coca', type: 'product', category: 'Bebidas', unit: 'pcs', system: 10, unitCost: 12 },
  { productId: 2, name: 'Papa', type: 'supply', category: 'Congelados', unit: 'kg', system: -1, unitCost: 30 },
  { productId: 3, name: 'Agua', type: 'product', category: 'Bebidas', unit: 'pcs', system: 4, unitCost: 5 },
];

test('las diferencias se calculan contra lo que hay al guardar', () => {
  const { lines, totals } = buildReportLines(sheet, new Map([[1, 8], [2, 0]]), new Map([[1, 9], [2, -1]]));
  assert.deepEqual(lines.map((line) => [line.productId, line.system, line.diff]), [[1, 9, -1], [2, -1, 1]]);
  assert.deepEqual(totals, { missing: 1, surplus: 1, shortageValue: 12, surplusValue: 30 });
});

test('la caja no recibe costos ni dinero; el aviso resume el conteo', () => {
  const row = {
    id: 7, branch_id: 2, branch_name: 'Lomas', counted_by: 'caja1', counted_by_name: 'Ana', note: '', items_total: 3,
    items_counted: 2, items_missing: 1, items_surplus: 0, shortage_value: 12, surplus_value: 0,
    created_at: new Date('2027-01-01T18:00:00Z'), items: [{ productId: 1, diff: -1, unitCost: 12 }],
  };
  const forCashier = presentReport(row);
  assert.equal('shortageValue' in forCashier, false);
  assert.equal('unitCost' in forCashier.items[0], false);
  assert.equal(presentReport(row, { withMoney: true }).shortageValue, 12);
  const activity = countActivity(forCashier);
  assert.equal(activity.kind, 'stock_count');
  assert.equal(activity.key, 'count:7');
  assert.equal(activity.body, 'Ana contó 2 de 3 artículos · 1 con faltante');
});

test('una venta entre contar y guardar no se pierde', () => {
  // Contó 10 cuando el sistema decía 12 (faltan 2); antes de guardar vendió 3 (sistema 9).
  const seen = new Map([[1, { seen: 12, at: 1 }]]);
  const { lines } = buildReportLines(sheet, new Map([[1, 10]]), new Map([[1, 9]]), seen);
  assert.deepEqual([lines[0].system, lines[0].diff, lines[0].current, lines[0].after], [12, -2, 9, 7]);
});

test('sin diferencia las existencias no se mueven aunque haya habido ventas', () => {
  const { lines } = buildReportLines(sheet, new Map([[1, 12]]), new Map([[1, 9]]), new Map([[1, { seen: 12, at: 1 }]]));
  assert.deepEqual([lines[0].diff, lines[0].after], [0, 9]);
});

test('una referencia vieja, futura o vacía no se usa', () => {
  const now = 1_800_000_000_000;
  const seen = parseSeen([
    { productId: 1, seen: 5, seenAt: now - 1000 },
    { productId: 2, seen: 5, seenAt: now - 3 * 24 * 3600 * 1000 },
    { productId: 3, seen: 5, seenAt: now + 3600 * 1000 },
    { productId: 4, seen: null, seenAt: now },
    { productId: 5 },
  ], now);
  assert.deepEqual([...seen.keys()], [1]);
});

test('las rutas de caja fijan la sucursal con la sesión y cada ajuste queda auditado', () => {
  const route = read('src', 'routes', 'stockCounts.js');
  const util = read('src', 'utils', 'stockCounts.js');
  assert.doesNotMatch(route, /req\.body\??\.branch/);
  assert.ok(route.indexOf("router.get('/sheet', cashierOnly") < route.indexOf("router.use(requireModules('inventarios'))"));
  assert.match(util, /'branch_adjustment'/);
  assert.match(util, /'stock_adjusted'/);
  assert.match(util, /adjustedSince\(tx, sheet\.branch\.id, seen\)/);
  assert.match(read('server.js'), /app\.use\('\/api\/stock-counts'/);
});

test('la pantalla de la caja existe, está en el menú sólo para cajas y escapa lo que muestra', () => {
  const html = read('public', 'app.html');
  const app = read('public', 'js', 'app.js');
  assert.match(html, /data-view="conteo-fisico" data-cashier-only/);
  assert.match(html, /id="view-conteo-fisico"/);
  assert.match(html, /static\/js\/stock-count\.js/);
  assert.match(html, /static\/css\/stock-count\.css/);
  assert.match(app, /'conteo-fisico': \(\) => window\.loadStockCount\?\.\(\)/);
  const ui = read('public', 'js', 'stock-count.js');
  assert.doesNotMatch(ui, /\$\{(item|report)\.(name|note|category|unit|branchName|countedByName)\}/);
});
