/* ===== Vendedor externo (panel): pedidos por surtir y entregar, vendedores, su mercancía, lo que venden y el
   efectivo que entregan ===== */
(() => {
  const METHODS = { cash: 'Efectivo', transfer: 'Transferencia', card: 'Tarjeta', credit: 'Crédito' };
  const MOVES = { load: 'Carga', return: 'Devolución', sale: 'Venta', cancel: 'Venta cancelada', order_load: 'Pedido entregado al vendedor', order_return: 'Pedido regresado' };
  const STAGES = {
    pending: { label: 'Por surtir', note: 'Llegaron de la calle', icon: 'ph-clipboard-text' },
    ready: { label: 'Listos', note: 'Surtidos en almacén', icon: 'ph-package' },
    loaded: { label: 'En reparto', note: 'Los trae el vendedor', icon: 'ph-van' },
    delivered: { label: 'Entregados', note: 'En el periodo', icon: 'ph-check-circle' },
  };
  const STATE = {
    data: null, detail: null, tab: 'orders', stage: '', picked: new Set(), detailTab: 'stock', period: 'today', start: '', end: '',
    seller: 'all', seq: 0, bound: false, stale: false,
  };

  const root = () => document.getElementById('fieldSalesRoot');
  const qty = (value) => Number(value || 0).toLocaleString('es-MX', { maximumFractionDigits: 3 });
  const plain = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const icon = (name) => `<i class="ph-bold ${name}"></i>`;
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  function query() {
    const params = new URLSearchParams({ period: STATE.period });
    if (STATE.period === 'custom') { params.set('startDate', STATE.start); params.set('endDate', STATE.end || STATE.start); }
    return params.toString();
  }

  async function load() {
    const host = root();
    if (!host) return;
    bind();
    const seq = ++STATE.seq;
    if (!STATE.data) host.innerHTML = '<div class="card">Cargando…</div>';
    try {
      const data = await api(`/api/field-sales/overview?${query()}`);
      if (seq !== STATE.seq) return;
      STATE.data = data;
      STATE.stale = false;
      render();
    } catch (error) {
      if (seq === STATE.seq) host.innerHTML = `<div class="card">${emptyHTML('ph-warning', 'No se pudo cargar', esc(error.message))}</div>`;
    }
  }

  const appUrl = () => `${location.origin}${STATE.data.appPath}`;

  // ───────────── Pantalla ─────────────

  const ordersIn = (stage) => STATE.data.orders.filter((order) => order.status === stage);
  const count = (value, one, many) => `${value} ${value === 1 ? one : many}`;

  function render() {
    const { sellers, summary, totals, orders } = STATE.data;
    if (!sellers.length) { root().innerHTML = welcomeHtml(); return; }
    // Se abre donde hay trabajo pendiente.
    if (!STATE.stage) STATE.stage = ['pending', 'ready', 'loaded'].find((stage) => ordersIn(stage).length) || 'pending';
    const alive = new Set(orders.map((order) => order.id));
    STATE.picked = new Set([...STATE.picked].filter((id) => alive.has(id)));
    const periods = [['today', 'Hoy'], ['yesterday', 'Ayer'], ['week', 'Semana'], ['month', 'Mes'], ['custom', 'Fechas']];
    const open = orders.filter((order) => ['pending', 'ready', 'loaded'].includes(order.status)).length;
    const tabs = [['orders', 'ph-clipboard-text', `Pedidos (${open})`], ['sellers', 'ph-users', `Vendedores (${sellers.length})`], ['sales', 'ph-receipt', 'Ventas'], ['products', 'ph-package', 'Productos vendidos'], ['credits', 'ph-hourglass', `Por cobrar (${STATE.data.credits.length})`]];
    root().innerHTML = `
      <section class="fs-route">
        <div class="fs-route-stops">${Object.entries(STAGES).map(([key, stage]) => {
          const rows = ordersIn(key);
          const active = STATE.tab === 'orders' && STATE.stage === key;
          return `<button type="button" class="fs-stop ${rows.length ? 'has' : ''} ${active ? 'on' : ''}" data-fs="stage" data-value="${key}" aria-pressed="${active}">
            <i class="ph-fill ${stage.icon}"></i><span><b>${rows.length}</b>${stage.label}</span><small>${rows.length ? fmtMoney(rows.reduce((sum, order) => sum + order.total, 0)) : stage.note}</small></button>`;
        }).join('')}</div>
        <div class="fs-route-actions">
          <button type="button" class="btn btn-primary" data-fs="new-seller">${icon('ph-user-plus')} Nuevo vendedor</button>
          <button type="button" class="btn fs-share" data-fs="share">${icon('ph-device-mobile')} Compartir la app</button>
        </div>
      </section>
      <div class="fs-money">
        ${totals.pendingCash < 0
          ? kpi('A favor de vendedores', fmtMoney(-totals.pendingCash), 'Se canceló dinero que ya habían entregado', 'amber')
          : kpi('Efectivo por recibir', fmtMoney(totals.pendingCash), 'Cobrado y sin liquidar', 'green')}
        ${kpi('Vendido', fmtMoney(summary.total), `${count(summary.count, 'venta', 'ventas')}, ${qty(summary.units)} piezas`)}
        ${kpi('Por cobrar a clientes', fmtMoney(totals.pendingCredit), 'Ventas a crédito sin pagar', totals.pendingCredit ? 'amber' : '')}
        ${kpi('Mercancía en la calle', fmtMoney(totals.stockValue), 'A precio de venta')}
      </div>
      <div class="fs-bar">
        <div class="fs-tabs">${tabs.map(([key, ic, label]) => `<button type="button" class="${STATE.tab === key ? 'on' : ''}" data-fs="tab" data-value="${key}">${icon(ic)} ${label}</button>`).join('')}</div>
        <div class="fs-periods">
          ${periods.map(([key, label]) => `<button type="button" class="fs-chip ${STATE.period === key ? 'on' : ''}" data-fs="period" data-value="${key}">${label}</button>`).join('')}
          ${STATE.period === 'custom' ? `<input type="date" id="fsStart" aria-label="Desde" value="${esc(STATE.data.period.startDate)}"/><input type="date" id="fsEnd" aria-label="Hasta" value="${esc(STATE.data.period.endDate)}"/>` : ''}
          <button type="button" class="btn btn-ghost btn-icon" data-fs="reload" title="Actualizar" aria-label="Actualizar">${icon('ph-arrows-clockwise')}</button>
        </div>
      </div>
      <div id="fsBody"></div>`;
    renderBody();
  }

  /** Sin vendedores la pantalla explica el recorrido en vez de mostrar ceros. */
  function welcomeHtml() {
    const steps = [['ph-storefront', 'Toma el pedido', 'En el negocio del cliente, con o sin internet.'], ['ph-printer', 'Tú lo surtes', 'Llega aquí, lo imprimes en PDF y juntas la mercancía.'], ['ph-van', 'Lo entrega y cobra', 'Recoge en tu almacén y lo lleva al cliente.'], ['ph-hand-coins', 'Te liquida', 'Ves cuánto efectivo trae y lo recibes.']];
    return `<section class="fs-route fs-start">
      <div class="fs-start-text"><h2>Pon a vender a tu equipo en la calle</h2><p>Cada vendedor usa su celular. Tú controlas los pedidos, la mercancía y el dinero desde aquí.</p>
        <div class="fs-route-actions"><button type="button" class="btn btn-primary" data-fs="new-seller">${icon('ph-user-plus')} Dar de alta al primer vendedor</button></div></div>
      <ol>${steps.map(([ic, title, note]) => `<li><i class="ph-fill ${ic}"></i><span><b>${title}</b><small>${note}</small></span></li>`).join('')}</ol></section>`;
  }

  const kpi = (label, value, note, tone = '') => `<div class="fs-kpi ${tone}"><span>${label}</span><b>${value}</b><small>${note}</small></div>`;

  function renderBody() {
    const body = document.getElementById('fsBody');
    if (!body) return;
    if (STATE.tab === 'orders') body.innerHTML = ordersHtml();
    else if (STATE.tab === 'sellers') body.innerHTML = sellersHtml();
    else if (STATE.tab === 'sales') {
      const rows = STATE.data.sales.filter((sale) => STATE.seller === 'all' || String(sale.sellerId) === STATE.seller);
      body.innerHTML = `<div class="card">
        <div class="fs-filter">${sellerFilter()}</div>
        ${salesTable(rows, { seller: true })}</div>`;
    } else if (STATE.tab === 'products') {
      body.innerHTML = `<div class="card">${productsTable(STATE.data.summary.products)}</div>`;
    } else {
      body.innerHTML = `<div class="card">${STATE.data.credits.length ? salesTable(STATE.data.credits, { seller: true }) : emptyHTML('ph-check-circle', 'Sin cuentas pendientes', 'Aquí aparecen las ventas a crédito que aún no se cobran.')}</div>`;
    }
  }

  const sellerFilter = () => `<label>Vendedor <select id="fsSellerFilter"><option value="all">Todos</option>${STATE.data.sellers.map((seller) => `<option value="${seller.id}" ${STATE.seller === String(seller.id) ? 'selected' : ''}>${esc(seller.name)}</option>`).join('')}</select></label>`;

  // ───────────── Pedidos ─────────────

  function dayLabel(day) {
    if (!day) return 'Lo antes posible';
    const today = businessIsoDate();
    const label = new Intl.DateTimeFormat('es-MX', { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${day}T12:00:00`));
    return day === today ? 'Hoy' : day < today ? `Atrasado, era ${label}` : label;
  }

  const shownOrders = () => STATE.data.orders.filter((order) => (order.status === STATE.stage || (STATE.stage === 'delivered' && order.status === 'cancelled'))
    && (STATE.seller === 'all' || String(order.sellerId) === STATE.seller));
  /** Lo palomeado; si no hay nada palomeado, todo lo que se ve. */
  function targetOrders() {
    const rows = shownOrders().filter((order) => order.status !== 'cancelled');
    const picked = rows.filter((order) => STATE.picked.has(order.id));
    return picked.length ? picked : rows;
  }

  function ordersHtml() {
    const rows = shownOrders();
    const filter = STATE.data.sellers.length > 1 ? sellerFilter() : '';
    if (!rows.length) {
      const empty = {
        pending: ['Nada por surtir', 'Cuando un vendedor levante un pedido aparecerá aquí, listo para imprimir.'],
        ready: ['Ningún pedido listo', 'Al surtir un pedido pasa aquí hasta que el vendedor lo recoja.'],
        loaded: ['Nadie anda repartiendo', 'Aquí ves los pedidos que ya se llevó cada vendedor y aún no entrega.'],
        delivered: ['Sin entregas en este periodo', 'Cambia las fechas para ver entregas anteriores.'],
      }[STATE.stage];
      return `${filter ? `<div class="fs-tools">${filter}</div>` : ''}<div class="card">${emptyHTML(STAGES[STATE.stage].icon, empty[0], empty[1])}</div>`;
    }
    const target = targetOrders();
    const chosen = rows.filter((order) => STATE.picked.has(order.id)).length;
    const sellers = STATE.data.sellers.filter((seller) => rows.some((order) => order.sellerId === seller.id));
    return `
      <div class="fs-tools">
        <span class="fs-tools-count">${chosen ? count(chosen, 'pedido elegido', 'pedidos elegidos') : count(rows.length, 'pedido', 'pedidos')}</span>
        ${chosen ? `<button type="button" class="fs-text" data-fs="pick-none">Quitar selección</button>` : ''}
        ${filter}
        <span class="fs-tools-actions">
          ${target.length ? `<button type="button" class="btn btn-ghost btn-sm" data-fs="print">${icon('ph-printer')} Imprimir ${target.length > 1 ? `los ${target.length} pedidos` : 'pedido'}</button>` : ''}
          ${['pending', 'ready'].includes(STATE.stage) ? `<button type="button" class="btn btn-ghost btn-sm" data-fs="picking" title="Suma los productos de todos los pedidos">${icon('ph-list-checks')} Lista de surtido</button>` : ''}
          ${STATE.stage === 'ready' ? `<button type="button" class="btn btn-primary btn-sm" data-fs="hand-over">${icon('ph-van')} Entregar ${target.length > 1 ? `los ${target.length}` : ''} al vendedor</button>` : ''}
        </span>
      </div>
      ${sellers.map((seller) => {
        const own = rows.filter((order) => order.sellerId === seller.id);
        return `<section class="fs-group"><header>${custAvatar(seller.name)}<b>${esc(seller.name)}</b><span>${count(own.length, 'pedido', 'pedidos')}, ${fmtMoney(own.reduce((sum, order) => sum + order.total, 0))}</span>
          ${own.length > 1 ? `<button type="button" class="fs-text" data-fs="pick-seller" data-id="${seller.id}">Elegir los de ${esc(seller.name.split(' ')[0])}</button>` : ''}</header>
          <div class="fs-slips">${own.map(slipHtml).join('')}</div></section>`;
      }).join('')}`;
  }

  function slipHtml(order) {
    const { id, status } = order;
    const picked = STATE.picked.has(id);
    const late = order.deliveryDate && order.deliveryDate < businessIsoDate() && !['delivered', 'cancelled'].includes(status);
    const button = (action, ic, label, tone = 'btn-ghost') => `<button type="button" class="btn ${tone} btn-sm" data-fs="${action}" data-id="${id}">${icon(ic)} ${label}</button>`;
    const mini = (action, ic, label, short) => `<button type="button" class="btn btn-ghost btn-sm" data-fs="${action}" data-id="${id}" title="${label}" aria-label="${label}">${icon(ic)} ${short}</button>`;
    const print = mini('print-one', 'ph-printer', 'Imprimir en PDF', 'Imprimir');
    const cancel = mini('order-cancel', 'ph-x-circle', 'Cancelar pedido', 'Cancelar');
    const actions = {
      pending: button('prepare', 'ph-package', 'Surtir', 'btn-primary') + print + cancel,
      ready: button('hand-over-one', 'ph-van', 'Entregar al vendedor', 'btn-primary') + mini('prepare', 'ph-pencil-simple', 'Cambiar lo surtido', 'Editar') + print + cancel,
      loaded: button('order-return', 'ph-arrow-u-up-left', 'Regresó al almacén') + print + cancel,
      delivered: button('print-one', 'ph-printer', 'Imprimir'),
      cancelled: '',
    }[status];
    const lines = order.lines.map((line) => {
      const short = (status === 'pending' || status === 'ready') && line.stock < line.qty;
      const changed = line.qty !== line.ordered ? `<small>pidió ${qty(line.ordered)}</small>` : '';
      return `<li class="${line.qty ? '' : 'none'}"><b>${qty(line.qty)}</b><span>${esc(line.name)}${changed}${short ? `<small class="fs-red">hay ${qty(Math.max(0, line.stock))} en almacén</small>` : ''}</span><em>${fmtMoney(line.qty * line.price)}</em></li>`;
    });
    return `<article class="fs-slip s-${status} ${picked ? 'picked' : ''}">
      <label class="fs-stub">${status === 'cancelled' ? '' : `<input type="checkbox" data-pick="${id}" ${picked ? 'checked' : ''} aria-label="Elegir ${esc(order.folio)}"/>`}<b>${esc(order.folio)}</b>${order.printed ? `<i class="ph-bold ph-printer" title="Ya se imprimió"></i>` : ''}</label>
      <div class="fs-slip-body">
        <header><div><b>${esc(order.clientName)}</b><span>${esc([order.address, order.phone].filter(Boolean).join(', ') || 'Sin dirección registrada')}</span></div><strong>${fmtMoney(order.total)}</strong></header>
        <p class="fs-slip-when"><span class="${late ? 'fs-red' : ''}">${icon('ph-calendar-blank')} ${status === 'delivered' || status === 'cancelled' ? `${status === 'delivered' ? 'Entregado' : 'Cancelado'} ${esc(order.closedAt)}` : esc(dayLabel(order.deliveryDate))}</span><span>${icon(order.offline ? 'ph-wifi-slash' : 'ph-clock')} Levantado ${esc(order.takenAt)}</span></p>
        <ul>${lines.slice(0, 5).join('')}</ul>
        ${lines.length > 5 ? `<details><summary>Ver ${lines.length - 5} más</summary><ul>${lines.slice(5).join('')}</ul></details>` : ''}
        ${order.notes ? `<p class="fs-slip-note">${icon('ph-note')} ${esc(order.notes)}</p>` : ''}
        ${order.failNote ? `<p class="fs-slip-note bad">${icon('ph-warning')} No se entregó: ${esc(order.failNote)}</p>` : ''}
        ${status === 'cancelled' ? `<p class="fs-slip-note bad">${icon('ph-x-circle')} ${esc(order.cancelNote)}</p>` : ''}
        ${order.quotedTotal !== null && Math.abs(order.quotedTotal - order.orderedTotal) > 0.009 ? `<p class="fs-slip-note bad">${icon('ph-warning')} Al cliente se le dijo ${fmtMoney(order.quotedTotal)}: el precio cambió antes de recibir el pedido.</p>` : ''}
        ${actions ? `<footer>${actions}</footer>` : ''}
      </div></article>`;
  }

  const orderById = (id) => STATE.data.orders.find((order) => order.id === Number(id));

  function openPdf(orders, type = 'orders') {
    if (!orders.length) return;
    if (!window.open(`/api/field-sales/orders/pdf?type=${type}&ids=${orders.map((order) => order.id).join(',')}`, '_blank')) {
      toast('El navegador bloqueó la ventana del PDF. Permite ventanas emergentes para este sitio.', true);
      return;
    }
    if (type === 'orders') { orders.forEach((order) => { order.printed = true; }); renderBody(); }
  }

  /** Surtir: por omisión va completo o hasta donde alcanza el almacén. */
  function openPrepare(order) {
    const first = order.status === 'pending';
    // Si el sistema no tiene existencias de nada, el negocio no lleva inventario: se propone lo que pidieron.
    const tracked = order.lines.some((line) => line.stock > 0);
    const value = (line) => (first ? (!tracked ? line.ordered : Math.min(line.ordered, ['kg', 'liter'].includes(line.unit) ? Math.max(0, line.stock) : Math.floor(Math.max(0, line.stock)))) : line.picked);
    const node = openModal(`${icon('ph-package')} Surtir ${esc(order.folio)}`, `
      <form>
        <p class="hint">Para <b>${esc(order.clientName)}</b>, lo lleva ${esc(order.sellerName)}. Escribe cuánto juntaste de cada producto.</p>
        <div class="fs-move-list">${order.lines.map((line) => `<label><span><b>${esc(line.name)}</b><small>Pidió ${qty(line.ordered)}. <span class="${line.stock < line.ordered ? 'fs-red' : ''}">Hay ${qty(Math.max(0, line.stock))} en almacén</span></small></span>
          <input type="number" inputmode="decimal" min="0" max="${line.ordered}" step="${['kg', 'liter'].includes(line.unit) ? '0.001' : '1'}" data-line="${line.line}" data-price="${line.price}" value="${value(line)}" required/></label>`).join('')}</div>
        <div class="fs-move-tools"><button type="button" class="fs-text" id="fsFull">Surtir todo lo que pidió</button><span class="fs-move-total" id="fsPrepTotal"></span></div>
        <div class="modal-actions"><button type="submit" class="btn btn-ghost" value="ready">${icon('ph-check')} Dejar listo</button><button type="submit" class="btn btn-primary" value="go">${icon('ph-van')} Entregar al vendedor</button></div>
      </form>`, { wide: true });
    const form = node.querySelector('form');
    const inputs = [...form.querySelectorAll('[data-line]')];
    const total = () => { form.querySelector('#fsPrepTotal').innerHTML = `Total <b>${fmtMoney(inputs.reduce((sum, input) => sum + Number(input.value || 0) * Number(input.dataset.price), 0))}</b>`; };
    form.addEventListener('input', total);
    form.querySelector('#fsFull').addEventListener('click', () => { inputs.forEach((input) => { input.value = input.max; }); total(); });
    total();
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const buttons = [...form.querySelectorAll('[type="submit"]')];
      if (buttons.some((button) => button.disabled)) return;
      buttons.forEach((button) => { button.disabled = true; });
      try {
        await api(`/api/field-sales/orders/${order.id}/prepare`, json('POST', { lines: inputs.map((input) => ({ line: Number(input.dataset.line), qty: Number(input.value) })) }));
        if (event.submitter?.value === 'go') { closeModal(); await handOver([order.id]); } else await after(`${order.folio} quedó listo para recoger`);
      } catch (error) {
        toast(error.message, true);
        buttons.forEach((button) => { button.disabled = false; });
      }
    });
  }

  async function handOver(ids, force = false) {
    const { done, failed } = await api('/api/field-sales/orders/hand-over', json('POST', { ids, force }));
    done.forEach(() => STATE.picked.clear());
    if (done.length) toast(done.length === 1 ? `${done[0].folio} va en camino con el vendedor` : `${done.length} pedidos van en camino con el vendedor`);
    await load();
    const short = failed.filter((row) => row.short);
    if (short.length) {
      const go = await askConfirm('Falta mercancía en el sistema', `${short.map((row) => row.error).join(' ')} Si ya la tienes en la mano puedes entregarla: el inventario quedará en negativo hasta que lo corrijas.`,
        { yesLabel: 'Entregar de todos modos', noLabel: 'Revisar primero', tone: 'primary', icon: 'ph-van' });
      if (go) await handOver(short.map((row) => row.id), true);
    } else if (failed.length) toast(failed[0].error, true);
  }

  function openOrderCancel(order) {
    const node = openModal(`${icon('ph-x-circle')} Cancelar ${esc(order.folio)}`, `
      <form><p class="hint">Pedido de <b>${esc(order.clientName)}</b> por ${fmtMoney(order.total)}.${order.status === 'loaded' ? ' La mercancía que trae el vendedor regresa al almacén.' : ''}</p>
        <div class="field"><label>Motivo</label><input name="reason" required minlength="3" maxlength="180"/></div>
        <div class="modal-actions"><button type="button" class="btn btn-ghost" data-fs="close">Conservar pedido</button><button type="submit" class="btn btn-danger">Cancelar pedido</button></div></form>`);
    onSubmit(node, async (form) => {
      await api(`/api/field-sales/orders/${order.id}/cancel`, json('POST', { reason: form.reason.value }));
      await after('Pedido cancelado');
    });
  }

  function openShare() {
    openModal(`${icon('ph-device-mobile')} App de tus vendedores`, `
      <p class="hint">Mándales esta liga. La abren en su celular, entran con su usuario y la agregan a la pantalla de inicio. Después funciona aunque no tengan internet.</p>
      <code class="fs-code">${esc(appUrl())}</code>
      <div class="modal-actions"><button type="button" class="btn btn-ghost" data-fs="copy">${icon('ph-copy')} Copiar liga</button>
        <a class="btn btn-primary" href="https://wa.me/?text=${encodeURIComponent(`Entra a tu app de pedidos: ${appUrl()}`)}" target="_blank" rel="noopener">${icon('ph-whatsapp-logo')} Enviar por WhatsApp</a></div>`);
  }

  // ───────────── Vendedores ─────────────

  function sellersHtml() {
    const { sellers } = STATE.data;
    return `<div class="fs-grid">${sellers.map((seller) => `
      <article class="card fs-seller ${seller.active ? '' : 'off'}">
        <header>${custAvatar(seller.name)}<div><b>${esc(seller.name)}</b><span>@${esc(seller.username)}${seller.phone ? ` · ${esc(seller.phone)}` : ''}</span></div>
          ${seller.active ? '' : '<em class="fs-tag off">Desactivado</em>'}</header>
        <div class="fs-meta"><span>${icon('ph-buildings')} ${esc(seller.branchName)}</span><em class="fs-tag ${workTone(seller)}">${workLabel(seller)}</em>${seller.lastSeenAt ? `<span>${icon('ph-clock')} Visto ${esc(seller.lastSeenAt)}</span>` : '<span>Aún no entra a la app</span>'}</div>
        <dl>
          <div><dt>Pedidos abiertos</dt><dd>${seller.openOrders}<small>por surtir o entregar</small></dd></div>
          <div><dt>Vendido</dt><dd>${fmtMoney(seller.sales.total)}<small>${count(seller.sales.count, 'venta', 'ventas')}, ${qty(seller.sales.units)} pzas</small></dd></div>
          ${seller.pendingCash < 0
            ? `<div><dt>Saldo a su favor</dt><dd class="amber">${fmtMoney(-seller.pendingCash)}</dd></div>`
            : `<div><dt>Efectivo por entregar</dt><dd class="green">${fmtMoney(seller.pendingCash)}</dd></div>`}
          <div><dt>Mercancía que trae</dt><dd>${fmtMoney(seller.stockValue)}<small>${qty(seller.stockUnits)} pzas</small></dd></div>
          <div><dt>Por cobrar</dt><dd class="${seller.pendingCredit ? 'amber' : ''}">${fmtMoney(seller.pendingCredit)}</dd></div>
        </dl>
        <footer>
          <button type="button" class="btn btn-primary btn-sm" data-fs="detail" data-id="${seller.id}">${icon('ph-eye')} Ver detalle</button>
          ${seller.stockMode === 'assigned' && seller.salesMode !== 'orders' ? `<button type="button" class="btn btn-ghost btn-sm" data-fs="load" data-id="${seller.id}">${icon('ph-download-simple')} Cargar</button>` : ''}
          ${seller.freeUnits > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-fs="return" data-id="${seller.id}">${icon('ph-arrow-u-up-left')} Devolución</button>` : ''}
          ${seller.pendingCash || seller.pendingOther ? `<button type="button" class="btn btn-ghost btn-sm" data-fs="settle" data-id="${seller.id}">${icon('ph-hand-coins')} Liquidar</button>` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-fs="edit" data-id="${seller.id}">${icon('ph-pencil-simple')} Editar</button>
        </footer>
      </article>`).join('')}</div>`;
  }

  const workLabel = (seller) => (seller.salesMode === 'orders' ? 'Levanta pedidos' : seller.stockMode === 'assigned' ? 'Pedidos y venta de su carga' : 'Pedidos y venta de sucursal');
  const workTone = (seller) => (seller.salesMode === 'orders' ? 'orders' : seller.stockMode);

  const table = (head, rows) => `<div class="fs-table"><table><thead><tr>${head.map((label) => `<th>${label}</th>`).join('')}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell, index) => `<td data-label="${head[index]}">${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

  function saleStatus(sale) {
    if (sale.cancelled) return `<span class="fs-tag off">Cancelada</span>${sale.cancelNote ? `<small>${esc(sale.cancelNote)}</small>` : ''}`;
    if (sale.pendingCredit) return '<span class="fs-tag amber">Por cobrar</span>';
    return `<span class="fs-tag ok">${METHODS[sale.paymentMethod] || esc(sale.paymentMethod)}${sale.soldOnCredit ? ' (fiada)' : ''}</span>`;
  }

  function salesTable(sales, { seller = false } = {}) {
    if (!sales.length) return emptyHTML('ph-receipt', 'Sin ventas en este periodo', 'Las ventas aparecen aquí en cuanto el vendedor las registra.');
    const head = ['Ticket', ...(seller ? ['Vendedor'] : []), 'Cliente', 'Productos', 'Total', 'Pago', ''];
    return table(head, sales.map((sale) => {
      const warning = sale.offline && sale.chargedTotal !== null && Math.abs(sale.chargedTotal - sale.total) > 0.009
        ? `<small class="amber">El celular cobró ${fmtMoney(sale.chargedTotal)}</small>` : '';
      return [
        `<b>#${sale.id}</b><small>${esc(sale.createdAt)}${sale.offline ? ' · sin señal' : ''}</small>`,
        ...(seller ? [esc(sale.sellerName)] : []),
        esc(sale.clientName || 'Venta al público'),
        `${sale.items.map((item) => `${qty(item.qty)}× ${esc(item.name)}`).join(', ')}${sale.notes ? `<small>${esc(sale.notes)}</small>` : ''}`,
        `<b>${fmtMoney(sale.total)}</b>${warning}`,
        saleStatus(sale),
        sale.cancelled ? '' : `<div class="fs-actions">${sale.pendingCredit ? `<button type="button" class="btn btn-ghost btn-sm" data-fs="collect" data-id="${sale.id}" title="Registrar que ya pagó">${icon('ph-money')} Cobrada</button>` : ''}<button type="button" class="btn btn-ghost btn-sm" data-fs="cancel" data-id="${sale.id}" title="Cancelar venta">${icon('ph-x-circle')} Cancelar</button></div>`,
      ];
    }));
  }

  function productsTable(products) {
    if (!products.length) return emptyHTML('ph-package', 'Sin productos vendidos', 'No hay ventas en este periodo.');
    return table(['Producto', 'Cantidad', 'Importe'], products.map((product) => [esc(product.name), qty(product.quantity), `<b>${fmtMoney(product.amount)}</b>`]));
  }

  // ───────────── Ventanas ─────────────

  function modal() {
    let node = document.getElementById('fieldSalesModal');
    if (!node) {
      node = document.createElement('div');
      node.id = 'fieldSalesModal';
      node.className = 'modal-bg';
      document.body.appendChild(node);
      node.addEventListener('click', onClick);
    }
    return node;
  }
  function openModal(title, html, { wide = false } = {}) {
    const node = modal();
    node.innerHTML = `<div class="modal fs-modal ${wide ? 'wide' : ''}"><div class="fs-modal-head"><h3>${title}</h3><button type="button" class="modal-close" data-fs="close" aria-label="Cerrar">${icon('ph-x')}</button></div>${html}</div>`;
    node.classList.add('show');
    return node;
  }
  function closeModal() {
    const node = document.getElementById('fieldSalesModal');
    if (node) { node.classList.remove('show'); node.innerHTML = ''; }
    STATE.detail = null;
  }

  async function after(message) {
    toast(message);
    const detailId = STATE.detail?.seller.id;
    closeModal();
    await load();
    if (detailId) await openDetail(detailId);
  }

  /** Envía el formulario una sola vez aunque den doble clic. */
  function onSubmit(node, handler) {
    const form = node.querySelector('form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      if (button.disabled) return;
      button.disabled = true;
      try { await handler(form); } catch (error) { toast(error.message, true); button.disabled = false; }
    });
  }

  const actions = (label) => `<div class="modal-actions"><button type="button" class="btn btn-ghost" data-fs="close">Cancelar</button><button type="submit" class="btn btn-primary">${label}</button></div>`;

  const sellerById = (id) => STATE.data.sellers.find((seller) => seller.id === Number(id));

  /** Sin sucursal no hay de dónde sacar mercancía: se explica y se lleva a crearla. */
  function openNoBranch() {
    const node = modal();
    const step = (number, title, note) => `<li><i>${number}</i><span><b>${title}</b><small>${note}</small></span></li>`;
    node.innerHTML = `<div class="modal fs-modal fs-welcome" role="dialog" aria-modal="true" aria-labelledby="fsNoBranchTitle">
      <div class="fs-welcome-hero">
        <button type="button" class="modal-close" data-fs="close" aria-label="Cerrar">${icon('ph-x')}</button>
        <span class="fs-welcome-icon">${icon('ph-storefront')}</span>
        <h3 id="fsNoBranchTitle">Primero crea tu sucursal</h3>
        <p>De ahí sale la mercancía que venden tus vendedores. Puede ser tu tienda o tu almacén.</p>
      </div>
      <ol class="fs-steps">
        ${step(1, 'Crea tu sucursal o almacén', 'Sólo nombre y dirección')}
        ${step(2, 'Da de alta a tu vendedor', 'Con su usuario y contraseña')}
        ${step(3, 'Asígnale inventario', 'Y comparte la liga de la app')}
      </ol>
      <div class="fs-welcome-actions">
        <button type="button" class="btn btn-primary" data-fs="create-branch">${icon('ph-plus-circle')} Crear mi sucursal ${icon('ph-arrow-right')}</button>
        <button type="button" class="btn btn-ghost" data-fs="close">Ahora no</button>
      </div>
    </div>`;
    node.classList.add('show');
  }

  /** Abre «Nueva sucursal» en Mi negocio y, al guardarla, regresa a dar de alta al vendedor. */
  async function createBranch() {
    closeModal();
    await window.navigate('config');
    await window.openConfigTab('equipo');
    window.openBranchModal(null, {
      onSaved: async () => {
        await window.navigate('vendedores-externos');
        openSellerForm();
      },
    });
  }

  function openSellerForm(seller = null) {
    const { branches } = STATE.data;
    if (!branches.length) { openNoBranch(); return; }
    const chosen = { salesMode: seller?.salesMode || 'orders', stockMode: seller?.stockMode || 'assigned' };
    const radio = (name, value, title, note) => `<label class="fs-option"><input type="radio" name="${name}" value="${value}" ${chosen[name] === value ? 'checked' : ''}/><span><b>${title}</b><small>${note}</small></span></label>`;
    const node = openModal(`${icon(seller ? 'ph-pencil-simple' : 'ph-user-plus')} ${seller ? 'Editar vendedor' : 'Nuevo vendedor'}`, `
      <form autocomplete="off">
        <div class="row-2">
          <div class="field"><label>Nombre</label><input name="sellerName" required maxlength="100" value="${esc(seller?.name || '')}"/></div>
          <div class="field"><label>Teléfono (opcional)</label><input name="phone" maxlength="30" value="${esc(seller?.phone || '')}"/></div>
        </div>
        <div class="row-2">
          <div class="field"><label>Usuario para la app</label><input name="username" required minlength="3" maxlength="40" autocapitalize="none" autocomplete="off" value="${esc(seller?.username || '')}"/></div>
          <div class="field"><label>${seller ? 'Nueva contraseña (opcional)' : 'Contraseña'}</label><input name="password" type="password" minlength="6" maxlength="128" autocomplete="new-password" ${seller ? '' : 'required'}/></div>
        </div>
        <div class="field"><label>Sucursal o almacén del que sale su mercancía</label><select name="branchId">${branches.map((branch) => `<option value="${branch.id}" ${seller?.branchId === branch.id ? 'selected' : ''}>${esc(branch.name)}</option>`).join('')}</select></div>
        <div class="field"><label>¿Cómo va a trabajar?</label>
          ${radio('salesMode', 'orders', 'Levanta pedidos', 'Visita negocios, tú surtes el pedido y él lo entrega y cobra.')}
          ${radio('salesMode', 'both', 'Levanta pedidos y también vende en el momento', 'Además trae mercancía y la vende sin pedido previo.')}
        </div>
        <div class="field" id="fsStockField"><label>Cuando vende en el momento, ¿de qué inventario sale?</label>
          ${radio('stockMode', 'assigned', 'Sólo lo que le cargues', 'Le asignas mercancía; sale de la sucursal y él vende de eso.')}
          ${radio('stockMode', 'general', 'Inventario de la sucursal', 'Ve y vende todo; cada venta descuenta de la sucursal.')}
        </div>
        <label class="fs-check"><input type="checkbox" name="allowCredit" ${seller?.allowCredit ? 'checked' : ''}/> Puede dejar ventas a crédito (fiado)</label>
        <label class="fs-check"><input type="checkbox" name="active" ${!seller || seller.active ? 'checked' : ''}/> Acceso activo</label>
        ${actions(`${icon('ph-floppy-disk')} Guardar`)}
      </form>`);
    const syncStock = () => { node.querySelector('#fsStockField').hidden = node.querySelector('form').salesMode.value === 'orders'; };
    node.querySelector('form').addEventListener('change', syncStock);
    syncStock();
    onSubmit(node, async (form) => {
      const body = {
        name: form.sellerName.value, phone: form.phone.value, username: form.username.value, password: form.password.value,
        branchId: Number(form.branchId.value), stockMode: form.stockMode.value, salesMode: form.salesMode.value,
        allowCredit: form.allowCredit.checked, active: form.active.checked,
      };
      await api(seller ? `/api/field-sales/sellers/${seller.id}` : '/api/field-sales/sellers', json(seller ? 'PUT' : 'POST', body));
      await after(seller ? 'Vendedor actualizado' : 'Vendedor creado');
    });
  }

  /** Carga (sucursal → vendedor) o devolución (vendedor → sucursal). */
  async function openStockMove(sellerId, direction) {
    const seller = sellerById(sellerId);
    const loading = direction === 'load';
    let rows;
    if (loading) {
      rows = (await api(`/api/field-sales/branches/${seller.branchId}/stock`)).filter((row) => row.quantity > 0);
    } else {
      // Lo apartado para sus pedidos se regresa desde el pedido, no suelto.
      rows = (await api(`/api/field-sales/sellers/${seller.id}`)).stock.map((row) => ({ ...row, quantity: row.free })).filter((row) => row.quantity > 0);
    }
    if (!rows.length) {
      toast(loading ? `${seller.branchName} no tiene existencias. Registra la compra o ajusta el stock primero.` : 'No trae mercancía', true);
      return;
    }
    const node = openModal(`${icon(loading ? 'ph-download-simple' : 'ph-arrow-u-up-left')} ${loading ? 'Cargar mercancía a' : 'Devolución de'} ${esc(seller.name)}`, `
      <form>
        <p class="hint">${loading ? `Sale de <b>${esc(seller.branchName)}</b>. Escribe cuánto se lleva de cada producto.` : `Regresa a <b>${esc(seller.branchName)}</b>.`}</p>
        <div class="fs-move-tools"><input type="search" id="fsMoveSearch" placeholder="Buscar o escanear código…"/><button type="button" class="btn btn-ghost btn-sm" data-fs="fill-all">${loading ? 'Cargar todo' : 'Devolver todo'}</button></div>
        <div class="fs-move-list">${rows.map((row) => `
          <label data-search="${esc(plain(`${row.name} ${row.presentation || ''}`))}" data-code="${esc(row.barcode || '')}">
            <span><b>${esc(row.name)}</b><small>${row.presentation ? `${esc(row.presentation)} · ` : ''}${loading ? 'Hay' : 'Trae'} ${qty(row.quantity)}</small></span>
            <input type="number" inputmode="decimal" min="0" max="${row.quantity}" step="${['kg', 'liter'].includes(row.unit) ? '0.001' : '1'}" data-product="${row.productId}" data-max="${row.quantity}" data-price="${row.price}" placeholder="0"/>
          </label>`).join('')}</div>
        <div class="fs-move-total" id="fsMoveTotal"></div>
        ${actions(loading ? `${icon('ph-check')} Registrar carga` : `${icon('ph-check')} Registrar devolución`)}
      </form>`, { wide: true });
    const inputs = [...node.querySelectorAll('input[data-product]')];
    const total = () => {
      const filled = inputs.filter((input) => Number(input.value) > 0);
      const value = filled.reduce((sum, input) => sum + Number(input.value) * Number(input.dataset.price), 0);
      node.querySelector('#fsMoveTotal').innerHTML = `${filled.length} productos · <b>${fmtMoney(value)}</b> a precio de venta`;
    };
    node.querySelector('form').addEventListener('input', total);
    const search = node.querySelector('#fsMoveSearch');
    search.addEventListener('input', () => {
      const term = plain(search.value);
      node.querySelectorAll('.fs-move-list label').forEach((row) => { row.hidden = Boolean(term) && !row.dataset.search.includes(term) && row.dataset.code !== search.value.trim(); });
    });
    // El lector de códigos termina con Enter: suma una pieza y no envía el formulario.
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const code = search.value.trim();
      const row = code && node.querySelector(`.fs-move-list label[data-code="${CSS.escape(code)}"]`);
      if (!row) return;
      const input = row.querySelector('input');
      input.value = Math.min(Number(input.dataset.max), Number(input.value || 0) + 1);
      search.value = '';
      search.dispatchEvent(new Event('input'));
      total();
    });
    node.querySelector('[data-fs="fill-all"]').addEventListener('click', () => {
      inputs.filter((input) => !input.closest('label').hidden).forEach((input) => { input.value = input.dataset.max; });
      total();
    });
    total();
    onSubmit(node, async () => {
      const lines = inputs.filter((input) => Number(input.value) > 0).map((input) => ({ productId: Number(input.dataset.product), quantity: Number(input.value) }));
      if (!lines.length) throw new Error('Escribe la cantidad de al menos un producto');
      await api(`/api/field-sales/sellers/${seller.id}/${direction}`, json('POST', { lines }));
      await after(loading ? 'Mercancía cargada' : 'Devolución registrada');
    });
  }

  function openSettle(sellerId) {
    const seller = sellerById(sellerId);
    // Saldo negativo: se cancelaron ventas ya entregadas y eres tú quien le devuelve.
    const owed = seller.pendingCash < 0;
    const due = Math.abs(seller.pendingCash);
    const node = openModal(`${icon('ph-hand-coins')} Liquidar a ${esc(seller.name)}`, `
      <form>
        <div class="fs-settle"><span>${owed ? 'Efectivo que le debes devolver' : 'Efectivo que debe entregar'}</span><b>${fmtMoney(due)}</b>${seller.pendingOther ? `<small>Además cobró ${fmtMoney(seller.pendingOther)} por transferencia o tarjeta: revisa que haya llegado.</small>` : ''}</div>
        <div class="field"><label>${owed ? 'Efectivo que le devuelves' : 'Efectivo que recibes'}</label><input name="received" type="number" min="0" step="0.01" required value="${due.toFixed(2)}"/></div>
        <p class="hint" id="fsDifference"></p>
        <div class="field"><label>Nota (opcional)</label><input name="notes" maxlength="240"/></div>
        ${actions(`${icon('ph-check')} Registrar liquidación`)}
      </form>`);
    const input = node.querySelector('[name="received"]');
    const difference = () => {
      const value = Math.round((Number(input.value || 0) - due) * 100) / 100;
      node.querySelector('#fsDifference').innerHTML = value === 0 ? 'Cuadra exacto.' : value > 0
        ? `<b class="${owed ? 'fs-red' : 'fs-green'}">${owed ? 'Le das de más' : 'Sobran'} ${fmtMoney(value)}</b>`
        : `<b class="fs-red">${owed ? 'Le quedas a deber' : 'Faltan'} ${fmtMoney(-value)}</b>`;
    };
    input.addEventListener('input', difference);
    difference();
    onSubmit(node, async (form) => {
      await api(`/api/field-sales/sellers/${seller.id}/settle`, json('POST', { receivedCash: (owed ? -1 : 1) * Number(form.received.value), notes: form.notes.value }));
      await after('Liquidación registrada');
    });
  }

  function openCancel(saleId) {
    const node = openModal(`${icon('ph-x-circle')} Cancelar ticket #${saleId}`, `
      <form><p class="hint">La mercancía regresa a donde salió y el dinero se descuenta de lo que debe entregar.</p>
        <div class="field"><label>Motivo</label><input name="reason" required minlength="3" maxlength="180"/></div>
        ${actions('Cancelar venta')}</form>`);
    onSubmit(node, async (form) => {
      await api(`/api/field-sales/sales/${saleId}/cancel`, json('POST', { reason: form.reason.value }));
      await after('Venta cancelada');
    });
  }

  function openCollect(saleId) {
    const node = openModal(`${icon('ph-money')} Ticket #${saleId} pagado`, `
      <form><p class="hint">Úsalo cuando el cliente te paga directamente a ti (no al vendedor).</p>
        <div class="field"><label>Cómo pagó</label><select name="method"><option value="cash">Efectivo</option><option value="transfer">Transferencia</option><option value="card">Tarjeta</option></select></div>
        ${actions('Registrar pago')}</form>`);
    onSubmit(node, async (form) => {
      await api(`/api/field-sales/sales/${saleId}/collect`, json('POST', { method: form.method.value }));
      await after('Pago registrado');
    });
  }

  // ───────────── Detalle del vendedor ─────────────

  async function openDetail(sellerId) {
    const detail = await api(`/api/field-sales/sellers/${sellerId}?${query()}`);
    openModal(`${icon('ph-van')} ${esc(detail.seller.name)}`, '<div id="fsDetail"></div>', { wide: true });
    STATE.detail = detail;
    renderDetail();
  }

  function renderDetail() {
    const host = document.getElementById('fsDetail');
    const detail = STATE.detail;
    if (!host || !detail) return;
    const { seller, summary } = detail;
    const row = sellerById(seller.id);
    const assigned = seller.stockMode === 'assigned';
    const tabs = [['stock', 'Inventario'], ['sold', 'Vendido'], ['sales', 'Tickets'], ['moves', 'Movimientos'], ['settlements', 'Liquidaciones'], ['clients', `Clientes (${detail.clients.length})`]];
    let body = '';
    if (STATE.detailTab === 'stock') {
      body = detail.stock.length
        ? table(['Producto', 'Trae', 'Precio', 'Importe'], detail.stock.map((line) => [`${esc(line.name)}${line.quantity > line.free ? `<small>${qty(line.quantity - line.free)} para pedidos por entregar</small>` : ''}`, `<b class="${line.quantity < 0 ? 'fs-red' : ''}">${qty(line.quantity)}</b>`, fmtMoney(line.price), fmtMoney(line.value)]))
        : emptyHTML('ph-package', 'No trae mercancía', seller.salesMode === 'orders' ? 'Aparece aquí cuando le entregas un pedido surtido.' : assigned ? 'Usa “Cargar” para asignarle productos.' : `Vende del inventario de la sucursal. Las existencias se ven en Stock por sucursal (${esc(row?.branchName || '')}).`);
    } else if (STATE.detailTab === 'sold') body = productsTable(summary.products);
    else if (STATE.detailTab === 'sales') body = salesTable(detail.sales);
    else if (STATE.detailTab === 'moves') {
      body = detail.moves.length
        ? table(['Fecha', 'Movimiento', 'Producto', 'Cantidad', 'Registró'], detail.moves.map((move) => [esc(move.created_at), `${MOVES[move.kind] || esc(move.kind)}${move.order_id ? (move.kind.startsWith('order_') ? ` P-${String(move.order_id).padStart(4, '0')}` : ` #${move.order_id}`) : ''}`, esc(move.product_name), `<b class="${move.quantity < 0 ? 'fs-red' : 'fs-green'}">${move.quantity > 0 ? '+' : ''}${qty(move.quantity)}</b>`, esc(move.created_by)]))
        : emptyHTML('ph-arrows-left-right', 'Sin movimientos', 'Aquí quedan las cargas, ventas y devoluciones.');
    } else if (STATE.detailTab === 'settlements') {
      body = detail.settlements.length
        ? table(['Fecha', 'Debía entregar', 'Entregó', 'Diferencia', 'Nota'], detail.settlements.map((item) => [esc(item.created_at), fmtMoney(item.expected), fmtMoney(item.received), `<b class="${item.difference < 0 ? 'fs-red' : item.difference > 0 ? 'fs-green' : ''}">${fmtMoney(item.difference)}</b>`, esc(item.notes || '')]))
        : emptyHTML('ph-hand-coins', 'Sin liquidaciones', 'Cada vez que te entregue el dinero, regístralo con “Liquidar”.');
    } else {
      body = detail.clients.length
        ? table(['Negocio', 'Encargado', 'Teléfono', 'Dirección', 'Mapa'], detail.clients.map((client) => [esc(client.name), esc(client.contact || '—'), esc(client.phone || '—'), esc(client.address || '—'), client.lat !== null ? `<a href="https://www.google.com/maps?q=${client.lat},${client.lng}" target="_blank" rel="noopener">Abrir</a>` : '—']))
        : emptyHTML('ph-storefront', 'Sin clientes registrados', 'El vendedor los da de alta desde su app.');
    }
    host.innerHTML = `
      <div class="fs-meta"><span>@${esc(seller.username)}</span>${seller.phone ? `<span>${icon('ph-phone')} ${esc(seller.phone)}</span>` : ''}<span>${icon('ph-buildings')} ${esc(row?.branchName || '')}</span><em class="fs-tag ${workTone(seller)}">${workLabel(seller)}</em></div>
      <div class="fs-kpis small">
        ${kpi('Vendido', fmtMoney(summary.total), `${summary.count} ventas · ${qty(summary.units)} pzas`)}
        ${kpi('Efectivo', fmtMoney(summary.cash), 'del periodo')}
        ${kpi('Transf. y tarjeta', fmtMoney(summary.transfer + summary.card), 'del periodo')}
        ${detail.pendingCash < 0 ? kpi('A su favor', fmtMoney(-detail.pendingCash), 'por ventas canceladas', 'amber') : kpi('Por entregar', fmtMoney(detail.pendingCash), 'efectivo acumulado', 'green')}
      </div>
      <div class="fs-tabs">${tabs.map(([key, label]) => `<button type="button" class="${STATE.detailTab === key ? 'on' : ''}" data-fs="detail-tab" data-value="${key}">${label}</button>`).join('')}</div>
      ${body}`;
  }

  // ───────────── Eventos ─────────────

  async function onClick(event) {
    const target = event.target.closest('[data-fs]');
    if (!target) return;
    const { fs, id, value } = target.dataset;
    try {
      if (fs === 'close') { closeModal(); if (STATE.stale) await load(); } else if (fs === 'stage') { STATE.tab = 'orders'; STATE.stage = value; STATE.picked.clear(); render(); } else if (fs === 'print') openPdf(targetOrders());
      else if (fs === 'picking') openPdf(targetOrders(), 'picking');
      else if (fs === 'print-one') openPdf([orderById(id)]);
      else if (fs === 'pick-none') { STATE.picked.clear(); renderBody(); } else if (fs === 'pick-seller') { shownOrders().filter((order) => order.sellerId === Number(id) && order.status !== 'cancelled').forEach((order) => STATE.picked.add(order.id)); renderBody(); } else if (fs === 'prepare') openPrepare(orderById(id));
      else if (fs === 'hand-over-one') { target.disabled = true; await handOver([Number(id)]); } else if (fs === 'hand-over') { target.disabled = true; await handOver(targetOrders().map((order) => order.id)); } else if (fs === 'order-cancel') openOrderCancel(orderById(id));
      else if (fs === 'order-return') {
        const order = orderById(id);
        if (await askConfirm(`¿Regresó ${order.folio} al almacén?`, `La mercancía vuelve a ${order.branchName} y el pedido queda listo para otro intento.`, { yesLabel: 'Sí, regresó', tone: 'primary', icon: 'ph-arrow-u-up-left' })) {
          await api(`/api/field-sales/orders/${order.id}/return`, json('POST', {}));
          toast(`${order.folio} volvió al almacén`);
          await load();
        }
      } else if (fs === 'share') openShare();
      else if (fs === 'period') {
        STATE.period = value;
        if (value === 'custom' && !STATE.start) { STATE.start = STATE.data.period.startDate; STATE.end = STATE.data.period.endDate; }
        await load();
      } else if (fs === 'tab') { STATE.tab = value; render(); } else if (fs === 'reload') await load();
      else if (fs === 'copy') {
        await navigator.clipboard.writeText(appUrl());
        toast('Liga copiada');
      } else if (fs === 'new-seller') openSellerForm();
      else if (fs === 'create-branch') await createBranch();
      else if (fs === 'edit') openSellerForm(sellerById(id));
      else if (fs === 'load' || fs === 'return') await openStockMove(id, fs);
      else if (fs === 'settle') openSettle(id);
      else if (fs === 'detail') { STATE.detailTab = 'stock'; await openDetail(id); } else if (fs === 'detail-tab') { STATE.detailTab = value; renderDetail(); } else if (fs === 'cancel') openCancel(id);
      else if (fs === 'collect') openCollect(id);
    } catch (error) {
      toast(error.message, true);
      if (target.isConnected) target.disabled = false;
    }
  }

  function bind() {
    if (STATE.bound) return;
    STATE.bound = true;
    root().addEventListener('click', onClick);
    root().addEventListener('change', async (event) => {
      if (event.target.id === 'fsSellerFilter') { STATE.seller = event.target.value; STATE.picked.clear(); renderBody(); }
      if (event.target.dataset.pick) {
        const orderId = Number(event.target.dataset.pick);
        if (event.target.checked) STATE.picked.add(orderId); else STATE.picked.delete(orderId);
        renderBody();
      }
      if (event.target.id === 'fsStart' || event.target.id === 'fsEnd') {
        STATE.start = document.getElementById('fsStart').value;
        STATE.end = document.getElementById('fsEnd').value;
        if (STATE.start && STATE.end) await load();
      }
    });
  }

  // Un vendedor vendió o mandó un pedido: se refresca si estás viendo el módulo y no hay una ventana abierta.
  let refreshTimer = null;
  window.onFieldSalesUpdate = (update) => {
    if (update?.order && !document.hidden) {
      playIncomingOrderSound(3000);
      toast(`Pedido ${update.order.folio} de ${update.order.sellerName} para ${update.order.clientName}`);
    }
    STATE.stale = true;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      const open = document.getElementById('fieldSalesModal')?.classList.contains('show');
      if (!document.hidden && !open && document.body.dataset.currentView === 'vendedores-externos') load();
    }, 800);
  };

  window.loadFieldSales = load;
})();
