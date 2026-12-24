/* ===== Tienda web › Pedidos: reporte con filtros, páginas y descarga ===== */
(() => {
  const RANGES = { today: 'Hoy', yesterday: 'Ayer', '7d': 'Últimos 7 días', '30d': 'Últimos 30 días', month: 'Este mes', all: 'Todo', custom: 'Elegir fechas' };
  const STATUSES = { pendiente: 'Recibido', confirmado: 'Confirmado', preparando: 'En preparación', enviado: 'Enviado / listo', entregado: 'Entregado', cancelado: 'Cancelado' };
  const PAYMENTS = { cash: 'Efectivo', card: 'Tarjeta', transfer: 'Transferencia', online: 'Pagado en línea', other: 'Otro medio' };
  const SOURCES = { facebook: 'Facebook', instagram: 'Instagram', google: 'Google', tiktok: 'TikTok', whatsapp: 'WhatsApp', other: 'Otro', direct: 'Directo (sin anuncio)' };
  const EMPTY = { range: '30d', from: '', to: '', status: '', payment: '', source: '', campaign: '', mode: '', branch: '', q: '', page: 1, pageSize: 20 };
  const TONES = { pendiente: 'wait', confirmado: 'wait', preparando: 'wait', enviado: 'ok', entregado: 'ok', cancelado: 'bad' };

  let FILTERS = { ...EMPTY };
  let DATA = null;
  let BRANCHES = [];
  let seq = 0;
  let timer = null;
  let bound = false;
  const el = (id) => document.getElementById(id);

  const params = () => new URLSearchParams(Object.entries(FILTERS).filter(([, value]) => value !== '')).toString();
  const options = (map, chosen, all) => `${all === undefined ? '' : `<option value="">${all}</option>`}${Object.entries(map).map(([value, label]) => `<option value="${esc(value)}" ${String(chosen) === value ? 'selected' : ''}>${esc(label)}</option>`).join('')}`;
  const select = (key, label, map, all) => `<label class="field ws-field"><span>${label}</span><select data-wso="${key}">${options(map, FILTERS[key], all)}</select></label>`;
  const when = (value) => new Date(value).toLocaleString('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: ME?.tenant?.timezone || undefined });

  function filtersHtml() {
    const campaigns = Object.fromEntries((DATA?.campaigns || []).map((name) => [name, name]));
    if (FILTERS.campaign) campaigns[FILTERS.campaign] = FILTERS.campaign;
    return `<div class="wso-filters">
      ${select('range', 'Periodo', RANGES)}
      ${FILTERS.range === 'custom' ? `<label class="field ws-field"><span>Desde</span><input type="date" data-wso="from" value="${esc(FILTERS.from)}"></label><label class="field ws-field"><span>Hasta</span><input type="date" data-wso="to" value="${esc(FILTERS.to)}"></label>` : ''}
      ${select('status', 'Estado', STATUSES, 'Todos')}
      ${select('payment', 'Forma de pago', PAYMENTS, 'Todas')}
      ${select('mode', 'Entrega', { domicilio: 'A domicilio', recoger: 'Recoger' }, 'Todas')}
      ${BRANCHES.length > 1 ? select('branch', 'Sucursal', Object.fromEntries(BRANCHES.map((branch) => [branch.id, branch.name])), 'Todas') : ''}
      ${select('source', 'Origen (anuncio)', SOURCES, 'Todos')}
      ${select('campaign', 'Campaña', campaigns, 'Todas')}
      <label class="field ws-field wso-search"><span>Buscar</span><input type="search" data-wso="q" value="${esc(FILTERS.q)}" placeholder="Nombre, teléfono o número de pedido" maxlength="60"></label>
      </div>
      <div class="ws-actions"><button type="button" class="btn btn-ghost" data-wso-clear><i class="ph-bold ph-x"></i> Limpiar filtros</button><a class="btn btn-ghost" id="wsoCsv" href="/api/web-store/orders.csv?${esc(params())}" download><i class="ph-bold ph-download-simple"></i> Descargar Excel (CSV)</a></div>`;
  }

  function rowHtml(order) {
    const phone = order.phone.replace(/\D/g, '');
    return `<details class="wso-row"><summary>
        <span><b>Pedido ${order.id}</b><small>${esc(when(order.createdAt))}</small></span>
        <span><b>${esc(order.customer || 'Sin nombre')}</b><small>${esc(order.mode === 'domicilio' ? 'A domicilio' : 'Recoger')}${order.branch ? ` · ${esc(order.branch)}` : ''}</small></span>
        <span><b>${fmtMoney(order.total)}</b><small>${esc(order.payment)}</small></span>
        <span class="wso-tags"><i class="ws-pill ${TONES[order.status] || 'wait'}">${esc(order.statusLabel)}</i>${order.source === 'direct' ? '' : `<i class="ws-pill">${esc(SOURCES[order.source])}</i>`}</span>
      </summary>
      <div class="wso-detail">
        <ul>${order.items.map((item) => `<li>${item.qty} × ${esc(item.name)}</li>`).join('')}</ul>
        ${order.address ? `<p><b>Dirección:</b> ${esc(order.address)}${order.zone ? ` (${esc(order.zone)})` : ''}</p>` : ''}
        <p><b>Subtotal:</b> ${fmtMoney(order.subtotal)}${order.mode === 'domicilio' ? ` · <b>Envío:</b> ${fmtMoney(order.deliveryFee)}` : ''}</p>
        ${order.campaign ? `<p><b>Campaña:</b> ${esc(order.campaign)}</p>` : ''}
        ${phone ? `<a class="btn btn-ghost" href="https://wa.me/${phone}" target="_blank" rel="noopener"><i class="ph-bold ph-whatsapp-logo"></i> ${esc(order.phone)}</a>` : ''}
      </div></details>`;
  }

  function resultsHtml() {
    if (!DATA) return '<p class="hint">Cargando pedidos</p>';
    const { summary, rows, total, pages, filters } = DATA;
    const tiles = [['ph-receipt', 'Pedidos', summary.orders, '#2563eb', '#4f8bff'], ['ph-money', 'Vendido', fmtMoney(summary.sales), '#0b8f6a', '#21b58a'], ['ph-basket', 'Ticket promedio', fmtMoney(summary.average), '#7c3aed', '#a46bff'], ['ph-moped', 'Envíos cobrados', fmtMoney(summary.delivery), '#c2410c', '#f59f00']];
    const first = total ? (filters.page - 1) * filters.pageSize + 1 : 0;
    return `<div class="ws-tiles">${tiles.map(([icon, label, value, from, to]) => `<div class="ws-tile" style="--a:${from};--b:${to}"><i class="ph-fill ${icon}"></i><b>${value}</b><span>${label}</span></div>`).join('')}</div>
      ${summary.bySource.length ? `<div class="card ws-card"><h3><i class="ph-bold ph-megaphone"></i> De dónde llegaron</h3><div class="wso-sources">${summary.bySource.map((entry) => `<button type="button" data-wso-source="${entry.key}" aria-pressed="${FILTERS.source === entry.key}"><b>${esc(entry.name)}</b><span>${entry.orders} ${entry.orders === 1 ? 'pedido' : 'pedidos'} · ${fmtMoney(entry.sales)}</span></button>`).join('')}</div></div>` : ''}
      <div class="card ws-card">
        ${summary.cancelled ? `<p class="hint">${summary.cancelled} cancelado(s) en la lista no suman en los totales.</p>` : ''}
        ${DATA.truncated ? '<p class="hint">Hay demasiados pedidos en el periodo; se muestran los 5,000 más recientes. Acorta las fechas.</p>' : ''}
        ${rows.length ? `<div class="wso-list">${rows.map(rowHtml).join('')}</div>` : '<p class="hint">No hay pedidos de la tienda con esos filtros.</p>'}
        <div class="wso-pager"><span>${total ? `${first}–${first + rows.length - 1} de ${total}` : '0 pedidos'}</span>
          <label>Ver <select data-wso="pageSize">${[20, 50, 100].map((size) => `<option value="${size}" ${filters.pageSize === size ? 'selected' : ''}>${size}</option>`).join('')}</select></label>
          <span class="wso-pages"><button type="button" class="btn btn-ghost" data-wso-page="${filters.page - 1}" ${filters.page <= 1 ? 'disabled' : ''} aria-label="Página anterior"><i class="ph-bold ph-caret-left"></i></button><b>${filters.page} de ${pages}</b><button type="button" class="btn btn-ghost" data-wso-page="${filters.page + 1}" ${filters.page >= pages ? 'disabled' : ''} aria-label="Página siguiente"><i class="ph-bold ph-caret-right"></i></button></span>
        </div>
      </div>`;
  }

  function paint({ filters = true } = {}) {
    if (filters && el('wsoFilters')) el('wsoFilters').innerHTML = filtersHtml();
    if (el('wsoCsv')) el('wsoCsv').href = `/api/web-store/orders.csv?${params()}`;
    if (el('wsoResults')) el('wsoResults').innerHTML = resultsHtml();
  }

  async function load() {
    if (!el('wsoResults')) return;
    const mine = ++seq;
    el('wsoResults').classList.add('busy');
    try {
      const data = await api(`/api/web-store/orders?${params()}`);
      if (mine !== seq) return;
      const campaignsChanged = JSON.stringify(data.campaigns) !== JSON.stringify(DATA?.campaigns);
      DATA = data;
      FILTERS.page = data.filters.page;
      // Los filtros sólo se redibujan si cambió la lista de campañas, para no quitarle el foco a quien escribe.
      paint({ filters: campaignsChanged && document.activeElement?.dataset?.wso !== 'q' });
    } catch (error) {
      if (mine === seq) toast(error.message || 'No se pudo cargar el reporte', true);
    } finally { if (mine === seq) el('wsoResults')?.classList.remove('busy'); }
  }

  function change(key, value, { repaint = false } = {}) {
    FILTERS[key] = value;
    if (key !== 'page') FILTERS.page = 1;
    if (repaint) paint();
    else if (el('wsoCsv')) el('wsoCsv').href = `/api/web-store/orders.csv?${params()}`;
    load();
  }

  function bind(root) {
    if (bound) return;
    bound = true;
    root.addEventListener('input', (event) => {
      const key = event.target.dataset.wso;
      if (!key) return;
      if (key === 'q') { clearTimeout(timer); timer = setTimeout(() => change('q', event.target.value.trim()), 350); return; }
      change(key, key === 'pageSize' ? Number(event.target.value) : event.target.value, { repaint: key === 'range' });
    });
    root.addEventListener('click', (event) => {
      const hit = (selector) => event.target.closest(selector);
      let button;
      if ((button = hit('[data-wso-page]'))) return change('page', Number(button.dataset.wsoPage));
      if ((button = hit('[data-wso-source]'))) return change('source', FILTERS.source === button.dataset.wsoSource ? '' : button.dataset.wsoSource, { repaint: true });
      if (hit('[data-wso-clear]')) { FILTERS = { ...EMPTY, pageSize: FILTERS.pageSize }; paint(); load(); }
    });
  }

  window.WebStoreOrders = {
    bind,
    load,
    html(branches) {
      BRANCHES = branches || [];
      return `<div class="card ws-card"><h3><i class="ph-bold ph-funnel"></i> Pedidos de tu tienda</h3><div id="wsoFilters">${filtersHtml()}</div></div><div id="wsoResults">${resultsHtml()}</div>`;
    },
  };
})();
