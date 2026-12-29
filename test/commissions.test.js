const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeReconInfo, paymentAmounts, buildCommissionAllocator, itemShares, parsePeriodSelection, grossByBranch,
  splitProportional, commissionFrom, flowLabel, exclusionReasonSql,
} = require('../src/utils/commissions');
const { normalizeBancosSnapshot } = require('../src/utils/externalExpenses');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const cents = (value) => Math.round(value * 100) / 100;

const recon = { group: 'rec:abc', kind: 'platform', flow: '', from: '2026-12-21', to: '2026-12-27' };
const sale = (extra) => ({ date: '2026-12-22', branchId: 1, platform: 0, terminal: 0, provider: '', ...extra });
const uber = (amount, extra) => sale({ platform: amount, provider: 'uber', ...extra });
const pool = (extra) => ({ kind: 'platform', flow: '', branchId: 1, from: '2026-12-21', to: '2026-12-27', amount: 300, ...extra });

test('la conciliación que manda Bancos se valida; sólo las comisiones la guardan', () => {
  assert.deepEqual(normalizeReconInfo(recon), recon);
  assert.equal(normalizeReconInfo(null), null);
  for (const bad of [{ kind: 'x' }, { group: 'tx:1' }, { from: '2026-12-28' }, { flow: 'platform:otra' }, { kind: 'terminal', flow: 'platform:uber' }]) {
    assert.equal(normalizeReconInfo({ ...recon, ...bad }), null, JSON.stringify(bad));
  }
  const row = { ref: 'tx:1', date: '2026-12-27', amount: 10, kind: 'commission', recon };
  const snapshot = normalizeBancosSnapshot({ from: '2026-12-21', expenses: [row, { ...row, ref: 'tx:2', kind: 'expense' }] }, new Set());
  assert.equal(snapshot.rows[0].reconKind, 'platform');
  assert.equal(snapshot.rows[0].periodFrom, '2026-12-21');
  assert.equal(snapshot.rows[1].reconKind, null);
});

test('lo cobrado por plataforma y terminal se toma igual que en Ventas', () => {
  assert.deepEqual(paymentAmounts({ payment_method: 'card', total: 100, payment_breakdown: null }), { platform: 0, terminal: 100, provider: '' });
  assert.deepEqual(paymentAmounts({ payment_method: 'platform', total: 80, payment_breakdown: '{"platform":80,"platformProvider":"didi"}' }), { platform: 80, terminal: 0, provider: 'didi' });
  assert.deepEqual(paymentAmounts({ payment_method: 'platform', total: 80 }), { platform: 80, terminal: 0, provider: 'other' });
  assert.deepEqual(paymentAmounts({ payment_method: 'mixed', total: 100, payment_breakdown: '{"cash":60,"card":40}' }), { platform: 0, terminal: 40, provider: '' });
  assert.deepEqual(paymentAmounts({ payment_method: 'cash', total: 50, payment_breakdown: '{"cash":50,"card":0}' }), { platform: 0, terminal: 0, provider: '' });
  assert.deepEqual(paymentAmounts({ payment_method: 'custom_vales', total: 50, payment_breakdown: '{"cash":0,"card":0,"custom_vales":50}' }), { platform: 0, terminal: 0, provider: '' });
});

test('la comisión sólo cae en lo cobrado por ese medio, en su sucursal y periodo, según el importe', () => {
  const base = [uber(400), uber(600), sale({ terminal: 500 }), uber(900, { branchId: 2 }), uber(900, { date: '2026-12-28' })];
  const { allocate, pools } = buildCommissionAllocator([pool()], base);
  assert.equal(pools[0].base, 1000);
  assert.equal(cents(allocate(uber(400)).total), 120);
  assert.equal(cents(allocate(uber(600)).total), 180);
  assert.equal(allocate(sale({ terminal: 500 })).total, 0, 'la terminal no paga comisión de plataforma');
  assert.equal(allocate(sale({})).total, 0, 'el efectivo no paga comisión');
  assert.equal(allocate(uber(900, { branchId: 2 })).total, 0, 'otra sucursal sin conciliar no se adivina');
});

test('plataforma específica, terminal y comisión de todas las sucursales se combinan', () => {
  const base = [uber(100), sale({ platform: 100, provider: 'didi' }), sale({ terminal: 200 }), uber(200, { branchId: 2 })];
  const { allocate } = buildCommissionAllocator([
    pool({ flow: 'platform:uber', amount: 30 }),
    pool({ kind: 'terminal', amount: 6 }),
    pool({ branchId: null, flow: 'platform:uber', amount: 30 }),
  ], base);
  assert.equal(cents(allocate(uber(100)).total), 40, '30 % de su sucursal + 10 % general');
  assert.equal(cents(allocate(sale({ platform: 100, provider: 'didi' })).total), 0);
  assert.equal(cents(allocate(sale({ terminal: 200 })).total), 6);
  assert.equal(cents(allocate(uber(200, { branchId: 2 })).total), 20);
});

test('los días sin conciliar se estiman con la conciliación más cercana y se marcan', () => {
  const base = [uber(1000), uber(1000, { date: '2026-12-29' })];
  const { allocate } = buildCommissionAllocator([pool(), pool({ from: '2026-12-28', to: '2026-12-31', amount: 100 })], base);
  const inside = allocate(uber(100));
  assert.equal(cents(inside.total), 30);
  assert.equal(inside.estimated, 0);
  const later = allocate(uber(100, { date: '2027-01-05' }));
  assert.equal(cents(later.total), 10, 'la más cercana');
  assert.equal(cents(later.estimated), 10);
  assert.equal(cents(allocate(uber(100, { date: '2026-12-01' })).total), 30, 'hacia atrás también');
  assert.equal(allocate(uber(100, { date: '2027-09-01' })).total, 0, 'demasiado lejos: no se estima');
});

