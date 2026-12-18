/* Pantalla del cliente: sólo muestra lo que la caja publica en este mismo navegador. */
(() => {
  const KEY = 'cbp_customer_display_v1';
  const TIPS = [
    'Tu ticket es tu comprobante: pídelo siempre.',
    'Aquí ves cada producto y cada centavo de tu cuenta.',
    'Si algo no coincide con lo que pediste, avísanos con confianza.',
  ];
  const MAX_ROWS = 7;
  const $ = (id) => document.getElementById(id);
  const root = $('cd');
  let lastSignature = '';
  let tipTimer = 0;
  let tipIndex = 0;

  function text(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    return node;
  }

  function readState() {
    try {
      const raw = localStorage.getItem(KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function showView(phase) {
    root.dataset.phase = phase;
    $('cdIdle').hidden = phase !== 'idle';
    $('cdCart').hidden = !(phase === 'cart' || phase === 'pay');
    $('cdDone').hidden = phase !== 'done';
  }

  function renderHeader(state) {
    $('cdBusiness').textContent = state.business || 'Bienvenido';
    $('cdBranch').textContent = state.branch || '';
    const attend = $('cdAttend');
    if (state.cashier) {
      attend.hidden = false;
      attend.replaceChildren(document.createTextNode('Te atiende '), text('b', '', state.cashier));
    } else {
      attend.hidden = true;
    }
  }

  function renderCart(state) {
    const list = $('cdItems');
    const items = Array.isArray(state.items) ? state.items : [];
    // Lo más reciente (el final de la cuenta) es lo que importa ver mientras se captura.
    const shown = items.slice(-MAX_ROWS);
    const nodes = shown.map((item) => {
      const row = document.createElement('div');
      row.className = 'cd-item';
      row.append(text('span', 'q', `${item.qty}×`));
      const name = text('span', 'n', item.name);
      if (item.qty > 1) name.append(text('small', '', `${item.priceText} c/u`));
      row.append(name, text('span', 'l', item.lineText));
      return row;
    });
    if (items.length > shown.length) nodes.unshift(text('div', 'cd-more', `… y ${items.length - shown.length} producto${items.length - shown.length === 1 ? '' : 's'} más arriba`));
    list.replaceChildren(...nodes);
    $('cdTotal').textContent = state.totalText || '';
    const pay = $('cdPay');
    pay.hidden = state.phase !== 'pay';
    if (state.phase === 'pay') {
      $('cdReceived').textContent = state.receivedText || '';
      const box = $('cdChangeBox');
      box.classList.toggle('short', Boolean(state.short));
      $('cdChangeLabel').textContent = state.short ? 'Pago incompleto' : 'Tu cambio';
      $('cdChange').textContent = state.short ? 'Falta dinero' : state.changeText || '';
    }
  }

  function renderDone(state) {
    $('cdDoneSub').textContent = state.saleId ? `Venta #${state.saleId} registrada${state.label ? ` · ${state.label}` : ''}` : 'Venta registrada';
    const grid = $('cdDoneGrid');
    const cells = [];
    const cell = (label, value, className) => {
      const box = document.createElement('div');
      if (className) box.className = className;
      box.append(text('small', '', label), text('b', '', value));
      return box;
    };
    cells.push(cell('Total', state.totalText || ''));
    if (state.cash) {
      cells.push(cell('Recibido', state.receivedText || ''));
      cells.push(cell('Tu cambio', state.changeText || '', 'cd-change'));
    }
    grid.replaceChildren(...cells);
  }

  function rotateTip() {
    const tip = $('cdIdleTip');
    tip.textContent = TIPS[tipIndex % TIPS.length];
    tipIndex += 1;
  }

  function render() {
    const state = readState() || { phase: 'idle' };
    const signature = JSON.stringify({ ...state, t: 0 });
    if (signature === lastSignature) return;
    lastSignature = signature;
    renderHeader(state);
    const phase = ['cart', 'pay', 'done'].includes(state.phase) ? state.phase : 'idle';
    showView(phase);
    if (phase === 'cart' || phase === 'pay') renderCart(state);
    if (phase === 'done') renderDone(state);
  }

  window.addEventListener('storage', (event) => { if (event.key === KEY) render(); });
  // Respaldo: algunos navegadores suspenden los eventos de ventanas en segundo plano.
  setInterval(render, 1000);

  $('cdFull').addEventListener('click', () => {
    (root.requestFullscreen || document.documentElement.requestFullscreen).call(document.documentElement).catch(() => {});
  });
  document.addEventListener('fullscreenchange', () => root.classList.toggle('is-full', Boolean(document.fullscreenElement)));

  rotateTip();
  tipTimer = setInterval(rotateTip, 9000);
  window.addEventListener('beforeunload', () => clearInterval(tipTimer));
  render();
})();
