const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8').replace(/\r\n/g, '\n');

// Extrae `async function loadOrders()` completa (termina en la primera llave sin sangría).
function loadOrdersSource() {
  const start = app.indexOf('async function loadOrders(');
  assert.ok(start >= 0, 'no se encontró loadOrders');
  const end = app.indexOf('\n}\n', start) + 2;
  return app.slice(start, end);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Entorno mínimo: `api` devuelve promesas que el test resuelve a mano, en el orden que quiera.
function setup({ honorAbort = true } = {}) {
  const calls = [];
  const table = { innerHTML: '' };
  const context = {
    AbortController,
    URLSearchParams,
    document: { querySelectorAll: () => [] },
    $: (selector) => (selector === '#ordersTable' ? table : null),
    syncOrdersFiltersUI: () => {},
    renderOrdersDeliveryChips: () => {},
    renderOrdersSourceChips: () => {},
    syncOrdersBranchFilter: async () => {},
    syncOrdersPaymentFilter: async () => {},
    updateOrdersPaymentSummary: () => {},
    updateOrdersDeliverySummary: () => {},
    updateOrdersSourceSummary: () => {},
    renderOrdersPagination: () => {},
    ordersTableHTML: (orders) => orders.map((o) => `#${o.id}`).join(','),
    emptyHTML: () => 'vacío',
    api: (url, opts = {}) => new Promise((resolve, reject) => {
      const call = { url, resolve, reject, aborted: false };
      calls.push(call);
      if (honorAbort && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          call.aborted = true;
          const err = new Error('The user aborted a request.');
          err.name = 'AbortError';
          reject(err);
        });
      }
    }),
  };
  vm.createContext(context);
  vm.runInContext(
    `let orderStatusFilter = '';\nlet orderScheduledOnly = false;\nlet orderPage = 1;\nlet orderBranchFilter = '3';\n`
    + `let orderPaymentMethods = [];\nlet orderDeliveryMode = '';\nlet orderSourceFilter = '';\nlet orderTodayOnly = true;\nlet orderDateStart = '';\nlet orderDateEnd = '';\n`
    + `let LAST_ORDERS = [];\nconst ORDER_PAGE_SIZE = 10;\nlet ORDERS_LOAD_SEQ = 0;\nlet ORDERS_LOAD_CONTROLLER = null;\n`
    + loadOrdersSource(),
    context
  );
  return {
    calls,
    table,
    load: () => vm.runInContext('loadOrders()', context),
    setPayments: (list) => vm.runInContext(`orderPaymentMethods = ${JSON.stringify(list)}`, context),
    lastOrders: () => vm.runInContext('LAST_ORDERS', context).map((o) => o.id),
  };
}

const ALL = [{ id: 404 }, { id: 403 }, { id: 402 }, { id: 401 }];
const PLATFORM = [{ id: 403 }, { id: 402 }];

for (const honorAbort of [true, false]) {
  const mode = honorAbort ? 'cancelando la anterior' : 'aunque la respuesta vieja llegue igual';

  test(`la lista completa que llega tarde no pisa el filtro recién elegido (${mode})`, async () => {
    const env = setup({ honorAbort });
    // 1) se quita el medio de pago anterior -> carga sin filtro
    const first = env.load();
    await tick();
    // 2) enseguida se elige "Plataforma" -> carga filtrada
    env.setPayments(['platform']);
    const second = env.load();
    await tick();
    assert.equal(env.calls.length, 2);
    assert.ok(!env.calls[0].url.includes('paymentMethods'));
    assert.ok(env.calls[1].url.includes('paymentMethods=platform'));

    // La filtrada (chica) llega primero y la completa (grande) llega después.
    env.calls[1].resolve(PLATFORM);
    await second;
    assert.equal(env.table.innerHTML, '#403,#402');
    env.calls[0].resolve(ALL);
    await first;

    assert.equal(env.table.innerHTML, '#403,#402', 'la respuesta vieja no debe volver a pintar todos los pedidos');
    assert.deepEqual(env.lastOrders(), [403, 402]);
  });
}

test('cancelar la carga anterior no se convierte en error para quien la llamó', async () => {
  const env = setup({ honorAbort: true });
  const first = env.load();
  await tick();
  env.setPayments(['platform']);
  const second = env.load();
  await tick();
  assert.equal(env.calls[0].aborted, true, 'la petición anterior se cancela para no gastar red');
  await assert.doesNotReject(first);
  env.calls[1].resolve(PLATFORM);
  await assert.doesNotReject(second);
});

test('una carga normal sigue pintando la tabla', async () => {
  const env = setup();
  const pending = env.load();
  await tick();
  env.calls[0].resolve(ALL);
  await pending;
  assert.equal(env.table.innerHTML, '#404,#403,#402,#401');
  assert.deepEqual(env.lastOrders(), [404, 403, 402, 401]);
});

test('un error real de la última carga sí se avisa', async () => {
  const env = setup();
  const pending = env.load();
  await tick();
  env.calls[0].reject(new Error('Error de servidor'));
  await assert.rejects(pending, /Error de servidor/);
});

test('un error de una carga vieja ya reemplazada no se muestra', async () => {
  const env = setup({ honorAbort: false });
  const first = env.load();
  await tick();
  env.setPayments(['platform']);
  const second = env.load();
  await tick();
  env.calls[1].resolve(PLATFORM);
  await second;
  env.calls[0].reject(new Error('Error de servidor'));
  await assert.doesNotReject(first);
  assert.equal(env.table.innerHTML, '#403,#402');
});
