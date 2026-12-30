/* ===== App del vendedor externo: levantar pedidos, entregarlos y cobrar desde el celular =====
   Funciona sin internet. El catálogo vive en el teléfono y todo lo que se captura (negocios, pedidos,
   entregas, ventas) entra a una bandeja de salida que se envía sola, en orden, al volver la señal.
   Cada registro lleva su clave: reenviarlo nunca lo duplica. */
(() => {
  const SLUG = location.pathname.split('/').filter(Boolean)[1] || '';
  const KEY = (name) => `cbpv:${SLUG}:${name}`;
  const PAYMENTS = { cash: 'Efectivo', transfer: 'Transferencia', card: 'Tarjeta', credit: 'Crédito' };
  const STAGES = { pending: 'Por surtir', ready: 'Listo en almacén', loaded: 'Lo traes tú', delivered: 'Entregado', cancelled: 'Cancelado' };
  const ROUTE = ['pending', 'ready', 'loaded', 'delivered'];

  const read = (name, fallback) => {
    try { return JSON.parse(localStorage.getItem(KEY(name))) ?? fallback; } catch { return fallback; }
  };
  const write = (name, value) => {
    try { localStorage.setItem(KEY(name), JSON.stringify(value)); return true; } catch { return false; }
  };
  const saveData = () => {
    if (!write('data', STATE.data)) toast('El teléfono está lleno: sin internet no verás tu catálogo. Libera espacio.', true);
  };

  function newKey() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  const STATE = {
    data: read('data', null),
    // Lo capturado con la versión anterior de la app son ventas sin `type`.
    queue: read('queue', []).map((entry) => ({ id: newKey(), type: 'sale', ...entry })),
    carts: read('carts', { order: [], sale: [] }),
    client: read('client', null),
    mode: read('mode', 'order'),
    layout: read('layout', 'grid'),
    tab: 'sell',
    search: '',
    category: 'all',
    period: 'today',
    report: null,
    online: navigator.onLine,
    business: read('business', null),
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const app = $('#app');
  const sheetRoot = $('#sheetRoot');
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plain = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const round = (value, digits = 2) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;

  // Dibujados aquí para que también se vean sin internet.
  const ICONS = {
    note: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
    truck: '<path d="M2 6h12v11H2zM14 10h4l4 4v3h-8z"/><circle cx="7" cy="18" r="2"/><circle cx="17.5" cy="18" r="2"/>',
    box: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.5 3.5-7 8-7s8 2.5 8 7"/>',
    store: '<path d="M4 10v10h16V10M3 10l2-6h14l2 6a3 3 0 01-6 0 3 3 0 01-6 0 3 3 0 01-6 0zM10 20v-5h4v5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-5-5"/>',
    scan: '<path d="M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4M8 8v8M12 8v8M16 8v8"/>',
    pin: '<path d="M12 21s7-6.2 7-11a7 7 0 10-14 0c0 4.800 7 11 7 11z"/><circle cx="12" cy="10" r="2.500"/>',
    phone: '<path d="M5 3h4l2 5-2.500 1.500a11 11 0 006 6L16 13l5 2v4a2 2 0 01-2 2A16 16 0 013 5a2 2 0 012-2z"/>',
    check: '<path d="M4 12.500l5.500 5.500L20 6.500"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    offline: '<path d="M3 3l18 18M8.500 16.500a5 5 0 017 0M5 13a10 10 0 015-2.700M19 13a10 10 0 00-2.500-1.800M2 9.500a15 15 0 014-2.500M22 9.500A15 15 0 0011 5.500"/><path d="M12 20h.01"/>',
    send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    warn: '<path d="M12 4l9.500 16h-19zM12 10v4M12 17h.01"/>',
    next: '<path d="M9 5l7 7-7 7"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
    calendar: '<path d="M4 6h16v14H4zM4 10h16M8 3v4M16 3v4"/>',
    cash: '<path d="M2 6h20v12H2z"/><circle cx="12" cy="12" r="3"/><path d="M6 12h.01M18 12h.01"/>',
    card: '<path d="M2 5h20v14H2zM2 10h20M6 15h4"/>',
    phonepay: '<path d="M7 2h10v20H7zM11 18h2M10 7h4M10 11h4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.500 2"/>',
    grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
    list: '<path d="M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    refresh: '<path d="M20 11a8 8 0 10-2 6M20 5v6h-6"/>',
    install: '<path d="M12 4v11M7 10l5 5 5-5M4 20h16"/>',
    exit: '<path d="M14 4H5v16h9M10 12h11M17 8l4 4-4 4"/>',
    chat: '<path d="M4 20l1.500-4A8 8 0 1112 20a8.500 8.500 0 01-3.500-.8z"/>',
    repeat: '<path d="M4 11V9a3 3 0 013-3h12M16 3l3 3-3 3M20 13v2a3 3 0 01-3 3H5M8 21l-3-3 3-3"/>',
  };
  const icon = (name) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

  function money(value) {
    const currency = STATE.data?.business?.currency || 'MXN';
    try {
      return new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(Number(value) || 0);
    } catch {
      return `$${(Number(value) || 0).toFixed(2)}`;
    }
  }
  const qtyText = (value) => String(round(value, 3));
  const unitText = (unit) => (unit === 'kg' ? 'kg' : unit === 'liter' ? 'L' : 'pzas');
  const isBulk = (product) => ['kg', 'liter'].includes(product?.unit);
  const plural = (count, one, many) => `${count} ${Number(count) === 1 ? one : many}`;
  const initial = (name) => esc(String(name || '?').trim().slice(0, 1).toUpperCase());

  const isoOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const isoDay = (ahead = 0) => {
    const date = new Date();
    date.setDate(date.getDate() + ahead);
    return isoOf(date);
  };
  function dayText(day) {
    if (!day) return 'Lo antes posible';
    if (day === isoDay()) return 'Hoy';
    if (day === isoDay(1)) return 'Mañana';
    return new Intl.DateTimeFormat('es-MX', { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${day}T12:00:00`));
  }

  let toastTimer = null;
  function toast(message, isError = false) {
    const node = $('#toast');
    node.textContent = message;
    node.className = `show ${isError ? 'error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.className = ''; }, isError ? 4800 : 2500);
  }

  async function api(path, { method = 'GET', body, timeout = 20000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let response;
    let data;
    try {
      response = await fetch(`/api/vendor${path}`, {
        method, signal: controller.signal,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      data = await response.json().catch((error) => { if (error.name === 'AbortError') throw error; return {}; });
    } catch {
      setOnline(false);
      throw Object.assign(new Error('Sin internet'), { offline: true });
    } finally {
      clearTimeout(timer);
    }
    setOnline(true);
    if (response.status === 401 && path !== '/login') {
      // Quien abre la app por primera vez no hizo nada mal: sólo se avisa si había sesión.
      renderLogin(STATE.data ? data.error : '');
      throw Object.assign(new Error(data.error || 'Inicia sesión'), { status: 401 });
    }
    // Un 5xx o el servidor arrancando cuentan como "sin internet": lo capturado no se pierde.
    if (response.status >= 500 || response.status === 429) throw Object.assign(new Error(data.error || 'El servidor no respondió'), { offline: true });
    if (!response.ok) throw Object.assign(new Error(data.error || 'No se pudo completar'), { status: response.status });
    return data;
  }

  function setOnline(online) {
    if (STATE.online === online) return;
    STATE.online = online;
    paintStatus();
  }

  // ───────────── Inicio de sesión ─────────────

  async function renderLogin(message = '') {
    closeSheet();
    STATE.loggedOut = true;
    const waiting = STATE.queue.length;
    app.innerHTML = `
      <form class="login" id="loginForm">
        <div class="login-mark">${icon('truck')}</div>
        <h1 id="loginName">${esc(STATE.business?.businessName || 'Vendedor externo')}</h1>
        <p>Entra para levantar pedidos y entregarlos.</p>
        ${waiting ? `<div class="notice">${icon('offline')}<span>Hay ${plural(waiting, 'registro guardado', 'registros guardados')} en este teléfono. Se envían al entrar.</span></div>` : ''}
        <label>Usuario<input name="username" autocomplete="username" autocapitalize="none" required /></label>
        <label>Contraseña<input name="password" type="password" autocomplete="current-password" required /></label>
        <div class="form-error" id="loginError" role="alert">${esc(message)}</div>
        <button class="btn primary big" type="submit">Entrar</button>
      </form>`;
    $('#loginForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const button = $('button', form);
      button.disabled = true;
      try {
        await api('/login', { method: 'POST', body: { slug: SLUG, username: form.username.value, password: form.password.value } });
        STATE.loggedOut = false;
        await start();
      } catch (error) {
        const box = $('#loginError');
        if (box) box.textContent = error.offline ? 'Necesitas internet para entrar la primera vez.' : error.message;
      } finally {
        button.disabled = false;
      }
    });
    try {
      STATE.business = await api(`/business/${encodeURIComponent(SLUG)}`);
      write('business', STATE.business);
      const name = $('#loginName');
      if (name) name.textContent = STATE.business.businessName;
      paintBrand();
    } catch (error) {
      const box = $('#loginError');
      if (box && !error.offline) box.textContent = error.message;
    }
  }

  function paintBrand() {
    const color = STATE.data?.business?.primaryColor || STATE.business?.primaryColor;
    if (!/^#[0-9a-f]{6}$/i.test(color || '')) return;
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16));
    const style = document.documentElement.style;
    style.setProperty('--brand', color);
    // Con un color claro el texto encima va oscuro.
    style.setProperty('--on-brand', r * 0.299 + g * 0.587 + b * 0.114 > 170 ? '#16203a' : '#ffffff');
  }

  // ───────────── Datos ─────────────

  const refOf = (client) => client?.key || `id:${client?.id}`;
  const clientFor = ({ clientId, clientKey }) => STATE.data?.clients.find((row) => (clientId ? row.id === clientId : clientKey && row.key === clientKey));
  const ownQueue = () => STATE.queue.filter((entry) => entry.sellerId === STATE.data?.seller.id);

  async function refresh() {
    const data = await api('/bootstrap');
    STATE.data = data;
    STATE.lastRefresh = Date.now();
    // Lo que sigue en la bandeja de salida todavía no lo sabe el servidor.
    for (const entry of ownQueue()) applyLocally(entry);
    saveData();
    if (STATE.client) setClient(data.clients.find((client) => refOf(client) === refOf(STATE.client) || client.id === STATE.client.id) || null);
    paintBrand();
    for (const lines of Object.values(STATE.carts)) {
      // En el mismo arreglo: puede haber una hoja de cobro abierta sobre él.
      for (let index = lines.length - 1; index >= 0; index -= 1) if (!productById(lines[index].productId)) lines.splice(index, 1);
    }
    saveCarts();
  }

  /** Refleja en pantalla un registro que aún no llega al servidor. */
  function applyLocally(entry) {
    const { data } = STATE;
    if (entry.type === 'client' && !data.clients.some((client) => client.key === entry.body.key)) {
      data.clients = [...data.clients, { id: null, lat: null, lng: null, ...entry.body }].sort((a, b) => a.name.localeCompare(b.name, 'es'));
    } else if (entry.type === 'order') {
      moveStock('warehouse', entry.body.items);
      if (entry.body.clientId) {
        const known = data.habits?.[entry.body.clientId];
        data.habits = { ...data.habits, [entry.body.clientId]: { usual: entry.body.items, ...known, lastDay: isoOf(new Date(entry.body.takenAt)), lastTotal: entry.view.total, last: entry.body.items } };
      }
    } else if (entry.type === 'sale' && entry.body.orderId) {
      const order = orderById(entry.body.orderId);
      if (order) order.status = 'sending';
    } else if (entry.type === 'sale') {
      moveStock('stock', entry.body.items);
    } else if (entry.type === 'fail') {
      const order = orderById(entry.orderId);
      if (order) order.failNote = entry.body.reason;
    }
  }

  function moveStock(field, items) {
    for (const item of items) {
      const product = productById(item.productId);
      if (product && product[field] !== null) product[field] = round(product[field] - item.qty, 3);
    }
  }

  const productById = (id) => STATE.data?.products.find((product) => product.id === id);
  const orderById = (id) => STATE.data?.orders?.find((order) => order.id === id);
  const lineKey = (line) => `${line.productId}:${line.variantId || 0}`;
  const cart = () => STATE.carts[STATE.mode];
  const saveCarts = () => write('carts', STATE.carts);
  function setClient(client) {
    STATE.client = client;
    write('client', client);
  }

  const canSellNow = () => STATE.data.seller.salesMode !== 'orders';
  const isAssigned = () => STATE.data.seller.stockMode === 'assigned';
  /** Para pedir, todo el catálogo del almacén; para vender en el momento, lo que hay a la mano. */
  function offered() {
    if (STATE.mode === 'order') return STATE.data.products.filter((product) => product.orderable !== false);
    return STATE.data.products.filter((product) => !isAssigned() || product.stock > 0);
  }

  const inCart = (productId) => round(cart().filter((line) => line.productId === productId).reduce((sum, line) => sum + line.qty, 0), 3);
  const linesTotal = (lines) => round(lines.reduce((sum, line) => sum + line.price * line.qty, 0));
  const linesCount = (lines) => lines.reduce((sum, line) => sum + (isBulk(line) || isBulk(productById(line.productId)) ? 1 : line.qty), 0);

  function setLineQty(product, variant, quantity) {
    const lines = cart();
    const key = `${product.id}:${variant?.id || 0}`;
    const index = lines.findIndex((line) => lineKey(line) === key);
    let next = isBulk(product) ? round(quantity, 3) : Math.floor(quantity);
    if (!(next > 0)) next = 0;
    next = Math.min(next, 9999);
    // Lo que trae encima tiene tope; un pedido puede pasarse y el almacén decide cuánto surte.
    if (STATE.mode === 'sale' && isAssigned() && product.stock !== null) {
      const others = inCart(product.id) - (index >= 0 ? lines[index].qty : 0);
      const limit = Math.max(0, round(product.stock - others, 3));
      if (next > limit) {
        next = limit;
        toast(`Sólo traes ${qtyText(product.stock)} de ${product.name}`, true);
      }
    }
    if (!next) {
      if (index >= 0) lines.splice(index, 1);
    } else if (index >= 0) {
      lines[index].qty = next;
    } else {
      lines.push({
        productId: product.id, variantId: variant?.id || null, qty: next, unit: product.unit,
        price: variant ? variant.price : product.price,
        name: variant ? `${product.name} (${variant.name})` : product.name,
      });
    }
    saveCarts();
  }

  function addProduct(product) {
    if (product.variants.length) { openVariants(product); return; }
    if (isBulk(product)) { openQuantity(product, null); return; }
    setLineQty(product, null, inCart(product.id) + 1);
    navigator.vibrate?.(10);
    paintCart();
  }

  // ───────────── Bandeja de salida ─────────────

  const SEND = {
    client: (entry) => ['/clients', entry.body],
    order: (entry) => ['/orders', entry.body],
    sale: (entry) => ['/sales', entry.body],
    fail: (entry) => [`/orders/${entry.orderId}/fail`, entry.body],
  };

  let draining = null;
  /** Envía lo pendiente en orden. Devuelve cuántos registros llegaron. */
  function sync(options) {
    const previous = draining || Promise.resolve();
    const run = previous.catch(() => {}).then(() => drain(options));
    draining = run;
    return run.finally(() => { if (draining === run) { draining = null; paintStatus(); } });
  }

  async function drain({ retry = false } = {}) {
    if (STATE.loggedOut || !STATE.data) return 0;
    let sent = 0;
    for (const entry of ownQueue()) {
      if (entry.error && !retry) continue;
      const [path, body] = SEND[entry.type](entry);
      try {
        // El primer intento es en vivo; si se queda en el teléfono viaja marcado con su hora real.
        entry.result = await api(path, { method: 'POST', body: entry.live ? { ...body, offline: false } : body, timeout: entry.live ? 9000 : 20000 });
        STATE.queue = STATE.queue.filter((row) => row !== entry);
        entry.sent = true;
        sent += 1;
      } catch (error) {
        if (error.offline || error.status === 401) {
          STATE.queue.forEach((row) => { delete row.live; });
          break;
        }
        entry.error = error.message;
      } finally {
        delete entry.live;
        saveQueue();
      }
    }
    return sent;
  }
  function saveQueue() {
    return write('queue', STATE.queue.map(({ result, live, ...entry }) => entry));
  }

  /** Guarda primero en el teléfono y luego intenta enviar: si la app se cierra, no se pierde nada. */
  function enqueue(type, body, extra = {}) {
    const entry = { id: newKey(), type, sellerId: STATE.data.seller.id, body, error: '', live: navigator.onLine, ...extra };
    STATE.queue.push(entry);
    if (saveQueue()) return entry;
    STATE.queue.pop();
    toast('El teléfono no tiene espacio para guardar. Libera espacio y vuelve a intentar.', true);
    return null;
  }

  /** Registra algo que conviene confirmar en el momento (cobros). Si el servidor lo rechaza, no se guarda. */
  async function submitNow(type, body, extra) {
    const entry = enqueue(type, body, extra);
    if (!entry) return { failed: true };
    if (entry.live) await sync();
    if (entry.error) {
      STATE.queue = STATE.queue.filter((row) => row !== entry);
      saveQueue();
      return { failed: true, error: entry.error };
    }
    applyLocally(entry);
    saveData();
    return { sent: Boolean(entry.sent), result: entry.result };
  }

  async function syncAndRefresh(options) {
    const sent = await sync(options).catch(() => 0);
    if (sent) {
      STATE.report = null;
      await refresh().catch(() => {});
      if (!sheetRoot.innerHTML && !STATE.loggedOut) renderTab();
    }
    return sent;
  }

  // ───────────── Pantalla principal ─────────────

  function tabs() {
    const carried = STATE.data.orders.filter((order) => order.status === 'loaded').length;
    return [
      ['sell', 'note', canSellNow() ? 'Vender' : 'Levantar'],
      ['orders', 'truck', 'Pedidos', carried],
      ...(canSellNow() || STATE.data.products.some((product) => isAssigned() && product.stock > 0) ? [['stock', 'box', 'Mercancía']] : []),
      ['sales', 'chart', 'Mi día'],
      ['account', 'user', 'Cuenta'],
    ];
  }

  function statusHtml() {
    const queue = ownQueue();
    const stuck = queue.filter((entry) => entry.error).length;
    const pending = queue.length - stuck;
    if (stuck) return `<button type="button" class="status bad" data-action="outbox">${icon('warn')}<span><b>${plural(stuck, 'registro necesita', 'registros necesitan')} que lo revises</b>Toca para ver qué pasó.</span></button>`;
    if (!STATE.online) return `<button type="button" class="status off" data-action="outbox">${icon('offline')}<span><b>Sin internet, sigue trabajando</b>${pending ? `${plural(pending, 'registro espera en el teléfono y se envía solo.', 'registros esperan en el teléfono y se envían solos.')}` : 'Lo que captures se guarda y se envía solo.'}</span></button>`;
    if (pending) return `<button type="button" class="status busy" data-action="outbox">${icon('send')}<span><b>Enviando ${plural(pending, 'registro', 'registros')}</b>No cierres la app todavía.</span></button>`;
    return '';
  }
  const netHtml = () => `<span class="net ${STATE.online ? 'ok' : 'off'}"><i></i>${STATE.online ? 'En línea' : 'Sin internet'}</span>`;
  function paintStatus() {
    const host = $('#status');
    if (!host || !STATE.data) return;
    host.innerHTML = statusHtml();
    $('#net').innerHTML = netHtml();
  }

  function render() {
    if (!STATE.data) return;
    const { seller, business } = STATE.data;
    if (!canSellNow()) STATE.mode = 'order';
    app.innerHTML = `
      <header class="top"><div class="who-am-i"><b>${esc(business.name)}</b><span>${esc(seller.name)}</span></div><span id="net">${netHtml()}</span></header>
      <div id="status" aria-live="polite">${statusHtml()}</div>
      <main id="view"></main>
      <nav class="tabs" id="tabs"></nav>`;
    renderTab();
  }

  function renderTab() {
    const view = $('#view');
    if (!view) return;
    const list = tabs();
    if (!list.some(([key]) => key === STATE.tab)) STATE.tab = 'sell';
    $('#tabs').innerHTML = list.map(([key, name, label, badge]) => `<button type="button" data-tab="${key}" class="${STATE.tab === key ? 'on' : ''}" ${STATE.tab === key ? 'aria-current="page"' : ''}>${icon(name)}<span>${label}</span>${badge ? `<em>${badge}</em>` : ''}</button>`).join('');
    paintStatus();
    view.dataset.tab = STATE.tab;
    // Cada forma de trabajo tiene su color: que no se levante un pedido creyendo que se está cobrando.
    document.body.dataset.deck = STATE.tab === 'sell' ? STATE.mode : 'order';
    $('meta[name="theme-color"]').content = getComputedStyle(document.body).getPropertyValue('--deck').trim();
    document.documentElement.style.setProperty('--top', `${$('.top').offsetHeight}px`);
    ({ sell: renderSell, orders: renderOrders, stock: renderStock, sales: renderSales, account: renderAccount })[STATE.tab](view);
  }

  // ── Levantar pedido / vender ──

  const ordering = () => STATE.mode === 'order';
  const habitOf = (client) => (client?.id && STATE.data.habits?.[client.id]) || null;
  const tint = (seed) => `t${(typeof seed === 'number' ? seed : [...String(seed)].reduce((sum, letter) => sum + letter.charCodeAt(0), 0)) % 6}`;
  const face = (client) => `<span class="mark ${tint(client.name)}">${initial(client.name)}</span>`;
  const todayQueue = (...types) => ownQueue().filter((entry) => types.includes(entry.type) && isoOf(new Date(entry.body.takenAt || entry.body.soldAt)) === isoDay());
  const tally = (totals) => ({ count: totals.length, total: round(totals.reduce((sum, value) => sum + Number(value || 0), 0)) });

  function agoText(day) {
    const days = Math.round((new Date(`${isoDay()}T12:00:00`) - new Date(`${day}T12:00:00`)) / 86400000);
    if (days <= 0) return 'hoy';
    if (days === 1) return 'ayer';
    return days < 45 ? `hace ${days} días` : `hace ${Math.round(days / 30)} meses`;
  }

  /** Lo que lleva hoy, contando lo que sigue en el teléfono. */
  function todayDone() {
    if (ordering()) {
      const stamp = isoDay().split('-').reverse().join('/');
      return tally([
        ...STATE.data.orders.filter((order) => order.status !== 'cancelled' && String(order.takenAt).startsWith(stamp)).map((order) => order.orderedTotal),
        ...todayQueue('order').map((entry) => entry.view.total),
      ]);
    }
    const saved = STATE.data.today;
    const waiting = tally(todayQueue('sale').map((entry) => entry.ticket?.total));
    const fresh = saved && isoOf(new Date(STATE.data.syncedAt)) === isoDay();
    return { count: waiting.count + (fresh ? saved.count : 0), total: round(waiting.total + (fresh ? saved.total : 0)) };
  }

  function helloHtml() {
    const hour = new Date().getHours();
    const name = STATE.data.seller.name.trim().split(/\s+/)[0];
    const { count, total } = todayDone();
    const having = (status) => STATE.data.orders.filter((order) => order.status === status).length;
    const todo = [[having('loaded'), 'truck', 'por entregar', 'por entregar'], [having('ready'), 'box', 'listo en almacén', 'listos en almacén']].filter(([rows]) => rows);
    return `<div class="hello"><h1>${hour < 12 ? 'Buenos días' : hour < 19 ? 'Buenas tardes' : 'Buenas noches'}, ${esc(name.charAt(0).toUpperCase() + name.slice(1))}</h1>
      <p>${count
    ? `Hoy llevas <b>${ordering() ? plural(count, 'pedido', 'pedidos') : plural(count, 'venta', 'ventas')}</b> por <b>${money(total)}</b>.`
    : ordering() ? 'Todavía no levantas pedidos hoy.' : 'Todavía no registras ventas hoy.'}</p>
      ${todo.length ? `<div class="todo">${todo.map(([rows, name2, one, many]) => `<button type="button" data-tab="orders">${icon(name2)}${plural(rows, one, many)}</button>`).join('')}</div>` : ''}</div>`;
  }

  function clientHtml() {
    const { client } = STATE;
    if (client) {
      const habit = habitOf(client);
      const links = `${mapLink(client)}${callLink(client)}`;
      return `<div class="client-card">
        <div class="client-main">${face(client)}<div><small>${ordering() ? 'Pedido para' : 'Le vendes a'}</small><b>${esc(client.name)}</b><span>${esc(client.address || client.contact || 'Sin dirección registrada')}</span></div>
          <button type="button" class="swap" data-action="client">Cambiar</button></div>
        ${habit || links ? `<div class="client-more"><span>${habit ? `Última vez ${agoText(habit.lastDay)}, <b>${money(habit.lastTotal)}</b>` : 'Todavía no te ha comprado'}</span>${links}</div>` : ''}</div>`;
    }
    const { clients } = STATE.data;
    // Primero los recién dados de alta y los que compraron hace poco.
    const recent = clients.map((row) => [row.id ? habitOf(row)?.lastDay || '' : '9999', row]).sort(([a], [b]) => b.localeCompare(a)).slice(0, 10).map(([, row]) => row);
    return `<div class="who"><div class="who-head"><b>${ordering() ? '¿Quién te va a pedir?' : '¿A quién le vendes?'}</b>${clients.length ? `<button type="button" data-action="client">Ver todos (${clients.length})</button>` : ''}</div>
      <div class="faces"><button type="button" data-action="new-client"><span class="mark new">${icon('plus')}</span>Nuevo negocio</button>${recent.map((row) => `<button type="button" data-pick="${esc(refOf(row))}">${face(row)}${esc(row.name)}</button>`).join('')}</div>
      ${ordering() ? '' : '<p>Si no eliges a nadie queda como venta al público.</p>'}</div>`;
  }

  /** De lo que suele llevar el cliente, lo que hoy sí se le puede ofrecer. */
  function habitLines(rows) {
    const products = new Map(offered().map((product) => [product.id, product]));
    return (rows || []).map((row) => {
      const product = products.get(row.productId);
      const variant = row.variantId ? product?.variants.find((item) => item.id === row.variantId) : null;
      return product && (row.variantId ? variant : !product.variants.length) ? { ...row, product, variant } : null;
    }).filter(Boolean);
  }

  function usualHtml() {
    const habit = habitOf(STATE.client);
    const usual = habitLines(habit?.usual);
    if (!usual.length) return '';
    const last = habitLines(habit.last);
    return `<section class="usual"><div class="usual-head"><h2>Lo que suele pedir</h2>${last.length > 1 ? `<button type="button" data-action="again">${icon('repeat')}Repetir lo último</button>` : ''}</div>
      <div class="strip">${usual.map(({ product, variant, qty }) => `<button type="button" class="habit" data-usual="${product.id}:${variant?.id || 0}" data-qty="${qty}">${thumb(product)}<span><b>${esc(product.name)}${variant ? ` (${esc(variant.name)})` : ''}</b><small></small></span></button>`).join('')}</div></section>`;
  }

  function addUsual(rows, note) {
    let added = 0;
    for (const { product, variant, qty } of rows) {
      if (cart().some((line) => lineKey(line) === `${product.id}:${variant?.id || 0}`)) continue;
      setLineQty(product, variant, qty);
      added += 1;
    }
    navigator.vibrate?.(10);
    paintCart();
    if (note) toast(added ? `Se agregaron ${plural(added, 'producto', 'productos')}` : 'Ya están en el pedido');
  }

  function renderSell(view) {
    const canScan = 'BarcodeDetector' in window && navigator.mediaDevices?.getUserMedia;
    const used = new Set(offered().map((product) => product.categoryId));
    const categories = STATE.data.categories.filter((category) => used.has(category.id));
    view.innerHTML = `
      <div class="shop">
        <section class="deck ${STATE.client ? 'busy' : ''}">
          ${helloHtml()}
          ${canSellNow() ? `<div class="switch" role="group" aria-label="Qué vas a hacer">
            <button type="button" data-mode="order" class="${ordering() ? 'on' : ''}" aria-pressed="${ordering()}">${icon('note')}<span><b>Levantar pedido</b><small>Se surte en almacén</small></span></button>
            <button type="button" data-mode="sale" class="${ordering() ? '' : 'on'}" aria-pressed="${!ordering()}">${icon('cash')}<span><b>Vender ahora</b><small>${isAssigned() ? 'De lo que traes' : 'Entregas y cobras'}</small></span></button>
          </div>` : ''}
          ${clientHtml()}
        </section>
        ${usualHtml()}
        <div class="finder">
          <div class="search">
            ${icon('search')}<input id="search" type="search" placeholder="Buscar producto o código" aria-label="Buscar producto o código" value="${esc(STATE.search)}" enterkeyhint="search" autocomplete="off" />
            ${canScan ? `<button type="button" data-action="scan" aria-label="Escanear código de barras">${icon('scan')}</button>` : ''}
            <button type="button" id="layout" class="plain" data-action="layout"></button>
          </div>
          ${categories.length > 1 ? `<div class="chips">${[{ id: 'all', name: 'Todo' }, ...categories].map((category) => `<button type="button" data-category="${category.id}" class="${String(STATE.category) === String(category.id) ? 'on' : ''}">${esc(category.name)}</button>`).join('')}</div>` : ''}
        </div>
        <div id="catalog"></div>
      </div>
      <aside id="note" class="note" aria-label="${ordering() ? 'Pedido' : 'Venta'} en curso"></aside>
      <div id="cartBar"></div>`;
    const search = $('#search', view);
    search.addEventListener('input', () => { STATE.search = search.value; renderCatalog(); });
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (addByCode(search.value.trim())) { search.value = ''; STATE.search = ''; renderCatalog(); }
    });
    paintLayout();
    renderCatalog();
  }

  function paintLayout() {
    const button = $('#layout');
    const next = STATE.layout === 'grid' ? 'list' : 'grid';
    button.innerHTML = icon(next);
    button.setAttribute('aria-label', next === 'list' ? 'Ver en lista' : 'Ver con fotos grandes');
    $('#catalog').className = `catalog ${STATE.layout}`;
  }

  function addByCode(code) {
    const product = code && offered().find((row) => row.barcode && row.barcode === code);
    if (!product) return false;
    addProduct(product);
    toast(product.name);
    return true;
  }

  function filtered() {
    const words = plain(STATE.search).split(/\s+/).filter(Boolean);
    return offered().filter((product) => {
      if (STATE.category !== 'all' && String(product.categoryId) !== String(STATE.category)) return false;
      const text = plain(`${product.name} ${product.brand} ${product.presentation}`);
      return words.every((word) => text.includes(word)) || product.barcode === STATE.search.trim();
    });
  }

  function stockLabel(product, quantity) {
    if (ordering()) {
      if (product.warehouse === null) return '';
      if (product.warehouse <= 0) return '<span class="stock none">Agotado en almacén</span>';
      if (quantity > product.warehouse) return `<span class="stock low">Sólo hay ${qtyText(product.warehouse)}</span>`;
      return `<span class="stock">${qtyText(product.warehouse)} en almacén</span>`;
    }
    if (product.stock === null) return '';
    if (product.stock <= 0) return '<span class="stock none">Sin existencia</span>';
    return `<span class="stock">${isAssigned() ? 'Traes' : 'Hay'} ${qtyText(product.stock)}</span>`;
  }

  const letters = (name) => esc([...String(name || '?').trim()].slice(0, 2).join(''));
  const thumb = (product) => {
    const empty = `<span class="ph ${tint(Number(product.id) || 0)}">${letters(product.name)}</span>`;
    return product.image ? `<img src="${esc(product.image)}" alt="" loading="lazy" onerror="this.outerHTML='${esc(empty)}'" />` : empty;
  };

  function controlHtml(product, quantity) {
    if (product.variants.length || isBulk(product)) {
      return `<button type="button" class="add ${quantity ? 'has' : ''}" data-add="${product.id}" aria-label="Agregar ${esc(product.name)}">${quantity ? `${qtyText(quantity)}${isBulk(product) ? ` ${unitText(product.unit)}` : ''}` : icon('plus')}</button>`;
    }
    if (!quantity) return `<button type="button" class="add" data-add="${product.id}" aria-label="Agregar ${esc(product.name)}">${icon('plus')}</button>`;
    return `<div class="stepper"><button type="button" data-step="-1" data-id="${product.id}" aria-label="Quitar uno">${icon(quantity > 1 ? 'minus' : 'trash')}</button><button type="button" class="num" data-type="${product.id}" aria-label="Escribir cantidad">${qtyText(quantity)}</button><button type="button" data-step="1" data-id="${product.id}" aria-label="Agregar uno">${icon('plus')}</button></div>`;
  }

  function renderCatalog() {
    const host = $('#catalog');
    if (!host) return;
    const rows = filtered();
    host.classList.toggle('no-photos', !rows.some((product) => product.image));
    host.innerHTML = rows.length ? rows.slice(0, 150).map((product) => `<article class="card" data-card="${product.id}">
        <button type="button" class="shot" data-add="${product.id}" tabindex="-1" aria-hidden="true">${thumb(product)}</button>
        <div class="what"><b>${esc(product.name)}</b>${product.presentation ? `<small>${esc(product.presentation)}</small>` : ''}<strong>${money(product.price)}${isBulk(product) ? `<i> / ${unitText(product.unit)}</i>` : ''}</strong><div class="stock-slot"></div></div>
        <div class="ctl"></div></article>`).join('') + (rows.length > 150 ? '<p class="hint">Hay más productos: usa el buscador.</p>' : '') : `<div class="empty">${icon('box')}<p>${STATE.search
      ? `Nada coincide con “${esc(STATE.search)}”.`
      : STATE.mode === 'sale' && isAssigned() ? 'No traes mercancía suelta para vender. Levanta un pedido o pide que te carguen.' : 'Todavía no hay productos a la venta.'}</p></div>`;
    paintCart();
  }

  /** Renglón del ticket en curso: se ajusta ahí mismo, sin volver al catálogo. */
  function cartLine(line, index) {
    const product = productById(line.productId) || { id: line.productId, name: line.name };
    const bulk = isBulk(line) || isBulk(product);
    return `<div class="line buy">${thumb(product)}<span><b>${esc(line.name)}</b><small>${bulk ? `${qtyText(line.qty)} ${unitText(line.unit)} × ` : ''}${money(line.price)}${bulk ? '' : ' c/u'}</small></span>
      <div class="line-end"><em>${money(line.qty * line.price)}</em>${bulk
    ? `<button type="button" class="link" data-line="${index}" data-by="all">Quitar</button>`
    : `<div class="stepper mini"><button type="button" data-line="${index}" data-by="-1" aria-label="${line.qty > 1 ? 'Uno menos' : 'Quitar'}">${icon(line.qty > 1 ? 'minus' : 'trash')}</button><span>${qtyText(line.qty)}</span><button type="button" data-line="${index}" data-by="1" aria-label="Uno más">${icon('plus')}</button></div>`}</div></div>`;
  }

  function changeLine(index, by) {
    const line = cart()[index];
    const product = line && productById(line.productId);
    if (!product) return;
    const variant = line.variantId ? product.variants.find((row) => row.id === line.variantId) || { id: line.variantId, name: '', price: line.price } : null;
    setLineQty(product, variant, by === 'all' ? 0 : line.qty + Number(by));
    paintCart();
    sheetPaint?.();
  }

  let shownUnits = 0;
  /** Pone al día lo elegido sin volver a dibujar el catálogo: ni parpadean las fotos ni se mueve la pantalla. */
  function paintCart() {
    const host = $('#cartBar');
    if (!host) return;
    for (const node of app.querySelectorAll('[data-card]')) {
      const product = productById(Number(node.dataset.card));
      const quantity = product ? inCart(product.id) : 0;
      if (!product || node.dataset.qty === String(quantity)) continue;
      const slot = $('.ctl', node);
      const focused = slot.contains(document.activeElement);
      node.dataset.qty = quantity;
      node.classList.toggle('picked', quantity > 0);
      slot.innerHTML = controlHtml(product, quantity);
      $('.stock-slot', node).innerHTML = stockLabel(product, quantity);
      if (focused) [...slot.querySelectorAll('button')].pop().focus({ preventScroll: true });
    }
    const lines = cart();
    for (const node of app.querySelectorAll('[data-usual]')) {
      const line = lines.find((row) => lineKey(row) === node.dataset.usual);
      const unit = productById(Number(node.dataset.usual.split(':')[0]))?.unit;
      node.classList.toggle('picked', Boolean(line));
      $('small', node).innerHTML = line ? `${icon('check')}${qtyText(line.qty)} en ${ordering() ? 'el pedido' : 'la venta'}` : `Agregar ${qtyText(node.dataset.qty)}${isBulk({ unit }) ? ` ${unitText(unit)}` : ''}`;
    }
    const units = linesCount(lines);
    const label = ordering() ? 'Revisar pedido' : 'Cobrar';
    const pieces = plural(qtyText(units), 'pieza', 'piezas');
    host.innerHTML = lines.length
      ? `<button type="button" class="cart-bar ${units > shownUnits ? 'bump' : ''}" data-action="checkout"><i>${qtyText(units)}</i><span><b>${money(linesTotal(lines))}</b><small>${esc(STATE.client?.name || pieces)}</small></span><em>${label}${icon('next')}</em></button>`
      : '';
    shownUnits = units;
    $('#note').innerHTML = `<div class="note-head"><b>${ordering() ? 'Pedido' : 'Venta'}</b><span>${esc(STATE.client?.name || (ordering() ? 'Sin negocio todavía' : 'Venta al público'))}</span>${lines.length ? '<button type="button" data-action="empty">Vaciar</button>' : ''}</div>
      ${lines.length ? `<div class="note-lines">${lines.map(cartLine).join('')}</div>
        <div class="note-foot"><div class="ticket-total"><span>${pieces}</span><b>${money(linesTotal(lines))}</b></div>
          <button type="button" class="btn primary big" data-action="checkout">${label}${icon('next')}</button></div>`
    : `<div class="empty">${icon('note')}<p>Toca un producto y aquí se va armando ${ordering() ? 'el pedido' : 'la venta'}.</p></div>`}`;
  }

  // ── Hojas emergentes ──

  let sheetCleanup = null;
  // Vuelve a dibujar la hoja abierta cuando cambia el ticket en curso.
  let sheetPaint = null;
  function openSheet(html, { title = '' } = {}) {
    closeSheet();
    sheetRoot.innerHTML = `<div class="sheet-bg"><div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet-head"><b>${esc(title)}</b><button type="button" data-close aria-label="Cerrar">${icon('close')}</button></div>
      <div class="sheet-body">${html}</div></div></div>`;
    const background = sheetRoot.firstElementChild;
    background.addEventListener('click', (event) => {
      if (event.target === background || event.target.closest('[data-close]')) closeSheet();
    });
    return $('.sheet-body', background);
  }
  function closeSheet() {
    sheetCleanup?.();
    sheetCleanup = null;
    sheetPaint = null;
    sheetRoot.innerHTML = '';
  }
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && sheetRoot.innerHTML) closeSheet(); });

  function openVariants(product) {
    const body = openSheet(`<div class="options">${product.variants.map((variant) => `<button type="button" data-variant="${variant.id}"><span>${esc(variant.name)}</span><b>${money(variant.price)}</b></button>`).join('')}</div>`, { title: product.name });
    body.addEventListener('click', (event) => {
      const button = event.target.closest('[data-variant]');
      if (button) openQuantity(product, product.variants.find((row) => row.id === Number(button.dataset.variant)));
    });
  }

  function openQuantity(product, variant) {
    const current = cart().find((line) => lineKey(line) === `${product.id}:${variant?.id || 0}`)?.qty || '';
    const price = variant ? variant.price : product.price;
    const body = openSheet(`
      <form id="qtyForm">
        <div class="qty-head">${thumb(product)}<span><b>${money(price)}${isBulk(product) ? ` / ${unitText(product.unit)}` : ' c/u'}</b>${stockLabel(product, 0)}</span></div>
        <label>Cantidad en ${unitText(product.unit)}<input id="qtyInput" class="huge" inputmode="decimal" type="number" min="0" step="${isBulk(product) ? '0.001' : '1'}" value="${current || (isBulk(product) ? '' : 1)}" required /></label>
        <div class="chips wrap even">${(isBulk(product) ? [0.5, 1, 2, 5] : [6, 12, 24, 48]).map((count) => `<button type="button" data-count="${count}">${count === 0.5 ? '½' : count}</button>`).join('')}</div>
        <button class="btn primary big" type="submit"></button>
      </form>`, { title: variant ? `${product.name} (${variant.name})` : product.name });
    const input = $('#qtyInput', body);
    const total = () => { $('[type="submit"]', body).textContent = Number(input.value) > 0 ? `Listo, ${money(Number(input.value) * price)}` : current ? 'Quitar' : 'Listo'; };
    total();
    input.focus();
    input.select();
    input.addEventListener('input', total);
    body.addEventListener('click', (event) => {
      const button = event.target.closest('[data-count]');
      if (button) { input.value = button.dataset.count; total(); }
    });
    $('#qtyForm', body).addEventListener('submit', (event) => {
      event.preventDefault();
      setLineQty(product, variant, Number(input.value));
      closeSheet();
      paintCart();
    });
  }

  async function openScanner() {
    const body = openSheet('<video id="scanVideo" autoplay playsinline muted></video><p class="hint">Apunta al código de barras.</p>', { title: 'Escanear' });
    let stream = null;
    let timer = null;
    sheetCleanup = () => {
      clearInterval(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = $('#scanVideo', body);
      if (!video?.isConnected) { stream.getTracks().forEach((track) => track.stop()); return; }
      video.srcObject = stream;
      const detector = new window.BarcodeDetector();
      timer = setInterval(async () => {
        const codes = await detector.detect(video).catch(() => []);
        const code = codes[0]?.rawValue;
        if (!code || !video.isConnected) return;
        clearInterval(timer);
        closeSheet();
        if (!addByCode(code)) toast(`No encontré el código ${code}`, true);
        renderCatalog();
      }, 300);
    } catch {
      closeSheet();
      toast('No se pudo usar la cámara', true);
    }
  }

  // ── Negocios de la ruta ──

  function pickClient(client, next) {
    setClient(client);
    closeSheet();
    renderTab();
    next?.();
  }

  function openClients(onPick) {
    const body = openSheet(`
      <button type="button" class="btn primary big" data-new-client>${icon('plus')} Dar de alta un negocio</button>
      <input id="clientSearch" type="search" placeholder="Buscar en tu ruta" aria-label="Buscar en tu ruta" autocomplete="off" />
      <div class="options" id="clientList"></div>`, { title: ordering() ? '¿Quién te va a pedir?' : '¿A quién le vendes?' });
    const list = $('#clientList', body);
    const pick = (client) => pickClient(client, onPick);
    const paint = (term = '') => {
      const rows = STATE.data.clients.filter((client) => plain(`${client.name} ${client.contact} ${client.phone} ${client.address}`).includes(plain(term)));
      list.innerHTML = (STATE.mode === 'sale' ? '<button type="button" data-client=""><span>Venta al público<small>Sin registrar el negocio</small></span></button>' : '')
        + rows.slice(0, 200).map((client) => {
          const habit = habitOf(client);
          return `<div class="option"><button type="button" data-client="${esc(refOf(client))}">${face(client)}<span>${esc(client.name)}<small>${esc([client.contact, client.address || client.phone].filter(Boolean).join(', '))}</small>${habit ? `<small class="last">Última vez ${agoText(habit.lastDay)}</small>` : ''}</span></button>${mapLink(client)}</div>`;
        }).join('')
        + (!rows.length && term ? '<div class="empty"><p>No está en tu ruta. Dalo de alta arriba.</p></div>' : '');
    };
    paint();
    $('#clientSearch', body).addEventListener('input', (event) => paint(event.target.value));
    body.addEventListener('click', (event) => {
      if (event.target.closest('[data-new-client]')) { openClientForm($('#clientSearch', body).value, pick); return; }
      const button = event.target.closest('[data-client]');
      if (button) pick(STATE.data.clients.find((client) => refOf(client) === button.dataset.client) || null);
    });
  }

  const mapLink = (place) => {
    const query = place.lat !== null && place.lat !== undefined ? `${place.lat},${place.lng}` : place.address;
    return query ? `<a class="round" href="https://www.google.com/maps?q=${encodeURIComponent(query)}" target="_blank" rel="noopener" aria-label="Ver en el mapa">${icon('pin')}</a>` : '';
  };
  const callLink = (place) => (place.phone ? `<a class="round" href="tel:${esc(place.phone.replace(/[^\d+]/g, ''))}" aria-label="Llamar">${icon('phone')}</a>` : '');

  function openClientForm(name, onSaved) {
    const body = openSheet(`
      <form id="clientForm">
        <label>Nombre del negocio<input name="shop" required minlength="2" maxlength="120" value="${esc(name || '')}" /></label>
        <label>Quién atiende<input name="contact" maxlength="100" placeholder="Opcional" /></label>
        <label>Teléfono o WhatsApp<input name="phone" type="tel" maxlength="30" placeholder="Opcional" /></label>
        <label>Dirección o referencia<input name="address" maxlength="240" placeholder="Opcional" /></label>
        <button type="button" class="btn" id="gpsButton">${icon('pin')} Guardar esta ubicación</button>
        <button class="btn primary big" type="submit">Guardar negocio</button>
      </form>`, { title: 'Nuevo negocio' });
    const position = { lat: null, lng: null };
    $('#gpsButton', body).addEventListener('click', (event) => {
      const button = event.currentTarget;
      if (!navigator.geolocation) { toast('Este teléfono no permite ubicación', true); return; }
      button.textContent = 'Ubicando…';
      navigator.geolocation.getCurrentPosition((found) => {
        position.lat = found.coords.latitude;
        position.lng = found.coords.longitude;
        button.innerHTML = `${icon('check')} Ubicación guardada`;
      }, () => { button.innerHTML = `${icon('pin')} Guardar esta ubicación`; toast('No se pudo obtener la ubicación', true); }, { enableHighAccuracy: true, timeout: 15000 });
    });
    $('#clientForm', body).addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const entry = enqueue('client', {
        key: newKey(), name: form.shop.value.trim(), contact: form.contact.value.trim(), phone: form.phone.value.trim(), address: form.address.value.trim(), ...position,
      });
      if (!entry) return;
      applyLocally(entry);
      saveData();
      onSaved(STATE.data.clients.find((client) => client.key === entry.body.key));
      syncAndRefresh();
    });
  }

  // ── Revisar y mandar el pedido ──

  const asItems = (lines) => lines.map((line) => ({ productId: line.productId, variantId: line.variantId, qty: line.qty }));

  /** Total exacto del servidor (promociones). Sin internet se usa el del catálogo guardado. */
  async function quote(lines) {
    if (!navigator.onLine) return linesTotal(lines);
    try {
      return (await api('/quote', { method: 'POST', body: { items: asItems(lines) }, timeout: 7000 })).total;
    } catch (error) {
      if (!error.offline && error.status !== 401) toast(error.message, true);
      return linesTotal(lines);
    }
  }

  function calendarHtml(month, selected) {
    const [year, number] = month.split('-').map(Number);
    // La semana empieza en lunes.
    const blanks = (new Date(year, number - 1, 1).getDay() + 6) % 7;
    const today = isoDay();
    const title = new Intl.DateTimeFormat('es-MX', { month: 'long', year: 'numeric' }).format(new Date(year, number - 1, 1));
    const days = Array.from({ length: new Date(year, number, 0).getDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);
    return `<div class="cal"><div class="cal-head"><button type="button" data-month="-1" aria-label="Mes anterior" ${month <= today.slice(0, 7) ? 'disabled' : ''}>${icon('back')}</button><b>${title}</b><button type="button" data-month="1" aria-label="Mes siguiente">${icon('next')}</button></div>
      <div class="cal-grid">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((day) => `<i>${day}</i>`).join('')}${'<span></span>'.repeat(blanks)}${days.map((day) => `<button type="button" data-day="${day}" class="${day === selected ? 'on' : ''} ${day === today ? 'today' : ''}" aria-label="${esc(new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(`${day}T12:00:00`)))}" ${day < today ? 'disabled' : ''}>${Number(day.slice(8))}</button>`).join('')}</div></div>`;
  }

  const QUICK_NOTES = ['Entregar en la mañana', 'Entregar en la tarde', 'Llamar antes de ir', 'Llevar cambio'];

  /** Total con promociones: se pide cuando el vendedor deja de mover cantidades. */
  function quoter(isOpen, onTotal) {
    let turn = 0;
    return (wait = 450) => {
      const mine = ++turn;
      setTimeout(async () => {
        if (mine !== turn || !isOpen()) return;
        const total = await quote(cart());
        if (mine === turn && isOpen()) onTotal(total);
      }, wait);
    };
  }
  const totalHtml = (total) => {
    const saved = round(linesTotal(cart()) - total);
    return `<span>${saved > 0 ? `Total<small>Con promoción, ahorra ${money(saved)}</small>` : 'Total'}</span><b>${money(total)}</b>`;
  };

  function openOrderReview() {
    if (!STATE.client) { openClients(openOrderReview); return; }
    const review = { date: isoDay(1), notes: '', total: linesTotal(cart()), month: null };
    const body = openSheet('<div id="review"></div>', { title: 'Revisa el pedido' });
    const host = $('#review', body);
    const short = (day) => new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'short' }).format(new Date(`${day}T12:00:00`));
    const weekday = (day) => new Intl.DateTimeFormat('es-MX', { weekday: 'long' }).format(new Date(`${day}T12:00:00`));
    const paint = () => {
      const near = [[isoDay(), 'Hoy'], [isoDay(1), 'Mañana'], [isoDay(2), weekday(isoDay(2))]];
      const custom = !near.some(([day]) => day === review.date);
      host.innerHTML = `
        <div class="ticket">
          <div class="ticket-head">${face(STATE.client)}<span><b>${esc(STATE.client.name)}</b><small>${esc(STATE.client.address || STATE.client.phone || 'Sin dirección registrada')}</small></span></div>
          ${cart().map(cartLine).join('')}
        </div>
        <fieldset><legend>¿Cuándo se lo entregas?</legend>
          <div class="days">${near.map(([day, label]) => `<button type="button" data-day="${day}" class="${review.date === day ? 'on' : ''}" aria-pressed="${review.date === day}"><b>${label}</b><small>${short(day)}</small></button>`).join('')}
            <button type="button" data-calendar class="${custom ? 'on' : ''}" aria-expanded="${Boolean(review.month)}">${custom ? `<b>${weekday(review.date)}</b><small>${short(review.date)}</small>` : `${icon('calendar')}<small>Otro día</small>`}</button></div>
          ${review.month ? calendarHtml(review.month, review.date) : ''}</fieldset>
        <fieldset><legend>Nota para el almacén</legend>
          <div class="chips wrap">${QUICK_NOTES.map((text) => `<button type="button" data-quick="${text}" class="${review.notes.includes(text) ? 'on' : ''}">${text}</button>`).join('')}</div>
          <input id="orderNote" placeholder="Escribe otra indicación (opcional)" aria-label="Nota para el almacén" maxlength="200" value="${esc(review.notes)}" /></fieldset>
        <div class="sheet-foot"><div class="ticket-total">${totalHtml(review.total)}</div>
          <button type="button" class="btn primary big" data-send>${icon(STATE.online ? 'send' : 'check')} ${STATE.online ? 'Mandar al almacén' : 'Guardar pedido'}</button>
          ${STATE.online ? '' : '<p class="hint center">Sin internet: queda guardado en el teléfono y se manda solo cuando vuelva.</p>'}</div>`;
      $('#orderNote', host).addEventListener('input', (event) => { review.notes = event.target.value; });
    };
    const requote = quoter(() => host.isConnected, (total) => {
      review.total = total;
      $('.sheet-foot .ticket-total', host).innerHTML = totalHtml(total);
    });
    host.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button || button.dataset.line !== undefined) return;
      if (button.dataset.day) { review.date = button.dataset.day; review.month = null; } else if (button.hasAttribute('data-calendar')) review.month = review.month ? null : review.date.slice(0, 7);
      else if (button.dataset.month) {
        const [year, month] = review.month.split('-').map(Number);
        review.month = isoOf(new Date(year, month - 1 + Number(button.dataset.month), 1)).slice(0, 7);
      } else if (button.dataset.quick) {
        const parts = review.notes.split(', ').filter(Boolean);
        const text = button.dataset.quick;
        review.notes = (parts.includes(text) ? parts.filter((part) => part !== text) : [...parts, text]).join(', ').slice(0, 200);
      } else if (button.hasAttribute('data-send')) { sendOrder(review); return; } else return;
      paint();
      if (button.hasAttribute('data-calendar')) $('.cal', host)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    sheetPaint = () => {
      if (!cart().length) { closeSheet(); return; }
      review.total = linesTotal(cart());
      paint();
      requote();
    };
    paint();
    requote(0);
  }

  function sendOrder(review) {
    const lines = cart();
    if (!lines.length) return;
    const { client } = STATE;
    const entry = enqueue('order', {
      idempotencyKey: newKey(), clientId: client.id || null, clientKey: client.id ? null : client.key, items: asItems(lines),
      notes: review.notes, deliveryDate: review.date, quotedTotal: review.total, offline: true, takenAt: new Date().toISOString(),
    }, { view: { clientName: client.name, phone: client.phone || '', lines: lines.map((line) => ({ ...line })), total: review.total, deliveryDate: review.date, notes: review.notes } });
    if (!entry) return;
    applyLocally(entry);
    saveData();
    STATE.carts.order = [];
    saveCarts();
    setClient(null);
    STATE.search = '';
    renderTab();
    openOrderSent(entry);
    syncAndRefresh().then(() => { if (sheetRoot.querySelector(`[data-sent="${entry.id}"]`)) openOrderSent(entry); });
  }

  function openOrderSent(entry) {
    const order = entry.result?.order;
    const { view } = entry;
    const state = entry.error ? ['bad', 'warn', 'No lo aceptó el almacén', entry.error]
      : entry.sent ? ['ok', 'check', `Pedido ${order?.folio || ''} en el almacén`, 'Ya lo pueden imprimir y surtir. Te avisa aquí cuando esté listo.']
        : entry.live && STATE.online ? ['wait', 'send', 'Mandando el pedido…', 'Ya está guardado en el teléfono.']
          : ['wait', 'check', 'Pedido guardado', 'Se manda solo al volver el internet. Puedes seguir con el siguiente negocio.'];
    openSheet(`
      <div class="done ${state[0]}" data-sent="${entry.id}"><i>${icon(state[1])}</i><b>${esc(state[2])}</b><span>${esc(state[3])}</span></div>
      <div class="ticket"><div class="ticket-head">${face({ name: view.clientName })}<span><b>${esc(view.clientName)}</b><small>Entrega: ${esc(dayText(view.deliveryDate))}</small></span></div>
        <div class="ticket-total"><span>${plural(view.lines.length, 'producto', 'productos')}</span><b>${money(order?.total ?? view.total)}</b></div></div>
      ${entry.error ? `<button type="button" class="btn primary big" data-fix="${entry.id}">Corregir pedido</button>` : `
        <a class="btn big" target="_blank" rel="noopener" href="${esc(whatsapp(view.phone, orderText({ ...view, folio: order?.folio })))}">${icon('chat')} Mandar copia por WhatsApp</a>
        <button type="button" class="btn primary big" data-close>Siguiente negocio</button>`}`,
    { title: 'Pedido' });
  }

  function whatsapp(phone, text) {
    const digits = String(phone || '').replace(/\D/g, '');
    return `https://wa.me/${digits.length === 10 ? `52${digits}` : digits}?text=${encodeURIComponent(text)}`;
  }
  function orderText(order) {
    return [`*${STATE.data.business.name}*`, order.folio ? `Pedido ${order.folio}` : 'Tu pedido', `Para: ${order.clientName}`, '',
      ...order.lines.map((line) => `${qtyText(line.qty)} × ${line.name}: ${money(line.qty * line.price)}`), '',
      `*Total: ${money(order.total)}*`, `Entrega: ${dayText(order.deliveryDate)}`, `Te atiende: ${STATE.data.seller.name}`].join('\n');
  }

  // ── Mis pedidos ──

  const routeHtml = (status) => {
    const at = ROUTE.indexOf(status === 'sending' ? 'delivered' : status);
    return at < 0 ? '' : `<div class="route" aria-hidden="true">${ROUTE.map((_, index) => `<i class="${index < at ? 'past' : index === at ? 'now' : ''}"></i>`).join('')}</div>`;
  };

  function slipHtml(order) {
    const stage = order.status === 'sending' ? 'Entregado, por enviar' : STAGES[order.status];
    const lines = order.lines.filter((line) => line.qty > 0);
    const short = order.lines.some((line) => line.picked !== null && line.picked < line.ordered);
    const loaded = order.status === 'loaded';
    return `<article class="slip s-${order.status}">
      <div class="slip-stub"><b>${esc(order.folio)}</b><span>${esc(dayText(order.deliveryDate))}</span></div>
      <div class="slip-main">
        <div class="slip-top"><span><b>${esc(order.clientName)}</b><small>${esc(order.address || order.contact || '')}</small></span><strong>${money(order.total)}</strong></div>
        ${routeHtml(order.status)}
        <div class="slip-stage"><em>${esc(stage)}</em>${short && order.status !== 'cancelled' ? '<em class="warn">Va incompleto</em>' : ''}</div>
        <p>${esc(lines.slice(0, 3).map((line) => `${qtyText(line.qty)} ${line.name}`).join(', '))}${lines.length > 3 ? ` y ${lines.length - 3} más` : ''}</p>
        ${order.failNote && loaded ? `<p class="slip-note">${icon('warn')} No se entregó: ${esc(order.failNote)}</p>` : ''}
        ${order.status === 'cancelled' ? `<p class="slip-note">${esc(order.cancelNote)}</p>` : ''}
        <div class="slip-actions">${loaded
          ? `<button type="button" class="btn primary" data-deliver="${order.id}">Entregar</button>${mapLink(order)}${callLink(order)}<button type="button" class="round" data-order="${order.id}" aria-label="Más opciones">${icon('next')}</button>`
          : `<button type="button" class="btn small" data-order="${order.id}">Ver pedido</button>`}</div>
      </div></article>`;
  }

  function renderOrders(view) {
    const { orders } = STATE.data;
    const group = (title, note, rows) => (rows.length ? `<section><h2>${title}<small>${note}</small></h2>${rows.join('')}</section>` : '');
    const by = (...statuses) => orders.filter((order) => statuses.includes(order.status)).map(slipHtml);
    const queued = ownQueue().filter((entry) => entry.type === 'order').map((entry) => `<article class="slip s-queued ${entry.error ? 's-error' : ''}">
      <div class="slip-stub">${icon(entry.error ? 'warn' : 'offline')}</div>
      <div class="slip-main"><div class="slip-top"><span><b>${esc(entry.view.clientName)}</b><small>${esc(entry.error || 'Se manda al volver el internet')}</small></span><strong>${money(entry.view.total)}</strong></div>
        <div class="slip-actions"><button type="button" class="btn small" data-fix="${entry.id}">Corregir</button><button type="button" class="btn small danger" data-drop="${entry.id}">Descartar</button></div></div></article>`);
    const html = group('En el teléfono', 'Aún no llegan al almacén', queued)
      + group('Por entregar', 'Los traes contigo', by('loaded'))
      + group('Pasa por ellos', 'Ya están surtidos en el almacén', by('ready'))
      + group('En el almacén', 'Los están preparando', by('pending'))
      + group('Cerrados', 'Últimos 7 días', orders.filter((order) => ['sending', 'delivered', 'cancelled'].includes(order.status)).slice().reverse().slice(0, 60).map(slipHtml));
    view.innerHTML = html || `<div class="empty">${icon('truck')}<b>Sin pedidos todavía</b><p>Visita un negocio, levanta su pedido y aquí verás cuándo está listo para entregarlo.</p><button type="button" class="btn primary" data-tab="sell">Levantar pedido</button></div>`;
    // Al entrar se revisa qué ya surtió el almacén.
    if (STATE.online && Date.now() - (STATE.lastRefresh || 0) > 20000) {
      STATE.lastRefresh = Date.now();
      refresh().then(() => { if (STATE.tab === 'orders' && !sheetRoot.innerHTML) renderTab(); }).catch(() => {});
    }
  }

  function openOrder(order) {
    const row = (line) => {
      const changed = line.qty !== line.ordered;
      return `<div class="line"><span><b>${esc(line.name)}</b><small>${qtyText(line.qty)} × ${money(line.price)}${changed ? ` (pidió ${qtyText(line.ordered)})` : ''}</small></span><em>${money(line.qty * line.price)}</em></div>`;
    };
    const body = openSheet(`
      <div class="ticket"><div class="ticket-head">${face({ name: order.clientName })}<span><b>${esc(order.clientName)}</b><small>${esc([order.address, order.phone].filter(Boolean).join(', ') || 'Sin dirección registrada')}</small></span>${mapLink(order)}${callLink(order)}</div>
        ${order.lines.map(row).join('')}
        <div class="ticket-total"><span>Total</span><b>${money(order.total)}</b></div></div>
      <p class="hint">Levantado el ${esc(order.takenAt)}. Entrega: ${esc(dayText(order.deliveryDate).toLowerCase())}.${order.notes ? ` Nota: ${esc(order.notes)}` : ''}</p>
      ${order.status === 'loaded' ? `<button type="button" class="btn primary big" data-deliver="${order.id}">Entregar y cobrar</button><button type="button" class="btn big" data-failed="${order.id}">No lo pude entregar</button>` : ''}
      <a class="btn big" target="_blank" rel="noopener" href="${esc(whatsapp(order.phone, orderText({ ...order, lines: order.lines.filter((line) => line.qty > 0) })))}">${icon('chat')} Mandar por WhatsApp</a>
      <button type="button" class="btn big" data-repeat="${order.id}">${icon('repeat')} Levantar otro igual</button>
      ${order.status === 'pending' ? `<button type="button" class="btn danger big" data-cancel-order="${order.id}">Cancelar pedido</button>` : ''}`,
    { title: `Pedido ${order.folio}` });
    return body;
  }

  /** Pide un motivo corto con opciones de un toque. */
  function askReason({ title, options, button }, onDone) {
    const body = openSheet(`<form><div class="chips wrap">${options.map((text) => `<button type="button" data-reason="${esc(text)}">${esc(text)}</button>`).join('')}</div>
      <input name="reason" required minlength="3" maxlength="180" placeholder="O escribe el motivo" aria-label="Motivo" /><button class="btn primary big" type="submit">${esc(button)}</button></form>`, { title });
    const form = $('form', body);
    form.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-reason]');
      if (chip) form.reason.value = chip.dataset.reason;
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = $('[type="submit"]', form);
      submit.disabled = true;
      await onDone(form.reason.value.trim());
      submit.disabled = false;
    });
  }

  function openFailed(order) {
    askReason({ title: `No se entregó ${order.folio}`, options: ['Estaba cerrado', 'No tenía dinero', 'Ya no lo quiso', 'No encontré la dirección'], button: 'Guardar motivo' }, async (reason) => {
      const outcome = await submitNow('fail', { reason }, { orderId: order.id });
      if (outcome.failed) { if (outcome.error) toast(outcome.error, true); return; }
      closeSheet();
      renderTab();
      toast('Guardado. Puedes entregarlo después o regresarlo al almacén.');
    });
  }

  function openCancelOrder(order) {
    askReason({ title: `Cancelar ${order.folio}`, options: ['Lo canceló el cliente', 'Me equivoqué', 'Pedido repetido'], button: 'Cancelar pedido' }, async (reason) => {
      try {
        await api(`/orders/${order.id}/cancel`, { method: 'POST', body: { reason } });
        await refresh();
        closeSheet();
        renderTab();
        toast('Pedido cancelado');
      } catch (error) {
        if (error.status !== 401) toast(error.offline ? 'Necesitas internet para cancelar un pedido que ya está en el almacén' : error.message, true);
      }
    });
  }

  /** Vuelve a llenar el ticket con las líneas de un pedido. */
  function fillCart(lines, client) {
    if (STATE.carts.order.length && !confirm('Tienes un pedido a medias. ¿Lo reemplazas?')) return false;
    STATE.mode = 'order';
    STATE.carts.order = lines.map((line) => {
      const product = productById(line.productId);
      const variant = product?.variants.find((row) => row.id === line.variantId);
      if (!product || product.orderable === false || (line.variantId && !variant)) return null;
      return { productId: product.id, variantId: line.variantId || null, qty: line.ordered ?? line.qty, unit: product.unit, name: line.name, price: variant ? variant.price : product.price };
    }).filter(Boolean);
    saveCarts();
    setClient(client || null);
    closeSheet();
    STATE.tab = 'sell';
    renderTab();
    window.scrollTo(0, 0);
    if (STATE.carts.order.length < lines.length) toast('Algunos productos ya no están a la venta', true);
    return true;
  }

  function dropEntry(entry) {
    STATE.queue = STATE.queue.filter((row) => row !== entry);
    saveQueue();
    refresh().then(renderTab).catch(renderTab);
  }

  function openOutbox() {
    const names = { client: 'Negocio nuevo', order: 'Pedido', sale: 'Venta', fail: 'Entrega fallida' };
    const queue = ownQueue();
    openSheet(`${queue.length ? `<div class="options">${queue.map((entry) => `<div class="option ${entry.error ? 'bad' : ''}"><span><b>${entry.type === 'sale' && entry.body.orderId ? 'Entrega' : names[entry.type]}: ${esc(entry.view?.clientName || entry.ticket?.clientName || entry.body.name || entry.body.reason || 'Venta al público')}</b><small>${esc(entry.error || 'Esperando internet')}</small></span>
        ${entry.type === 'order' && entry.error ? `<button type="button" class="btn small" data-fix="${entry.id}">Corregir</button>` : ''}${entry.error ? `<button type="button" class="btn small danger" data-drop="${entry.id}">Descartar</button>` : ''}</div>`).join('')}</div>
      <button type="button" class="btn primary big" data-action="retry">${icon('refresh')} Enviar ahora</button>` : `<div class="empty">${icon('check')}<p>Todo está enviado.</p></div>`}`, { title: 'En este teléfono' });
  }

  // ── Cobro: venta en el momento o entrega de un pedido ──

  function openCheckout(order = null) {
    const lines = order
      ? order.lines.map((line) => ({ ...line, cap: line.picked ?? line.qty, qty: line.picked ?? line.qty })).filter((line) => line.cap > 0)
      : cart();
    if (!lines.length) return;
    const client = order ? { name: order.clientName, phone: order.phone } : STATE.client;
    const checkout = { method: 'cash', cardType: 'debit', received: '', notes: '', total: linesTotal(lines), sending: false, key: newKey() };
    const body = openSheet('<div id="checkout"></div>', { title: order ? `Entregar ${order.folio}` : 'Cobrar' });
    const host = $('#checkout', body);
    const methods = ['cash', 'transfer', 'card', ...(STATE.data.seller.allowCredit && (order || client) ? ['credit'] : [])];
    const methodIcon = { cash: 'cash', transfer: 'phonepay', card: 'card', credit: 'clock' };
    const changeHtml = () => {
      const change = round(Number(checkout.received || 0) - checkout.total);
      if (checkout.received === '') return '';
      return change < 0 ? `<div class="change short"><span>Faltan</span><b>${money(-change)}</b></div>` : `<div class="change"><span>Cambio</span><b>${money(change)}</b></div>`;
    };
    const deliveryLine = (line, index) => `<div class="line buy ${line.qty ? '' : 'none'}">${thumb(productById(line.productId) || { id: line.productId, name: line.name })}<span><b>${esc(line.name)}</b><small>${qtyText(line.qty)} × ${money(line.price)}</small></span>
      <div class="line-end"><em>${money(line.qty * line.price)}</em>${isBulk(line) ? `<button type="button" class="link" data-toggle="${index}">${line.qty ? 'No recibió' : 'Sí recibió'}</button>`
    : `<div class="stepper mini"><button type="button" data-less="${index}" aria-label="Uno menos">${icon('minus')}</button><span>${qtyText(line.qty)}</span><button type="button" data-more="${index}" ${line.qty >= line.cap ? 'disabled' : ''} aria-label="Uno más">${icon('plus')}</button></div>`}</div></div>`;

    const paint = () => {
      const bills = [checkout.total, ...[50, 100, 200, 500, 1000].filter((bill) => bill > checkout.total)].slice(0, 5);
      const label = checkout.sending ? 'Guardando…' : checkout.method === 'credit' ? 'Entregar a crédito' : order ? 'Entregar y cobrar' : 'Cobrar';
      host.innerHTML = `
        <div class="ticket">
          <div class="ticket-head">${client ? face(client) : `<span class="mark">${icon('store')}</span>`}<span><b>${esc(client?.name || 'Venta al público')}</b>${order ? '<small>Baja la cantidad si no te recibe algo</small>' : ''}</span></div>
          ${lines.map(order ? deliveryLine : cartLine).join('')}
        </div>
        <fieldset><legend>¿Cómo te paga?</legend>
          <div class="pay">${methods.map((method) => `<button type="button" data-method="${method}" class="${checkout.method === method ? 'on' : ''}" aria-pressed="${checkout.method === method}">${icon(methodIcon[method])}${method === 'credit' ? 'Queda a deber' : PAYMENTS[method]}</button>`).join('')}</div>
          ${checkout.method === 'card' ? `<div class="pay">${[['debit', 'Débito'], ['credit', 'Crédito']].map(([type, name]) => `<button type="button" data-card="${type}" class="${checkout.cardType === type ? 'on' : ''}">${name}</button>`).join('')}</div>` : ''}</fieldset>
        ${checkout.method === 'cash' ? `
          <label>Efectivo recibido<input id="received" class="huge" type="number" inputmode="decimal" min="0" step="0.01" placeholder="${checkout.total.toFixed(2)}" value="${esc(checkout.received)}" /></label>
          <div class="chips wrap even">${bills.map((bill, index) => `<button type="button" data-bill="${bill}" class="${Number(checkout.received) === bill && checkout.received !== '' ? 'on' : ''}">${index === 0 ? 'Exacto' : `$${bill}`}</button>`).join('')}</div>
          <div id="change">${changeHtml()}</div>` : ''}
        <input id="saleNote" placeholder="Nota (opcional)" aria-label="Nota" maxlength="120" value="${esc(checkout.notes)}" />
        <div class="sheet-foot"><div class="ticket-total">${order ? `<span>Total</span><b>${money(checkout.total)}</b>` : totalHtml(checkout.total)}</div>
          <button type="button" class="btn primary big" data-confirm ${checkout.sending || !lines.some((line) => line.qty > 0) ? 'disabled' : ''}>${label}</button></div>`;
      $('#received', host)?.addEventListener('input', (event) => {
        checkout.received = event.target.value;
        $('#change', host).innerHTML = changeHtml();
      });
      $('#saleNote', host).addEventListener('input', (event) => { checkout.notes = event.target.value; });
    };
    const requote = quoter(() => host.isConnected && !checkout.sending, (total) => {
      if (total !== checkout.total) { checkout.total = total; paint(); }
    });
    const setDelivered = (index, qty) => {
      lines[index].qty = Math.max(0, Math.min(lines[index].cap, qty));
      checkout.total = linesTotal(lines);
      paint();
    };

    host.addEventListener('click', async (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      // Mientras se guarda no se mueve nada, tampoco las cantidades.
      if (checkout.sending) { event.stopPropagation(); return; }
      const { dataset } = button;
      if (dataset.method) checkout.method = dataset.method;
      else if (dataset.card) checkout.cardType = dataset.card;
      else if (dataset.bill) checkout.received = dataset.bill;
      else if (dataset.less !== undefined) { setDelivered(Number(dataset.less), lines[dataset.less].qty - 1); return; } else if (dataset.more !== undefined) { setDelivered(Number(dataset.more), lines[dataset.more].qty + 1); return; } else if (dataset.toggle !== undefined) { setDelivered(Number(dataset.toggle), lines[dataset.toggle].qty ? 0 : lines[dataset.toggle].cap); return; } else if (button.hasAttribute('data-confirm')) {
        if (checkout.method === 'cash' && checkout.received !== '' && Number(checkout.received) < checkout.total) {
          toast('El efectivo recibido no cubre el total', true);
          return;
        }
        checkout.sending = true;
        paint();
        await submitSale(checkout, lines, client, order);
        checkout.sending = false;
        if (host.isConnected) paint();
        return;
      } else return;
      paint();
    });
    if (!order) {
      sheetPaint = () => {
        if (!lines.length) { closeSheet(); return; }
        checkout.total = linesTotal(lines);
        paint();
        requote();
      };
    }
    paint();
    if (!order) requote(0);
  }

  async function submitSale(checkout, lines, client, order) {
    const received = checkout.method === 'cash' ? Number(checkout.received || checkout.total) : 0;
    const delivered = lines.filter((line) => line.qty > 0);
    const ticket = {
      items: delivered.map((line) => ({ name: line.name, qty: line.qty, price: line.price })),
      total: checkout.total, paymentMethod: checkout.method, clientName: client?.name || '',
      cashReceived: received, cashChange: checkout.method === 'cash' ? round(received - checkout.total) : 0,
    };
    const body = {
      idempotencyKey: checkout.key, paymentMethod: checkout.method, cardType: checkout.cardType, cashReceived: received,
      notes: checkout.notes, chargedTotal: checkout.total, offline: true, soldAt: new Date().toISOString(),
      ...(order ? { orderId: order.id, lines: lines.map((line) => ({ line: line.line, qty: line.qty })) }
        : { items: asItems(lines), clientId: client?.id || null, clientKey: client && !client.id ? client.key : null }),
    };
    const outcome = await submitNow('sale', body, { ticket });
    if (outcome.failed) { if (outcome.error) toast(outcome.error, true); return; }
    if (!order) {
      STATE.carts.sale = [];
      saveCarts();
      setClient(null);
    }
    STATE.report = null;
    renderTab();
    openReceipt(outcome.result?.sale || ticket, { phone: client?.phone || '', queued: !outcome.sent, done: order ? 'Pedido entregado' : 'Venta registrada' });
    if (outcome.sent) refresh().then(() => { if (STATE.tab !== 'sales') renderTab(); }).catch(() => {});
  }

  function ticketText(sale) {
    return [`*${STATE.data.business.name}*`, sale.id ? `Ticket #${sale.id}` : 'Comprobante de venta', ...(sale.clientName ? [`Cliente: ${sale.clientName}`] : []), '',
      ...sale.items.map((item) => `${qtyText(item.qty)} × ${item.name}: ${money(item.qty * item.price)}`), '',
      `*Total: ${money(sale.total)}*`, `Pago: ${PAYMENTS[sale.paymentMethod] || sale.paymentMethod}${sale.pendingCredit ? ' (pendiente)' : ''}`,
      `Atendió: ${STATE.data.seller.name}`, '¡Gracias por tu compra!'].join('\n');
  }

  function openReceipt(sale, { phone = '', queued = false, done = '' } = {}) {
    openSheet(`
      ${done ? `<div class="done ${queued ? 'wait' : 'ok'}"><i>${icon('check')}</i><b>${esc(done)}</b>${queued ? '<span>Guardado en el teléfono. Se manda solo al volver el internet.</span>' : ''}</div>` : ''}
      <div class="ticket">${sale.items.map((item) => `<div class="line"><span><b>${esc(item.name)}</b><small>${qtyText(item.qty)} × ${money(item.price)}</small></span><em>${money(item.qty * item.price)}</em></div>`).join('')}
        <div class="ticket-total"><span>${PAYMENTS[sale.paymentMethod] || esc(sale.paymentMethod)}</span><b>${money(sale.total)}</b></div></div>
      ${sale.cashChange > 0 ? `<div class="change"><span>Cambio</span><b>${money(sale.cashChange)}</b></div>` : ''}
      <a class="btn big" target="_blank" rel="noopener" href="${esc(whatsapp(phone, ticketText(sale)))}">${icon('chat')} Mandar ticket por WhatsApp</a>
      <button type="button" class="btn primary big" data-close>${done ? 'Listo' : 'Cerrar'}</button>`,
    { title: sale.id ? `Ticket #${sale.id}` : 'Ticket' });
  }

  // ── Mercancía ──

  function renderStock(view) {
    const assigned = isAssigned();
    const rows = STATE.data.products.filter((product) => product.stock !== null && (!assigned || product.stock !== 0));
    const value = rows.reduce((sum, product) => sum + Math.max(0, product.stock) * product.price, 0);
    view.innerHTML = `
      <div class="lead"><small>${assigned ? 'Traes suelto para vender' : 'Inventario de tu sucursal'}</small><b>${money(value)}</b><span>${assigned ? 'Sin contar lo apartado para tus pedidos por entregar.' : 'Cada venta en el momento se descuenta de aquí.'}</span></div>
      <div class="search">${icon('search')}<input id="stockSearch" type="search" placeholder="Buscar mercancía" autocomplete="off" /></div>
      <div class="list" id="stockList"></div>`;
    const paint = (term = '') => {
      const found = rows.filter((product) => plain(`${product.name} ${product.presentation}`).includes(plain(term)));
      $('#stockList', view).innerHTML = found.length
        ? found.slice(0, 300).map((product) => `<div class="item">${thumb(product)}<div class="info"><b>${esc(product.name)}</b>${product.presentation ? `<small>${esc(product.presentation)}</small>` : ''}<span><strong>${money(product.price)}</strong></span></div><div class="qty ${product.stock <= 0 ? 'none' : ''}"><b>${qtyText(product.stock)}</b><small>${unitText(product.unit)}</small></div></div>`).join('')
        : `<div class="empty">${icon('box')}<p>No traes mercancía suelta.</p></div>`;
    };
    paint();
    $('#stockSearch', view).addEventListener('input', (event) => paint(event.target.value));
  }

  // ── Mi día ──

  async function loadReport() {
    const { period } = STATE;
    try {
      const report = await api(`/sales?period=${period}`);
      if (period !== STATE.period) return;
      STATE.report = report;
      write('report', { ...report, savedAt: new Date().toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) });
    } catch (error) {
      if (error.status === 401) return;
      const saved = read('report', null);
      STATE.report = saved?.period?.period === period ? saved : { error: error.offline ? 'Sin internet: el resumen se actualiza al reconectar.' : error.message };
    }
    if (STATE.tab === 'sales') renderSales($('#view'));
  }

  function renderSales(view) {
    const { report } = STATE;
    const periods = [['today', 'Hoy'], ['yesterday', 'Ayer'], ['week', 'Semana'], ['month', 'Mes']];
    const queued = ownQueue().filter((entry) => entry.type === 'sale');
    const waiting = queued.length ? `<section><h2>En el teléfono<small>${money(queued.reduce((sum, entry) => sum + entry.ticket.total, 0))} por enviar</small></h2>${queued.map((entry) => `<button type="button" class="row" data-queued="${entry.id}"><span><b>${esc(entry.ticket.clientName || 'Venta al público')}</b><small>${esc(entry.error || 'Se envía al volver el internet')}</small></span><em>${money(entry.ticket.total)}</em></button>`).join('')}</section>` : '';
    const status = (sale) => (sale.cancelled ? 'Cancelada' : sale.pendingCredit ? 'Por cobrar' : PAYMENTS[sale.paymentMethod] || sale.paymentMethod);
    view.innerHTML = `
      <div class="chips">${periods.map(([key, label]) => `<button type="button" data-period="${key}" class="${STATE.period === key ? 'on' : ''}">${label}</button>`).join('')}</div>
      ${!report ? `${waiting}<div class="empty"><p>Cargando…</p></div>` : report.error ? `${waiting}<div class="empty">${icon('offline')}<p>${esc(report.error)}</p></div>` : `
        <div class="lead cash"><small>${report.pendingCash < 0 ? 'Saldo a tu favor' : 'Efectivo que debes entregar'}</small><b>${money(Math.abs(report.pendingCash))}</b><span>${report.savedAt && !STATE.online ? `Datos del ${esc(report.savedAt)}.` : 'Se pone en cero cuando liquidas con el administrador.'}</span></div>
        <dl class="facts"><div><dt>Vendido</dt><dd>${money(report.summary.total)}</dd></div><div><dt>Ventas</dt><dd>${report.summary.count}</dd></div><div><dt>Piezas</dt><dd>${qtyText(report.summary.units)}</dd></div></dl>
        ${waiting}
        ${report.credits.length ? `<section><h2>Te deben<small>${money(report.credits.reduce((sum, sale) => sum + sale.total, 0))}</small></h2>${report.credits.map((sale) => `<div class="row"><button type="button" data-sale="${sale.id}"><b>${esc(sale.clientName)}</b><small>Ticket #${sale.id}, ${esc(sale.createdAt)}</small></button><em>${money(sale.total)}</em><button type="button" class="btn small" data-collect="${sale.id}">Cobrar</button></div>`).join('')}</section>` : ''}
        ${report.summary.products.length ? `<section><h2>Lo que vendiste</h2><div class="ticket">${report.summary.products.slice(0, 40).map((product) => `<div class="line"><span><b>${esc(product.name)}</b><small>${qtyText(product.quantity)} vendidos</small></span><em>${money(product.amount)}</em></div>`).join('')}</div></section>` : `<div class="empty">${icon('chart')}<p>Sin ventas en este periodo.</p></div>`}
        ${report.sales.length ? `<section><h2>Tickets</h2>${report.sales.map((sale) => `<button type="button" class="row ${sale.cancelled ? 'cancelled' : ''}" data-sale="${sale.id}"><span><b>${esc(sale.clientName || 'Venta al público')}</b><small>#${sale.id}, ${esc(sale.createdAt)}, ${esc(status(sale))}</small></span><em>${money(sale.total)}</em></button>`).join('')}</section>` : ''}`}`;
    if (!report) loadReport();
  }

  function openCollect(sale) {
    const body = openSheet(`
      <div class="ticket"><div class="ticket-total"><span>${esc(sale.clientName)}</span><b>${money(sale.total)}</b></div></div>
      <div class="options">${['cash', 'transfer', 'card'].map((method) => `<button type="button" data-pay="${method}"><span>Me pagó con ${PAYMENTS[method].toLowerCase()}</span>${icon('next')}</button>`).join('')}</div>`,
    { title: `Cobrar ticket #${sale.id}` });
    body.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-pay]');
      if (!button) return;
      body.querySelectorAll('button').forEach((node) => { node.disabled = true; });
      try {
        await api(`/sales/${sale.id}/collect`, { method: 'POST', body: { method: button.dataset.pay } });
        toast('Cobro registrado');
        closeSheet();
        STATE.report = null;
        renderTab();
      } catch (error) {
        toast(error.offline ? 'Necesitas internet para registrar este cobro' : error.message, true);
        body.querySelectorAll('button').forEach((node) => { node.disabled = false; });
      }
    });
  }

  // ── Cuenta ──

  function renderAccount(view) {
    const { seller, syncedAt } = STATE.data;
    const installed = window.matchMedia('(display-mode: standalone)').matches;
    const facts = [
      ['Almacén', seller.branchName || 'Sin asignar'],
      ['Forma de trabajo', seller.salesMode === 'orders' ? 'Levantar pedidos' : 'Pedidos y venta en el momento'],
      ['Ventas a crédito', seller.allowCredit ? 'Permitidas' : 'No permitidas'],
      ['Catálogo actualizado', syncedAt ? new Date(syncedAt).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' }) : 'Sin fecha'],
    ];
    view.innerHTML = `
      <div class="profile"><span class="mark">${initial(seller.name)}</span><div><b>${esc(seller.name)}</b><small>@${esc(seller.username)}</small></div></div>
      <div class="ticket">${facts.map(([label, value]) => `<div class="line"><span>${label}</span><em>${esc(value)}</em></div>`).join('')}</div>
      <button type="button" class="btn big" data-action="refresh">${icon('refresh')} Actualizar catálogo y pedidos</button>
      <button type="button" class="btn big" data-action="outbox">${icon('send')} Ver lo que falta por enviar (${ownQueue().length})</button>
      ${STATE.installPrompt ? `<button type="button" class="btn primary big" data-action="install">${icon('install')} Instalar en este teléfono</button>` : ''}
      ${installed || STATE.installPrompt ? '' : '<p class="hint">Para instalarla, abre el menú del navegador y elige “Agregar a pantalla de inicio”.</p>'}
      <button type="button" class="btn danger big" data-action="logout">${icon('exit')} Cerrar sesión</button>`;
  }

  // ───────────── Eventos ─────────────

  async function onClick(event) {
    const target = event.target.closest('button');
    if (!target || !STATE.data) return;
    const { dataset } = target;
    if (dataset.tab) {
      STATE.tab = dataset.tab;
      if (dataset.tab === 'sales') STATE.report = null;
      renderTab();
      window.scrollTo(0, 0);
    } else if (dataset.mode) {
      STATE.mode = dataset.mode;
      STATE.category = 'all';
      write('mode', STATE.mode);
      renderTab();
    } else if (dataset.category !== undefined) {
      STATE.category = dataset.category;
      for (const chip of target.parentElement.children) chip.classList.toggle('on', chip === target);
      renderCatalog();
    } else if (dataset.period) {
      STATE.period = dataset.period;
      STATE.report = null;
      renderTab();
    } else if (dataset.add) addProduct(productById(Number(dataset.add)));
    else if (dataset.step) {
      const product = productById(Number(dataset.id));
      setLineQty(product, null, inCart(product.id) + Number(dataset.step));
      navigator.vibrate?.(10);
      paintCart();
    } else if (dataset.line !== undefined) changeLine(Number(dataset.line), dataset.by);
    else if (dataset.usual) {
      const row = habitLines(habitOf(STATE.client)?.usual).find(({ product, variant }) => `${product.id}:${variant?.id || 0}` === dataset.usual);
      if (!row) return;
      if (target.classList.contains('picked')) openQuantity(row.product, row.variant);
      else addUsual([row]);
    } else if (dataset.pick) pickClient(STATE.data.clients.find((client) => refOf(client) === dataset.pick) || null);
    else if (dataset.type) openQuantity(productById(Number(dataset.type)), null);
    else if (dataset.deliver) openCheckout(orderById(Number(dataset.deliver)));
    else if (dataset.order) openOrder(orderById(Number(dataset.order)));
    else if (dataset.failed) openFailed(orderById(Number(dataset.failed)));
    else if (dataset.cancelOrder) openCancelOrder(orderById(Number(dataset.cancelOrder)));
    else if (dataset.repeat) {
      const order = orderById(Number(dataset.repeat));
      fillCart(order.lines, clientFor({ clientId: order.clientId }));
    } else if (dataset.fix) {
      const entry = STATE.queue.find((row) => row.id === dataset.fix);
      if (entry && fillCart(entry.view.lines, clientFor(entry.body))) dropEntry(entry);
    } else if (dataset.drop) {
      const entry = STATE.queue.find((row) => row.id === dataset.drop);
      if (entry && confirm('Se borra del teléfono y no llegará al negocio. ¿Descartar?')) { closeSheet(); dropEntry(entry); }
    } else if (dataset.collect) openCollect(STATE.report.credits.find((sale) => sale.id === Number(dataset.collect)));
    else if (dataset.sale) {
      const sale = [...(STATE.report?.sales || []), ...(STATE.report?.credits || [])].find((row) => row.id === Number(dataset.sale));
      if (sale) openReceipt(sale, { phone: clientFor({ clientId: sale.clientId })?.phone || '' });
    } else if (dataset.queued) {
      const entry = STATE.queue.find((row) => row.id === dataset.queued);
      if (entry?.error) openOutbox();
      else if (entry) openReceipt(entry.ticket);
    } else if (dataset.action === 'client') openClients();
    else if (dataset.action === 'new-client') openClientForm('', (client) => pickClient(client));
    else if (dataset.action === 'again') addUsual(habitLines(habitOf(STATE.client)?.last), true);
    else if (dataset.action === 'layout') {
      STATE.layout = STATE.layout === 'grid' ? 'list' : 'grid';
      write('layout', STATE.layout);
      paintLayout();
    } else if (dataset.action === 'empty') {
      if (!confirm(`¿Quitar todo de ${ordering() ? 'este pedido' : 'esta venta'}?`)) return;
      cart().length = 0;
      saveCarts();
      paintCart();
    }
    else if (dataset.action === 'scan') openScanner();
    else if (dataset.action === 'checkout') { if (STATE.mode === 'order') openOrderReview(); else openCheckout(); } else if (dataset.action === 'outbox') openOutbox();
    else if (dataset.action === 'retry') {
      target.disabled = true;
      const sent = await syncAndRefresh({ retry: true });
      if (ownQueue().length) { openOutbox(); toast(STATE.online ? 'Algunos registros necesitan que los revises' : 'Sigues sin internet', true); } else { closeSheet(); renderTab(); toast(`${plural(sent, 'registro enviado', 'registros enviados')}`); }
    } else if (dataset.action === 'refresh') {
      try {
        await refresh();
        render();
        toast('Actualizado');
      } catch (error) { if (error.status !== 401) toast(error.message, true); }
    } else if (dataset.action === 'install') {
      STATE.installPrompt?.prompt();
      STATE.installPrompt = null;
      renderTab();
    } else if (dataset.action === 'logout') {
      const count = ownQueue().length;
      const warning = count ? `Tienes ${plural(count, 'registro', 'registros')} sin enviar; se quedan en este teléfono hasta que vuelvas a entrar. ` : '';
      if (!confirm(`${warning}¿Cerrar sesión?`)) return;
      try { await api('/logout', { method: 'POST' }); } catch { toast('Necesitas internet para cerrar sesión', true); return; }
      STATE.data = null;
      STATE.carts = { order: [], sale: [] };
      setClient(null);
      saveCarts();
      ['data', 'report'].forEach((name) => localStorage.removeItem(KEY(name)));
      renderLogin();
    }
  }
  app.addEventListener('click', onClick);
  sheetRoot.addEventListener('click', onClick);

  // ───────────── Arranque ─────────────

  async function start() {
    // Con datos guardados se abre al instante y se actualiza por detrás (con mala señal no hay que esperar).
    const ready = Boolean(STATE.data?.orders);
    if (ready) { paintBrand(); render(); }
    try {
      await sync();
      await refresh();
    } catch (error) {
      if (error.status === 401 || ready) return;
      app.innerHTML = `<div class="boot">${icon('offline')}<p>${esc(error.offline ? 'Conéctate a internet una vez para descargar tu catálogo. Después podrás trabajar sin señal.' : error.message)}</p><button class="btn primary" type="button" id="retry">Reintentar</button></div>`;
      $('#retry').addEventListener('click', start);
      return;
    }
    if (STATE.loggedOut) return;
    if (sheetRoot.innerHTML) paintStatus();
    else render();
  }

  window.addEventListener('online', () => { setOnline(true); syncAndRefresh(); });
  window.addEventListener('offline', () => setOnline(false));
  // Otra pestaña de la misma app movió la bandeja de salida.
  window.addEventListener('storage', (event) => { if (event.key === KEY('queue')) { STATE.queue = read('queue', []); paintStatus(); } });
  // Sin sondeo: al volver a la app se envía lo pendiente y se ve qué surtió el almacén.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || STATE.loggedOut || !STATE.data) return;
    if (await syncAndRefresh()) return;
    if (Date.now() - (STATE.lastRefresh || 0) < 60000 || sheetRoot.innerHTML || document.activeElement?.tagName === 'INPUT') return;
    await refresh().then(() => { STATE.report = null; renderTab(); }).catch(() => {});
  });
  // Con señal intermitente se reintenta mientras la app está abierta.
  setInterval(() => { if (!document.hidden && !draining && ownQueue().some((entry) => !entry.error)) syncAndRefresh(); }, 30000);
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    STATE.installPrompt = event;
    if (STATE.tab === 'account' && STATE.data && !STATE.loggedOut) renderTab();
  });

  const manifest = document.createElement('link');
  manifest.rel = 'manifest';
  manifest.href = `/vendedor/${SLUG}/app.webmanifest`;
  document.head.appendChild(manifest);
  // Pide al teléfono no borrar lo guardado cuando le falte espacio.
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    // La primera visita carga antes de que exista el worker: se vuelve a pedir la app para guardarla.
    const keepShell = () => [location.pathname, '/static/fonts/vendor-app.woff2', ...[...document.querySelectorAll('link[rel="stylesheet"], script[src]')].map((node) => node.href || node.src)]
      .forEach((url) => fetch(url).catch(() => {}));
    if (navigator.serviceWorker.controller) keepShell();
    else navigator.serviceWorker.addEventListener('controllerchange', keepShell, { once: true });
  }

  if (STATE.data || navigator.onLine) start();
  else renderLogin('Conéctate a internet para entrar por primera vez.');
})();
