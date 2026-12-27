const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(root, 'public/app.html'), 'utf8');
const pos = fs.readFileSync(path.join(root, 'src/routes/pos.js'), 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  assert.ok(start >= 0, `no se encontró ${startMarker}`);
  const end = app.indexOf(endMarker, start);
  assert.ok(end > start, `no se encontró ${endMarker}`);
  return app.slice(start, end);
}

function functionSource(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `no se encontró ${name}`);
  return app.slice(start, app.indexOf('\n}\n', start) + 2);
}

// Elemento de mentira con lo justo que usa el aviso.
function fakeElement(className = '') {
  const classes = new Set();
  const element = {
    className,
    innerHTML: '',
    textContent: '',
    children: [],
    attrs: {},
    parent: null,
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force) => { if (force) classes.add(name); else classes.delete(name); },
    },
    querySelector(selector) { return element.children.find((child) => selector === `.${child.className}`) || null; },
    appendChild(child) { child.parent = element; element.children.push(child); },
    remove() { if (element.parent) element.parent.children = element.parent.children.filter((child) => child !== element); },
    setAttribute(key, value) { element.attrs[key] = value; },
  };
  return element;
}

const ORDER_129 = { id: 129, total: 305, status: 'pendiente', delivery: 'recoger', receiving_mode_label: '', receiving_mode_behavior: 'branch', pickup_branch_name: 'Sucursal Auroras', source_channel: 'chatbot', channel: 'chatbot', scheduled_for_label: '', customer_name: 'Miguel', items_count: 3 };
const ORDER_130 = { ...ORDER_129, id: 130, total: 120, customer_name: 'Laura', source_channel: 'web', items_count: 1 };

function setup({ view = 'pos', enabled = true, session = { id: 7, branch_id: 3 } } = {}) {
  const elements = {
    '#posChatbotAlertModal': fakeElement(),
    '#posChatbotAlertList': fakeElement(),
    '#posChatbotAlertTitle': fakeElement(),
    '#posChatbotQueueModal': fakeElement(),
    '#posOpenChatbotQueue': fakeElement('pos-action-btn'),
  };
  const log = { api: [], sounds: [], toasts: [], queueLoads: [], queueOpened: 0, timers: [], intervals: [] };
  const storage = new Map();
  let response = { enabled: true, hasSession: true, total: 0, rows: [] };
  let failNext = false;
  let gate = null;
  const context = {
    $: (selector) => elements[selector] || null,
    document: {
      createElement: () => fakeElement(),
      addEventListener: () => {},
      hidden: false,
    },
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    ME: { tenant: { slug: 'daddy' } },
    businessIsoDate: () => '2026-12-23',
    esc: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    fmtMoney: (value) => `$${Number(value).toFixed(2)}`,
    toast: (message) => log.toasts.push(message),
    playIncomingOrderSound: () => { log.sounds.push(Date.now()); context.__lastSound = Date.now(); },
    openPosChatbotQueueModal: () => { log.queueOpened += 1; },
    loadPosChatbotQueue: async (page) => { log.queueLoads.push(page); },
    api: async (url) => {
      log.api.push(url);
      if (gate) await gate;
      if (failNext) { failNext = false; throw new Error('sin red'); }
      return response;
    },
    setTimeout: (fn, ms) => { log.timers.push({ fn, ms }); return log.timers.length; },
    setInterval: (fn, ms) => { log.intervals.push({ fn, ms }); return log.intervals.length; },
    Date,
    Math,
    Number,
    Set,
    Map,
    JSON,
    Array,
    String,
  };
  vm.createContext(context);
  vm.runInContext([
    `let CURRENT_VIEW = ${JSON.stringify(view)};`,
    `let POS_OVERVIEW = { chatbotIntegrationEnabled: ${enabled}, activeSession: ${JSON.stringify(session)} };`,
    'let ORDER_ALERT_LAST_SOUND_AT = 0;',
    'let POS_CHATBOT_PAGE = 1;',
    // Estado del aviso (las declaraciones reales de app.js)
    app.slice(app.indexOf('// Aviso de pedidos chatbot / tienda web que caen'), app.indexOf('let POS_CHATBOT_PENDING_COUNT = 0;') + 'let POS_CHATBOT_PENDING_COUNT = 0;'.length),
    functionSource('orderSourceChannel'),
    functionSource('orderOriginMeta'),
    functionSource('buildOrderDeliveryLabel'),
    sliceBetween('function posChatbotAlertScope()', 'function renderLastCloseHint()'),
  ].join('\n'), context);
  const run = (code) => vm.runInContext(code, context);
  return {
    log,
    elements,
    run,
    setResponse: (next) => { response = next; },
    failNext: () => { failNext = true; },
    holdApi: () => { let release; gate = new Promise((resolve) => { release = resolve; }); return () => { gate = null; release(); }; },
    check: () => run('checkPosChatbotAlerts()'),
    modalOpen: () => elements['#posChatbotAlertModal'].classList.contains('show'),
    title: () => elements['#posChatbotAlertTitle'].textContent,
    list: () => elements['#posChatbotAlertList'].innerHTML,
    badge: () => elements['#posOpenChatbotQueue'].querySelector('.pos-action-badge'),
    storage,
    context,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const rowsOf = (...rows) => ({ enabled: true, hasSession: true, total: rows.length, rows });

test('un pedido chatbot nuevo abre el aviso con sonido y pone el número en el botón', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  assert.equal(env.log.api[0], '/api/pos/chatbot-orders/alerts');
  assert.equal(env.modalOpen(), true);
  assert.equal(env.title(), 'Tienes pedido chatbot');
  assert.match(env.list(), /Pedido #129/);
  assert.match(env.list(), /Miguel/);
  assert.match(env.list(), /\$305\.00/);
  assert.match(env.list(), /3 productos/);
  assert.match(env.list(), /Chatbot/);
  assert.equal(env.log.sounds.length, 1);
  assert.equal(env.badge().textContent, '1');
  assert.equal(env.elements['#posOpenChatbotQueue'].classList.contains('has-pending'), true);
});

test('un pedido de la tienda web también avisa y lo dice en el título', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_130));
  await env.check();
  assert.equal(env.modalOpen(), true);
  assert.equal(env.title(), 'Tienes pedido de la tienda web');
  assert.match(env.list(), /Tienda web/);
});

