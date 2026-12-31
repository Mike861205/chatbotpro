/* ===== Mensajes en caja: la comanda y su aparición en la pantalla del cajero =====
 * Cada recordatorio se ve como una comanda colgada en el riel. El servidor manda los instantes de las
 * próximas horas y aquí se espera con el reloj de la caja (corregido con el del servidor), sin consultar
 * a cada minuto. Nunca interrumpe un cobro: espera a que no haya otra ventana ni productos en el ticket.
 */
(function () {
  const AREAS = {
    caja: { label: 'Caja', icon: 'ph-cash-register' },
    cocina: { label: 'Cocina', icon: 'ph-cooking-pot' },
    bodega: { label: 'Bodega', icon: 'ph-package' },
    limpieza: { label: 'Limpieza', icon: 'ph-broom' },
    sucursal: { label: 'Sucursal', icon: 'ph-storefront' },
    cierre: { label: 'Cierre', icon: 'ph-moon-stars' },
    seguridad: { label: 'Seguridad', icon: 'ph-shield-check' },
    aviso: { label: 'Aviso', icon: 'ph-megaphone' },
  };
  const MINUTE = 60 * 1000;
  const TICK_MS = 5000;
  const SNOOZE_MS = 10 * MINUTE;
  const CART_WAIT_MS = 5 * MINUTE; // con un ticket a medias espera esto como máximo
  const RETRY_MS = 30 * 1000;
  const REFRESH_MS = 2 * 60 * MINUTE;

  /**
   * Qué mensajes tocan ahora. Uno sin atender deja de mostrarse a la hora; si se pospuso, dura tres.
   * `snoozed` es { clave: instante en que vuelve }.
   */
  function pickDue(items, { now, snoozed = {}, confirmed = {}, showMs = 60 * MINUTE, keepMs = 180 * MINUTE }) {
    return items.filter((item) => {
      if (confirmed[item.key] || item.at > now) return false;
      const until = Number(snoozed[item.key]) || 0;
      if (until) return until <= now && now < item.at + keepMs;
      return now < item.at + showMs;
    });
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { AREAS, pickDue };
  if (typeof document === 'undefined') return;

  const areaOf = (key) => AREAS[key] || AREAS.aviso;
  const clock = (time) => { const [hour, minute] = time.split(':').map(Number); return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'a.m.' : 'p.m.'}`; };
  const localClock = (at) => clock(new Intl.DateTimeFormat('en-GB', { timeZone: businessTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at)));

  /** Una comanda. `live` la hace interactiva; sin él es sólo la vista previa del panel. */
  function ticket(message, { when = '', marked = [], live = false } = {}) {
    const area = areaOf(message.area);
    const tasks = message.tasks.map((task, index) => (live
      ? `<li><label><input type="checkbox" data-pm-key="${esc(message.key)}" data-pm-task="${index}" ${marked.includes(index) ? 'checked' : ''}><span class="pm-box" aria-hidden="true"><i class="ph-bold ph-check"></i></span><span class="pm-task">${esc(task)}</span></label></li>`
      : `<li><span class="pm-box" aria-hidden="true"></span><span class="pm-task">${esc(task)}</span></li>`)).join('');
    return `<article class="pm-ticket pm-${esc(message.area)}">
      <span class="pm-clip" aria-hidden="true"></span>
      <div class="pm-paper">
        <header><i class="ph-fill ${area.icon}" aria-hidden="true"></i><b>${area.label}</b><time>${esc(when)}</time></header>
        <h3>${esc(message.title)}</h3>
        ${tasks ? `<ul>${tasks}</ul>` : ''}
        ${message.note ? `<p class="pm-note">${esc(message.note)}</p>` : ''}
      </div>
    </article>`;
  }

  // ───────────────────────── Caja ─────────────────────────

  const STATE = { items: [], offset: 0, showMs: 60 * MINUTE, keepMs: 180 * MINUTE, loadedAt: 0, loading: null, again: false, open: [], marks: {}, waitingSince: 0, flushing: false, flushAt: 0, timer: 0, returnFocus: null };
  let MEMORY = null; // { confirmed: {clave: instante}, snoozed: {clave: instante}, queue: [{key, done, at}] }
  const now = () => Date.now() + STATE.offset;
  const storageKey = () => `cbp_pm_${ME?.tenant?.slug || 'x'}_${ME?.username || 'x'}`;

  function memory() {
    if (MEMORY) return MEMORY;
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(storageKey()) || 'null'); } catch { /* se empieza de cero */ }
    MEMORY = { confirmed: saved?.confirmed || {}, snoozed: saved?.snoozed || {}, queue: Array.isArray(saved?.queue) ? saved.queue : [] };
    return MEMORY;
  }
  function remember() {
    const oldest = now() - 2 * 24 * 60 * MINUTE;
    for (const map of [memory().confirmed, memory().snoozed]) for (const key of Object.keys(map)) if (map[key] < oldest) delete map[key];
    try { localStorage.setItem(storageKey(), JSON.stringify(MEMORY)); } catch { /* sin espacio: sigue en memoria */ }
  }

  async function load() {
    if (STATE.loading) { STATE.again = true; return STATE.loading; }
    STATE.loading = api('/api/pos-messages/due').then((data) => {
      STATE.items = Array.isArray(data.items) ? data.items : [];
      STATE.offset = Number(data.now) - Date.now() || 0;
      STATE.showMs = (Number(data.showMinutes) || 60) * MINUTE;
      STATE.keepMs = (Number(data.keepMinutes) || 180) * MINUTE;
    }).catch(() => { /* sin internet: siguen valiendo los que ya se tenían */ }).finally(() => {
      STATE.loadedAt = Date.now();
      STATE.loading = null;
      if (STATE.again) { STATE.again = false; load(); } else tick();
    });
    return STATE.loading;
  }

  /** Confirmaciones pendientes de enviar: si se va el internet, se mandan al volver. */
  async function flush() {
    const { queue } = memory();
    if (STATE.flushing || !queue.length || Date.now() < STATE.flushAt) return;
    STATE.flushing = true;
    try {
      while (queue.length) {
        try {
          await api('/api/pos-messages/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: queue[0].key, done: queue[0].done }) });
        } catch (error) {
          // Un rechazo del servidor (el mensaje cambió) no se arregla reintentando.
          if (!(error.status >= 400 && error.status < 500 && error.status !== 429)) { STATE.flushAt = Date.now() + RETRY_MS; break; }
        }
        queue.shift();
        remember();
      }
    } finally { STATE.flushing = false; }
  }

  const otherWindowOpen = () => Boolean(document.querySelector('.modal-bg.show:not([hidden]), dialog[open], .pos-sale-processing:not([hidden])'));

  function canInterrupt() {
    if (otherWindowOpen()) return false;
    const selling = typeof POS_CART !== 'undefined' && POS_CART.length > 0;
    if (!selling) { STATE.waitingSince = 0; return true; }
    if (!STATE.waitingSince) STATE.waitingSince = Date.now();
    return Date.now() - STATE.waitingSince >= CART_WAIT_MS;
  }

  function tick() {
    flush();
    if (!document.hidden && Date.now() - STATE.loadedAt > REFRESH_MS && !STATE.loading) { load(); return; }
    const due = pickDue(STATE.items, { now: now(), snoozed: memory().snoozed, confirmed: memory().confirmed, showMs: STATE.showMs, keepMs: STATE.keepMs });
    if (stage()) {
      // Ya hay un mensaje en pantalla: se cuelga lo nuevo y se quita lo que el dueño borró o apagó.
      const known = new Set(STATE.items.map((item) => item.key));
      const next = [...STATE.open.filter((item) => known.has(item.key)), ...due.filter((item) => !STATE.open.some((shown) => shown.key === item.key))];
      const changed = JSON.stringify(next.map((item) => item.key)) !== JSON.stringify(STATE.open.map((item) => item.key));
      if (!changed) return;
      const grew = next.some((item) => !STATE.open.some((shown) => shown.key === item.key) && item.sound);
      STATE.open = next;
      if (!next.length) close(); else { paint(); if (grew) chime(); }
      return;
    }
    if (!due.length) { STATE.waitingSince = 0; return; }
    if (document.hidden || !canInterrupt()) return;
    show(due);
  }

  // Campanita de mostrador, corta: distinta del timbre de pedidos para no confundirlos.
  function chime() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      const ctx = chime.ctx || (chime.ctx = new Ctx());
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      [[1318, 0], [1760, 0.2], [1318, 0.75], [1760, 0.95]].forEach(([frequency, delay]) => {
        const at = ctx.currentTime + 0.03 + delay;
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.22, at + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.6);
        oscillator.connect(gain).connect(ctx.destination);
        oscillator.start(at);
        oscillator.stop(at + 0.65);
      });
    } catch { /* el navegador bloqueó el sonido: el mensaje se ve igual */ }
  }

  const stage = () => document.getElementById('pmStage');

  function show(items) {
    STATE.open = items;
    STATE.waitingSince = 0;
    STATE.returnFocus = document.activeElement;
    const box = document.createElement('div');
    box.id = 'pmStage';
    box.className = 'pm-stage';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'pmStageTitle');
    box.tabIndex = -1;
    document.body.appendChild(box);
    box.addEventListener('change', (event) => {
      const input = event.target.closest('[data-pm-task]');
      if (!input) return;
      const marks = new Set(STATE.marks[input.dataset.pmKey] || []);
      if (input.checked) marks.add(Number(input.dataset.pmTask)); else marks.delete(Number(input.dataset.pmTask));
      STATE.marks[input.dataset.pmKey] = [...marks];
      syncActions();
    });
    box.addEventListener('click', (event) => {
      if (event.target.closest('#pmDone')) confirmAll();
      else if (event.target.closest('#pmLater')) later();
    });
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      const focusable = [...box.querySelectorAll('input, button:not(:disabled)')];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === focusable[0] || document.activeElement === box)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); focusable[0].focus(); }
    });
    paint();
    // El foco va a la ventana y no al botón: un lector de códigos termina en Enter y lo confirmaría solo.
    box.focus();
    if (items.some((item) => item.sound)) chime();
  }

  const missing = () => STATE.open.reduce((sum, item) => sum + (item.requireTasks ? item.tasks.length - (STATE.marks[item.key] || []).length : 0), 0);

  function syncActions() {
    const left = missing();
    const button = document.getElementById('pmDone');
    button.disabled = left > 0;
    document.getElementById('pmDoneLabel').textContent = left ? `Marca ${left === 1 ? 'la tarea que falta' : `las ${left} tareas que faltan`}` : 'Enterado';
  }

  function paint() {
    const name = String(ME?.displayName || ME?.username || '').trim().split(/\s+/)[0];
    stage().innerHTML = `<div class="pm-stage-in">
      <h2 id="pmStageTitle">${name ? `${esc(name)}, es` : 'Es'} hora de revisar ${STATE.open.length > 1 ? 'estas tareas' : 'esta tarea'}</h2>
      <div class="pm-rail" data-count="${Math.min(STATE.open.length, 4)}">${STATE.open.map((item) => ticket(item, { live: true, when: localClock(item.at), marked: STATE.marks[item.key] || [] })).join('')}</div>
      <div class="pm-actions"><button type="button" class="pm-later" id="pmLater"><i class="ph-bold ph-clock-clockwise"></i> Recordar en 10 minutos</button><button type="button" class="pm-done" id="pmDone"><i class="ph-bold ph-check"></i> <span id="pmDoneLabel">Enterado</span></button></div>
    </div>`;
    syncActions();
  }

  function close() {
    stage()?.remove();
    STATE.open = [];
    if (STATE.returnFocus?.isConnected) STATE.returnFocus.focus({ preventScroll: true });
    STATE.returnFocus = null;
  }

  function confirmAll() {
    if (missing()) return;
    for (const item of STATE.open) {
      memory().confirmed[item.key] = now();
      memory().queue.push({ key: item.key, done: STATE.marks[item.key] || [] });
      delete STATE.marks[item.key];
    }
    remember();
    close();
    STATE.flushAt = 0;
    flush();
  }

  function later() {
    // Las tareas ya marcadas se conservan para cuando vuelva.
    for (const item of STATE.open) memory().snoozed[item.key] = now() + SNOOZE_MS;
    remember();
    close();
    toast('Te lo recordamos en 10 minutos');
  }

  function start() {
    if (STATE.timer) return;
    STATE.timer = setInterval(tick, TICK_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (Date.now() - STATE.loadedAt > 15 * MINUTE) load(); else tick(); } });
    load();
  }

  window.PosMessageTicket = { AREAS, ticket, clock, localClock };
  window.CbpPosMessages = { start, reload: () => { if (STATE.timer) load(); } };
})();
