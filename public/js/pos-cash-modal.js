/* ===== Cobro en efectivo del punto de venta =====
 * Antes de cobrar en efectivo: total del ticket, lo que entrega el cliente y el cambio, en grande.
 * El importe llega ya capturado como «exacto», así que cobrar justo es un solo clic (o Enter).
 * app.js abre el modal y registra la venta; aquí sólo se captura el efectivo.
 */
(function () {
  const STEPS = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000];
  const MAX_AMOUNT = 99999999.99; // mismo tope que el cobro y el servidor
  const cents = (value) => Math.round(Number(value || 0) * 100);

  // Billetes con los que probablemente paguen: el total redondeado hacia arriba. La escala sigue
  // al importe (sirve igual para $85 que para 45,000 COP).
  function suggestions(total, limit = 3) {
    const due = cents(total);
    if (!(due > 0)) return [];
    const found = new Set();
    for (const step of STEPS) {
      if (step < total / 20) continue;
      const value = Math.ceil(due / (step * 100)) * step;
      if (cents(value) > due && value <= MAX_AMOUNT) found.add(value);
    }
    return [...found].sort((a, b) => a - b).slice(0, limit);
  }

  // Estado del cobro según lo recibido: falta, justo o cambio.
  function cashState(total, received) {
    if (received === '' || received === null || received === undefined || !Number.isFinite(Number(received))) return { kind: 'empty', amount: 0 };
    const value = Number(received);
    if (value > MAX_AMOUNT || (value >= 1000000 && value > total * 1000)) return { kind: 'invalid', amount: 0 };
    const difference = cents(value) - cents(total);
    if (difference < 0) return { kind: 'short', amount: -difference / 100 };
    return { kind: difference ? 'change' : 'exact', amount: difference / 100 };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { suggestions, cashState };
  if (typeof document === 'undefined') return;

  const $id = (id) => document.getElementById(id);
  let session = null;
  let reminderTimer = null;

  function paint() {
    if (!session) return;
    const input = $id('posCashInput');
    const state = cashState(session.total, input.value);
    const labels = {
      empty: 'Captura lo que entrega el cliente',
      invalid: 'Ese importe no es coherente, revísalo',
      short: 'Todavía falta',
      exact: 'Pago exacto, sin cambio',
      change: 'Cambio a entregar',
    };
    $id('posCashChangeBox').dataset.state = state.kind;
    $id('posCashChangeLabel').textContent = labels[state.kind];
    $id('posCashChange').textContent = state.kind === 'empty' || state.kind === 'invalid' ? '—' : session.money(state.amount);
    $id('posCashConfirm').disabled = !['exact', 'change'].includes(state.kind);
    document.querySelectorAll('#posCashChips button').forEach((button) => {
      button.classList.toggle('on', input.value !== '' && cents(button.dataset.value) === cents(input.value));
    });
    session.onInput?.(input.value);
  }

  function close(result) {
    if (!session) return;
    const { resolve, returnFocus } = session;
    session = null;
    const modal = $id('posCashModal');
    modal.classList.remove('show');
    modal.hidden = true;
    if (result === null) returnFocus?.focus?.({ preventScroll: true });
    resolve(result);
  }

  // options: { total, received, money, detail, convertedHtml, onInput }. Devuelve lo recibido o null.
  function open(options) {
    const modal = $id('posCashModal');
    if (!modal || session) return Promise.resolve(null);
    hideChange();
    const total = Number(options.total || 0);
    const received = Number(options.received || 0) >= total ? Number(options.received) : total;
    return new Promise((resolve) => {
      session = { resolve, total, money: options.money, onInput: options.onInput, openedAt: performance.now(), returnFocus: document.activeElement };
      $id('posCashTotal').textContent = options.money(total);
      $id('posCashDetail').textContent = options.detail || '';
      $id('posCashConverted').innerHTML = options.convertedHtml || '';
      const chips = $id('posCashChips');
      chips.replaceChildren(...[total, ...suggestions(total)].map((value, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.value = String(value);
        button.textContent = index === 0 ? 'Exacto' : options.money(value);
        return button;
      }));
      const input = $id('posCashInput');
      input.value = String(received);
      modal.hidden = false;
      modal.classList.add('show');
      paint();
      // En pantallas táctiles no se abre el teclado: primero se ven los billetes y el botón.
      if (window.matchMedia('(pointer: fine)').matches) { input.focus(); input.select(); }
      else $id('posCashConfirm').focus();
    });
  }

  // Después de cobrar el cambio sigue a la vista (el ticket ya se imprimió y falta entregarlo).
  function showChange(amount, money) {
    const box = $id('posChangeReminder');
    if (!box || !(Number(amount) > 0)) return;
    $id('posChangeReminderAmount').textContent = money(amount);
    box.hidden = false;
    clearTimeout(reminderTimer);
    reminderTimer = setTimeout(hideChange, 60000);
  }

  function hideChange() {
    clearTimeout(reminderTimer);
    const box = $id('posChangeReminder');
    if (box) box.hidden = true;
  }

  function init() {
    const modal = $id('posCashModal');
    if (!modal) return;
    // El clic o Enter que abrió el modal no debe cobrar de rebote.
    const tooSoon = () => !session || performance.now() - session.openedAt < 350;

    $id('posCashForm').addEventListener('submit', (event) => {
      event.preventDefault();
      if (tooSoon()) return;
      const input = $id('posCashInput');
      if (!['exact', 'change'].includes(cashState(session.total, input.value).kind)) return;
      close(Number(input.value));
    });
    $id('posCashInput').addEventListener('input', paint);
    $id('posCashChips').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-value]');
      if (!button) return;
      $id('posCashInput').value = button.dataset.value;
      paint();
      $id('posCashConfirm').focus();
    });
    $id('posCashClose').addEventListener('click', () => close(null));
    modal.addEventListener('click', (event) => { if (event.target === modal && !tooSoon()) close(null); });

    // Escáner: teclea en milisegundos y remata con Enter. Con el modal abierto no debe cobrar.
    let burst = 0; let lastAt = 0; let before = '';
    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(null); return; }
      const now = performance.now();
      const input = $id('posCashInput');
      if (event.key === 'Enter') {
        const scanned = burst >= 6 && now - lastAt <= 50;
        burst = 0;
        if (scanned || event.repeat || tooSoon()) {
          event.preventDefault();
          event.stopPropagation();
          if (scanned) { input.value = before; paint(); }
        }
        return;
      }
      if (event.key.length !== 1 || event.ctrlKey || event.altKey || event.metaKey) return;
      if (!burst || now - lastAt > 50) { before = input.value; burst = 0; }
      burst += 1;
      lastAt = now;
    }, true);

    $id('posChangeReminder')?.addEventListener('click', hideChange);
  }

  window.CbpCashModal = { open, showChange, hideChange, suggestions, cashState };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