test('nunca se reparte más que lo cobrado; sin ventas queda sin asignar', () => {
  const { pools } = buildCommissionAllocator([pool({ amount: 150 }), pool({ branchId: 3, amount: 70 })], [uber(100)]);
  assert.equal(pools[0].rate, 1);
  assert.equal(pools[0].unallocated, 50);
  assert.equal(pools[1].rate, 0);
  assert.equal(pools[1].unallocated, 70);
});

test('el reparto entre renglones es por importe, o por piezas si todo va en cero', () => {
  assert.deepEqual(itemShares([{ price: 269, qty: 1 }, { price: 31, qty: 1 }]).map((v) => cents(v)), [0.9, 0.1]);
  assert.deepEqual(itemShares([{ price: 0, qty: 3 }, { price: 0, quantity: 1 }]), [0.75, 0.25]);
  assert.deepEqual(itemShares([{ price: 10, qty: 0 }]), [0]);
});

test('conciliar aquí: periodo válido, depósito o porcentaje y reparto al centavo', () => {
  const today = '2026-12-28';
  assert.equal(parsePeriodSelection({ kind: 'platform', from: '2026-12-21', to: '2026-12-27' }, today).error, undefined);
  assert.match(parsePeriodSelection({ kind: 'platform', from: '2026-12-21', to: '2026-12-29' }, today).error, /después de hoy/);
  assert.match(parsePeriodSelection({ kind: 'terminal', flow: 'platform:uber', from: today, to: today }, today).error, /plataforma/);
  assert.match(parsePeriodSelection({ kind: 'cash', from: today, to: today }, today).error, /plataformas o terminales/);
  assert.equal(commissionFrom({ mode: 'deposit', deposit: 28021.11 }, 6056000).cents, 3253889);
  assert.equal(commissionFrom({ mode: 'percent', percent: 53.73 }, 6056000).cents, 3253889);
  assert.match(commissionFrom({ mode: 'deposit', deposit: 200 }, 10000).error, /mayor que lo vendido/);
  assert.match(commissionFrom({ mode: 'deposit', deposit: '' }, 10000).error, /cuánto te depositaron/);
  assert.match(commissionFrom({ mode: 'percent', percent: 101 }, 10000).error, /porcentaje/);
  assert.match(commissionFrom({ mode: 'percent', percent: 10 }, 0).error, /No hay ventas/);
  const parts = splitProportional(100, [{ key: 1, weight: 1 }, { key: 2, weight: 1 }, { key: 3, weight: 1 }]);
  assert.deepEqual([...parts.values()], [34, 33, 33]);
  const gross = grossByBranch([uber(10.1), uber(20.2, { branchId: 2 }), sale({ platform: 5, provider: 'didi' })], { kind: 'platform', flow: 'platform:uber' });
  assert.deepEqual([...gross], [[1, 1010], [2, 2020]]);
  assert.equal(flowLabel('platform', 'platform:other'), 'Plataforma general');
  assert.equal(flowLabel('platform', 'platform:uber'), 'Uber Eats');
  assert.equal(flowLabel('terminal', ''), 'terminales');
});

test('las comisiones no dependen de la cuenta de Bancos y una conciliación repetida de aquí no cuenta', () => {
  const sql = exclusionReasonSql('$4::text[]');
  assert.match(sql, /e\.kind <> 'commission' AND e\.account_name = ANY\(\$4::text\[\]\) THEN 'account'/);
  assert.match(sql, /external_expense_exclusions/);
  assert.match(sql, /b\.source = 'bancos' AND b\.kind = 'commission'/);
  assert.doesNotMatch(exclusionReasonSql(), /account_name/);
});

test('servidor y pantalla: conciliar y sumar comisiones es del dueño; las cajas no las ven', () => {
  const sales = read('src/routes/sales.js');
  // El interruptor vive en «Ventas por sucursal», no en «Ventas por producto».
  const save = sales.slice(sales.indexOf("router.put('/branch-report/settings'"), sales.indexOf('Gastos externos capturados a mano'));
  assert.match(save, /req\.user\.role !== 'owner'\) return res\.status\(403\)/);
  assert.match(save, /setSetting\(req\.tdb, PRODUCT_COMMISSIONS_SETTING/);
  assert.doesNotMatch(sales, /by-product\/settings/);
  assert.match(sales, /const seesCommissions = req\.user\.role !== 'cashier';/);
  assert.match(sales, /getSetting\(req\.tdb, PRODUCT_COMMISSIONS_SETTING, '0'\)\) === '1'/, 'nace apagado');
  assert.doesNotMatch(sales, /'\/commissions[^']*': '/);
  assert.match(sales, /lockSubmission\(tx, \['commission'/);
  const html = read('public/app.html');
  for (const id of ['commissionModal', 'commKind', 'commFlow', 'commFrom', 'commTo', 'commBranches', 'commMode', 'commValue', 'commSave', 'sbrCommissionBtn', 'sbrCommissionSwitch', 'sbpCommissionNote', 'sbpCommissionTh']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /sbpCommissionSwitch/);
  assert.match(html, /\/static\/js\/commissions\.js/);
});
