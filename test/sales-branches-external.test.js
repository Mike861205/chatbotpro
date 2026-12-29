const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeBancosSnapshot, snapshotHash, parseManualExternalExpense, splitEqually, MAX_BANCOS_ROWS,
} = require('../src/utils/externalExpenses');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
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
  for (const id of ['externalExpenseDate', 'externalExpenseBranches', 'externalExpenseConcept', 'externalExpenseCategory', 'externalExpensePayment', 'externalExpenseAmount', 'externalExpenseNotes']) {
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

test('un gasto externo se reparte entre varias sucursales y cuadra al centavo', () => {
  const base = { date: '2026-12-21', concept: 'Contador', amount: 1000 };
  const equal = parseManualExternalExpense({ ...base, branches: ['1', '2', '3'], split: 'equal' });
  assert.equal(equal.error, undefined);
  assert.equal(equal.splitMode, 'equal');
  assert.deepEqual(equal.allocations, [{ branchId: 1, amount: 333.34 }, { branchId: 2, amount: 333.33 }, { branchId: 3, amount: 333.33 }]);
  assert.deepEqual(splitEqually(0.05, 3), [0.02, 0.02, 0.01]);
  const custom = parseManualExternalExpense({ ...base, branches: ['1', '2'], split: 'custom', allocations: [{ branch: '1', amount: 700 }, { branch: '2', amount: 300 }] });
  assert.deepEqual(custom.allocations, [{ branchId: 1, amount: 700 }, { branchId: 2, amount: 300 }]);
  assert.match(parseManualExternalExpense({ ...base, branches: ['1', '2'], split: 'custom', allocations: [{ branch: '1', amount: 700 }, { branch: '2', amount: 200 }] }).error, /deben coincidir/);
  assert.match(parseManualExternalExpense({ ...base, branches: ['1', '2'], split: 'custom', allocations: [{ branch: '1', amount: 1000 }] }).error, /mayor a cero/);
  assert.match(parseManualExternalExpense({ ...base, branches: ['general', '2'] }).error, /no se reparte/);
  assert.match(parseManualExternalExpense({ ...base, branches: ['1', '2'], amount: 0.01 }).error, /muy chico/);
  // Repetidas cuentan una vez; una sola sucursal no es reparto.
  const single = parseManualExternalExpense({ ...base, branches: ['2', '2'] });
  assert.equal(single.splitMode, '');
  assert.deepEqual(single.allocations, [{ branchId: 2, amount: 1000 }]);
});

test('servidor: el reparto es un renglón por sucursal con split_group; editar y borrar mueven el gasto completo', () => {
  const util = read('src/utils/externalExpenses.js');
  assert.match(util, /ADD COLUMN IF NOT EXISTS split_group TEXT/);
  assert.match(salesJs, /const group = input\.allocations\.length > 1 \? \(splitGroup \|\| crypto\.randomUUID\(\)\) : null;/);
  assert.match(salesJs, /DELETE FROM \{s\}\.external_expenses WHERE split_group = \$1 AND source = 'manual'/);
  assert.match(salesJs, /router\.get\('\/external-expenses\/:id', requireModules\('ventas'\)/);
  // Las rutas de categorías van antes de '/:id' para que "categories" no se tome como id.
  assert.ok(salesJs.indexOf("router.get('/external-expenses/categories'") < salesJs.indexOf("router.get('/external-expenses/:id'"));
  assert.match(salesJs, /INSERT INTO \{s\}\.expense_categories \(name\)/);
  assert.match(salesJs, /COALESCE\(split_total, amount\) = \$3/);
});

test('el formulario elige varias sucursales, reparte, y usa las categorías de Gastos con alta rápida', () => {
  for (const id of ['externalExpenseBranches', 'externalExpenseSplit', 'externalExpenseSplitMode', 'externalExpenseSplitRows', 'externalExpenseNewCategory', 'externalExpensePaymentPicker', 'externalExpenseSummary']) {
    assert.match(appHtml, new RegExp(`id="${id}"`), id);
  }
  assert.match(appJs, /'<option value="__new">＋ Crear categoría nueva…<\/option>'/);
  assert.match(appJs, /api\('\/api\/sales\/external-expenses\/categories'\)/);
  assert.match(appJs, /function xeEqualParts\(total, count\)/);
  assert.match(appJs, /branches: \[\.\.\.XE\.branches\],/);
  // La lista junta las partes de un gasto repartido.
  assert.match(appJs, /function sbrExternalDisplayRows\(rows\)/);
});

test('cuentas de Bancos: la regla se compara sin mayúsculas ni espacios de más; sin decisión cuenta', () => {
  const { parseAccountRules, normalizeAccountRules, accountCounts, excludedAccountNames, accountLabel, isBancosRef } = require('../src/utils/externalExpenses');
  const saved = normalizeAccountRules({ accounts: [
    { name: '  efectivo   principal ', counts: false },
    { name: 'MIKE', counts: true },
    { name: '', counts: false }, // "Sin cuenta": foráneos y estado de resultados
    { name: 'mike', counts: true }, // repetida: cuenta una vez
  ] });
  assert.equal(saved.error, undefined);
  const rules = parseAccountRules(saved.json);
  assert.equal(rules.size, 3);
  assert.equal(accountCounts(rules, 'EFECTIVO PRINCIPAL'), false);
  assert.equal(accountCounts(rules, 'Efectivo Principal'), false);
  assert.equal(accountCounts(rules, 'MIKE'), true);
  assert.equal(accountCounts(rules, 'DIANA'), true, 'una cuenta nueva cuenta hasta que el dueño decida');
  assert.equal(accountCounts(rules, ''), false);
  // Se pasan a SQL los nombres tal como están guardados.
  assert.deepEqual(excludedAccountNames(rules, ['MIKE', 'EFECTIVO PRINCIPAL', 'efectivo principal', '', 'DIANA', 'MIKE']),
    ['EFECTIVO PRINCIPAL', 'efectivo principal', '']);
  assert.match(accountLabel(''), /^Sin cuenta/);
  assert.equal(accountLabel(' MIKE '), 'MIKE');
  // Basura guardada = sin reglas (todo cuenta, como antes).
  assert.equal(parseAccountRules('no-json').size, 0);
  assert.equal(parseAccountRules('{"accounts":[{"name":"X","counts":"no"}]}').size, 0);
  // Validación de lo que manda el panel.
  assert.match(normalizeAccountRules({}).error, /lista/);
  assert.match(normalizeAccountRules({ accounts: [{ name: 'MIKE' }] }).error, /cuentan o no/);
  assert.equal(isBancosRef('tx:ckz123abc'), true);
  assert.equal(isBancosRef('ise:a_b-1'), true);
  assert.equal(isBancosRef("tx:1' OR 1=1"), false);
  assert.equal(isBancosRef(''), false);
});

test('servidor: lo de Bancos que no cuenta no resta, se sigue listando y la exclusión sobrevive a cada foto', () => {
  const util = read('src/utils/externalExpenses.js');
  // La exclusión va en otra tabla ligada a la referencia de Bancos (los ids cambian en cada foto).
  assert.match(util, /CREATE TABLE IF NOT EXISTS \{s\}\.external_expense_exclusions/);
  assert.match(util, /PRIMARY KEY \(source, source_ref\)/);
  assert.doesNotMatch(util, /DELETE FROM \{s\}\.external_expense_exclusions/, 'la foto de Bancos no borra exclusiones');
  // Totales: fuera las cuentas apagadas y los quitados; la lista dice por qué.
  assert.match(salesJs, /AND \$\{exclusionReasonSql\(excludedAccountsRef\)\} = ''/);
  assert.match(salesJs, /\$\{exclusionReasonSql\(excludedAccountsRef\)\} AS excluded_reason/);
  const rule = read('src/utils/commissions.js');
  assert.match(rule, /external_expense_exclusions x WHERE x\.source = \$\{e\}\.source AND x\.source_ref = \$\{e\}\.source_ref\) THEN 'row'/);
  assert.match(rule, /account_name = ANY\(\$\{accountsRef\}\) THEN 'account'/);
  assert.match(salesJs, /req\.tdb\.all\(externalTotalsSql, externalParams\)/);
  // Sólo el dueño decide; nada de esto toca Bancos (no hay llamadas salientes).
  for (const route of ["router.get('/external-expenses/bancos/accounts'", "router.put('/external-expenses/bancos/accounts'",
    "router.post('/external-expenses/bancos/exclude'", "router.post('/external-expenses/bancos/restore'"]) {
    assert.ok(salesJs.includes(route), route);
  }
  assert.match(salesJs, /function requireExternalOwner\(req, res\) \{\s*if \(req\.user\.role === 'owner'\) return true;/);
  // Cuentas, quitar y volver a contar, más ver y registrar una conciliación.
  assert.equal((salesJs.match(/if \(!requireExternalOwner\(req, res\)\) return;/g) || []).length, 5);
  assert.match(salesJs, /ON CONFLICT \(source, source_ref\) DO NOTHING/);
  // Las cajas no entran a nada de gastos externos.
  assert.doesNotMatch(salesJs, /'\/external-expenses[^']*': '/);
});

test('pantalla: quitar/volver a contar gastos de Bancos, ver los que no cuentan y elegir cuentas', () => {
  for (const id of ['sbrBancosAccountsBtn', 'sbrBancosNotice', 'sbrExcludedToggle', 'sbrShowExcluded', 'bancosAccountsModal', 'bancosAccountsList', 'bancosAccountsSave']) {
    assert.match(appHtml, new RegExp(`id="${id}"`), id);
  }
  assert.match(appJs, /data-sbr-exclude="\$\{esc\(row\.ref\)\}"/);
  assert.match(appJs, /data-sbr-restore="\$\{esc\(row\.ref\)\}"/);
  assert.match(appJs, /api\(`\/api\/sales\/external-expenses\/bancos\/\$\{exclude \? 'exclude' : 'restore'\}`/);
  assert.match(appJs, /api\('\/api\/sales\/external-expenses\/bancos\/accounts', \{\s*method: 'PUT'/);
  assert.match(appJs, /const rows = SBR\.showExcluded \? all : counted;/);
  assert.match(appJs, /En Bancos no se borra ni cambia nada/);
});

test('catálogo de cuentas de Bancos: se limpia, no se repite y un Bancos viejo (sin catálogo) no borra el que ya hay', () => {
  const { normalizeAccountCatalog, parseAccountCatalog, accountCatalogJson, accountTypeLabel } = require('../src/utils/externalExpenses');
  const withCatalog = normalizeBancosSnapshot({
    from: '2026-12-21',
    expenses: [row()],
    accounts: [
      { name: 'MIKE', type: 'CASH', active: true },
      { name: '  Diana   Rodriguez ', type: 'BANK', active: true },
      { name: 'diana rodriguez', type: 'BANK', active: true }, // repetida
      { name: 'Flor de Sinai', type: 'BANK', active: false },
      { name: 'Rara', type: 'OTRO' },
      { name: '   ', type: 'BANK' },
      null,
    ],
  }, new Set([2]));
  assert.deepEqual(withCatalog.accounts.map((a) => a.name), ['diana rodriguez', 'Flor de Sinai', 'MIKE', 'Rara']);
  assert.equal(withCatalog.accounts.find((a) => a.name === 'Flor de Sinai').active, false);
  assert.equal(withCatalog.accounts.find((a) => a.name === 'Rara').type, '', 'un tipo desconocido se guarda vacío');
  assert.equal(withCatalog.rows.length, 1);
  // Sin `accounts` → null: no se toca el catálogo guardado.
  assert.equal(normalizeBancosSnapshot({ from: '2026-12-21', expenses: [] }, new Set()).accounts, null);
  // Ida y vuelta por la configuración guardada; un valor dañado = sin catálogo.
  assert.deepEqual(parseAccountCatalog(accountCatalogJson(withCatalog.accounts)), withCatalog.accounts);
  assert.deepEqual(parseAccountCatalog('no-json'), []);
  assert.deepEqual(normalizeAccountCatalog([]), []);
  assert.equal(accountTypeLabel('CASH'), 'Efectivo');
  assert.equal(accountTypeLabel('BANK'), 'Banco');
  assert.equal(accountTypeLabel('???'), '');
});

test('servidor: el catálogo se guarda aunque los gastos no cambien y el modal lista todas las cuentas', () => {
  // Se guarda fuera del bloque "!unchanged" y sólo si cambió.
  assert.match(integrationsJs, /catalogJson !== await getSetting\(t, EXTERNAL_SETTINGS\.catalog, ''\)/);
  assert.match(integrationsJs, /if \(catalogChanged\) await setSetting\(tx, EXTERNAL_SETTINGS\.catalog, catalogJson\)/);
  // El listado une catálogo + cuentas con gastos + cuentas con regla; una desactivada sólo si tiene gastos o regla.
  assert.match(salesJs, /getSetting\(req\.tdb, EXTERNAL_SETTINGS\.catalog, ''\)/);
  assert.match(salesJs, /if \(byKey\.has\(key\) \|\| !account\.active\) continue;/);
  // El modal muestra el tipo de cuenta y avisa si está desactivada en Bancos.
  assert.match(appJs, /Desactivada en Bancos/);
  assert.match(appJs, /account\.typeLabel/);
});

test('costo de ventas: sólo «Ventas por sucursal» puede apagarlo, nace encendido y lo decide el dueño', () => {
  const route = read('src/routes/sales.js').replace(/\r\n/g, '\n');
  assert.match(route, /isBranchReport = includeExternal && req\.query\.report === 'branches'/);
  assert.match(route, /!isBranchReport \|\| \(await getSetting\(req\.tdb, BRANCH_REPORT_COGS_SETTING, '1'\)\) !== '0'/);
  assert.match(route, /salesResult\(subtractCogs \? row : \{ \.\.\.row, cogs: 0 \}\)/);
  const save = route.slice(route.indexOf("router.put('/branch-report/settings'"), route.indexOf('Gastos externos capturados a mano'));
  assert.match(save, /req\.user\.role !== 'owner'\) return res\.status\(403\)/);
  assert.match(save, /typeof subtractCogs !== 'boolean'/);
  const app = read('public/js/app.js');
  // El reporte general llama a la misma ruta sin pedir el modo por sucursal.
  assert.equal((app.match(/report: 'branches'/g) || []).length, 1);
  assert.match(read('public/app.html'), /id="sbrCogsSwitch" checked/);
});

test('horas en transacciones de Bancos y manuales: conserva hora original, hora de sincronización API y valida hora manual', async () => {
  const { replaceBancosExpenses } = require('../src/utils/externalExpenses');
  const snap = normalizeBancosSnapshot({
    from: '2026-12-21',
    expenses: [
      row({ ref: 'tx:withIso', createdAt: '2026-12-28T19:45:00Z', time: '13:45:22' }),
      row({ ref: 'tx:changed', amount: 900 }),
      row({ ref: 'tx:newOne', amount: 300, time: '16:20' }),
    ],
  }, new Set([2]));
  assert.equal(snap.error, undefined);
  const byRef = Object.fromEntries(snap.rows.map((r) => [r.ref, r]));
  assert.equal(byRef['tx:withIso'].recordedAt, '2026-12-28T19:45:00.000Z');
  assert.equal(byRef['tx:withIso'].recordedTime, '13:45');
  assert.equal(byRef['tx:newOne'].recordedTime, '16:20');

  // Simular reemplazo conservando synced_at en filas sin cambios y actualizando en filas nuevas o modificadas.
  let insertedArgs = null;
  const fakeTx = {
    all: async () => [
      {
        source_ref: 'tx:withIso',
        created_at: '2026-12-28T20:00:00.000Z',
        recorded_at: '2026-12-28T19:45:00.000Z',
        recorded_time: '13:45',
        synced_at: '2026-12-28T20:00:00.000Z',
        expense_date: '2026-12-21',
        amount: 1500,
        concept: 'Honorarios contador',
        category_name: 'CONTADOR',
        account_name: 'MIKE',
      },
      {
        source_ref: 'tx:changed',
        created_at: '2026-12-28T20:00:00.000Z',
        recorded_at: null,
        recorded_time: '10:15',
        synced_at: '2026-12-28T20:00:00.000Z',
        expense_date: '2026-12-21',
        amount: 500, // antes era 500, ahora llega en 900 -> debe actualizar synced_at
        concept: 'Honorarios contador',
        category_name: 'CONTADOR',
        account_name: 'MIKE',
      },
    ],
    run: async (sql, params) => {
      if (sql.includes('INSERT INTO')) insertedArgs = params;
    },
  };
  await replaceBancosExpenses(fakeTx, snap.rows, '2026-12-29T17:30:00.000Z');
  assert.ok(insertedArgs, 'inserta el lote con columnas de tiempo');
  const refs = insertedArgs[0];
  const createdCol = insertedArgs[16];
  const recordedTimeCol = insertedArgs[18];
  const syncedCol = insertedArgs[19];
  const idxUnchanged = refs.indexOf('tx:withIso');
  const idxChanged = refs.indexOf('tx:changed');
  const idxNew = refs.indexOf('tx:newOne');
  assert.equal(syncedCol[idxUnchanged], '2026-12-28T20:00:00.000Z', 'sin cambios conserva su hora original de sincronización');
  assert.equal(syncedCol[idxChanged], '2026-12-29T17:30:00.000Z', 'modificado actualiza hora de sincronización');
  assert.equal(createdCol[idxChanged], '2026-12-28T20:00:00.000Z', 'conserva created_at de primera importación');
  assert.equal(recordedTimeCol[idxChanged], '10:15', 'conserva hora registrada previa');
  assert.equal(syncedCol[idxNew], '2026-12-29T17:30:00.000Z', 'nuevo gasto toma la hora actual de sincronización');

  // Hora opcional en gasto externo manual
  const manualWithTime = parseManualExternalExpense({ date: '2026-12-29', time: '14:05', concept: 'Pago IMSS', amount: 1200 });
  assert.equal(manualWithTime.error, undefined);
  assert.equal(manualWithTime.time, '14:05');
  assert.match(parseManualExternalExpense({ date: '2026-12-29', time: '25:99', concept: 'Pago IMSS', amount: 1200 }).error, /hora/);

  // Interfaz muestra etiquetas de hora y sincronización API
  assert.match(read('public/app.html'), /id="externalExpenseTime"/);
  assert.match(read('public/js/app.js'), /Sincronizado API/);
  assert.match(read('public/js/app.js'), /sbr-tx-time/);
  assert.match(read('public/js/app.js'), /exp-time-pill/);
  assert.match(read('public/js/app.js'), /cut-movements-box/);
});