test('no vuelve a avisar del mismo pedido, ni mientras el aviso sigue abierto ni después de cerrarlo', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  await env.check();
  assert.equal(env.log.sounds.length, 1, 'el aviso abierto no repite el sonido');
  env.run('closePosChatbotAlert()');
  assert.equal(env.modalOpen(), false);
  await env.check();
  assert.equal(env.modalOpen(), false, 'ya se avisó de ese pedido');
  assert.equal(env.log.sounds.length, 1);
  assert.equal(env.badge().textContent, '1', 'pero el botón sigue mostrando que hay uno por cobrar');
});

test('si llega otro pedido con el aviso abierto se suma a la lista y vuelve a sonar', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  env.run('ORDER_ALERT_LAST_SOUND_AT = 0');
  env.setResponse(rowsOf(ORDER_129, ORDER_130));
  await env.check();
  assert.equal(env.title(), 'Tienes 2 pedidos nuevos');
  assert.match(env.list(), /Pedido #129/);
  assert.match(env.list(), /Pedido #130/);
  assert.equal(env.log.sounds.length, 2);
  assert.equal(env.badge().textContent, '2');
});

test('sólo avisa de los pedidos nuevos, no de los que ya se habían visto', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  env.run('closePosChatbotAlert()');
  env.run('ORDER_ALERT_LAST_SOUND_AT = 0');
  env.setResponse(rowsOf(ORDER_129, ORDER_130));
  await env.check();
  assert.equal(env.modalOpen(), true);
  assert.equal(env.title(), 'Tienes pedido de la tienda web');
  assert.doesNotMatch(env.list(), /Pedido #129/);
  assert.match(env.list(), /Pedido #130/);
  assert.equal(env.badge().textContent, '2', 'el botón cuenta todos los pendientes');
});

test('no repite el sonido si el aviso general de pedidos acaba de sonar', async () => {
  const env = setup();
  env.run('ORDER_ALERT_LAST_SOUND_AT = Date.now()');
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  assert.equal(env.modalOpen(), true, 'el modal aparece de todos modos');
  assert.equal(env.log.sounds.length, 0);
});

test('con la lista de Pedidos chatbot abierta no tapa la pantalla: la refresca y avisa con un mensaje', async () => {
  const env = setup();
  env.elements['#posChatbotQueueModal'].classList.add('show');
  env.run('POS_CHATBOT_PAGE = 2');
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  assert.equal(env.modalOpen(), false);
  assert.deepEqual(env.log.queueLoads, [2]);
  assert.deepEqual(env.log.toasts, ['Llegó el pedido #129']);
  assert.equal(env.log.sounds.length, 1);
  env.elements['#posChatbotQueueModal'].classList.remove('show');
  await env.check();
  assert.equal(env.modalOpen(), false, 'ya quedó avisado');
});

test('un pedido que se cobra o se cancela sale del aviso abierto y éste se cierra si queda vacío', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129, ORDER_130));
  await env.check();
  assert.equal(env.title(), 'Tienes 2 pedidos nuevos');
  env.setResponse(rowsOf(ORDER_130));
  await env.check();
  assert.equal(env.title(), 'Tienes pedido de la tienda web');
  assert.doesNotMatch(env.list(), /Pedido #129/);
  env.setResponse(rowsOf());
  await env.check();
  assert.equal(env.modalOpen(), false);
  assert.equal(env.badge(), null);
  assert.equal(env.elements['#posOpenChatbotQueue'].classList.contains('has-pending'), false);
});

