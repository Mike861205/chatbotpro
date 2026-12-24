const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8').replace(/\r\n/g, '\n');
const app = read('public', 'js', 'app.js');
const html = read('public', 'app.html');
const costs = read('src', 'routes', 'costs.js');

test('la subpestaña "Gastos del día" es la primera y la que se ve al entrar; Reportes queda aparte', () => {
  const tabs = [...html.matchAll(/data-expense-tab="(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(tabs, ['today', 'reports', 'categories', 'register', 'measure']);
  assert.match(html, /class="on" data-expense-tab="today" role="tab" aria-selected="true"/);
  assert.match(html, /data-expense-panel="reports" hidden/);
  assert.doesNotMatch(html, /data-expense-panel="today" hidden/);
  // paginación elegible: 10, 25 o 50
  const select = html.match(/<select id="expDayPageSize">(.*?)<\/select>/)[1];
  assert.deepEqual([...select.matchAll(/value="(\d+)"/g)].map((match) => Number(match[1])), [10, 25, 50]);
  // periodos: hoy (activo de origen), semana, mes y personalizado
  assert.deepEqual([...html.matchAll(/data-exp-day-period="(\w+)"/g)].map((match) => match[1]), ['day', 'week', 'month', 'custom']);
  assert.match(html, /class="btn btn-ghost on" type="button" data-exp-day-period="day"/);
  assert.match(html, /id="expDayBranch"/);
  assert.match(app, /gastos: loadExpensesView,/);
});

test('el servidor ordena del más reciente al más viejo por fecha y hora de captura (gasto de caja y manual mezclados)', () => {
  assert.match(costs, /ORDER BY expense_date DESC, created_at_iso DESC, id DESC/);
  // cada renglón trae el instante real de captura, no sólo el texto con la hora
  assert.match(costs, /e\.created_at AS created_at_iso/);
  assert.match(costs, /m\.created_at AS created_at_iso/);
});

// ───────── comportamiento de la pantalla (DOM simulado) ─────────

function makeEnvironment({ today = '2026-12-20', responder } = {}) {
  const elements = new Map();
  const makeElement = (selector) => {
    const handlers = {};
    const classes = new Set();
    return {
      selector, innerHTML: '', textContent: '', value: '', disabled: false, hidden: false, dataset: {},
      classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: (name) => classes.has(name) },
      get options() { return [...this.innerHTML.matchAll(/<option value="([^"]*)"/g)].map((match) => ({ value: match[1] })); },
      attrs: {},
      setAttribute(name, value) { this.attrs[name] = value; },
      addEventListener(type, handler) { handlers[type] = handler; },
      fire(type, extra = {}) { return handlers[type]?.({ target: this, ...extra }); },
    };
  };
  const $ = (selector) => { if (!elements.has(selector)) elements.set(selector, makeElement(selector)); return elements.get(selector); };
  const periodButtons = ['day', 'week', 'month', 'custom'].map((period) => { const button = makeElement(`period-${period}`); button.dataset.expDayPeriod = period; if (period === 'day') button.classList.toggle('on', true); return button; });
  const tabButtons = ['today', 'reports', 'categories'].map((tab) => { const button = makeElement(`tab-${tab}`); button.dataset.expenseTab = tab; return button; });
  const panels = ['today', 'reports', 'categories'].map((panel) => { const el = makeElement(`panel-${panel}`); el.dataset.expensePanel = panel; return el; });
  const requests = [];
  const toasts = [];
  const document = {
    querySelectorAll: (selector) => (selector === '[data-exp-day-period]' ? periodButtons : selector === '[data-expense-tab]' ? tabButtons : selector === '[data-expense-panel]' ? panels : []),
  };
  const context = {
    $, document, URLSearchParams, Date, Number, String, Array, Math, Promise, Object, Boolean,
    esc: (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    fmtMoney: (value) => `$${Number(value).toFixed(2)}`,
    emptyHTML: (icon, title, message) => `EMPTY:${title}|${message}`,
    getLocalIsoDate: () => today,
    toast: (message, isError) => toasts.push({ message, isError: Boolean(isError) }),
    api: async (url) => { requests.push(url); return responder(url); },
    EXP_MEASURE: { from: '2026-12-01', period: 'month' }, expMeasureApplyPeriod: () => {}, reloadExpenseMeasure: () => {},
  };
  vm.createContext(context);
  vm.runInContext(app.slice(app.indexOf('// ── Categoría a color'), app.indexOf('function renderExpenseTable(')), context);
  const start = app.indexOf('// ── Gastos del día');
  const end = app.indexOf('// ── Medición de gastos');
  assert.ok(start >= 0 && end > start, 'no se encontró el bloque de Gastos del día');
  vm.runInContext(`${app.slice(start, end)}\nthis.EXP_DAY = EXP_DAY;`, context);
  return { context, $, requests, toasts, periodButtons, tabButtons, panels };
}

const row = (index, over = {}) => ({
  id: index, source: index % 2 ? 'pos' : 'manual', movement_kind: 'expense', expense_date: '2026-12-20',
  branch_id: 1, branch_name: 'Suc San Jose del Cabo', concept: `Gasto ${index}`, amount: 10, notes: '',
  created_by: 'sanjose', category_id: 5, category_name: 'NOMINA',
  created_at: `20/12/2026 ${String(23 - Math.floor(index / 4)).padStart(2, '0')}:${String(59 - (index % 60)).padStart(2, '0')}`,
  ...over,
});
const dataFor = (expenses, over = {}) => ({
  branch: 'all', branchRestricted: false, expenses,
  branches: [{ id: 1, name: 'Suc San Jose del Cabo', active: 1 }, { id: 2, name: 'Suc Lomas del Sol', active: 1 }],
  ...over,
});
// sólo filas de datos (el encabezado también es un <tr>)
const countRows = (html) => ((html.split('<tbody>')[1] || '').match(/<tr>/g) || []).length;
const parse = (url) => new URL(url, 'http://x').searchParams;

test('al entrar muestra sólo lo de hoy de todas las sucursales, con hora, en el orden que manda el servidor', async () => {
  const rows = Array.from({ length: 30 }, (_, index) => row(index + 1));
  const env = makeEnvironment({ responder: () => dataFor(rows) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  const query = parse(env.requests.at(-1));
  assert.equal(query.get('from'), '2026-12-20');
  assert.equal(query.get('to'), '2026-12-20');
  assert.equal(query.get('branch'), 'all');
  assert.equal(query.get('category'), 'all');
  assert.equal(env.$('#expDayTitle').innerHTML.includes('Gastos de hoy · 20/12/2026'), true);
  // 10 por página de origen, con la hora de captura en negritas y sin repetir la fecha (es un solo día)
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 10);
  assert.match(env.$('#expDayTable').innerHTML, /<td class="exp-day-time"><b>23:58<\/b><\/td>/);
  assert.doesNotMatch(env.$('#expDayTable').innerHTML, /<small>20\/12\/2026<\/small>/);
  assert.match(env.$('#expDayPageInfo').textContent, /1–10 de 30 · página 1 de 3/);
  assert.equal(env.$('#expDayPrev').disabled, true);
  assert.equal(env.$('#expDayNext').disabled, false);
  // las filas salen en el mismo orden en que llegan del servidor (más reciente primero)
  const concepts = [...env.$('#expDayTable').innerHTML.matchAll(/<td><b>(Gasto \d+)<\/b>/g)].map((match) => match[1]);
  assert.deepEqual(concepts, rows.slice(0, 10).map((item) => item.concept));
  assert.equal(env.periodButtons[0].classList.contains('on'), true);
});

test('10, 25 o 50 por página: cambia el tamaño sin volver a consultar y navega con Anterior y Siguiente', async () => {
  const rows = Array.from({ length: 60 }, (_, index) => row(index + 1));
  const env = makeEnvironment({ responder: () => dataFor(rows) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  const requestsBefore = env.requests.length;
  for (const [size, shown, info] of [[25, 25, /1–25 de 60 · página 1 de 3/], [50, 50, /1–50 de 60 · página 1 de 2/], [10, 10, /1–10 de 60 · página 1 de 6/]]) {
    env.$('#expDayPageSize').value = String(size);
    env.$('#expDayPageSize').fire('change');
    assert.equal(countRows(env.$('#expDayTable').innerHTML), shown);
    assert.match(env.$('#expDayPageInfo').textContent, info);
  }
  assert.equal(env.requests.length, requestsBefore, 'cambiar el tamaño no debe pedir datos otra vez');
  // un valor que no es 10/25/50 se ignora
  env.$('#expDayPageSize').value = '999';
  env.$('#expDayPageSize').fire('change');
  assert.equal(env.context.EXP_DAY.pageSize, 10);
  env.$('#expDayNext').fire('click');
  assert.match(env.$('#expDayPageInfo').textContent, /11–20 de 60 · página 2 de 6/);
  assert.match(env.$('#expDayTable').innerHTML, /Gasto 11</);
  env.$('#expDayPrev').fire('click');
  assert.match(env.$('#expDayPageInfo').textContent, /1–10 de 60/);
  // en la última página no hay siguiente
  for (let i = 0; i < 10; i += 1) env.$('#expDayNext').fire('click');
  assert.match(env.$('#expDayPageInfo').textContent, /51–60 de 60 · página 6 de 6/);
  assert.equal(env.$('#expDayNext').disabled, true);
});

test('Semana, Mes y Personalizado cambian el rango; con varios días cada hora lleva su fecha', async () => {
  const env = makeEnvironment({ responder: () => dataFor([row(1), row(2, { expense_date: '2026-12-18', created_at: '18/12/2026 09:05' })]) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();

  env.periodButtons[1].fire('click'); // semana: lunes 14 a hoy (20 dic 2026 es domingo)
  await new Promise((resolve) => setImmediate(resolve));
  let query = parse(env.requests.at(-1));
  assert.equal(query.get('from'), '2026-12-14');
  assert.equal(query.get('to'), '2026-12-20');
  assert.match(env.$('#expDayTitle').innerHTML, /Gastos de la semana · 14\/12\/2026 al 20\/12\/2026/);
  assert.match(env.$('#expDayTable').innerHTML, /<b>09:05<\/b><small>18\/12\/2026<\/small>/);

  env.periodButtons[2].fire('click'); // mes completo
  await new Promise((resolve) => setImmediate(resolve));
  query = parse(env.requests.at(-1));
  assert.equal(query.get('from'), '2026-12-01');
  assert.equal(query.get('to'), '2026-12-31');
  assert.match(env.$('#expDayTitle').innerHTML, /Gastos del mes/);

  env.periodButtons[3].fire('click'); // personalizado: arranca en hoy y muestra las fechas
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.$('#expDayFromField').hidden, false);
  assert.equal(env.$('#expDayToField').hidden, false);
  query = parse(env.requests.at(-1));
  assert.equal(query.get('from'), '2026-12-20');
  env.$('#expDayFrom').value = '2026-12-10';
  env.$('#expDayTo').value = '2026-12-12';
  env.$('#expDayTo').fire('change');
  await new Promise((resolve) => setImmediate(resolve));
  query = parse(env.requests.at(-1));
  assert.equal(query.get('from'), '2026-12-10');
  assert.equal(query.get('to'), '2026-12-12');
  assert.match(env.$('#expDayTitle').innerHTML, /Gastos del 10\/12\/2026 al 12\/12\/2026/);

  // rango al revés: no consulta y avisa
  const before = env.requests.length;
  env.$('#expDayFrom').value = '2026-12-15';
  env.$('#expDayFrom').fire('change');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.requests.length, before);
  assert.equal(env.$('#expDaySummary').textContent, 'Selecciona un rango válido');

  // volver a "Hoy" oculta las fechas personalizadas
  env.periodButtons[0].fire('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.$('#expDayFromField').hidden, true);
  assert.equal(parse(env.requests.at(-1)).get('from'), '2026-12-20');
});

test('la sucursal filtra desde el servidor; un usuario de sucursal sólo ve la suya', async () => {
  const env = makeEnvironment({ responder: (url) => dataFor([row(1)], { branch: parse(url).get('branch') }) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  assert.deepEqual(env.$('#expDayBranch').options.map((option) => option.value), ['all', 'general', '1', '2']);
  env.$('#expDayBranch').value = '2';
  env.$('#expDayBranch').fire('change', { target: env.$('#expDayBranch') });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(parse(env.requests.at(-1)).get('branch'), '2');
  assert.equal(env.$('#expDayBranch').value, '2');

  const cashier = makeEnvironment({ responder: () => dataFor([row(1)], { branchRestricted: true, branch: '1', branches: [{ id: 1, name: 'Suc San Jose del Cabo', active: 1 }] }) });
  cashier.context.resetExpenseDay();
  await cashier.context.loadExpenseDay();
  assert.deepEqual(cashier.$('#expDayBranch').options.map((option) => option.value), ['1']);
  assert.equal(cashier.$('#expDayBranch').disabled, true);
  assert.equal(cashier.$('#expDayBranch').value, '1');
});

test('los retiros no se mezclan en el total de gastos y un gasto capturado otro día lo indica', async () => {
  const rows = [
    row(1, { amount: 100 }),
    row(2, { amount: 250, movement_kind: 'withdrawal', category_id: null, category_name: null, concept: 'Retiro de caja' }),
    row(3, { amount: 50, created_at: '21/12/2026 01:10' }),
  ];
  const env = makeEnvironment({ responder: () => dataFor(rows) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  const overview = env.$('#expDayOverview').innerHTML;
  assert.match(overview, /<strong>\$150\.00<\/strong>/);
  assert.match(overview, /2 gastos · promedio \$75\.00/);
  assert.match(overview, /Retiros de caja: \$250\.00 \(1\), no suman al gasto/);
  assert.match(env.$('#expDayTable').innerHTML, /<\/i>Retiro de caja<\/span>/);
  assert.match(env.$('#expDayTable').innerHTML, /<small>capturado el 21\/12<\/small>/);
  assert.doesNotMatch(env.$('#expDayTable').innerHTML, /capturado el 20\/12/);
});

test('el buscador filtra al teclear, sin acentos, con varias palabras o por monto, y ajusta totales', async () => {
  const rows = [
    row(1, { concept: 'adelanto guille · Guillermina', amount: 500 }),
    row(2, { concept: 'comisión repartidor', category_name: 'COMISION REPARTIDOR', amount: 220 }),
    row(3, { concept: 'taxi guille', amount: 50 }),
    row(4, { concept: 'Retiro de caja', movement_kind: 'withdrawal', category_name: null, amount: 1500 }),
  ];
  const env = makeEnvironment({ responder: () => dataFor(rows) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  const requestsBefore = env.requests.length;
  const type = (value) => { env.$('#expDaySearch').value = value; env.$('#expDaySearch').fire('input'); };

  type('GUILLE');
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 2);
  assert.equal(env.$('#expDaySummary').textContent, '2 de 4 movimientos');
  assert.match(env.$('#expDayOverview').innerHTML, /<strong>\$550\.00<\/strong>/);
  type('guille adelanto');
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 1);
  type('comision');
  assert.match(env.$('#expDayTable').innerHTML, /comisión repartidor/);
  type('1500');
  assert.match(env.$('#expDayTable').innerHTML, /Retiro de caja/);
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 1);
  type('<gas>');
  assert.match(env.$('#expDayTable').innerHTML, /EMPTY:Sin resultados para “&lt;gas>”/);
  assert.equal(env.requests.length, requestsBefore, 'buscar no vuelve a consultar');

  // se conserva al cambiar de periodo y se limpia al volver a entrar al módulo
  type('guille');
  env.periodButtons[2].fire('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 2);
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  assert.equal(env.$('#expDaySearch').value, '');
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 4);
});

test('el resumen reparte por categoría y sucursal, y tocar una barra filtra', async () => {
  const rows = [
    row(1, { amount: 600 }),
    row(2, { amount: 300, category_name: 'COMISION REPARTIDOR', branch_id: 2, branch_name: 'Suc Lomas del Sol' }),
    row(3, { amount: 100 }),
  ];
  const env = makeEnvironment({ responder: () => dataFor(rows) });
  env.context.resetExpenseDay();
  await env.context.loadExpenseDay();
  const overview = () => env.$('#expDayOverview').innerHTML;
  assert.match(overview(), /exp-bar-name">NOMINA<\/span><span class="exp-bar-amount">\$700\.00/);
  assert.match(overview(), /exp-bar-share">70%/);
  assert.match(overview(), /Por sucursal/);
  const click = (dataset) => env.$('#expDayOverview').fire('click', { target: { closest: () => ({ dataset }) } });

  click({ expDayCategory: '1' });
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 1);
  assert.match(overview(), /<strong>\$300\.00<\/strong>/);
  assert.match(overview(), /NOMINA/, 'las demás categorías siguen a la vista para cambiar');
  click({ expDayCategory: '1' });
  assert.equal(countRows(env.$('#expDayTable').innerHTML), 3);

  click({ expDayBranch: '2' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(parse(env.requests.at(-1)).get('branch'), '2');

  const cashier = makeEnvironment({ responder: () => dataFor(rows, { branchRestricted: true, branch: '1' }) });
  cashier.context.resetExpenseDay();
  await cashier.context.loadExpenseDay();
  assert.doesNotMatch(cashier.$('#expDayOverview').innerHTML, /Por sucursal/);
  assert.doesNotMatch(cashier.$('#expDayTable').innerHTML, /<th>Sucursal<\/th>/);
});

test('sin movimientos muestra un mensaje claro y una respuesta tardía no pisa a la más reciente', async () => {
  const empty = makeEnvironment({ responder: () => dataFor([]) });
  empty.context.resetExpenseDay();
  await empty.context.loadExpenseDay();
  assert.match(empty.$('#expDayTable').innerHTML, /EMPTY:Sin gastos ni retiros en este filtro/);
  assert.equal(empty.$('#expDayPageInfo').textContent, '0–0 de 0 · página 1 de 1');

  const resolvers = [];
  const env = makeEnvironment({ responder: () => new Promise((resolve) => resolvers.push(resolve)) });
  env.context.resetExpenseDay();
  const first = env.context.loadExpenseDay();
  const second = env.context.loadExpenseDay();
  resolvers[1](dataFor([row(2, { concept: 'NUEVO' })]));
  await second;
  resolvers[0](dataFor([row(1, { concept: 'VIEJO' })]));
  await first;
  assert.match(env.$('#expDayTable').innerHTML, /NUEVO/);
  assert.doesNotMatch(env.$('#expDayTable').innerHTML, /VIEJO/);
});

test('abrir la pestaña vuelve a consultar y entrar al módulo reinicia a hoy', async () => {
  const env = makeEnvironment({ responder: () => dataFor([row(1)]) });
  env.context.EXP_DAY.period = 'month';
  env.context.EXP_DAY.branch = '2';
  env.context.EXP_DAY.page = 4;
  env.context.resetExpenseDay();
  assert.equal(env.context.EXP_DAY.period, 'day');
  assert.equal(env.context.EXP_DAY.branch, 'all');
  assert.equal(env.context.EXP_DAY.page, 1);

  env.context.setExpenseTab('reports');
  assert.equal(env.requests.length, 0, 'Reportes no consulta los gastos del día');
  assert.equal(env.panels.find((panel) => panel.dataset.expensePanel === 'today').hidden, true);
  env.context.setExpenseTab('today');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.requests.length, 1);
  assert.equal(env.panels.find((panel) => panel.dataset.expensePanel === 'today').hidden, false);
  assert.equal(env.panels.find((panel) => panel.dataset.expensePanel === 'reports').hidden, true);
  assert.equal(env.tabButtons[0].classList.contains('on'), true);
});
