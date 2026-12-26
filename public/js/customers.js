/* ===== Clientes: top, nuevos y fidelidad de chatbot, WhatsApp y tienda web ===== */
(() => {
  const PAGE_SIZE = 15;
  const STATE = {
    data: null, tab: 'top', period: 'all', start: '', end: '', branch: 'all', origin: 'all',
    search: '', level: 'all', page: 1, seq: 0, bound: false,
    sort: { top: 'orders', new: 'recent', loyal: 'orders' },
  };

  const LEVELS = {
    new: { label: 'Primera compra', icon: 'ph-sparkle' },
    repeat: { label: 'Recurrente', icon: 'ph-arrows-clockwise' },
    frequent: { label: 'Frecuente', icon: 'ph-heart' },
    vip: { label: 'VIP', icon: 'ph-crown' },
  };
  const PERIOD_TEXT = { today: 'hoy', yesterday: 'ayer', '7d': 'en los últimos 7 días', '30d': 'en los últimos 30 días', month: 'este mes', custom: 'en las fechas elegidas' };
  // Más de estos días sin pedir y el cliente frecuente se marca para buscarlo.
  const AWAY_DAYS = 30;

  const el = (id) => document.getElementById(id);
  const plural = (n, one, many) => (Number(n) === 1 ? one : many);
  const fmtInt = (value) => Number(value || 0).toLocaleString('es-MX', { maximumFractionDigits: 0 });
  const plain = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  function shortDate(stamp) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(stamp || '');
    if (!match) return '—';
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      .toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/\./g, '');
  }
  const clock = (stamp) => String(stamp || '').slice(11, 16);
  const ago = (days) => (days === null || days === undefined ? '' : days === 0 ? 'hoy' : days === 1 ? 'ayer' : `hace ${fmtInt(days)} días`);
  const isFiltered = () => STATE.period !== 'all' || STATE.branch !== 'all' || STATE.origin !== 'all';

  const SORTERS = {
    orders: (a, b) => b.orders - a.orders || b.amount - a.amount || b.last_at.localeCompare(a.last_at),
    amount: (a, b) => b.amount - a.amount || b.orders - a.orders || b.last_at.localeCompare(a.last_at),
    recent: (a, b) => b.last_at.localeCompare(a.last_at),
    name: (a, b) => a.name.localeCompare(b.name, 'es'),
  };
  // En Fidelidad manda el historial completo, no sólo lo del periodo.
  const LOYAL_SORTERS = {
    ...SORTERS,
    orders: (a, b) => b.total_orders - a.total_orders || b.total_amount - a.total_amount || b.last_at.localeCompare(a.last_at),
    amount: (a, b) => b.total_amount - a.total_amount || b.total_orders - a.total_orders,
  };

  function tabList() {
    const all = STATE.data?.customers || [];
    if (STATE.tab === 'new') return all.filter((c) => c.is_new);
    if (STATE.tab === 'loyal') return all.filter((c) => c.total_orders >= 2 && (STATE.level === 'all' || c.level === STATE.level));
    return all;
  }

  const levelPill = (level) => `<span class="cu-level ${level}"><i class="ph-bold ${LEVELS[level].icon}"></i>${LEVELS[level].label}</span>`;

  function originChips(c) {
    return `<span class="cu-origins">${c.web_orders ? `<span class="cu-origin web" title="Pedidos por la tienda web"><i class="ph-bold ph-globe"></i>Web ${fmtInt(c.web_orders)}</span>` : ''}${c.chat_orders ? `<span class="cu-origin chat" title="Pedidos por chatbot o WhatsApp"><i class="ph-bold ph-chat-circle-dots"></i>Chat ${fmtInt(c.chat_orders)}</span>` : ''}</span>`;
  }

  const person = (c) => `<div class="cust">${custAvatar(c.name)}<div class="cmeta"><b>${esc(c.name)}</b><span>${esc(c.phone || 'Sin teléfono')}</span></div></div>`;
  const cell = (label, html, extra = '') => `<td data-label="${label}"${extra}>${html}</td>`;
  const lastCell = (c) => cell('Último pedido', `<span class="cu-date">${shortDate(c.last_at)}<small>${clock(c.last_at)} · ${ago(c.days_since_last)}</small></span>`);

  function columns() {
    if (STATE.tab === 'new') {
      return {
        head: ['Cliente', 'Canal', 'Primer pedido', 'Pedidos', 'Compró', 'Estado'],
        row: (c) => [
          cell('Cliente', person(c)),
          cell('Canal', originChips(c)),
          cell('Primer pedido', `<span class="cu-date">${shortDate(c.first_at)}<small>${clock(c.first_at)}</small></span>`),
          cell('Pedidos', `<b>${fmtInt(c.orders)}</b>`),
          cell('Compró', `<b>${fmtMoney(c.amount)}</b>`),
          cell('Estado', c.total_orders > 1 ? '<span class="cu-level repeat"><i class="ph-bold ph-check"></i>Ya volvió</span>' : levelPill('new')),
        ],
      };
    }
    if (STATE.tab === 'loyal') {
      return {
        head: ['Cliente', 'Nivel', 'Pedidos', 'Acumulado', 'Frecuencia', 'Último pedido'],
        row: (c) => [
          cell('Cliente', person(c)),
          cell('Nivel', levelPill(c.level)),
          cell('Pedidos', `<b>${fmtInt(c.total_orders)}</b>`),
          cell('Acumulado', `<b>${fmtMoney(c.total_amount)}</b>`),
          cell('Frecuencia', c.every_days === null ? '—' : c.every_days === 0 ? 'Mismo día' : `Cada ${fmtInt(c.every_days)} ${plural(c.every_days, 'día', 'días')}`),
          cell('Último pedido', `<span class="cu-date">${shortDate(c.last_at)}<small class="${c.days_since_last > AWAY_DAYS ? 'away' : ''}">${ago(c.days_since_last)}</small></span>`),
        ],
      };
    }
    const history = isFiltered();
    return {
      head: ['Puesto', 'Cliente', 'Canal', 'Pedidos', 'Compró', ...(history ? ['Histórico'] : []), 'Último pedido', 'Nivel'],
      row: (c, rank) => [
        cell('Puesto', `<b class="cu-rank">#${rank}</b>`),
        cell('Cliente', person(c)),
        cell('Canal', originChips(c)),
        cell('Pedidos', `<b>${fmtInt(c.orders)}</b>`),
        cell('Compró', `<b>${fmtMoney(c.amount)}</b>`),
        ...(history ? [cell('Histórico', `<span class="cu-date">${fmtMoney(c.total_amount)}<small>${fmtInt(c.total_orders)} ${plural(c.total_orders, 'pedido', 'pedidos')}</small></span>`)] : []),
        lastCell(c),
        cell('Nivel', levelPill(c.level)),
      ],
    };
  }

  function podiumHtml(leaders) {
    const medals = ['🥇', '🥈', '🥉'];
    return leaders.map((c, index) => `
      <article class="cu-podium-card place-${index + 1}">
        <span class="cu-medal" aria-label="${index + 1}° lugar">${medals[index]}</span>
        ${person(c)}
        <div class="cu-podium-figures">
          <div><small>Pedidos</small><b>${fmtInt(c.orders)}</b></div>
          <div><small>Compró</small><b>${fmtMoney(c.amount)}</b></div>
        </div>
        ${isFiltered() ? `<div class="cu-podium-history">Histórico: <b>${fmtMoney(c.total_amount)}</b> · ${fmtInt(c.total_orders)} ${plural(c.total_orders, 'pedido', 'pedidos')}</div>` : ''}
        <div class="cu-podium-foot">${levelPill(c.level)}<span>Último: ${ago(c.days_since_last)}</span></div>
      </article>`).join('');
  }

  function newHint() {
    const { period, newWindow } = STATE.data;
    if (period.key === 'all') return 'Hicieron su primer pedido en línea en los últimos 30 días.';
    const range = period.key === 'custom' ? ` (${shortDate(newWindow.start === '0000-01-01' ? '' : newWindow.start)} a ${shortDate(newWindow.end)})` : '';
    return `Hicieron su primer pedido en línea ${PERIOD_TEXT[period.key] || ''}${range}.`;
  }

  function renderKpis() {
    const s = STATE.data.summary;
    const share = s.customers ? Math.round((s.repeatCustomers / s.customers) * 100) : 0;
    const card = (tone, icon, label, value, note) => `
      <div class="cu-kpi ${tone}"><span class="cu-kpi-icon"><i class="ph-duotone ${icon}"></i></span>
        <div><small>${label}</small><b>${value}</b><span>${note}</span></div></div>`;
    el('cuKpis').innerHTML = [
      card('blue', 'ph-users-three', 'Clientes que pidieron', fmtInt(s.customers), STATE.period === 'all' ? 'en todo el historial' : PERIOD_TEXT[STATE.period] || ''),
      card('green', 'ph-sparkle', 'Clientes nuevos', fmtInt(s.newCustomers), `${fmtMoney(s.newAmount)} en compras`),
      card('pink', 'ph-heart', 'Ya volvieron', fmtInt(s.repeatCustomers), `${share}% ha pedido 2 veces o más`),
      card('amber', 'ph-shopping-bag', 'Pedidos en línea', fmtInt(s.orders), `${fmtInt(s.webOrders)} web · ${fmtInt(s.orders - s.webOrders)} chat`),
      card('violet', 'ph-currency-circle-dollar', 'Venta en línea', fmtMoney(s.amount), `Ticket promedio ${fmtMoney(s.avgTicket)}`),
    ].join('');
    el('cuCountTop').textContent = fmtInt(s.customers);
    el('cuCountNew').textContent = fmtInt(s.newCustomers);
    el('cuCountLoyal').textContent = fmtInt(s.repeatCustomers);
  }

  function renderBranches() {
    const branches = STATE.data.branches || [];
    el('cuBranchField').hidden = branches.length < 2 && STATE.branch === 'all';
    el('cuBranch').innerHTML = [
      '<option value="all">Todas las sucursales</option>',
      ...branches.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`),
      '<option value="none">Sin sucursal asignada</option>',
    ].join('');
    el('cuBranch').value = STATE.branch;
  }

  function renderLevels() {
    const holder = el('cuLevels');
    holder.hidden = STATE.tab !== 'loyal';
    if (holder.hidden) return;
    const repeat = STATE.data.customers.filter((c) => c.total_orders >= 2);
    const chip = (key, label, count, note) => `<button type="button" data-level="${key}" class="${STATE.level === key ? 'active' : ''}" aria-pressed="${STATE.level === key}">${label} <b>${fmtInt(count)}</b><small>${note}</small></button>`;
    const count = (level) => repeat.filter((c) => c.level === level).length;
    holder.innerHTML = [
      chip('all', 'Todos', repeat.length, '2 o más'),
      chip('vip', 'VIP', count('vip'), '10 o más'),
      chip('frequent', 'Frecuentes', count('frequent'), '4 a 9'),
      chip('repeat', 'Recurrentes', count('repeat'), '2 o 3'),
    ].join('');
  }

  function renderList() {
    if (!STATE.data) return;
    document.querySelectorAll('#cuTabs [data-tab]').forEach((button) => {
      const active = button.dataset.tab === STATE.tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    el('cuSort').value = STATE.sort[STATE.tab];
    el('cuTabHint').textContent = STATE.tab === 'new'
      ? newHint()
      : STATE.tab === 'loyal'
        ? 'Han pedido 2 veces o más. Pedidos, acumulado y frecuencia cuentan todo su historial.'
        : isFiltered() ? 'Tus mejores clientes con los filtros elegidos; «Histórico» suma todo lo que han comprado.' : 'Tus mejores clientes de todo el historial.';
    renderLevels();

    const sort = STATE.sort[STATE.tab];
    const sorter = (STATE.tab === 'loyal' ? LOYAL_SORTERS : SORTERS)[sort];
    const ranked = [...tabList()].sort(sorter).map((customer, index) => ({ customer, rank: index + 1 }));
    const needle = plain(STATE.search.trim());
    const digits = needle.replace(/\D/g, '');
    let rows = !needle ? ranked : ranked.filter(({ customer }) => plain(customer.name).includes(needle)
      || (digits.length >= 3 && String(customer.phone).replace(/\D/g, '').includes(digits)));

    const podium = STATE.tab === 'top' && !needle && (sort === 'orders' || sort === 'amount') && rows.length >= 3;
    el('cuPodium').hidden = !podium || STATE.page > 1;
    el('cuPodium').innerHTML = podium ? podiumHtml(rows.slice(0, 3).map((row) => row.customer)) : '';
    if (podium) rows = rows.slice(3);

    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    STATE.page = Math.min(Math.max(1, STATE.page), pages);
    const visible = rows.slice((STATE.page - 1) * PAGE_SIZE, STATE.page * PAGE_SIZE);
    const layout = columns();
    const emptyText = needle
      ? ['Sin coincidencias', 'Prueba con otra parte del nombre o del teléfono.']
      : STATE.tab === 'new'
        ? ['Sin clientes nuevos', 'Nadie hizo su primer pedido en este periodo.']
        : STATE.tab === 'loyal'
          ? ['Aún no hay clientes que repitan', 'Aquí aparecen quienes ya pidieron 2 veces o más.']
          : ['Sin pedidos en línea', 'Cuando lleguen pedidos por chatbot, WhatsApp o tu tienda web verás aquí a tus clientes.'];

    el('customersTable').innerHTML = visible.length
      ? `<table class="cu-table"><thead><tr>${layout.head.map((label) => `<th>${label}</th>`).join('')}</tr></thead><tbody>${visible.map(({ customer, rank }) => `<tr>${layout.row(customer, rank).join('')}</tr>`).join('')}</tbody></table>`
      : podium ? '' : emptyHTML('ph-users-three', emptyText[0], emptyText[1]);

    el('customersPagination').innerHTML = pages > 1
      ? `<div class="orders-pagination-inner">
          <span class="orders-page-info">Página ${STATE.page} de ${pages} · ${fmtInt(ranked.length)} clientes</span>
          <div class="orders-page-actions">
            <button type="button" class="btn btn-ghost" data-page="-1" ${STATE.page <= 1 ? 'disabled' : ''}><i class="ph-bold ph-caret-left"></i> Anterior</button>
            <button type="button" class="btn btn-ghost" data-page="1" ${STATE.page >= pages ? 'disabled' : ''}>Siguiente <i class="ph-bold ph-caret-right"></i></button>
          </div>
        </div>`
      : '';
    el('customersPagination').style.display = pages > 1 ? 'block' : 'none';
  }

  function renderFilters() {
    document.querySelectorAll('#cuPeriods [data-period]').forEach((button) => {
      const active = button.dataset.period === STATE.period;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    el('cuCustom').hidden = STATE.period !== 'custom';
    el('cuStart').value = STATE.start;
    el('cuEnd').value = STATE.end;
    el('cuOrigin').value = STATE.origin;
  }

  async function load() {
    bind();
    renderFilters();
    const seq = ++STATE.seq;
    const params = new URLSearchParams({ period: STATE.period, branch: STATE.branch, origin: STATE.origin });
    if (STATE.period === 'custom') {
      if (STATE.start) params.set('startDate', STATE.start);
      if (STATE.end) params.set('endDate', STATE.end);
    }
    el('view-clientes').classList.add('cu-loading');
    try {
      const data = await api(`/api/customers?${params}`);
      // Una respuesta atrasada no pisa a la del último filtro elegido.
      if (seq !== STATE.seq) return;
      STATE.data = data;
      renderBranches();
      renderKpis();
      renderList();
    } catch (error) {
      if (seq === STATE.seq) toast(error.message || 'No se pudieron cargar los clientes', true);
    } finally {
      if (seq === STATE.seq) el('view-clientes').classList.remove('cu-loading');
    }
  }

  function reload() {
    STATE.page = 1;
    load();
  }

  function bind() {
    if (STATE.bound) return;
    STATE.bound = true;
    el('refreshCustomersBtn').addEventListener('click', load);
    el('cuPeriods').addEventListener('click', (event) => {
      const button = event.target.closest('[data-period]');
      if (!button) return;
      STATE.period = button.dataset.period;
      // El rango espera a que se elijan las fechas.
      if (STATE.period === 'custom') { renderFilters(); el('cuStart').focus(); } else reload();
    });
    el('cuApply').addEventListener('click', () => {
      const start = el('cuStart').value;
      const end = el('cuEnd').value;
      if (!start && !end) return toast('Elige al menos una fecha', true);
      if (start && end && start > end) return toast('La fecha inicial no puede ser mayor a la final', true);
      STATE.start = start;
      STATE.end = end;
      reload();
    });
    el('cuBranch').addEventListener('change', (event) => { STATE.branch = event.target.value; reload(); });
    el('cuOrigin').addEventListener('change', (event) => { STATE.origin = event.target.value; reload(); });
    el('cuTabs').addEventListener('click', (event) => {
      const button = event.target.closest('[data-tab]');
      if (!button) return;
      STATE.tab = button.dataset.tab;
      STATE.page = 1;
      renderList();
    });
    el('cuLevels').addEventListener('click', (event) => {
      const button = event.target.closest('[data-level]');
      if (!button) return;
      STATE.level = button.dataset.level;
      STATE.page = 1;
      renderList();
    });
    el('cuSearch').addEventListener('input', (event) => { STATE.search = event.target.value; STATE.page = 1; renderList(); });
    el('cuSort').addEventListener('change', (event) => { STATE.sort[STATE.tab] = event.target.value; STATE.page = 1; renderList(); });
    el('customersPagination').addEventListener('click', (event) => {
      const button = event.target.closest('[data-page]');
      if (!button) return;
      STATE.page += Number(button.dataset.page);
      renderList();
    });
  }

  window.loadCustomers = load;
})();
