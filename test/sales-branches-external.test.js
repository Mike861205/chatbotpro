const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeBancosSnapshot, snapshotHash, parseManualExternalExpense, MAX_BANCOS_ROWS,
} = require('../src/utils/externalExpenses');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const appHtml = read('public/app.html');
const appJs = read('public/js/app.js');
const salesJs = read('src/routes/sales.js');
const integrationsJs = read('src/routes/integrations.js');

const row = (extra = {}) => ({
  ref: 'tx:abc123', date: '2026-12-21', branchKey: '2', branchName: 'Lomas', concept: 'Honorarios contador',
  category: 'CONTADOR', account: 'MIKE', kind: 'expense', origin: 'movement', amount: 1500, notes: '', ...extra,
});

test('la foto de Bancos se limpia: sucursal desconocida queda general, refs repetidas cuentan una vez', () => {
  const result = normalizeBancosSnapshot({
    from: '2026-12-21',
    expenses: [
      row(),
      row({ ref: 'tx:abc123', amount: 1800 }), // la misma ref: gana la última
      row({ ref: 'ft:f1', branchKey: '99', concept: '' }), // sucursal que no existe en ChatbotPro
      row({ ref: 'tx:rec1', kind: 'commission', origin: 'reconciliation', branchKey: null }),
      row({ ref: 'tx:old', date: '2026-12-20' }), // antes de "Importar desde"
      row({ ref: 'mal ref', amount: 10 }),
      row({ ref: 'tx:zero', amount: 0 }),
      row({ ref: 'tx:baddate', date: '2026-02-30' }),
    ],
  }, new Set([1, 2, 3]));
  assert.equal(result.error, undefined);
  assert.equal(result.skipped, 4);
  assert.deepEqual(result.rows.map((r) => r.ref), ['ft:f1', 'tx:abc123', 'tx:rec1']);
  const byRef = Object.fromEntries(result.rows.map((r) => [r.ref, r]));
  assert.equal(byRef['tx:abc123'].amount, 1800);
  assert.equal(byRef['tx:abc123'].branchId, 2);
  assert.equal(byRef['ft:f1'].branchId, null);
  assert.equal(byRef['ft:f1'].branchName, '');
  assert.equal(byRef['ft:f1'].concept, 'CONTADOR', 'sin concepto usa la categoría');
  assert.equal(byRef['tx:rec1'].kind, 'commission');
});

test('la foto de Bancos se rechaza completa si no trae fecha de inicio, lista o excede el máximo', () => {
  assert.match(normalizeBancosSnapshot({ expenses: [] }, new Set()).error, /fecha de inicio/);
  assert.match(normalizeBancosSnapshot({ from: '2026-12-21' }, new Set()).error, /lista/);
  const many = Array.from({ length: MAX_BANCOS_ROWS + 1 }, (_, i) => row({ ref: `tx:${i}` }));
  assert.match(normalizeBancosSnapshot({ from: '2026-12-21', expenses: many }, new Set()).error, /Máximo/);
});

test('la huella no cambia si Bancos manda lo mismo en otro orden', () => {
  const a = normalizeBancosSnapshot({ from: '2026-12-21', expenses: [row(), row({ ref: 'ft:f1' })] }, new Set([2]));
  const b = normalizeBancosSnapshot({ from: '2026-12-21', expenses: [row({ ref: 'ft:f1' }), row()] }, new Set([2]));
  assert.equal(snapshotHash(a.from, a.rows), snapshotHash(b.from, b.rows));
  const c = normalizeBancosSnapshot({ from: '2026-12-21', expenses: [row({ amount: 1501 }), row({ ref: 'ft:f1' })] }, new Set([2]));
  assert.notEqual(snapshotHash(a.from, a.rows), snapshotHash(c.from, c.rows));
});

test('el gasto externo manual valida fecha, concepto, monto y sucursal', () => {
  assert.match(parseManualExternalExpense({ date: 'x', concept: 'IMSS', amount: 10 }).error, /fecha/);
  assert.match(parseManualExternalExpense({ date: '2026-12-21', concept: 'I', amount: 10 }).error, /concepto/);
  assert.match(parseManualExternalExpense({ date: '2026-12-21', concept: 'IMSS', amount: 0 }).error, /mayor a cero/);
  assert.match(parseManualExternalExpense({ date: '2026-12-21', concept: 'IMSS', amount: 5, branch: 'abc' }).error, /sucursal/);
  const ok = parseManualExternalExpense({ date: '2026-12-21', concept: '  IMSS   diciembre ', amount: '2500.556', branch: 'general', paymentMethod: 'hack' });
  assert.equal(ok.error, undefined);
  assert.equal(ok.concept, 'IMSS diciembre');
  assert.equal(ok.amount, 2500.56);
  assert.equal(ok.branchId, null);
  assert.equal(ok.paymentMethod, 'transfer', 'forma de pago desconocida cae en transferencia');
  assert.equal(parseManualExternalExpense({ date: '2026-12-21', concept: 'IMSS', amount: 1, branch: '3' }).branchId, 3);
});