test('«Abrir pedidos chatbot» cierra el aviso y abre la lista; lo avisado queda recordado', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  env.run('closePosChatbotAlert({ openQueue: true })');
  assert.equal(env.modalOpen(), false);
  assert.equal(env.log.queueOpened, 1);
  await env.check();
  assert.equal(env.modalOpen(), false);
  // Cerrar un aviso que ya no está abierto no abre la lista.
  env.run('closePosChatbotAlert({ openQueue: true })');
  assert.equal(env.log.queueOpened, 1);
});

test('abrir la lista a mano da por avisados los pedidos que ya se conocían', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  env.run('ackPosChatbotAlerts(POS_CHATBOT_ALERT_LAST_IDS)');
  env.run("$('#posChatbotAlertModal').classList.remove('show'); POS_CHATBOT_ALERT_SHOWN = new Map();");
  await env.check();
  assert.equal(env.modalOpen(), false);
});

test('al recargar la página no vuelve a avisar de lo que ya se avisó (misma pestaña, día y sucursal)', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  env.run('closePosChatbotAlert()');
  // Simula la recarga: se pierde la memoria, queda sessionStorage.
  env.run("POS_CHATBOT_ALERT_ACK = new Set(); POS_CHATBOT_ALERT_SHOWN = new Map(); POS_CHATBOT_ALERT_SCOPE = '';");
  await env.check();
  assert.equal(env.modalOpen(), false);
  assert.equal(env.log.sounds.length, 1);
});

test('otra sucursal u otro día empieza sin pedidos avisados', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  await env.check();
  env.run('closePosChatbotAlert()');
  env.run("POS_OVERVIEW.activeSession.branch_id = 9; ORDER_ALERT_LAST_SOUND_AT = 0;");
  await env.check();
  assert.equal(env.modalOpen(), true);
});

test('sin caja abierta, sin la integración o fuera del POS no consulta nada', async () => {
  const noSession = setup({ session: null });
  await noSession.check();
  assert.equal(noSession.log.api.length, 0);

  const disabled = setup({ enabled: false });
  await disabled.check();
  assert.equal(disabled.log.api.length, 0);

  const elsewhere = setup({ view: 'pedidos' });
  await elsewhere.check();
  assert.equal(elsewhere.log.api.length, 0);
  assert.equal(elsewhere.modalOpen(), false);
});

test('un fallo de red no rompe nada y el siguiente ciclo sí avisa', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  env.failNext();
  await assert.doesNotReject(env.check());
  assert.equal(env.modalOpen(), false);
  await env.check();
  assert.equal(env.modalOpen(), true);
});

test('dos avisos seguidos hacen una consulta a la vez y una más al terminar (no se pierde ninguno)', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  const release = env.holdApi();
  const first = env.check();
  await tick();
  const second = env.check();
  await tick();
  assert.equal(env.log.api.length, 1, 'mientras una consulta sigue en curso no se lanza otra');
  release();
  await first;
  await second;
  await tick();
  await tick();
  assert.equal(env.log.api.length, 2, 'pero se repite una vez al terminar');
  assert.equal(env.log.sounds.length, 1);
});

test('un pedido nuevo en vivo espera un momento y consulta; fuera del POS lo ignora', async () => {
  const env = setup();
  env.run('onPosNewOrderEvent()');
  assert.equal(env.log.timers.length, 2);
  assert.ok(env.log.timers[0].ms >= 500 && env.log.timers[0].ms <= 2000, 'deja que el pedido quede guardado');
  env.setResponse(rowsOf(ORDER_129));
  env.log.timers[0].fn();
  await tick();
  assert.equal(env.modalOpen(), true);

  const away = setup({ view: 'dashboard' });
  away.run('onPosNewOrderEvent()');
  assert.equal(away.log.timers.length, 0);
});

test('al cargar el POS arranca un revisor por minuto y revisa de inmediato', async () => {
  const env = setup();
  env.setResponse(rowsOf(ORDER_129));
  env.run('startPosChatbotAlerts()');
  env.run('startPosChatbotAlerts()');
  assert.equal(env.log.intervals.length, 1, 'un solo temporizador aunque se cargue el POS muchas veces');
  assert.equal(env.log.intervals[0].ms, 60000);
  await tick();
  assert.equal(env.modalOpen(), true);
  env.run("CURRENT_VIEW = 'pedidos'");
  const before = env.log.api.length;
  env.log.intervals[0].fn();
  await tick();
  assert.equal(env.log.api.length, before, 'fuera del POS el temporizador no consulta');
});

