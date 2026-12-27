/* ===== App del vendedor externo: vender, ver inventario y lo vendido desde el celular =====
   Funciona sin señal: el catálogo se guarda en el teléfono y las ventas quedan en una cola que se
   envía sola al volver la conexión (cada una lleva su clave, así nunca se duplica). */
(() => {
  const SLUG = location.pathname.split('/').filter(Boolean)[1] || '';
  const KEY = (name) => `cbpv:${SLUG}:${name}`;
  const PAYMENTS = { cash: 'Efectivo', transfer: 'Transferencia', card: 'Tarjeta', credit: 'Crédito' };

  const read = (name, fallback) => {
    try { return JSON.parse(localStorage.getItem(KEY(name))) ?? fallback; } catch { return fallback; }
  };
  const write = (name, value) => {
    try { localStorage.setItem(KEY(name), JSON.stringify(value)); return true; } catch { return false; }
  };

  const STATE = {
    data: read('data', null),
    queue: read('queue', []),
    cart: read('cart', []),
    client: read('client', null),
    tab: 'sell',
    search: '',
    category: 'all',
    period: 'today',
    report: null,
    syncing: false,
    online: navigator.onLine,
    business: read('business', null),
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const app = $('#app');
  const sheetRoot = $('#sheetRoot');
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plain = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const round = (value, digits = 2) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;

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

  function newKey() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  let toastTimer = null;
  function toast(message, isError = false) {
    const node = $('#toast');
    node.textContent = message;
    node.className = `show ${isError ? 'error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.className = ''; }, isError ? 4500 : 2500);
  }

  async function api(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    let response;
    try {
      response = await fetch(`/api/vendor${path}`, {
        ...options,
        signal: controller.signal,
        headers: options.body ? { 'Content-Type': 'application/json' } : {},
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch {
      setOnline(false);
      throw Object.assign(new Error('Sin conexión'), { offline: true });
    } finally {
      clearTimeout(timer);
    }
    setOnline(true);
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && path !== '/login') {
      renderLogin(data.error);
      throw Object.assign(new Error(data.error || 'Inicia sesión'), { status: 401 });
    }
    // Un 5xx o el servidor arrancando cuentan como "sin conexión": la venta no se pierde.
    if (response.status >= 500) throw Object.assign(new Error(data.error || 'El servidor no respondió'), { offline: true });
    if (!response.ok) throw Object.assign(new Error(data.error || 'No se pudo completar'), { status: response.status });
    return data;
  }

  function setOnline(online) {
    if (STATE.online === online) return;
    STATE.online = online;
    const badge = $('#netBadge');
    if (badge) badge.outerHTML = netBadge();
  }

  // ───────────── Inicio de sesión ─────────────

  async function renderLogin(message = '') {
    closeSheet();
    STATE.loggedOut = true;
    app.innerHTML = `
      <form class="login" id="loginForm">
        <div class="login-mark" id="loginMark">🛒</div>
        <h1 id="loginName">${esc(STATE.business?.businessName || 'Vendedor externo')}</h1>
        <p>Entra para vender y ver tu inventario.</p>
        <label>Usuario<input name="username" autocomplete="username" autocapitalize="none" required /></label>
        <label>Contraseña<input name="password" type="password" autocomplete="current-password" required /></label>
        <div class="form-error" id="loginError">${esc(message)}</div>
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
        $('#loginError').textContent = error.message;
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
    if (/^#[0-9a-f]{6}$/i.test(color || '')) document.documentElement.style.setProperty('--brand', color);
  }

  // ───────────── Datos ─────────────

  async function refresh() {
    const data = await api('/bootstrap');
    STATE.data = data;
    // Lo que aún no se envía ya no está en la mano del vendedor.
    STATE.queue.filter((entry) => entry.sellerId === data.seller.id).forEach((entry) => takeFromStock(entry.body.items));
    write('data', STATE.data);
    if (STATE.client && !data.clients.some((client) => client.id === STATE.client.id)) setClient(null);
    paintBrand();
    pruneCart();
  }

  function takeFromStock(items) {
    for (const item of items) {
      const product = STATE.data?.products.find((row) => row.id === item.productId);
      if (product && product.stock !== null) product.stock = round(product.stock - item.qty, 3);
    }
  }

  const productById = (id) => STATE.data?.products.find((product) => product.id === id);
  const lineKey = (line) => `${line.productId}:${line.variantId || 0}`;

  function pruneCart() {
    STATE.cart = STATE.cart.filter((line) => productById(line.productId));
    saveCart();
  }
  function saveCart() { write('cart', STATE.cart); }
  function setClient(client) {
    STATE.client = client;
    write('client', client);
  }

  const inCart = (productId) => round(STATE.cart.filter((line) => line.productId === productId).reduce((sum, line) => sum + line.qty, 0), 3);
  const cartTotal = () => round(STATE.cart.reduce((sum, line) => sum + line.price * line.qty, 0));
  const cartCount = () => STATE.cart.reduce((sum, line) => sum + (isBulk(productById(line.productId)) ? 1 : line.qty), 0);

  function setLineQty(product, variant, quantity) {
    const key = `${product.id}:${variant?.id || 0}`;
    const index = STATE.cart.findIndex((line) => lineKey(line) === key);
    let next = isBulk(product) ? round(quantity, 3) : Math.floor(quantity);
    if (!(next > 0)) next = 0;
    // Con carga propia no se puede vender lo que no se trae.
    if (STATE.data.seller.stockMode === 'assigned' && product.stock !== null) {
      const others = inCart(product.id) - (index >= 0 ? STATE.cart[index].qty : 0);
      const limit = Math.max(0, round(product.stock - others, 3));
      if (next > limit) {
        next = limit;
        toast(`Sólo traes ${qtyText(product.stock)} de ${product.name}`, true);
      }
    }
    if (!next) {
      if (index >= 0) STATE.cart.splice(index, 1);
    } else if (index >= 0) {
      STATE.cart[index].qty = next;
    } else {
      STATE.cart.push({
        productId: product.id, variantId: variant?.id || null, qty: next,
        price: variant ? variant.price : product.price,
        name: variant ? `${product.name} (${variant.name})` : product.name,
      });
    }
    saveCart();
  }

  function addProduct(product) {
    if (product.variants.length) { openVariants(product); return; }
    if (isBulk(product)) { openQuantity(product, null); return; }
    setLineQty(product, null, inCart(product.id) + 1);
    renderCatalog();
  }

  // ───────────── Pantalla principal ─────────────

  const TABS = [['sell', '🛒', 'Vender'], ['stock', '📦', 'Inventario'], ['sales', '📈', 'Mis ventas'], ['account', '👤', 'Cuenta']];

  function netBadge() {
    const pending = STATE.queue.length;
    const label = !STATE.online ? 'Sin señal' : pending ? 'Enviando' : 'En línea';
    return `<button type="button" id="netBadge" class="net ${STATE.online ? (pending ? 'busy' : 'ok') : 'off'}" data-action="sync">${label}${pending ? ` · ${pending}` : ''}</button>`;
  }

  function render() {
    if (!STATE.data) return;
    const { seller, business } = STATE.data;
    app.innerHTML = `
      <header class="top">
        <div><b>${esc(business.name)}</b><span>${esc(seller.name)} · ${esc(seller.branchName)}</span></div>
        ${netBadge()}
      </header>
      <main id="view"></main>
      <nav class="tabs">${TABS.map(([key, icon, label]) => `<button type="button" data-tab="${key}" class="${STATE.tab === key ? 'on' : ''}"><i>${icon}</i>${label}</button>`).join('')}</nav>`;
    renderTab();
  }

  function renderTab() {
    const view = $('#view');
    if (!view) return;
    document.querySelectorAll('.tabs button').forEach((button) => button.classList.toggle('on', button.dataset.tab === STATE.tab));
    if (STATE.tab === 'sell') renderSell(view);
    else if (STATE.tab === 'stock') renderStock(view);
    else if (STATE.tab === 'sales') renderSales(view);
    else renderAccount(view);
  }

  // ── Vender ──

  function renderSell(view) {
    const canScan = 'BarcodeDetector' in window && navigator.mediaDevices?.getUserMedia;
    const used = new Set(STATE.data.products.map((product) => product.categoryId));
    const categories = STATE.data.categories.filter((category) => used.has(category.id));
    view.innerHTML = `
      <button type="button" class="client-pick ${STATE.client ? 'set' : ''}" data-action="client">
        <i>🏪</i><span><small>${STATE.client ? 'Vendiendo a' : 'Negocio o cliente'}</small><b>${esc(STATE.client?.name || 'Venta al público (toca para elegir)')}</b></span><em>Cambiar</em>
      </button>
      <div class="search">
        <input id="search" type="search" placeholder="Buscar producto o código…" value="${esc(STATE.search)}" enterkeyhint="search" autocomplete="off" />
        ${canScan ? '<button type="button" class="btn" data-action="scan" aria-label="Escanear código">📷</button>' : ''}
      </div>
      ${categories.length > 1 ? `<div class="chips">${[{ id: 'all', name: 'Todos' }, ...categories].map((category) => `<button type="button" data-category="${category.id}" class="${String(STATE.category) === String(category.id) ? 'on' : ''}">${esc(category.name)}</button>`).join('')}</div>` : ''}
      <div id="catalog" class="list"></div>
      <div id="cartBar"></div>`;
    const search = $('#search', view);
    search.addEventListener('input', () => { STATE.search = search.value; renderCatalog(); });
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (addByCode(search.value.trim())) { search.value = ''; STATE.search = ''; renderCatalog(); }
    });
    renderCatalog();
  }

  function addByCode(code) {
    const product = code && STATE.data.products.find((row) => row.barcode && row.barcode === code);
    if (!product) return false;
    addProduct(product);
    toast(product.name);
    return true;
  }

  function filtered() {
    const term = plain(STATE.search);
    return STATE.data.products.filter((product) => (STATE.category === 'all' || String(product.categoryId) === String(STATE.category))
      && (!term || plain(`${product.name} ${product.brand} ${product.presentation}`).includes(term) || product.barcode === STATE.search.trim()));
  }

  function stockLabel(product) {
    if (product.stock === null) return '';
    if (product.stock <= 0) return '<span class="stock none">Sin existencia</span>';
    return `<span class="stock">${STATE.data.seller.stockMode === 'assigned' ? 'Traes' : 'Hay'} ${qtyText(product.stock)} ${unitText(product.unit)}</span>`;
  }

  const thumb = (product) => (product.image
    ? `<img src="${esc(product.image)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=&quot;ph&quot;>${esc(product.name.slice(0, 1).toUpperCase())}</span>'" />`
    : `<span class="ph">${esc(product.name.slice(0, 1).toUpperCase())}</span>`);

  function renderCatalog() {
    const host = $('#catalog');
    if (!host) return;
    const rows = filtered();
    host.innerHTML = rows.length ? rows.slice(0, 150).map((product) => {
      const quantity = inCart(product.id);
      const control = product.variants.length || isBulk(product)
        ? `<button type="button" class="btn add" data-add="${product.id}">${quantity ? `${qtyText(quantity)} ${unitText(product.unit)}` : 'Agregar'}</button>`
        : quantity
          ? `<div class="stepper"><button type="button" data-step="-1" data-id="${product.id}">−</button><button type="button" class="num" data-type="${product.id}">${qtyText(quantity)}</button><button type="button" data-step="1" data-id="${product.id}">+</button></div>`
          : `<button type="button" class="btn add" data-add="${product.id}">Agregar</button>`;
      return `<div class="item ${quantity ? 'picked' : ''}">${thumb(product)}
        <div class="info"><b>${esc(product.name)}</b>${product.presentation ? `<small>${esc(product.presentation)}</small>` : ''}<span class="price">${money(product.price)}${isBulk(product) ? ` / ${unitText(product.unit)}` : ''}</span>${stockLabel(product)}</div>
        ${control}</div>`;
    }).join('') : `<div class="empty">${STATE.data.products.length
      ? 'Sin resultados para tu búsqueda.'
      : STATE.data.seller.stockMode === 'assigned' ? 'Aún no tienes mercancía asignada. Pide tu carga al administrador y toca “Actualizar” en Cuenta.' : 'No hay productos a la venta todavía.'}</div>`;
    const bar = $('#cartBar');
    bar.innerHTML = STATE.cart.length
      ? `<button type="button" class="cart-bar" data-action="checkout"><span>${qtyText(cartCount())} en el ticket</span><b>${money(cartTotal())}</b><em>Cobrar ›</em></button>`
      : '';
  }

  // ── Hojas emergentes ──

  let sheetCleanup = null;
  function openSheet(html, { title = '' } = {}) {
    closeSheet();
    sheetRoot.innerHTML = `<div class="sheet-bg"><div class="sheet" role="dialog" aria-modal="true">
      <div class="sheet-head"><b>${esc(title)}</b><button type="button" data-close aria-label="Cerrar">✕</button></div>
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
    sheetRoot.innerHTML = '';
  }

  function openVariants(product) {
    const body = openSheet(`<div class="options">${product.variants.map((variant) => `<button type="button" data-variant="${variant.id}"><span>${esc(variant.name)}</span><b>${money(variant.price)}</b></button>`).join('')}</div>`, { title: product.name });
    body.addEventListener('click', (event) => {
      const button = event.target.closest('[data-variant]');
      if (!button) return;
      const variant = product.variants.find((row) => row.id === Number(button.dataset.variant));
      openQuantity(product, variant);
    });
  }

  function openQuantity(product, variant) {
    const current = STATE.cart.find((line) => lineKey(line) === `${product.id}:${variant?.id || 0}`)?.qty || '';
    const body = openSheet(`
      <form id="qtyForm">
        <label>Cantidad (${unitText(product.unit)})<input id="qtyInput" inputmode="decimal" type="number" min="0" step="${isBulk(product) ? '0.001' : '1'}" value="${current || (isBulk(product) ? '' : 1)}" required /></label>
        <button class="btn primary big" type="submit">Agregar al ticket</button>
      </form>`, { title: variant ? `${product.name} (${variant.name})` : product.name });
    const input = $('#qtyInput', body);
    input.focus();
    input.select();
    $('#qtyForm', body).addEventListener('submit', (event) => {
      event.preventDefault();
      setLineQty(product, variant, Number(input.value));
      closeSheet();
      renderCatalog();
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
        if (!code) return;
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

  // ── Clientes ──

  function openClients() {
    const body = openSheet(`
      <button type="button" class="btn primary big" data-new-client>+ Nuevo negocio</button>
      <input id="clientSearch" type="search" placeholder="Buscar en tu ruta…" autocomplete="off" />
      <div class="options" id="clientList"></div>`, { title: '¿A quién le vendes?' });
    const list = $('#clientList', body);
    const paint = (term = '') => {
      const rows = STATE.data.clients.filter((client) => plain(`${client.name} ${client.contact} ${client.phone} ${client.address}`).includes(plain(term)));
      list.innerHTML = `<button type="button" data-client="0"><span>Venta al público<small>Sin registrar el negocio</small></span></button>`
        + rows.map((client) => `<button type="button" data-client="${client.id}"><span>${esc(client.name)}<small>${esc([client.contact, client.phone, client.address].filter(Boolean).join(' · '))}</small></span>${client.lat !== null ? `<a href="https://www.google.com/maps?q=${client.lat},${client.lng}" target="_blank" rel="noopener" data-map>📍</a>` : ''}</button>`).join('');
    };
    paint();
    $('#clientSearch', body).addEventListener('input', (event) => paint(event.target.value));
    body.addEventListener('click', (event) => {
      if (event.target.closest('[data-map]')) return;
      if (event.target.closest('[data-new-client]')) { openClientForm(); return; }
      const button = event.target.closest('[data-client]');
      if (!button) return;
      setClient(STATE.data.clients.find((client) => client.id === Number(button.dataset.client)) || null);
      closeSheet();
      renderTab();
    });
  }

  function openClientForm() {
    const body = openSheet(`
      <form id="clientForm">
        <label>Nombre del negocio<input name="name" required maxlength="120" /></label>
        <label>Encargado (opcional)<input name="contact" maxlength="100" /></label>
        <label>Teléfono / WhatsApp (opcional)<input name="phone" type="tel" maxlength="30" /></label>
        <label>Dirección (opcional)<input name="address" maxlength="240" /></label>
        <button type="button" class="btn" id="gpsButton">📍 Guardar ubicación actual</button>
        <div class="form-error" id="clientError"></div>
        <button class="btn primary big" type="submit">Guardar y vender</button>
      </form>`, { title: 'Nuevo negocio' });
    const position = { lat: null, lng: null };
    $('#gpsButton', body).addEventListener('click', (event) => {
      const button = event.currentTarget;
      if (!navigator.geolocation) { toast('Este teléfono no permite ubicación', true); return; }
      button.textContent = 'Ubicando…';
      navigator.geolocation.getCurrentPosition((found) => {
        position.lat = found.coords.latitude;
        position.lng = found.coords.longitude;
        button.textContent = '✅ Ubicación guardada';
      }, () => { button.textContent = '📍 Guardar ubicación actual'; toast('No se pudo obtener la ubicación', true); }, { enableHighAccuracy: true, timeout: 15000 });
    });
    $('#clientForm', body).addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const submit = $('button[type="submit"]', form);
      submit.disabled = true;
      try {
        const client = await api('/clients', {
          method: 'POST',
          body: { name: form.elements.name.value, contact: form.contact.value, phone: form.phone.value, address: form.address.value, ...position },
        });
        STATE.data.clients = [...STATE.data.clients, client].sort((a, b) => a.name.localeCompare(b.name, 'es'));
        write('data', STATE.data);
        setClient(client);
        closeSheet();
        renderTab();
      } catch (error) {
        $('#clientError', body).textContent = error.offline ? 'Sin señal: registra el negocio cuando tengas conexión. Puedes vender al público mientras.' : error.message;
      } finally {
        submit.disabled = false;
      }
    });
  }

  // ── Cobro ──

  async function openCheckout() {
    if (!STATE.cart.length) return;
    const checkout = { method: 'cash', cardType: 'debit', received: '', notes: '', total: cartTotal(), sending: false, key: newKey() };
    const body = openSheet('<div id="checkout"></div>', { title: 'Cobrar' });
    const host = $('#checkout', body);
    const methods = ['cash', 'transfer', 'card', ...(STATE.data.seller.allowCredit ? ['credit'] : [])];

    const paint = () => {
      const change = round(Number(checkout.received || 0) - checkout.total);
      const bills = [checkout.total, ...[50, 100, 200, 500, 1000].filter((bill) => bill > checkout.total)].slice(0, 5);
      host.innerHTML = `
        <div class="lines">${STATE.cart.map((line, index) => `<div><span><b>${esc(line.name)}</b><small>${qtyText(line.qty)} × ${money(line.price)}</small></span><em>${money(line.qty * line.price)}</em><button type="button" data-remove="${index}" aria-label="Quitar">✕</button></div>`).join('')}</div>
        <div class="total"><span>Total</span><b>${money(checkout.total)}</b></div>
        <div class="buyer">${esc(STATE.client?.name || 'Venta al público')}</div>
        <div class="pay">${methods.map((method) => `<button type="button" data-method="${method}" class="${checkout.method === method ? 'on' : ''}">${PAYMENTS[method]}</button>`).join('')}</div>
        ${checkout.method === 'cash' ? `
          <label>Efectivo recibido<input id="received" type="number" inputmode="decimal" min="0" step="0.01" placeholder="${checkout.total.toFixed(2)}" value="${esc(checkout.received)}" /></label>
          <div class="chips">${bills.map((bill, index) => `<button type="button" data-bill="${bill}">${index === 0 ? 'Exacto' : money(bill)}</button>`).join('')}</div>
          <div class="change ${change < 0 ? 'short' : ''}" id="change">${checkout.received === '' ? '' : change < 0 ? `Faltan ${money(-change)}` : `Cambio: ${money(change)}`}</div>` : ''}
        ${checkout.method === 'card' ? `<div class="pay two"><button type="button" data-card="debit" class="${checkout.cardType === 'debit' ? 'on' : ''}">Débito</button><button type="button" data-card="credit" class="${checkout.cardType === 'credit' ? 'on' : ''}">Crédito</button></div>` : ''}
        ${checkout.method === 'credit' && !STATE.client ? '<div class="form-error">Para fiar elige primero el negocio.</div>' : ''}
        <input id="note" placeholder="Nota (opcional)" maxlength="120" value="${esc(checkout.notes)}" />
        <button type="button" class="btn primary big" data-confirm ${checkout.sending ? 'disabled' : ''}>${checkout.sending ? 'Registrando…' : `Registrar venta ${money(checkout.total)}`}</button>`;
      $('#received', host)?.addEventListener('input', (event) => {
        checkout.received = event.target.value;
        const left = round(Number(checkout.received || 0) - checkout.total);
        const node = $('#change', host);
        node.className = `change ${left < 0 ? 'short' : ''}`;
        node.textContent = checkout.received === '' ? '' : left < 0 ? `Faltan ${money(-left)}` : `Cambio: ${money(left)}`;
      });
      $('#note', host).addEventListener('input', (event) => { checkout.notes = event.target.value; });
    };

    const items = () => STATE.cart.map((line) => ({ productId: line.productId, variantId: line.variantId, qty: line.qty }));
    // Total exacto del servidor (promociones e impuestos). Sin señal se usa el del catálogo guardado.
    const quote = async () => {
      try {
        const data = await api('/quote', { method: 'POST', body: { items: items() } });
        checkout.total = data.total;
      } catch (error) {
        if (!error.offline) toast(error.message, true);
        checkout.total = cartTotal();
      }
      if (host.isConnected) paint();
    };

    host.addEventListener('click', async (event) => {
      const button = event.target.closest('button');
      if (!button || checkout.sending) return;
      if (button.dataset.method) checkout.method = button.dataset.method;
      else if (button.dataset.card) checkout.cardType = button.dataset.card;
      else if (button.dataset.bill) checkout.received = button.dataset.bill;
      else if (button.dataset.remove !== undefined) {
        STATE.cart.splice(Number(button.dataset.remove), 1);
        saveCart();
        renderCatalog();
        if (!STATE.cart.length) { closeSheet(); return; }
        checkout.total = cartTotal();
        paint();
        await quote();
        return;
      } else if (button.hasAttribute('data-confirm')) {
        if (checkout.method === 'cash' && checkout.received !== '' && Number(checkout.received) < checkout.total) {
          toast('El efectivo recibido no cubre el total', true);
          return;
        }
        if (checkout.method === 'credit' && !STATE.client) { openClients(); return; }
        checkout.sending = true;
        paint();
        await submitSale(checkout, items());
        checkout.sending = false;
        if (host.isConnected) paint();
        return;
      } else return;
      paint();
    });
    paint();
    await quote();
  }

  async function submitSale(checkout, items) {
    const received = checkout.method === 'cash' ? Number(checkout.received || checkout.total) : 0;
    const body = {
      idempotencyKey: checkout.key, items, clientId: STATE.client?.id || null,
      paymentMethod: checkout.method, cardType: checkout.cardType, cashReceived: received,
      notes: checkout.notes, chargedTotal: checkout.total,
    };
    const ticket = {
      items: STATE.cart.map((line) => ({ name: line.name, qty: line.qty, price: line.price })),
      total: checkout.total, paymentMethod: checkout.method, clientName: STATE.client?.name || '',
      cashReceived: received, cashChange: checkout.method === 'cash' ? round(received - checkout.total) : 0,
    };
    const phone = STATE.client?.phone || '';
    let sale;
    let queued = false;
    try {
      const data = await api('/sales', { method: 'POST', body });
      sale = data.sale;
    } catch (error) {
      if (!error.offline) { if (error.status !== 401) toast(error.message, true); return; }
      STATE.queue.push({ sellerId: STATE.data.seller.id, body: { ...body, offline: true, soldAt: new Date().toISOString() }, ticket, error: '' });
      if (!write('queue', STATE.queue)) {
        STATE.queue.pop();
        toast('No se pudo guardar en el teléfono. No cierres esta pantalla e intenta con señal.', true);
        return;
      }
      sale = ticket;
      queued = true;
    }
    takeFromStock(items);
    write('data', STATE.data);
    STATE.cart = [];
    saveCart();
    setClient(null);
    STATE.report = null;
    render();
    openReceipt(sale, { phone, queued, done: true });
    if (!queued) refresh().then(() => { if (STATE.tab !== 'sales') renderTab(); }).catch(() => {});
  }

  function ticketText(sale) {
    return [
      `*${STATE.data.business.name}*`,
      sale.id ? `Ticket #${sale.id}` : 'Comprobante de venta',
      sale.clientName ? `Cliente: ${sale.clientName}` : '',
      '',
      ...sale.items.map((item) => `${qtyText(item.qty)} × ${item.name} — ${money(item.qty * item.price)}`),
      '',
      `*Total: ${money(sale.total)}*`,
      `Pago: ${PAYMENTS[sale.paymentMethod] || sale.paymentMethod}${sale.pendingCredit ? ' (pendiente)' : ''}`,
      `Atendió: ${STATE.data.seller.name}`,
      '¡Gracias por tu compra!',
    ].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
  }

  function openReceipt(sale, { phone = '', queued = false, done = false } = {}) {
    const digits = phone.replace(/\D/g, '');
    const number = digits.length === 10 ? `52${digits}` : digits;
    const body = openSheet(`
      ${done ? `<div class="done ${queued ? 'queued' : ''}"><i>${queued ? '🕓' : '✅'}</i><b>${queued ? 'Venta guardada en el teléfono' : 'Venta registrada'}</b>${queued ? '<span>Se envía sola en cuanto haya señal.</span>' : ''}</div>` : ''}
      <div class="lines">${sale.items.map((item) => `<div><span><b>${esc(item.name)}</b><small>${qtyText(item.qty)} × ${money(item.price)}</small></span><em>${money(item.qty * item.price)}</em></div>`).join('')}</div>
      <div class="total"><span>Total · ${PAYMENTS[sale.paymentMethod] || esc(sale.paymentMethod)}</span><b>${money(sale.total)}</b></div>
      ${sale.cashChange > 0 ? `<div class="change">Cambio: ${money(sale.cashChange)}</div>` : ''}
      <a class="btn whatsapp big" target="_blank" rel="noopener" href="https://wa.me/${number}?text=${encodeURIComponent(ticketText(sale))}">Enviar ticket por WhatsApp</a>
      <button type="button" class="btn primary big" data-close>${done ? 'Nueva venta' : 'Cerrar'}</button>`,
    { title: sale.id ? `Ticket #${sale.id}` : 'Ticket' });
    return body;
  }

  // ── Cola sin señal ──

  async function sync() {
    if (STATE.syncing || STATE.loggedOut || !STATE.data || !STATE.queue.length) return;
    STATE.syncing = true;
    let sent = 0;
    try {
      for (const entry of [...STATE.queue]) {
        if (entry.sellerId !== STATE.data.seller.id) continue;
        try {
          await api('/sales', { method: 'POST', body: entry.body });
          STATE.queue = STATE.queue.filter((row) => row !== entry);
          sent += 1;
        } catch (error) {
          if (error.offline || error.status === 401) break;
          entry.error = error.message;
        }
        write('queue', STATE.queue);
      }
      if (sent) {
        toast(`${sent} ${sent === 1 ? 'venta enviada' : 'ventas enviadas'}`);
        STATE.report = null;
        await refresh().catch(() => {});
        if (!sheetRoot.innerHTML) render();
      }
    } finally {
      STATE.syncing = false;
      const badge = $('#netBadge');
      if (badge) badge.outerHTML = netBadge();
    }
  }

  // ── Inventario ──

  function renderStock(view) {
    const assigned = STATE.data.seller.stockMode === 'assigned';
    const rows = STATE.data.products.filter((product) => product.stock !== null);
    const value = rows.reduce((sum, product) => sum + Math.max(0, product.stock) * product.price, 0);
    const units = rows.reduce((sum, product) => sum + Math.max(0, product.stock), 0);
    view.innerHTML = `
      <div class="cards">
        <div><small>${assigned ? 'Traes en mercancía' : 'Inventario de la sucursal'}</small><b>${money(value)}</b></div>
        <div><small>Existencias</small><b>${qtyText(units)}</b></div>
      </div>
      <p class="hint">${assigned ? 'Esto es lo que te asignaron y aún no has vendido.' : 'Vendes directo del inventario de tu sucursal.'}</p>
      <div class="search"><input id="stockSearch" type="search" placeholder="Buscar…" autocomplete="off" /></div>
      <div class="list" id="stockList"></div>`;
    const paint = (term = '') => {
      const found = rows.filter((product) => plain(`${product.name} ${product.presentation}`).includes(plain(term)));
      $('#stockList', view).innerHTML = found.length
        ? found.slice(0, 300).map((product) => `<div class="item">${thumb(product)}<div class="info"><b>${esc(product.name)}</b>${product.presentation ? `<small>${esc(product.presentation)}</small>` : ''}<span class="price">${money(product.price)}</span></div><div class="qty ${product.stock <= 0 ? 'none' : ''}"><b>${qtyText(product.stock)}</b><small>${unitText(product.unit)}</small></div></div>`).join('')
        : '<div class="empty">Sin mercancía que mostrar.</div>';
    };
    paint();
    $('#stockSearch', view).addEventListener('input', (event) => paint(event.target.value));
  }

  // ── Mis ventas ──

  async function loadReport() {
    const period = STATE.period;
    try {
      const report = await api(`/sales?period=${period}`);
      if (period !== STATE.period) return;
      STATE.report = report;
    } catch (error) {
      STATE.report = { error: error.offline ? 'Sin señal: el resumen se actualiza al reconectar.' : error.message };
    }
    if (STATE.tab === 'sales') renderSales($('#view'));
  }

  function renderSales(view) {
    const report = STATE.report;
    const periods = [['today', 'Hoy'], ['yesterday', 'Ayer'], ['week', 'Semana'], ['month', 'Mes']];
    const queued = STATE.queue.map((entry, index) => `<div class="sale waiting" data-queued="${index}"><span><b>${esc(entry.ticket.clientName || 'Venta al público')}</b><small>${entry.error ? `⚠️ ${esc(entry.error)}` : '🕓 Por enviar'}</small></span><em>${money(entry.ticket.total)}</em></div>`).join('');
    view.innerHTML = `
      <div class="chips">${periods.map(([key, label]) => `<button type="button" data-period="${key}" class="${STATE.period === key ? 'on' : ''}">${label}</button>`).join('')}</div>
      ${queued ? `<h2>Guardadas en el teléfono</h2>${queued}` : ''}
      <div id="report">${!report ? '<div class="empty">Cargando…</div>' : report.error ? `<div class="empty">${esc(report.error)}</div>` : `
        <div class="cards">
          <div><small>Vendido</small><b>${money(report.summary.total)}</b></div>
          <div><small>Ventas</small><b>${report.summary.count}</b></div>
          <div><small>Piezas</small><b>${qtyText(report.summary.units)}</b></div>
          <div class="accent"><small>${report.pendingCash < 0 ? 'Saldo a tu favor' : 'Efectivo por entregar'}</small><b>${money(Math.abs(report.pendingCash))}</b></div>
        </div>
        ${report.credits.length ? `<h2>Por cobrar</h2>${report.credits.map((sale) => `<div class="sale" data-sale="${sale.id}"><span><b>${esc(sale.clientName)}</b><small>#${sale.id} · ${esc(sale.createdAt)}</small></span><em>${money(sale.total)}</em><button type="button" class="btn" data-collect="${sale.id}">Cobrar</button></div>`).join('')}` : ''}
        <h2>Lo que has vendido</h2>
        ${report.summary.products.length ? `<div class="lines">${report.summary.products.map((product) => `<div><span><b>${esc(product.name)}</b><small>${qtyText(product.quantity)} vendidos</small></span><em>${money(product.amount)}</em></div>`).join('')}</div>` : '<div class="empty">Sin ventas en este periodo.</div>'}
        ${report.sales.length ? `<h2>Tickets</h2>${report.sales.map((sale) => `<div class="sale ${sale.cancelled ? 'cancelled' : ''}" data-sale="${sale.id}"><span><b>${esc(sale.clientName || 'Venta al público')}</b><small>#${sale.id} · ${esc(sale.createdAt)} · ${sale.cancelled ? 'Cancelada' : sale.pendingCredit ? 'Por cobrar' : PAYMENTS[sale.paymentMethod] || esc(sale.paymentMethod)}</small></span><em>${money(sale.total)}</em></div>`).join('')}` : ''}`}
      </div>`;
    if (!report) loadReport();
  }

  function openCollect(sale) {
    const body = openSheet(`
      <div class="total"><span>${esc(sale.clientName)}</span><b>${money(sale.total)}</b></div>
      <div class="options">${['cash', 'transfer', 'card'].map((method) => `<button type="button" data-pay="${method}"><span>Me pagó con ${PAYMENTS[method].toLowerCase()}</span></button>`).join('')}</div>`,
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
        toast(error.offline ? 'Sin señal: registra el cobro cuando tengas conexión' : error.message, true);
        body.querySelectorAll('button').forEach((node) => { node.disabled = false; });
      }
    });
  }

  // ── Cuenta ──

  function renderAccount(view) {
    const { seller } = STATE.data;
    const installed = window.matchMedia('(display-mode: standalone)').matches;
    view.innerHTML = `
      <div class="profile"><span class="ph">${esc(seller.name.slice(0, 1).toUpperCase())}</span><div><b>${esc(seller.name)}</b><small>@${esc(seller.username)}</small></div></div>
      <div class="lines">
        <div><span><b>Sucursal</b></span><em>${esc(seller.branchName)}</em></div>
        <div><span><b>Inventario</b></span><em>${seller.stockMode === 'assigned' ? 'Carga asignada' : 'General de la sucursal'}</em></div>
        <div><span><b>Ventas a crédito</b></span><em>${seller.allowCredit ? 'Permitidas' : 'No permitidas'}</em></div>
        <div><span><b>Por enviar</b></span><em>${STATE.queue.length}</em></div>
      </div>
      <button type="button" class="btn big" data-action="refresh">Actualizar inventario y precios</button>
      ${STATE.installPrompt ? '<button type="button" class="btn primary big" data-action="install">Instalar la app en este teléfono</button>' : ''}
      ${installed || STATE.installPrompt ? '' : '<p class="hint">Para instalarla: abre el menú del navegador y elige “Agregar a pantalla de inicio”.</p>'}
      <button type="button" class="btn danger big" data-action="logout">Cerrar sesión</button>`;
  }

  // ───────────── Eventos ─────────────

  app.addEventListener('click', async (event) => {
    const target = event.target.closest('button, [data-sale], [data-queued]');
    if (!target || !STATE.data) return;
    const { dataset } = target;
    if (dataset.tab) {
      STATE.tab = dataset.tab;
      if (dataset.tab === 'sales') STATE.report = null;
      renderTab();
      window.scrollTo(0, 0);
    } else if (dataset.category !== undefined) {
      STATE.category = dataset.category;
      renderTab();
    } else if (dataset.period) {
      STATE.period = dataset.period;
      STATE.report = null;
      renderTab();
    } else if (dataset.add) {
      addProduct(productById(Number(dataset.add)));
    } else if (dataset.step) {
      const product = productById(Number(dataset.id));
      setLineQty(product, null, inCart(product.id) + Number(dataset.step));
      renderCatalog();
    } else if (dataset.type) {
      openQuantity(productById(Number(dataset.type)), null);
    } else if (dataset.collect) {
      openCollect(STATE.report.credits.find((sale) => sale.id === Number(dataset.collect)));
    } else if (dataset.sale) {
      const sale = [...(STATE.report?.sales || []), ...(STATE.report?.credits || [])].find((row) => row.id === Number(dataset.sale));
      if (sale) openReceipt(sale, { phone: STATE.data.clients.find((client) => client.id === sale.clientId)?.phone || '' });
    } else if (dataset.queued !== undefined) {
      const entry = STATE.queue[Number(dataset.queued)];
      if (entry?.error && confirm(`Esta venta no se pudo enviar: ${entry.error}\n\n¿Descartarla del teléfono? Avisa al administrador antes de hacerlo.`)) {
        STATE.queue.splice(Number(dataset.queued), 1);
        write('queue', STATE.queue);
        await refresh().catch(() => {});
        render();
      } else if (entry) {
        openReceipt(entry.ticket);
      }
    } else if (dataset.action === 'client') openClients();
    else if (dataset.action === 'scan') openScanner();
    else if (dataset.action === 'checkout') openCheckout();
    else if (dataset.action === 'sync') sync();
    else if (dataset.action === 'refresh') {
      try {
        await refresh();
        render();
        toast('Actualizado');
      } catch (error) { toast(error.message, true); }
    } else if (dataset.action === 'install') {
      STATE.installPrompt?.prompt();
      STATE.installPrompt = null;
      renderTab();
    } else if (dataset.action === 'logout') {
      const warning = STATE.queue.length ? `Tienes ${STATE.queue.length} venta(s) sin enviar; se quedan en este teléfono hasta que vuelvas a entrar. ` : '';
      if (!confirm(`${warning}¿Cerrar sesión?`)) return;
      try { await api('/logout', { method: 'POST' }); } catch { toast('Sin señal: no se pudo cerrar la sesión', true); return; }
      STATE.data = null;
      STATE.cart = [];
      setClient(null);
      saveCart();
      localStorage.removeItem(KEY('data'));
      renderLogin();
    }
  });

  // ───────────── Arranque ─────────────

  async function start() {
    try {
      await refresh();
    } catch (error) {
      if (error.status === 401) return;
      if (!STATE.data || !error.offline) {
        app.innerHTML = `<div class="boot"><p>${esc(error.offline ? 'Sin conexión. Conéctate una vez para descargar tu inventario.' : error.message)}</p><button class="btn primary" type="button" id="retry">Reintentar</button></div>`;
        $('#retry').addEventListener('click', start);
        return;
      }
      toast('Sin señal: trabajando con lo guardado en el teléfono');
    }
    paintBrand();
    render();
    sync();
  }

  window.addEventListener('online', () => { setOnline(true); sync(); });
  window.addEventListener('offline', () => setOnline(false));
  // Sin sondeo: al volver a la app se trae la carga nueva y se envía lo pendiente.
  let lastRefresh = Date.now();
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || STATE.loggedOut || !STATE.data) return;
    await sync();
    if (Date.now() - lastRefresh < 60000 || sheetRoot.innerHTML) return;
    lastRefresh = Date.now();
    await refresh().then(() => { STATE.report = null; render(); }).catch(() => {});
  });
  // Con ventas pendientes y señal intermitente se reintenta mientras la app está abierta.
  setInterval(() => { if (!document.hidden && STATE.queue.length) sync(); }, 30000);
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    STATE.installPrompt = event;
    if (STATE.tab === 'account') renderTab();
  });

  const manifest = document.createElement('link');
  manifest.rel = 'manifest';
  manifest.href = `/vendedor/${SLUG}/app.webmanifest`;
  document.head.appendChild(manifest);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  start();
})();