test('Ventas tiene dos subpestañas; "Ventas por sucursal" está oculta para cajas y su tabla salió del reporte general', () => {
  assert.match(appHtml, /id="salesViewTabs"[^>]*>/);
  assert.match(appHtml, /class="segmented sales-view-tabs cashier-hidden" id="salesViewTabs"/);
  assert.match(appHtml, /data-sales-view="summary"[^>]*>.*Reporte general/);
  assert.match(appHtml, /data-sales-view="branches"[^>]*>.*Ventas por sucursal/);
  assert.match(appHtml, /<div data-sales-panel="summary">/);
  assert.match(appHtml, /<div data-sales-panel="branches" hidden>/);
  assert.doesNotMatch(appHtml, /id="salesBranchBreakdown"/);
  assert.doesNotMatch(appJs, /renderSalesBranchBreakdown/);
  for (const id of ['sbrQuickRange', 'sbrStartDate', 'sbrEndDate', 'sbrBranch', 'sbrSummary', 'sbrTable', 'sbrExternalTable', 'sbrAddExternalBtn', 'sbrExtPageSize']) {
    assert.match(appHtml, new RegExp(`id="${id}"`), id);
  }
  const sizes = appHtml.match(/<select id="sbrExtPageSize">([\s\S]*?)<\/select>/)[1];
  assert.deepEqual([...sizes.matchAll(/value="(\d+)"/g)].map((m) => m[1]), ['10', '25', '50']);
});

test('el periodo del reporte general arranca en Mes y mueve el estado de resultados (no sólo la exportación)', () => {
  assert.match(appHtml, /<button type="button" class="on" data-sales-range="month">Mes<\/button>/);
  assert.match(appHtml, /<button type="button" data-sales-range="day">Hoy<\/button>/);
  assert.match(appJs, /let SALES_DETAIL_RANGE_MODE = 'month';/);
  assert.match(appJs, /if \(refresh\) syncSalesPeriod\(\);/);
  assert.match(appJs, /api\(`\/api\/sales\/range\?\$\{query\.toString\(\)\}`\)/);
  // Cambiar de mes en el calendario vuelve el periodo a "Mes" de ese mes.
  assert.equal((appJs.match(/SALES_DETAIL_RANGE_MODE = 'month';\n\s*refreshSalesReportSafely\(\);/g) || []).length, 2);
  // Respuestas viejas se descartan.
  assert.match(appJs, /if \(request !== SALES_PERIOD_REQUEST\) return;/);
  assert.match(appJs, /ventas: loadSalesView,/);
});

test('la captura manual usa el candado anti doble clic y el modal tiene sus campos', () => {
  for (const id of ['externalExpenseDate', 'externalExpenseBranch', 'externalExpenseConcept', 'externalExpenseCategory', 'externalExpensePayment', 'externalExpenseAmount', 'externalExpenseNotes']) {
    assert.match(appHtml, new RegExp(`id="${id}"`), id);
  }
  assert.match(appJs, /slot: 'external-expense',/);
  assert.match(appJs, /api\('\/api\/sales\/external-expenses', \{\s*method: 'POST'/);
  assert.match(salesJs, /lockSubmission\(tx, \['external-expense'/);
  assert.match(salesJs, /request_id = \$1/);
});

test('servidor: /range existe para cajas sin gastos externos; los gastos externos no están abiertos a cajas', () => {
  assert.match(salesJs, /'\/range': 'ventas'/);
  assert.doesNotMatch(salesJs, /'\/external-expenses': /);
  assert.match(salesJs, /const includeExternal = req\.user\.role !== 'cashier';/);
  assert.match(salesJs, /router\.get\('\/range'/);
  assert.match(salesJs, /router\.post\('\/external-expenses', requireModules\('ventas'\)/);
  assert.match(salesJs, /router\.put\('\/external-expenses\/:id', requireModules\('ventas'\)/);
  assert.match(salesJs, /router\.delete\('\/external-expenses\/:id', requireModules\('ventas'\)/);
  // Lo que viene de Bancos no se edita ni borra aquí.
  assert.match(salesJs, /row\.source !== 'manual'/);
  assert.match(salesJs, /WHERE id = \$1 AND source = 'manual'/);
});

test('Bancos sólo puede reemplazar sus propios gastos externos', () => {
  assert.match(integrationsJs, /machine\.put\('\/external-expenses'/);
  const util = read('src/utils/externalExpenses.js');
  assert.match(util, /DELETE FROM \{s\}\.external_expenses WHERE source = 'bancos'/);
  assert.doesNotMatch(util, /DELETE FROM \{s\}\.external_expenses(?! WHERE source = 'bancos')/);
});