test('con muchos pedidos el aviso muestra los primeros y dice cuántos más hay', async () => {
  const env = setup();
  const many = Array.from({ length: 8 }, (_, index) => ({ ...ORDER_129, id: 200 + index }));
  env.setResponse(rowsOf(...many));
  await env.check();
  assert.equal(env.title(), 'Tienes 8 pedidos nuevos');
  assert.equal((env.list().match(/Pedido #/g) || []).length, 5);
  assert.match(env.list(), /y 3 pedidos más/);
});

test('los datos del cliente se escapan en el aviso', async () => {
  const env = setup();
  env.setResponse(rowsOf({ ...ORDER_129, customer_name: '<img src=x onerror=alert(1)>' }));
  await env.check();
  assert.doesNotMatch(env.list(), /<img/);
  assert.match(env.list(), /&lt;img/);
});

test('la insignia del botón muestra 99+ cuando son demasiados', () => {
  const env = setup();
  env.run('setPosChatbotPendingCount(250)');
  assert.equal(env.badge().textContent, '99+');
  env.run('setPosChatbotPendingCount(0)');
  assert.equal(env.badge(), null);
});

test('la pantalla está conectada: modal, botones, socket, carga del POS e insignia', () => {
  for (const id of ['posChatbotAlertModal', 'posChatbotAlertTitle', 'posChatbotAlertList', 'posChatbotAlertOpen', 'posChatbotAlertDismiss']) {
    assert.ok(html.includes(`id="${id}"`), `falta #${id} en app.html`);
  }
  assert.match(html, /<li>Abre el pedido y gestiona al cliente/);
  assert.match(html, /<b>Pedidos chatbot<\/b>/);
  assert.match(app, /ORDER_ALERT_SOCKET\.on\('new_order', onPosNewOrderEvent\)/);
  assert.match(app, /window\.CbpNudges\?\.onPosLoaded\?\.\(\);\n  startPosChatbotAlerts\(\);/);
  assert.match(app, /addEventListener\('click', openPosChatbotQueueModal\);\n  setPosChatbotPendingCount\(POS_CHATBOT_PENDING_COUNT\);/);
  assert.match(app, /\$\('#posChatbotAlertOpen'\)\?\.addEventListener\('click', \(\) => closePosChatbotAlert\(\{ openQueue: true \}\)\)/);
  assert.match(app, /ackPosChatbotAlerts\(POS_CHATBOT_ALERT_LAST_IDS\);\n  loadPosChatbotQueue/);
  assert.match(app, /ORDER_ALERT_LAST_SOUND_AT = Date\.now\(\);/);
});

test('el servidor expone el aviso con los mismos criterios que la lista y antes de la ruta con :id', () => {
  const alertsAt = pos.indexOf("router.get('/chatbot-orders/alerts'");
  const importAt = pos.indexOf("router.post('/chatbot-orders/:id/import'");
  assert.ok(alertsAt > 0 && importAt > alertsAt);
  const route = pos.slice(alertsAt, importAt);
  assert.match(route, /isChatbotPosIntegrationEnabled/);
  assert.match(route, /o\.channel IN \('chatbot', 'whatsapp'\)/);
  assert.match(route, /CHATBOT_IMPORTABLE_STATUSES/);
  assert.match(route, /COALESCE\(o\.service_branch_id, o\.pickup_branch_id\) = \$2/);
  assert.match(route, /areGlobalChatbotPosOrdersEnabled/);
  assert.match(route, /::date = \(now\(\) AT TIME ZONE/);
  // No manda teléfono ni dirección: el aviso no los necesita.
  assert.doesNotMatch(route, /phone_enc|address_enc|delivery_address/);
});

test('un pedido programado se resalta y vuelve a avisar cuando ya casi es su hora', async () => {
  const env = setup();
  const scheduled = { ...ORDER_130, scheduled_for_label: '23 Dec, 14:00', due_soon: false };
  env.setResponse(rowsOf(scheduled));
  await env.check();
  assert.equal(env.title(), 'Tienes un pedido programado');
  assert.match(env.list(), /PROGRAMADO: 23 Dec, 14:00/);
  env.run('closePosChatbotAlert()');
  env.run('ORDER_ALERT_LAST_SOUND_AT = 0');

  env.setResponse(rowsOf({ ...scheduled, due_soon: true }));
  await env.check();
  assert.equal(env.modalOpen(), true, 'aunque ya se había avisado al llegar');
  assert.equal(env.title(), 'Ya casi es hora de un pedido programado');
  assert.match(env.list(), /ya casi es hora/);
  assert.equal(env.log.sounds.length, 2);
  env.run('closePosChatbotAlert()');
  await env.check();
  assert.equal(env.modalOpen(), false, 'el recordatorio sale una sola vez');
  assert.match(pos, /interval '30 minutes'\) AS due_soon/);
});
