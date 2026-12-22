const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const pos = read('src/routes/pos.js');
const app = read('public/js/app.js');
const html = read('public/app.html');
const css = read('public/css/styles.css');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `no se encontró ${name}`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

function constSource(source, name) {
  const start = source.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `no se encontró ${name}`);
  return source.slice(start, source.indexOf('\n};\n', start) + 4);
}

// ---------- Backend ----------

test('la auditoría une la bitácora con los gastos y retiros borrados, sin duplicar ni mezclar ingresos', () => {
  const source = functionSource(pos, 'auditEventsSource');
  assert.match(source, /FROM \{s\}\.sales_audit_log/);
  assert.match(source, /FROM \{s\}\.deleted_expenses d/);
  assert.match(source, /FROM \{s\}\.deleted_pos_cash_movements x/);
  // Un borrado hecho desde Gastos queda en las dos tablas: se cuenta una vez.
  assert.match(source, /NOT EXISTS \(SELECT 1 FROM \{s\}\.deleted_expenses d2 WHERE d2\.source = 'pos' AND d2\.source_id = x\.movement_id\)/);
  // Sólo gastos y retiros: un ingreso a caja no es un gasto.
  assert.match(source, /x\.kind IN \('expense', 'withdrawal'\)/);
  assert.doesNotMatch(source, /'deposit'/);
  assert.equal((source.match(/'expense_deleted'/g) || []).length, 2);
});

test('el endpoint usa esa fuente en resumen y filas, con pestaña y contadores propios', () => {
  assert.match(pos, /expenses: \{ countKey: 'expense_deletions', events: \['expense_deleted'\] \}/);
  assert.match(pos, /FILTER \(WHERE sal\.event_type='expense_deleted'\)::int AS expense_deletions/);
  assert.match(pos, /AS deleted_expenses_amount/);
  assert.equal((pos.match(/FROM \$\{auditEventsSource\(tenantTimeZone\(req\.tdb\)\)\} sal/g) || []).length, 2, 'resumen y filas leen de la misma fuente');
  assert.match(pos, /ORDER BY sal\.created_at DESC NULLS LAST, sal\.row_key DESC/);
  assert.match(pos, /SELECT sal\.row_key, sal\.id, sal\.event_type/);
});

test('el borrado de gastos no se toca: sigue escribiendo sólo sus tablas de respaldo', () => {
  const costs = read('src/routes/costs.js');
  const del = costs.slice(costs.indexOf("router.delete('/expenses/:id'"));
  assert.match(del, /INSERT INTO \{s\}\.deleted_expenses/);
  assert.doesNotMatch(del, /sales_audit_log/);
});

// ---------- Pantalla ----------

test('la pantalla tiene pestaña, tarjeta y estilo de gastos borrados', () => {
  assert.match(html, /data-audit-tab="expenses"/);
  assert.match(html, /Gastos borrados <b>0<\/b>/);
  assert.match(app, /audit-summary-card expense/);
  assert.match(app, /expenses: summary\.expense_deletions/);
  assert.match(css, /\.audit-summary-card\.expense/);
  assert.match(css, /\.audit-event\.expense/);
  assert.match(css, /tr\.tone-expense td:first-child/);
});

function loadAuditUi() {
  const nodes = {};
  const context = {
    esc: (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])),
    fmtMoney: (value) => `$${Number(value).toFixed(2)}`,
    posMethodLabel: (value) => value,
    toast: (message) => { context.lastToast = message; },
    $: (selector) => (nodes[selector] ||= { innerHTML: '', classList: { add() {}, remove() {} } }),
    nodes,
  };
  vm.createContext(context);
  const names = ['parseAuditData', 'auditRowKey', 'auditEventMeta', 'auditEventTitle', 'auditChangeSummary', 'auditReference', 'renderAuditRow', 'auditSnapshotHtml', 'auditDetailMarkup', 'openAuditDetail'];
  vm.runInContext(
    `let AUDIT_CACHE = [];\nlet AUDIT_SELECTED = null;\n${constSource(app, 'AUDIT_EVENT_META')}\n${constSource(app, 'AUDIT_VALUE_LABELS')}\n${names.map((name) => functionSource(app, name)).join('\n')}`,
    context
  );
  return {
    context,
    run: (code) => vm.runInContext(code, context),
  };
}

