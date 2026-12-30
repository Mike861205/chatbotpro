/* ===== Mensajes para el cajero + pantalla del cliente =====
 * Todo lo que se muestra es verdadero y sale de los datos reales de la caja: saludo con
 * nombre y racha, confirmación de cada cobro, espejo de la semana y la lista de lo que se
 * mide. El dueño puede apagar cada pieza desde el Semáforo de cajas → Configurar.
 */
(() => {
  const DISPLAY_KEY = 'cbp_customer_display_v1';
  const DISPLAY_URL = '/static/customer-display.html';
  const ME_TTL_MS = 120 * 1000;
  const DONE_MS = 9000;

  const STATE = { me: null, meAt: 0, sessionId: null, loading: null, done: null, doneTimer: 0, lastPublished: '', publishTimer: 0, dayTimer: 0, dayKey: '' };

  const METHOD_LABEL = { cash: 'Efectivo', card: 'Tarjeta', transfer: 'Transferencia', platform: 'Plataforma', mixed: 'Pago mixto', credit: 'Crédito' };
  const TIPS = [
    'Cada venta, cancelación y cambio de pago queda ligado a tu usuario. Así tu trabajo siempre tiene respaldo.',
    'Entrega el ticket en cada venta: es el comprobante de tu cliente y tu respaldo.',
    'Al cerrar, cuenta el efectivo con calma: una diferencia pequeña también se revisa.',
    'Los cortes sin faltante suman a tu racha. Un día a la vez.',
    'Si el cliente paga con billete grande, dile el cambio en voz alta: se evita cualquier malentendido.',
  ];

  const $id = (id) => document.getElementById(id);
  const meObj = () => (typeof ME !== 'undefined' ? ME : null);
  const money = (value) => (typeof fmtMoney === 'function' ? fmtMoney(value) : `$${Number(value || 0).toFixed(2)}`);
  const escape = (value) => (typeof esc === 'function' ? esc(value) : String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'equipo';
  const dayIndex = () => Math.floor(Date.now() / 86400000);
  const hhmm = (date = new Date()) => date.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false });

  // ───────────────────────── Datos de la caja ─────────────────────────

  const openSessionId = () => (typeof POS_OVERVIEW !== 'undefined' ? POS_OVERVIEW?.activeSession?.id ?? null : null);

  async function loadMe(force = false) {
    if (!force && STATE.me && Date.now() - STATE.meAt < ME_TTL_MS) return STATE.me;
    if (STATE.loading) return STATE.loading;
    STATE.loading = api('/api/semaphore/me')
      .then((data) => { STATE.me = data; STATE.meAt = Date.now(); STATE.sessionId = openSessionId(); return data; })
      .catch(() => STATE.me)
      .finally(() => { STATE.loading = null; });
    return STATE.loading;
  }

  const nudgeOn = (key) => Boolean(STATE.me?.active && STATE.me.nudges?.[key]);

  // ───────────────────────── Bienvenida ─────────────────────────

  function welcomeKey() {
    const me = meObj();
    return `cbp_welcome_${me?.username || 'x'}_${new Date().toISOString().slice(0, 10)}`;
  }

  function welcomeBody(me) {
    const s = me.streak || {};
    const tolerance = Number(me.tolerance) || 0;
    if (s.streak >= 3) {
      const next = s.next ? ` Te faltan <b>${s.next.remaining}</b> para ser <b>${escape(s.next.label)}</b>.` : '';
      return `Llevas <b>${s.streak}</b> cortes seguidos sin faltante${s.level ? `: eres <b>${escape(s.level.label)}</b>` : ''}.${next}`;
    }
    if (!s.closes) return 'Cada venta que registras queda a tu nombre: es tu mejor respaldo. ¡Que tengas un buen turno!';
    if (s.lastExact) return 'Tu último corte cuadró exacto. Hoy toca repetirlo.';
    if (s.lastDifference !== null && s.lastDifference < -tolerance) {
      return `Tu último corte tuvo una diferencia de <b>${escape(money(s.lastDifference))}</b>. Hoy con calma: cada venta queda a tu nombre y te respalda.`;
    }
    return 'Tu último corte quedó dentro de lo normal. Vamos por otro igual.';
  }

  function welcomeChips(me) {
    const s = me.streak || {};
    const chips = [];
    if (s.streak > 0) chips.push(`<span class="cn-chip good"><i class="ph-fill ph-fire"></i> Racha: ${s.streak} corte${s.streak === 1 ? '' : 's'}</span>`);
    if (s.best > s.streak) chips.push(`<span class="cn-chip"><i class="ph-bold ph-trophy"></i> Tu mejor racha: ${s.best}</span>`);
    const week = me.mirror;
    if (week && week.cancelRate?.value !== null && week.cancelRate?.value !== undefined) {
      const ref = week.cancelRate.ref;
      chips.push(`<span class="cn-chip"><i class="ph-bold ph-x-circle"></i> Tus cancelaciones (7 días): ${week.cancelRate.value}%${ref !== null && ref !== undefined ? ` · promedio ${ref}%` : ''}</span>`);
    }
    return chips.join('');
  }

  const greetingWord = () => {
    const hour = new Date().getHours();
    return hour < 12 ? 'Buenos días' : hour < 19 ? 'Buenas tardes' : 'Buenas noches';
  };

  const bindMeasured = () => $id('cnMeasuredToggle')?.addEventListener('click', (event) => {
    const panel = $id('cnMeasured');
    panel.hidden = !panel.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
  });

  const measuredPanel = (measured) => (measured.length ? `<div class="cn-measured" id="cnMeasured" hidden>
        <p>Esto es lo que se revisa para proteger tu trabajo y el de todo el equipo:</p>
        <ul>${measured.map((item) => `<li><i class="ph-bold ${escape(item.icon)}"></i>${escape(item.text)}</li>`).join('')}</ul>
      </div>` : '');

  // ───────────────────── Lectura del turno (apertura, operación y cierre) ─────────────────────

  const MOOD_ICON = { opening: 'ph-sun-horizon', good: 'ph-thumbs-up', warn: 'ph-eye', closing: 'ph-lock-key', closed: 'ph-check-circle' };
  const dayStorageKey = () => `cbp_coach_min_${meObj()?.username || 'x'}`;

  function dayTile(tile) {
    const isCash = tile.id === 'cash';
    const big = isCash ? money(tile.amount) : String(tile.value ?? '');
    const note = isCash ? tile.value : tile.difference !== undefined ? money(tile.difference) : '';
    return `<article class="cn-tile" data-tone="${escape(tile.tone)}" data-tile="${escape(tile.id)}">
        <header><i class="ph-fill ${escape(tile.icon)}"></i><span>${escape(tile.title)}</span></header>
        <strong>${escape(big)}</strong>
        ${note ? `<small>${escape(note)}</small>` : ''}
        <p>${escape(tile.text)}</p>
      </article>`;
  }

  function scheduleDayRefresh(day) {
    clearTimeout(STATE.dayTimer);
    if (!day?.refreshInSeconds) return;
    STATE.dayTimer = setTimeout(() => loadMe(true).then(renderWelcome), day.refreshInSeconds * 1000);
  }

  function renderDay(host, me) {
    const day = me.day;
    // Al cerrarlo queda reducido a una franja; con el siguiente mensaje se vuelve a abrir solo.
    const minimized = sessionStorage.getItem(dayStorageKey()) === day.key;
    const isNew = STATE.dayKey !== day.key;
    STATE.dayKey = day.key;
    const measured = me.measured || [];
    const card = document.createElement('div');
    card.id = 'cnWelcome';
    card.className = `cn-day${minimized ? ' is-min' : ''}${isNew ? ' is-new' : ''}`;
    card.dataset.mood = day.mood;
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', 'Mensaje de tu turno');
    const badge = `<span class="cn-day-badge"><i class="ph-fill ${MOOD_ICON[day.mood] || 'ph-hand-waving'}"></i></span>`;
    const pending = day.warnings ? `<span class="cn-day-count">${day.warnings === 1 ? '1 punto por cuidar' : `${day.warnings} puntos por cuidar`}</span>` : '';
    card.innerHTML = minimized
      ? `<div class="cn-day-head">${badge}
          <div class="cn-day-title"><p class="cn-day-headline">${escape(day.headline)}</p></div>
          ${pending}<button type="button" class="cn-day-btn" id="cnDayOpen">Ver mi turno</button>
        </div>`
      : `<div class="cn-day-head">${badge}
          <div class="cn-day-title">
            <span class="cn-day-phase">${escape(day.phaseLabel)} · actualizado ${hhmm(new Date(STATE.meAt || Date.now()))}</span>
            <h3>${greetingWord()}, ${escape(firstName(me.name))}</h3>
            <p class="cn-day-headline">${escape(day.headline)}</p>
          </div>
          ${pending}<button type="button" class="cn-day-btn cn-day-x" id="cnDayClose" aria-label="Reducir mensaje"><i class="ph-bold ph-minus"></i></button>
        </div>
        <div class="cn-day-tiles">${day.tiles.map(dayTile).join('')}</div>
        <div class="cn-day-foot">
          <span><i class="ph-fill ph-shield-check"></i> Cada movimiento queda registrado a tu nombre y se revisa junto con tu corte: es tu respaldo.</span>
          ${measured.length ? '<button type="button" class="cn-day-btn" id="cnMeasuredToggle" aria-expanded="false">Qué se mide en tu caja</button>' : ''}
        </div>
        ${measuredPanel(measured)}`;
    host.insertBefore(card, host.firstChild);
    $id('cnDayClose')?.addEventListener('click', () => {
      sessionStorage.setItem(dayStorageKey(), day.key);
      renderWelcome();
    });
    $id('cnDayOpen')?.addEventListener('click', () => {
      sessionStorage.removeItem(dayStorageKey());
      renderWelcome();
    });
    bindMeasured();
  }

  function renderWelcome() {
    const host = $id('view-pos');
    const me = STATE.me;
    $id('cnWelcome')?.remove();
    if (!host || !me?.active || !me.nudges?.greeting) return;
    scheduleDayRefresh(me.day);
    if (me.day) return renderDay(host, me);
    if (sessionStorage.getItem(welcomeKey())) return;
    const word = greetingWord();
    const gold = (me.streak?.streak || 0) >= 15;
    const tip = TIPS[dayIndex() % TIPS.length];
    const measured = me.measured || [];
    const card = document.createElement('div');
    card.id = 'cnWelcome';
    card.className = 'cn-welcome';
    card.dataset.tone = gold ? 'gold' : 'blue';
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', 'Mensaje de bienvenida');
    card.innerHTML = `
      <span class="cn-badge"><i class="ph-fill ${gold ? 'ph-medal' : 'ph-hand-waving'}"></i></span>
      <div>
        <h3>${word}, ${escape(firstName(me.name))}</h3>
        <p>${welcomeBody(me)}</p>
        <div class="cn-chips">${welcomeChips(me)}<span class="cn-chip"><i class="ph-bold ph-lightbulb"></i> ${escape(tip)}</span></div>
      </div>
      <div class="cn-welcome-actions">
        <button type="button" class="cn-dismiss" id="cnWelcomeClose" aria-label="Cerrar mensaje"><i class="ph-bold ph-x"></i></button>
        ${measured.length ? '<button type="button" class="cn-link" id="cnMeasuredToggle" aria-expanded="false">Qué se mide en tu caja</button>' : ''}
      </div>
      ${measuredPanel(measured)}`;
    host.insertBefore(card, host.firstChild);
    $id('cnWelcomeClose').addEventListener('click', () => {
      sessionStorage.setItem(welcomeKey(), '1');
      card.remove();
    });
    bindMeasured();
  }

  // ───────────────────────── Confirmación de cobro ─────────────────────────

  function saleHasCash(sale) {
    return sale.paymentMethod === 'cash' || (sale.paymentMethod === 'mixed' && Number(sale.paymentBreakdown?.cash) > 0);
  }

  function showSaleConfirm(sale) {
    $id('cnSale')?.remove();
    const me = STATE.me;
    const name = me?.name || meObj()?.displayName || meObj()?.username || '';
    const label = METHOD_LABEL[sale.paymentMethod] || (String(sale.paymentMethod || '').startsWith('custom_') ? 'Otro medio' : 'Cobrado');
    const cash = saleHasCash(sale);
    const change = Number(sale.cashChange) || 0;
    const changeBlock = !cash
      ? ''
      : change > 0
        ? `<div class="cn-change"><small>Cambio para el cliente</small><strong>${escape(money(change))}</strong></div>`
        : '<div class="cn-change"><small>Pago exacto</small><strong>Sin cambio</strong></div>';
    const box = document.createElement('div');
    box.id = 'cnSale';
    box.className = 'cn-sale';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    box.innerHTML = `
      <div class="cn-sale-head"><i class="ph-fill ph-check-circle"></i><span>Venta <b>#${escape(sale.id ?? '')}</b> registrada · ${hhmm()}</span></div>
      <div class="cn-sale-total">${escape(label)} · total <strong>${escape(money(sale.total))}</strong></div>
      ${changeBlock}
      <div class="cn-sale-foot"><i class="ph-bold ph-receipt"></i><span>Cobró <b>${escape(firstName(name))}</b>. Entrega el ticket al cliente.</span></div>
      <div class="cn-sale-bar"></div>`;
    document.body.appendChild(box);
    clearTimeout(box._t);
    box._t = setTimeout(() => {
      box.classList.add('out');
      setTimeout(() => box.remove(), 320);
    }, 6000);
    box.addEventListener('click', () => box.remove());
  }

  function afterSale(sale, context = {}) {
    if (!sale) return;
    if (nudgeOn('saleConfirm') && !context.creditEdit) showSaleConfirm(sale);
    if (STATE.me?.customerScreen) {
      const cash = saleHasCash(sale);
      STATE.done = {
        until: Date.now() + DONE_MS,
        saleId: sale.id, totalText: money(sale.total), cash,
        receivedText: cash ? money(sale.cashReceived || 0) : '',
        changeText: cash ? money(sale.cashChange || 0) : '',
        label: METHOD_LABEL[sale.paymentMethod] || '',
      };
      clearTimeout(STATE.doneTimer);
      STATE.doneTimer = setTimeout(() => { STATE.done = null; syncDisplay(); }, DONE_MS + 150);
      publish();
    }
  }

  // ───────────────────────── Espejo en el cierre ─────────────────────────

  function onCloseOpen() {
    $id('cnMirror')?.remove();
    const me = STATE.me;
    if (!me?.active || !me.nudges?.mirror) return;
    const host = document.querySelector('#posCloseModal .pos-close-scroll-content');
    if (!host) return;
    const week = me.mirror;
    const s = me.streak || {};
    const items = [];
    if (s.closes) {
      items.push(`<div class="cn-mirror-item ${s.streak >= 3 ? 'good' : ''}"><small>Racha sin faltante</small><strong>${s.streak}</strong><span>${s.next ? `${s.next.remaining} para ${escape(s.next.label)}` : s.level ? escape(s.level.label) : 'cortes seguidos'}</span></div>`);
    }
    const cell = (label, metric, unit = '%') => {
      if (!metric || metric.value === null || metric.value === undefined) return '';
      const ref = metric.ref !== null && metric.ref !== undefined ? `Promedio de otras cajas: ${metric.ref}${unit}` : 'Tus últimos 7 días';
      const good = metric.ref !== null && metric.ref !== undefined && metric.value <= metric.ref;
      return `<div class="cn-mirror-item ${good ? 'good' : ''}"><small>${label}</small><strong>${metric.value}${unit}</strong><span>${escape(ref)}</span></div>`;
    };
    if (week) {
      items.push(cell('Tus cancelaciones', week.cancelRate));
      items.push(cell('Cambios de forma de pago', week.paymentEditRate, ' /100'));
    }
    const content = items.filter(Boolean).join('');
    if (!content) return;
    const box = document.createElement('div');
    box.id = 'cnMirror';
    box.className = 'cn-mirror';
    box.innerHTML = `<h4><i class="ph-bold ph-mirror"></i> Tu semana, de un vistazo</h4><p>Datos reales de tu caja. Cuenta el efectivo con calma: lo que registras te respalda.</p><div class="cn-mirror-grid">${content}</div>`;
    host.insertBefore(box, host.firstChild);
  }

  // ───────────────────────── Pantalla del cliente ─────────────────────────

  function buildDisplayState() {
    const me = meObj();
    const base = {
      v: 1, t: Date.now(), business: me?.tenant?.businessName || '', branch: me?.branchName || '',
      cashier: STATE.me?.name || me?.displayName || me?.username || '',
    };
    const cart = typeof POS_CART !== 'undefined' && Array.isArray(POS_CART) ? POS_CART : [];
    if (!cart.length) {
      if (STATE.done && Date.now() < STATE.done.until) return { ...base, phase: 'done', ...STATE.done };
      return { ...base, phase: 'idle' };
    }
    const total = typeof posGrandTotal === 'function' ? posGrandTotal() : 0;
    const items = cart.map((item) => ({
      name: String(item.name || 'Producto'), qty: Number(item.qty) || 1,
      priceText: money(item.price), lineText: money((Number(item.price) || 0) * (Number(item.qty) || 1)),
    }));
    const state = { ...base, phase: 'cart', items, totalText: money(total) };
    const method = typeof POS_PAYMENT_METHOD !== 'undefined' ? POS_PAYMENT_METHOD : '';
    const received = Number($id('posCashReceived')?.value || 0);
    if (method === 'cash' && received > 0) {
      state.phase = 'pay';
      state.receivedText = money(received);
      state.changeText = money(Math.max(received - total, 0));
      state.short = received + 0.0001 < total;
    }
    return state;
  }

  function publish() {
    if (!STATE.me?.customerScreen) return;
    const payload = buildDisplayState();
    const { t, ...stable } = payload;
    const signature = JSON.stringify(stable);
    if (signature === STATE.lastPublished) return;
    STATE.lastPublished = signature;
    try { localStorage.setItem(DISPLAY_KEY, JSON.stringify(payload)); } catch { /* sin espacio o bloqueado: la pantalla sólo deja de actualizarse */ }
  }

  function syncDisplay() {
    if (!STATE.me?.customerScreen) return;
    clearTimeout(STATE.publishTimer);
    STATE.publishTimer = setTimeout(publish, 60);
  }

  function openDisplay() {
    const win = window.open(DISPLAY_URL, 'cbpCustomerDisplay', 'popup=yes,width=1100,height=720');
    if (!win) {
      toast('El navegador bloqueó la ventana. Permite las ventanas emergentes de este sitio y vuelve a intentar.', true);
      return;
    }
    STATE.lastPublished = '';
    publish();
    win.focus?.();
    toast('Pantalla del cliente abierta. Arrástrala al segundo monitor y presiona "Pantalla completa".');
  }

  function addDisplayButton() {
    const bar = $id('posActionIcons');
    if (!bar || !STATE.me?.customerScreen || $id('posOpenCustomerScreen')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pos-action-btn cn-customer-btn tone-cyan';
    button.id = 'posOpenCustomerScreen';
    button.innerHTML = `<span class="pos-action-ic">${window.CbpPosIcons?.svg('screen') || '<i class="ph-bold ph-monitor"></i>'}</span> Pantalla del cliente`;
    button.addEventListener('click', openDisplay);
    bar.appendChild(button);
  }

  // ───────────────────────── Ganchos desde app.js ─────────────────────────

  function onActions() {
    if (STATE.me) addDisplayButton();
    else loadMe().then(addDisplayButton);
  }

  function onPosLoaded() {
    // Abrir o cerrar la caja cambia de etapa: ahí no sirve el dato guardado.
    loadMe(Boolean(STATE.me) && STATE.sessionId !== openSessionId()).then(() => {
      addDisplayButton();
      renderWelcome();
      publish();
    });
  }

  window.CbpNudges = { onActions, onPosLoaded, afterSale, onCloseOpen, syncDisplay };
})();
