const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const pos = read('src/routes/pos.js');
const app = read('public/js/app.js');

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `no se encontró ${name}`);
  const end = source.indexOf('\n}\n', start) + 2;
  return source.slice(start, end);
}

test('el corte sólo cuenta cuentas abiertas de mesas habilitadas', () => {
  const summary = functionSource(pos, 'getSessionTableSummary');
  assert.match(
    summary,
    /FROM \{s\}\.table_accounts ta\s+JOIN \{s\}\.restaurant_tables rt ON rt\.id = ta\.table_id AND rt\.enabled = 1\s+WHERE ta\.status = 'open'/,
    'las cuentas abiertas deben unirse a restaurant_tables con enabled = 1'
  );
  // Las ya cobradas siguen contando aunque la mesa se deshabilite después (son ventas reales del turno).
  const closedQuery = summary.slice(0, summary.indexOf('const openRows'));
  assert.match(closedQuery, /closed_session_id = \$1 AND status = 'closed'/);
  assert.doesNotMatch(closedQuery, /restaurant_tables|rt\.enabled/);
});

function renderActions(overview, supportsRestaurantOperations = true) {
  const host = { innerHTML: '' };
  const noop = () => {};
  const context = {
    $: (selector) => (selector === '#posActionIcons' ? host : { addEventListener: noop }),
    POS_OVERVIEW: overview,
    businessUi: () => ({ supportsRestaurantOperations }),
    canQuickPurchaseFromPos: () => false,
    window: {},
    openPosQuickPurchase: noop, openPosTablesModal: noop, openPosChatbotQueueModal: noop,
    openPosSalesHistoryModal: noop, openPosMovementModal: noop, openPosCloseModal: noop,
    POS_CHATBOT_PENDING_COUNT: 0, setPosChatbotPendingCount: noop,
  };
  vm.createContext(context);
  vm.runInContext(`${functionSource(app, 'renderPosActions')}; renderPosActions();`, context);
  return host.innerHTML;
}

test('el botón Mesas del punto de venta sólo aparece con mesas habilitadas', () => {
  const base = { activeSession: { id: 1 }, chatbotIntegrationEnabled: false };
  assert.ok(!renderActions({ ...base, tables: [] }).includes('posOpenTables'), 'sin mesas habilitadas no hay botón');
  assert.ok(!renderActions({ ...base }).includes('posOpenTables'), 'sin lista de mesas tampoco');
  assert.ok(renderActions({ ...base, tables: [{ id: 1 }] }).includes('posOpenTables'), 'con una mesa habilitada sí hay botón');
  assert.match(renderActions({ ...base, tables: [{ id: 1 }, { id: 2, account: { id: 9 } }] }), /Mesas \(1\)/);
  assert.ok(!renderActions({ ...base, tables: [{ id: 1 }] }, false).includes('posOpenTables'), 'un negocio que no es de restaurante nunca lo ve');
  assert.ok(renderActions({ ...base, tables: [] }).includes('posOpenClose'), 'el resto de los botones no cambia');
});

test('el PDF y la impresión del corte omiten el bloque de Mesas cuando no hay nada que mostrar', () => {
  assert.match(app, /if \(tables\.closedCount \|\| tables\.openCount\) doc\.autoTable\(/);
  assert.match(app, /\$\{\(tables\.closedCount \|\| tables\.openCount\) \? `<table>/);
});