const manualExpense = {
  row_key: 'e1', id: 1, event_type: 'expense_deleted', order_id: null, table_account_id: null, table_round_id: null, session_id: null, branch_id: 1,
  amount: 1000, reason: 'Coca Cola', actor_username: 'mike', actor_role: 'owner', authorized_by: 'Dueño', branch_name: 'Auroras',
  created_at: '21 Dec 2026, 18:04',
  before_data: JSON.stringify({ concept: 'Coca Cola', amount: 1000, kind: 'expense', origin: 'manual', category: 'COCA COLA', createdBy: 'auroras', capturedAt: '20 Dec 2026, 20:04' }),
  after_data: '{"status":"deleted"}',
};
const posExpense = { ...manualExpense, row_key: 'e2', id: 2, session_id: 11, branch_name: 'San Jose', reason: 'Sigma', amount: 1500, before_data: JSON.stringify({ concept: 'Sigma', amount: 1500, kind: 'expense', origin: 'pos', category: 'SIGMA', createdBy: 'sanjose' }) };
const withdrawal = { ...manualExpense, row_key: 'm2', id: 2, session_id: 12, reason: 'Retiro de caja', amount: 300, before_data: JSON.stringify({ concept: 'Retiro de caja', amount: 300, kind: 'withdrawal', origin: 'pos' }) };
const cancelledSale = { row_key: 'a1', id: 1, event_type: 'sale_cancelled', order_id: 5, table_account_id: null, table_round_id: null, session_id: null, amount: 100, reason: 'Cliente se fue', actor_username: 'caja1', authorized_by: 'NIP del negocio', branch_name: 'Auroras', created_at: '21 Dec 2026, 17:04', before_data: '{}', after_data: '{}' };

test('un gasto borrado se ve como evento propio, con categoría y quién lo capturó', () => {
  const ui = loadAuditUi();
  const row = ui.run(`renderAuditRow(${JSON.stringify(manualExpense)})`);
  assert.match(row, /tone-expense/);
  assert.match(row, /Gasto borrado/);
  assert.match(row, /Gasto · Módulo Gastos/);
  assert.match(row, /\$1000\.00/);
  assert.match(row, /Coca Cola/);
  assert.match(row, /COCA COLA · capturó auroras/);
  assert.match(row, /<b>mike<\/b><small>Dueño<\/small>/);
});

test('un gasto de caja apunta al corte y un retiro se llama retiro', () => {
  const ui = loadAuditUi();
  assert.equal(ui.run(`auditReference(${JSON.stringify(posExpense)})`), 'Gasto · Corte #11');
  assert.equal(ui.run(`auditReference(${JSON.stringify(withdrawal)})`), 'Retiro de caja · Corte #12');
  assert.equal(ui.run(`auditEventMeta(${JSON.stringify(withdrawal)}).label`), 'Retiro borrado');
  assert.equal(ui.run(`auditEventMeta(${JSON.stringify(manualExpense)}).label`), 'Gasto borrado');
});

test('las ventas siguen igual: referencia, título y sin cambios de estilo', () => {
  const ui = loadAuditUi();
  assert.equal(ui.run(`auditReference(${JSON.stringify(cancelledSale)})`), 'Venta #5');
  assert.equal(ui.run(`auditEventTitle(${JSON.stringify(cancelledSale)})`), 'Evento #1');
  assert.match(ui.run(`renderAuditRow(${JSON.stringify(cancelledSale)})`), /tone-cancelled/);
});

test('un evento de venta y un gasto con el mismo id no se confunden al abrir el detalle', () => {
  const ui = loadAuditUi();
  ui.run(`AUDIT_CACHE = ${JSON.stringify([cancelledSale, manualExpense])}`);
  assert.notEqual(ui.run(`auditRowKey(AUDIT_CACHE[0])`), ui.run(`auditRowKey(AUDIT_CACHE[1])`));
  ui.run(`openAuditDetail('e1')`);
  assert.equal(ui.run('AUDIT_SELECTED.event_type'), 'expense_deleted');
  assert.match(ui.context.nodes['#auditDetailTitle'].innerHTML, /Gasto borrado/);
  ui.run(`openAuditDetail('a1')`);
  assert.equal(ui.run('AUDIT_SELECTED.event_type'), 'sale_cancelled');
  assert.match(ui.context.nodes['#auditDetailTitle'].innerHTML, /Evento #1 · Venta cancelada/);
  ui.run(`openAuditDetail('zz9')`);
  assert.match(ui.context.lastToast, /No se encontró/);
});

test('el detalle muestra el gasto con monto en pesos, tipo y de dónde venía', () => {
  const ui = loadAuditUi();
  const detail = ui.run(`auditDetailMarkup(${JSON.stringify(manualExpense)})`);
  assert.match(detail, /Concepto: Coca Cola/);
  assert.doesNotMatch(detail, /Motivo/);
  assert.match(detail, /<small>Monto<\/small><b>\$1000\.00<\/b>/);
  assert.match(detail, /<small>Tipo<\/small><b>Gasto de caja<\/b>/);
  assert.match(detail, /<small>Registrado desde<\/small><b>Módulo Gastos<\/b>/);
  assert.match(detail, /<small>Categoría<\/small><b>COCA COLA<\/b>/);
  assert.match(detail, /<small>Estado<\/small><b>Borrado<\/b>/);
});
