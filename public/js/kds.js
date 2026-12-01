(() => {
  const segments = location.pathname.split('/').filter(Boolean);
  const slug = segments[1] || '';
  const token = segments[2] || '';
  const endpoint = `/api/kds/public/${encodeURIComponent(slug)}/${encodeURIComponent(token)}`;
  const ACTIVE_FALLBACK_MS = 60 * 1000;
  const IDLE_FALLBACK_MS = 30 * 60 * 1000;
  // Both fallbacks above only run while the socket is down: with a healthy socket the
  // server pushes `kds_update` after every committed change, so nothing is polled.
  const SCHEDULED_LEAD_MS = 30 * 60 * 1000; // the server reveals scheduled orders 30 min ahead
  const SCHEDULED_SLACK_MS = 5 * 1000;
  const SOUND_KEY = `cbp:kds:sound:${slug}`;
  let clockSkewMs = 0;
  let payloadDay = '';
  let payload = null;
  let loading = false;
  let refreshAgain = false;
  let bootstrapped = false;
  let knownPending = new Set();
  let soundEnabled = localStorage.getItem(SOUND_KEY) !== '0';
  let audioContext = null;
  let toastTimer = null;
  let refreshTimer = null;
  let socket = null;

  const $ = (selector) => document.querySelector(selector);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

  function setConnection(mode, label) {
    const el = $('#connectionState');
    el.className = `kds-connection ${mode}`;
    el.querySelector('span').textContent = label;
  }

  function toast(message, error = false) {
    const el = $('#kdsToast');
    el.querySelector('span').textContent = message;
    el.className = `kds-toast show${error ? ' error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'kds-toast'; }, 2600);
  }

  function playAlert() {
    if (!soundEnabled) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioContext ||= new AudioCtx();
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    const start = audioContext.currentTime + .03;
    [740, 988, 1245].forEach((frequency, index) => {
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(.0001, start + index * .22);
      gain.gain.exponentialRampToValueAtTime(.18, start + index * .22 + .025);
      gain.gain.exponentialRampToValueAtTime(.0001, start + index * .22 + .17);
      oscillator.connect(gain);
      gain.connect(audioContext.destination);
      oscillator.start(start + index * .22);
      oscillator.stop(start + index * .22 + .19);
    });
  }

  function syncSoundButton() {
    const button = $('#soundBtn');
    button.classList.toggle('active', soundEnabled);
    button.setAttribute('aria-pressed', String(soundEnabled));
    button.querySelector('i').className = soundEnabled ? 'ph-bold ph-speaker-high' : 'ph-bold ph-speaker-slash';
  }

  function itemModifiers(item) {
    if (item.modifiersLabel) return String(item.modifiersLabel);
    if (Array.isArray(item.modifiers) && item.modifiers.length) {
      return item.modifiers.map((modifier) => modifier?.name || modifier?.label || '').filter(Boolean).join(', ');
    }
    return item.variantName ? String(item.variantName) : '';
  }

  function itemList(items) {
    return items.map((item) => {
      const modifiers = itemModifiers(item);
      return `<li>
        <span class="item-qty">${esc(item.qty || 1)}×</span>
        <span><span class="item-name">${esc(item.name || 'Producto')}</span>${modifiers ? `<small class="item-mods">${esc(modifiers)}</small>` : ''}</span>
      </li>`;
    }).join('');
  }

  function minutesSince(date) {
    const ms = Date.now() - new Date(date).getTime();
    return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 60000)) : 0;
  }

  function timeLabel(date) {
    try { return new Intl.DateTimeFormat('es-MX', { timeZone: payload?.tenant?.timezone || undefined, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(date)); }
    catch { return '--:--'; }
  }

  function moneyLabel(value) {
    try { return new Intl.NumberFormat('es-MX', { style: 'currency', currency: payload?.tenant?.currency || 'MXN' }).format(Number(value || 0)); }
    catch { return `$${Number(value || 0).toFixed(2)}`; }
  }

  function ticketCard(ticket) {
    const deliveryArea = payload.area.type === 'delivery';
    const age = minutesSince(ticket.createdAt);
    const urgent = ticket.status !== 'ready' && age >= 15;
    const action = deliveryArea
      ? ['completed', 'ph-package', 'Pedido recogido']
      : ticket.status === 'pending'
      ? ['preparing', 'ph-cooking-pot', 'Iniciar preparación']
      : ticket.status === 'preparing'
        ? ['ready', 'ph-check-circle', 'Marcar listo']
        : ['completed', 'ph-hand-palm', 'Entregar / retirar'];
    const back = deliveryArea ? '' : ticket.status === 'preparing' ? 'pending' : ticket.status === 'ready' ? 'preparing' : '';
    const channelLabel = ticket.channel === 'table_round' ? 'Mesa' : ticket.channel === 'pos' ? 'Punto de venta' : 'Chatbot';
    const scheduledLabel = ticket.scheduledFor
      ? new Intl.DateTimeFormat('es-MX', { timeZone: payload?.tenant?.timezone || undefined, weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ticket.scheduledFor))
      : '';
    const ticketLabel = ticket.channel === 'table_round'
      ? `Mesa ${ticket.tableNumber} · Ronda ${ticket.roundNumber}`
      : `#${ticket.id}`;
    const otherNames = ticket.otherItems.map((item) => `${item.qty || 1}× ${item.name || 'Producto'}`).join(' · ');
    const routeNames = ticket.routedAreas.map((area) => area.name).join(' + ');
    const progressLabels = { pending: 'Pendiente', preparing: 'Preparando', ready: 'Lista', completed: 'Lista' };
    const preparationProgress = (ticket.preparationProgress || []).map((area) =>
      `<span class="delivery-step ${esc(area.status)}"><i class="ph-bold ${area.status === 'pending' ? 'ph-clock' : area.status === 'preparing' ? 'ph-cooking-pot' : 'ph-check-circle'}"></i>${esc(area.name)}: ${progressLabels[area.status] || 'Pendiente'}</span>`
    ).join('');
    return `<article class="kds-ticket ${urgent ? 'urgent' : ''}" data-ticket="${ticket.id}" style="--ticket-color:${esc(payload.area.color)}">
      <div class="ticket-head">
        <div class="ticket-number">${esc(ticketLabel)}<span class="ticket-channel">${channelLabel}</span></div>
        <div class="ticket-time"><b>${timeLabel(ticket.createdAt)}</b><small class="${urgent ? 'late' : ''}">hace ${age} min</small></div>
      </div>
      <div class="ticket-meta">
        ${ticket.customerName ? `<span><i class="ph-bold ph-user"></i> ${esc(ticket.customerName)}</span>` : ''}
        ${ticket.waiterName ? `<span><i class="ph-bold ph-identification-badge"></i> Mesero: ${esc(ticket.waiterName)}</span>` : ''}
        ${ticket.branchName ? `<span><i class="ph-bold ph-storefront"></i> ${esc(ticket.branchName)}</span>` : ''}
        ${scheduledLabel ? `<span><i class="ph-bold ph-calendar-check"></i> Programado: ${esc(scheduledLabel)}</span>` : ''}
        <span><i class="ph-bold ${ticket.receivingModeBehavior === 'delivery' || ticket.delivery === 'domicilio' ? 'ph-scooter' : (ticket.delivery === 'comer_sucursal' ? 'ph-fork-knife' : 'ph-shopping-bag-open')}"></i> ${esc(ticket.receivingModeLabel || ticket.delivery || 'mostrador')}</span>
        ${ticket.isMixed ? `<span class="mixed-badge"><i class="ph-bold ph-arrows-split"></i> Mixto: ${esc(routeNames || 'varias áreas')}</span>` : ''}
      </div>
      ${deliveryArea ? `<div class="delivery-details">
        <strong><i class="ph-bold ph-user"></i> ${esc(ticket.customerName || 'Cliente')}</strong>
        <span><i class="ph-bold ph-map-pin"></i> Colonia: ${esc(ticket.deliveryNeighborhood || 'Sin colonia registrada')}</span>
        ${ticket.deliveryAddress ? `<span><i class="ph-bold ph-house-line"></i> ${esc(ticket.deliveryAddress)}</span>` : ''}
        <b>${esc(moneyLabel(ticket.total))}</b>
      </div>
      <div class="delivery-progress">${preparationProgress || '<span class="delivery-step pending"><i class="ph-bold ph-clock"></i>Sin área de preparación asignada</span>'}</div>` : ''}
      <ul class="ticket-items">${itemList(ticket.areaItems)}</ul>
      ${ticket.notes ? `<div class="ticket-notes"><span><i class="ph-fill ph-warning-circle"></i> NOTA DEL PEDIDO</span><b>${esc(ticket.notes)}</b></div>` : ''}
      ${ticket.otherItems.length ? `<details class="ticket-other"><summary>${ticket.otherItems.length} partida(s) enviadas a otra área</summary><p>${esc(otherNames)}</p></details>` : ''}
      <div class="ticket-actions">
        ${back ? `<button class="ticket-back" type="button" data-status="${back}" title="Regresar estado"><i class="ph-bold ph-arrow-u-up-left"></i></button>` : ''}
        ${!deliveryArea || ticket.status === 'ready' ? `<button class="ticket-action" type="button" data-status="${action[0]}"><i class="ph-bold ${action[1]}"></i> ${action[2]}</button>` : '<span class="delivery-wait"><i class="ph-bold ph-hourglass-medium"></i> Esperando preparación</span>'}
      </div>
    </article>`;
  }

  function emptyColumn(status) {
    const deliveryArea = payload?.area?.type === 'delivery';
    const messages = {
      pending: ['ph-bell-simple-slash', deliveryArea ? 'Sin domicilios nuevos' : 'Sin comandas nuevas'],
      preparing: ['ph-cooking-pot', deliveryArea ? 'Ningún domicilio en preparación' : 'Nada en preparación'],
      ready: ['ph-checks', deliveryArea ? 'Nada listo para recoger' : 'Nada esperando entrega'],
    };
    return `<div class="kds-empty"><i class="ph-bold ${messages[status][0]}"></i><span>${messages[status][1]}</span></div>`;
  }

  function render() {
    if (!payload) return;
    document.documentElement.style.setProperty('--area', payload.area.color || payload.tenant.primaryColor);
    document.title = `${payload.area.name} — ${payload.tenant.businessName}`;
    $('#tenantName').textContent = payload.tenant.businessName;
    $('#areaName').textContent = payload.area.name;
    const deliveryArea = payload.area.type === 'delivery';
    const summaryLabels = document.querySelectorAll('.kds-summary small');
    summaryLabels[0].textContent = deliveryArea ? 'Recibidos' : 'Nuevos';
    summaryLabels[1].textContent = 'Preparando';
    summaryLabels[2].textContent = deliveryArea ? 'Para recoger' : 'Listos';
    document.querySelector('[data-column="pending"] header span').innerHTML = `<i class="ph-bold ph-bell-ringing"></i> ${deliveryArea ? 'Recibidos' : 'Nuevos'}`;
    document.querySelector('[data-column="preparing"] header span').innerHTML = `<i class="ph-bold ph-cooking-pot"></i> En preparación`;
    document.querySelector('[data-column="ready"] header span').innerHTML = `<i class="ph-bold ph-check-circle"></i> ${deliveryArea ? 'Listos para recoger' : 'Listos'}`;
    const logo = $('#tenantLogo');
    logo.src = payload.tenant.logo || '/static/chatbotpro100.png';
    logo.onerror = () => { logo.onerror = null; logo.src = '/static/chatbotpro100.png'; };
    const branch = $('#branchName');
    branch.hidden = !payload.area.branchName;
    branch.querySelector('span').textContent = payload.area.branchName || '';

    for (const status of ['pending', 'preparing', 'ready']) {
      const tickets = payload.tickets.filter((ticket) => ticket.status === status);
      const list = document.querySelector(`[data-list="${status}"]`);
      list.innerHTML = tickets.length ? tickets.map(ticketCard).join('') : emptyColumn(status);
      document.querySelector(`[data-count="${status}"]`).textContent = tickets.length;
      $(`#${status}Count`).textContent = tickets.length;
    }
    $('#lastUpdate').innerHTML = `<i class="ph-bold ph-check"></i> Actualizado ${timeLabel(new Date())}`;
  }

  async function refresh({ initial = false } = {}) {
    if (loading) { refreshAgain = true; return; }
    loading = true;
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 404 && initial) {
          $('#kdsFatalMessage').textContent = data.error || 'Verifica que el enlace siga activo.';
          $('#kdsFatal').hidden = false;
        }
        throw new Error(data.error || 'No se pudo actualizar la pantalla');
      }
      payload = data;
      const serverClock = Date.parse(data.serverTime);
      clockSkewMs = Number.isFinite(serverClock) ? serverClock - Date.now() : 0;
      payloadDay = localDay();
      const pending = new Set(data.tickets.filter((ticket) => ticket.status === 'pending').map((ticket) => String(ticket.id)));
      if (bootstrapped) {
        const newCount = [...pending].filter((id) => !knownPending.has(id)).length;
        if (newCount) {
          playAlert();
          toast(`${newCount} comanda${newCount > 1 ? 's' : ''} nueva${newCount > 1 ? 's' : ''}`);
        }
      }
      knownPending = pending;
      bootstrapped = true;
      render();
      setConnection('online', 'En línea');
      $('#kdsLoader').classList.add('hide');
    } catch (error) {
      setConnection('offline', 'Sin conexión');
      if (!initial) toast(error.message, true);
    } finally {
      loading = false;
      if (refreshAgain && !document.hidden && navigator.onLine) {
        refreshAgain = false;
        refresh();
      } else {
        refreshAgain = false;
        scheduleRefresh();
      }
    }
  }

  function localDay(date = new Date()) {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: payload?.tenant?.timezone || undefined }).format(date); }
    catch { return date.toDateString(); }
  }

  function socketLive() {
    return Boolean(socket && socket.connected);
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    if (document.hidden || !navigator.onLine) return;
    const delays = [];
    // Polling is only a fallback for a dropped (or unavailable) socket.
    if (!socketLive()) delays.push(payload?.tickets?.length ? ACTIVE_FALLBACK_MS : IDLE_FALLBACK_MS);
    // A scheduled order appears 30 minutes before its time without any write: look again exactly then.
    const nextScheduled = Date.parse(payload?.nextScheduledAt || '');
    if (Number.isFinite(nextScheduled)) {
      delays.push(Math.max(1000, nextScheduled - SCHEDULED_LEAD_MS - (Date.now() + clockSkewMs) + SCHEDULED_SLACK_MS));
    }
    if (!delays.length) return;
    refreshTimer = setTimeout(() => refresh(), Math.min(...delays));
  }

  function connectSocket() {
    if (typeof window.io !== 'function') return;
    socket = window.io({
      auth: { kdsSlug: slug, kdsToken: token },
      reconnectionDelay: 2000,
    });
    socket.on('connect', () => {
      setConnection('online', 'En línea');
      if (!document.hidden) refresh();
    });
    socket.on('new_order', () => {
      if (!document.hidden) refresh();
    });
    socket.on('kds_update', () => {
      if (!document.hidden) refresh();
    });
    socket.on('disconnect', () => {
      setConnection('offline', 'Reconectando');
      scheduleRefresh(); // start the polling fallback while the socket is down
    });
  }

  async function updateTicket(orderId, status, button) {
    button.disabled = true;
    try {
      const response = await fetch(`${endpoint}/orders/${orderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'No se pudo actualizar la comanda');
      const ticket = payload?.tickets.find((item) => Number(item.id) === Number(orderId));
      const ticketLabel = ticket?.channel === 'table_round'
        ? `Mesa ${ticket.tableNumber} · Ronda ${ticket.roundNumber}`
        : `Pedido #${orderId}`;
      if (ticket) ticket.status = status;
      if (status === 'completed' && payload) payload.tickets = payload.tickets.filter((item) => Number(item.id) !== Number(orderId));
      render();
      toast(status === 'ready' ? `${ticketLabel} lista` : status === 'completed' ? `${ticketLabel} retirada` : 'Comanda actualizada');
      refresh();
    } catch (error) {
      button.disabled = false;
      toast(error.message, true);
    }
  }

  $('#kdsBoard').addEventListener('click', (event) => {
    const button = event.target.closest('[data-status]');
    const card = event.target.closest('[data-ticket]');
    if (!button || !card) return;
    updateTicket(Number(card.dataset.ticket), button.dataset.status, button);
  });

  $('#soundBtn').addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    localStorage.setItem(SOUND_KEY, soundEnabled ? '1' : '0');
    syncSoundButton();
    if (soundEnabled) { playAlert(); toast('Alertas de sonido activadas'); }
  });

  $('#fullscreenBtn').addEventListener('click', async () => {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      else await document.exitFullscreen();
    } catch { toast('El navegador no permitió pantalla completa', true); }
  });

  document.addEventListener('fullscreenchange', () => {
    $('#fullscreenBtn').querySelector('i').className = document.fullscreenElement ? 'ph-bold ph-corners-in' : 'ph-bold ph-corners-out';
  });
  window.addEventListener('online', () => refresh());
  window.addEventListener('offline', () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    setConnection('offline', 'Sin conexión');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
      return;
    }
    refresh();
  });
  setInterval(() => { $('#clock').textContent = timeLabel(new Date()); }, 1000);
  setInterval(() => {
    if (!payload) return;
    // The board only lists today's orders: a screen left on overnight must reload at midnight.
    if (payloadDay && localDay() !== payloadDay && !document.hidden && navigator.onLine) refresh();
    else render();
  }, 30000);
  syncSoundButton();
  $('#clock').textContent = timeLabel(new Date());
  connectSocket();
  refresh({ initial: true });
})();
