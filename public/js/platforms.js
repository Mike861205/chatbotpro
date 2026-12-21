/* ===== Módulo Plataformas (Uber Eats · Didi Food · Rappi) ===== */
(() => {
  let PLAT_DATA = null;
  let PLAT_PERIOD = 'day';
  let PLAT_START = '';
  let PLAT_END = '';
  let PLAT_BRANCH = 'all';
  let PLAT_PROVIDER = 'all';
  let PLAT_SHARE_CHART = null;
  let PLAT_TREND_CHART = null;
  let PLAT_BOUND = false;
  // Detalle de pedidos: cerrado por defecto; con día/sucursal propios sólo se consulta lo que se pide.
  let PLAT_ORDERS_OPEN = false;
  let PLAT_ORDERS_DAY = 'all';
  let PLAT_ORDERS_BRANCH = 'all';
  let PLAT_ORDERS_VIEW = null; // { orders, totalOrders } cuando hay filtros propios; null = lo que ya trae el reporte
  let PLAT_ORDERS_SEQ = 0;

  const PROVIDER_COLORS = {
    uber: '#06c167',
    didi: '#ff7d20',
    rappi: '#ff441f',
    other: '#0ea5e9',
  };

  function platFmtDateShort(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  function platPeriodLabel(period) {
    const p = period || PLAT_DATA?.period || { key: PLAT_PERIOD, startDate: PLAT_START, endDate: PLAT_END };
    if (p.key === 'day') return `Hoy · ${platFmtDateShort(p.startDate)}`;
    if (p.key === 'week') return `Semana · ${platFmtDateShort(p.startDate)} al ${platFmtDateShort(p.endDate)}`;
    if (p.key === 'month') return `Mes · ${platFmtDateShort(p.startDate)} al ${platFmtDateShort(p.endDate)}`;
    return p.startDate === p.endDate
      ? `Día · ${platFmtDateShort(p.startDate)}`
      : `Del ${platFmtDateShort(p.startDate)} al ${platFmtDateShort(p.endDate)}`;
  }

  function syncPlatControls() {
    document.querySelectorAll('#platPeriodFilter [data-plat-period]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.platPeriod === PLAT_PERIOD);
    });
    const customWrap = $('#platCustomDates');
    if (customWrap) customWrap.hidden = PLAT_PERIOD !== 'custom';
    const provSel = $('#platProviderFilter');
    if (provSel) provSel.value = PLAT_PROVIDER;
  }

  function populatePlatBranches() {
    const sel = $('#platBranchFilter');
    if (!sel || !Array.isArray(PLAT_DATA?.branches)) return;
    sel.innerHTML = '<option value="all">Todas las sucursales (General)</option>'
      + PLAT_DATA.branches.map((b) => `<option value="${b.id}">${esc(b.name)}${b.active ? '' : ' · Inactiva'}</option>`).join('')
      + '<option value="general">Sin sucursal asignada</option>';
    sel.value = PLAT_BRANCH;
  }

  function renderPlatScope() {
    const badge = $('#platScopeBadge');
    const leaderBanner = $('#platLeaderBanner');
    const branchName = PLAT_DATA?.scope?.branchName || 'Todas las sucursales (General)';
    const provLabel = PLAT_DATA?.scope?.providerLabel || 'Todas las plataformas';
    if (badge) {
      badge.textContent = `${branchName} · ${provLabel} · ${platPeriodLabel()}`;
    }
    if (leaderBanner) {
      const leader = PLAT_DATA?.summary?.leader;
      if (leader && Number(leader.sales || 0) > 0) {
        leaderBanner.hidden = false;
        leaderBanner.innerHTML = `<i class="ph-fill ph-trophy"></i> Líder: <b>${esc(leader.label)}</b> · ${fmtMoney(leader.sales)} (${leader.sharePercent}% · ${leader.orders} pedido${leader.orders === 1 ? '' : 's'})`;
      } else {
        leaderBanner.hidden = true;
        leaderBanner.innerHTML = '';
      }
    }
  }

  function renderPlatKpis() {
    const grid = $('#platKpiGrid');
    if (!grid) return;
    const summary = PLAT_DATA?.summary || { totalSales: 0, totalOrders: 0, avgTicket: 0, businessTotalSales: 0, platformSharePercent: 0 };
    const providers = Array.isArray(PLAT_DATA?.providers) ? PLAT_DATA.providers : [];

    const globalCard = `
      <button type="button" class="plat-kpi-card is-global${PLAT_PROVIDER === 'all' ? ' is-selected' : ''}" data-plat-card="all">
        <div class="plat-kpi-top">
          <span class="plat-kpi-label"><i class="ph-bold ph-stack"></i> Total Plataformas (Global)</span>
          <span class="plat-kpi-pill">${summary.platformSharePercent || 0}% del negocio</span>
        </div>
        <div class="plat-kpi-value">${fmtMoney(summary.totalSales || 0)}</div>
        <div class="plat-kpi-meta">
          <span>${Number(summary.totalOrders || 0)} pedido${Number(summary.totalOrders || 0) === 1 ? '' : 's'}</span>
          <span>Ticket prom. ${fmtMoney(summary.avgTicket || 0)}</span>
        </div>
      </button>`;

    const providerCards = providers.map((p) => `
      <button type="button" class="plat-kpi-card plat-tone-${esc(p.id)}${PLAT_PROVIDER === p.id ? ' is-selected' : ''}" data-plat-card="${esc(p.id)}">
        <div class="plat-kpi-top">
          <span class="plat-kpi-label"><span class="plat-dot" style="background:${esc(p.color)}"></span> ${esc(p.label)}</span>
          ${p.isLeader ? '<span class="plat-kpi-leader"><i class="ph-fill ph-trophy"></i> #1 Más vende</span>' : `<span class="plat-kpi-pill">${p.sharePercent}%</span>`}
        </div>
        <div class="plat-kpi-value">${fmtMoney(p.sales || 0)}</div>
        <div class="plat-kpi-meta">
          <span>${Number(p.orders || 0)} pedido${Number(p.orders || 0) === 1 ? '' : 's'} · ${p.sharePercent}%</span>
          <span>Ticket ${fmtMoney(p.avgTicket || 0)}</span>
        </div>
      </button>`).join('');

    grid.innerHTML = globalCard + providerCards;
    grid.querySelectorAll('[data-plat-card]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.platCard || 'all';
        PLAT_PROVIDER = PLAT_PROVIDER === next && next !== 'all' ? 'all' : next;
        syncPlatControls();
        loadPlatformsReport();
      });
    });
  }

  function renderPlatCharts() {
    const providers = Array.isArray(PLAT_DATA?.providers) ? PLAT_DATA.providers : [];
    const timeline = Array.isArray(PLAT_DATA?.timeline) ? PLAT_DATA.timeline : [];
    const totalSales = Number(PLAT_DATA?.summary?.totalSales || 0);

    /* Ranking lateral */
    const rankingEl = $('#platRankingList');
    if (rankingEl) {
      if (!providers.length || totalSales <= 0) {
        rankingEl.innerHTML = `<div class="plat-empty-mini"><i class="ph-bold ph-moped"></i> Sin ventas de plataformas registradas en este filtro.</div>`;
      } else {
        rankingEl.innerHTML = providers.map((p) => `
          <div class="plat-rank-row">
            <div class="plat-rank-head">
              <span class="plat-rank-name">
                <b class="plat-rank-pos">#${p.rank}</b>
                <span class="plat-dot" style="background:${esc(p.color)}"></span>
                <strong>${esc(p.label)}</strong>
                ${p.isLeader ? '<span class="plat-mini-crown">Líder</span>' : ''}
              </span>
              <span class="plat-rank-amt"><b>${fmtMoney(p.sales)}</b> <small>(${p.sharePercent}%)</small></span>
            </div>
            <div class="plat-rank-bar-bg">
              <div class="plat-rank-bar-fill" style="width:${Math.max(p.sales > 0 ? 4 : 0, Math.min(100, p.sharePercent))}%;background:${esc(p.color)}"></div>
            </div>
            <div class="plat-rank-sub">${p.orders} pedido${p.orders === 1 ? '' : 's'} · Ticket prom. ${fmtMoney(p.avgTicket)}</div>
          </div>`).join('');
      }
    }

    if (typeof Chart === 'undefined') return;

    /* Gráfica 1: Dona de participación */
    const shareCanvas = $('#platShareChart');
    if (shareCanvas) {
      if (PLAT_SHARE_CHART) { PLAT_SHARE_CHART.destroy(); PLAT_SHARE_CHART = null; }
      const activeForChart = providers.filter((p) => Number(p.sales || 0) > 0);
      const hasData = activeForChart.length > 0;
      PLAT_SHARE_CHART = new Chart(shareCanvas.getContext('2d'), {
        type: 'doughnut',
        data: {
          labels: hasData ? activeForChart.map((p) => p.label) : ['Sin ventas'],
          datasets: [{
            data: hasData ? activeForChart.map((p) => Number(p.sales || 0)) : [1],
            backgroundColor: hasData ? activeForChart.map((p) => p.color) : ['#e2e8f0'],
            borderWidth: 2,
            borderColor: '#ffffff',
            hoverOffset: 6,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '64%',
          plugins: {
            legend: { display: false },
            tooltip: {
              enabled: hasData,
              callbacks: {
                label(ctx) {
                  const p = activeForChart[ctx.dataIndex];
                  if (!p) return '';
                  return ` ${p.label}: ${fmtMoney(p.sales)} (${p.sharePercent}% · ${p.orders} ped.)`;
                },
              },
            },
          },
        },
      });
    }

    /* Gráfica 2: Evolución diaria por plataforma */
    const trendCanvas = $('#platTrendChart');
    if (trendCanvas) {
      if (PLAT_TREND_CHART) { PLAT_TREND_CHART.destroy(); PLAT_TREND_CHART = null; }
      const labels = timeline.length ? timeline.map((d) => d.label) : ['Sin datos'];
      const hasOther = timeline.some((d) => Number(d.other || 0) > 0);
      const datasets = [
        {
          label: 'Uber Eats',
          data: timeline.length ? timeline.map((d) => Number(d.uber || 0)) : [0],
          backgroundColor: PROVIDER_COLORS.uber,
          borderRadius: 6,
        },
        {
          label: 'Didi Food',
          data: timeline.length ? timeline.map((d) => Number(d.didi || 0)) : [0],
          backgroundColor: PROVIDER_COLORS.didi,
          borderRadius: 6,
        },
        {
          label: 'Rappi',
          data: timeline.length ? timeline.map((d) => Number(d.rappi || 0)) : [0],
          backgroundColor: PROVIDER_COLORS.rappi,
          borderRadius: 6,
        },
      ];
      if (hasOther) {
        datasets.push({
          label: 'Plataforma general',
          data: timeline.map((d) => Number(d.other || 0)),
          backgroundColor: PROVIDER_COLORS.other,
          borderRadius: 6,
        });
      }
      PLAT_TREND_CHART = new Chart(trendCanvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            x: { stacked: true, grid: { display: false } },
            y: {
              stacked: true,
              beginAtZero: true,
              ticks: { callback: (v) => fmtMoney(v) },
            },
          },
          plugins: {
            legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 10 } },
            tooltip: {
              callbacks: {
                label(ctx) {
                  return ` ${ctx.dataset.label}: ${fmtMoney(ctx.parsed.y || 0)}`;
                },
              },
            },
          },
        },
      });
    }
  }

  function renderPlatBranches() {
    const card = $('#platBranchCard');
    const tbody = $('#platBranchTbody');
    const rows = Array.isArray(PLAT_DATA?.branchBreakdown) ? PLAT_DATA.branchBreakdown : [];
    if (!card || !tbody) return;
    if (!rows.length) {
      card.hidden = true;
      tbody.innerHTML = '';
      return;
    }
    card.hidden = false;
    tbody.innerHTML = rows.map((b) => `
      <tr class="plat-branch-row" data-plat-branch-id="${b.branchId > 0 ? b.branchId : 'general'}">
        <td><b>${esc(b.branchName)}</b></td>
        <td class="num">${fmtMoney(b.uber || 0)}</td>
        <td class="num">${fmtMoney(b.didi || 0)}</td>
        <td class="num">${fmtMoney(b.rappi || 0)}</td>
        <td class="num">${fmtMoney(b.other || 0)}</td>
        <td class="num">${Number(b.orders || 0)}</td>
        <td class="num"><b>${fmtMoney(b.total || 0)}</b></td>
        <td class="num">${b.sharePercent}%</td>
      </tr>`).join('');

    tbody.querySelectorAll('[data-plat-branch-id]').forEach((tr) => {
      tr.addEventListener('click', () => {
        PLAT_BRANCH = tr.dataset.platBranchId || 'all';
        loadPlatformsReport();
      });
    });
  }

  function platOrdersView() {
    if (PLAT_ORDERS_VIEW) return PLAT_ORDERS_VIEW;
    const orders = Array.isArray(PLAT_DATA?.orders) ? PLAT_DATA.orders : [];
    return { orders, totalOrders: Number(PLAT_DATA?.summary?.totalOrders || orders.length) };
  }

  // Días y sucursales que sí tienen pedidos de plataformas en el reporte actual.
  function populatePlatOrderFilters() {
    const daySel = $('#platOrdersDay');
    const dayField = $('#platOrdersDayField');
    const branchSel = $('#platOrdersBranch');
    const branchField = $('#platOrdersBranchField');
    const days = (Array.isArray(PLAT_DATA?.timeline) ? PLAT_DATA.timeline : []).filter((d) => Number(d.orders || 0) > 0);
    if (daySel) {
      daySel.innerHTML = '<option value="all">Todos los días del periodo</option>'
        + [...days].reverse().map((d) => `<option value="${esc(d.date)}">${platFmtDateShort(d.date)} · ${Number(d.orders)} pedido${Number(d.orders) === 1 ? '' : 's'}</option>`).join('');
      daySel.value = PLAT_ORDERS_DAY;
    }
    if (dayField) dayField.hidden = days.length <= 1;
    const branches = Array.isArray(PLAT_DATA?.branchBreakdown) ? PLAT_DATA.branchBreakdown : [];
    if (branchSel) {
      branchSel.innerHTML = '<option value="all">Todas las sucursales</option>'
        + branches.map((b) => `<option value="${b.branchId > 0 ? b.branchId : 'general'}">${esc(b.branchName)} · ${Number(b.orders || 0)} pedido${Number(b.orders) === 1 ? '' : 's'}</option>`).join('');
      branchSel.value = PLAT_ORDERS_BRANCH;
    }
    // Con una sola sucursal (o ya filtrada arriba) no hay nada que elegir.
    if (branchField) branchField.hidden = branches.length <= 1;
  }

  async function loadPlatOrdersView() {
    if (PLAT_ORDERS_DAY === 'all' && PLAT_ORDERS_BRANCH === 'all') {
      PLAT_ORDERS_SEQ += 1;
      PLAT_ORDERS_VIEW = null;
      renderPlatOrders();
      return;
    }
    const seq = ++PLAT_ORDERS_SEQ;
    const period = PLAT_DATA?.period || {};
    const startDate = PLAT_ORDERS_DAY !== 'all' ? PLAT_ORDERS_DAY : period.startDate;
    const endDate = PLAT_ORDERS_DAY !== 'all' ? PLAT_ORDERS_DAY : period.endDate;
    const params = new URLSearchParams();
    params.set('period', 'custom');
    params.set('startDate', startDate || '');
    params.set('endDate', endDate || '');
    params.set('branch', PLAT_ORDERS_BRANCH !== 'all' ? PLAT_ORDERS_BRANCH : PLAT_BRANCH);
    params.set('provider', PLAT_PROVIDER);
    params.set('detail', '1');
    try {
      const data = await api(`/api/sales/platforms?${params.toString()}`);
      if (seq !== PLAT_ORDERS_SEQ) return; // llegó tarde: ya cambió el filtro
      PLAT_ORDERS_VIEW = {
        orders: Array.isArray(data?.orders) ? data.orders : [],
        totalOrders: Number(data?.totalOrders || 0),
      };
      renderPlatOrders();
    } catch (err) {
      if (seq === PLAT_ORDERS_SEQ) toast(err.message || 'Error al cargar el detalle de pedidos', true);
    }
  }

  function renderPlatOrders() {
    const card = $('#platOrdersCard');
    const body = $('#platOrdersBody');
    const tbody = $('#platOrdersTbody');
    const hint = $('#platOrdersCountHint');
    const toggle = $('#platOrdersToggle');
    const { orders, totalOrders } = platOrdersView();
    const filtered = PLAT_ORDERS_DAY !== 'all' || PLAT_ORDERS_BRANCH !== 'all';
    const plural = (n) => `${n} pedido${n === 1 ? '' : 's'}`;

    if (card) card.classList.toggle('is-open', PLAT_ORDERS_OPEN);
    if (body) body.hidden = !PLAT_ORDERS_OPEN;
    if (toggle) {
      toggle.setAttribute('aria-expanded', PLAT_ORDERS_OPEN ? 'true' : 'false');
      const label = $('#platOrdersToggleText');
      const icon = $('#platOrdersToggleIcon');
      if (label) label.textContent = PLAT_ORDERS_OPEN ? 'Ocultar detalle' : 'Ver detalle';
      if (icon) icon.className = `ph-bold ${PLAT_ORDERS_OPEN ? 'ph-caret-up' : 'ph-caret-down'}`;
    }
    if (hint) {
      const total = Number(PLAT_DATA?.summary?.totalOrders || 0);
      if (!PLAT_ORDERS_OPEN) {
        hint.textContent = total
          ? `${plural(total)} en el filtro actual. Ábrelo solo si quieres revisarlos uno por uno.`
          : 'No hay pedidos de plataformas en el filtro actual.';
      } else {
        hint.textContent = `${plural(orders.length)} ${filtered ? 'con los filtros del detalle' : 'en el filtro actual'}${totalOrders > orders.length ? ` (mostrando los ${orders.length} más recientes: afina por día o sucursal)` : ''}.`;
      }
    }
    // Cerrado no se arma la tabla: sólo cuesta cuando el tenant la pide.
    if (!PLAT_ORDERS_OPEN) return;
    populatePlatOrderFilters();
    if (!tbody) return;
    if (!orders.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">No hay pedidos de plataformas para los filtros seleccionados.</td></tr>`;
      return;
    }
    tbody.innerHTML = orders.map((o) => `
      <tr>
        <td><b>#${o.id}</b></td>
        <td style="white-space:nowrap">${esc(o.createdAt)}</td>
        <td>${esc(o.branchName)}</td>
        <td>
          <span class="plat-badge plat-badge-${esc(o.provider)}">${esc(o.providerLabel)}</span>
          ${o.mixed ? '<span class="plat-mixed-tag">Mixto</span>' : ''}
        </td>
        <td class="plat-items-cell">${esc(o.itemsSummary || '—')}</td>
        <td class="num"><b>${fmtMoney(o.platformAmount)}</b></td>
        <td class="num">${fmtMoney(o.orderTotal)}</td>
      </tr>`).join('');
  }

  function exportPlatformsPdf() {
    if (!PLAT_DATA) return toast('No hay datos cargados para exportar', true);
    if (!globalThis.jspdf?.jsPDF) return toast('No se pudo cargar la librería PDF', true);

    const doc = new globalThis.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'letter' });
    const pageW = doc.internal.pageSize.getWidth();
    const marginX = 12;
    const biz = ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';
    const summary = PLAT_DATA.summary || {};
    const providers = PLAT_DATA.providers || [];
    const branches = PLAT_DATA.branchBreakdown || [];
    const orders = PLAT_DATA.orders || [];

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(15, 23, 42);
    doc.text(String(biz), marginX, 14);

    doc.setFontSize(11);
    doc.setTextColor(6, 150, 105);
    doc.text('Reporte de Ventas por Plataformas (Uber Eats · Didi Food · Rappi)', marginX, 20);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(
      `Sucursal: ${PLAT_DATA.scope?.branchName || 'General'}   |   Plataforma: ${PLAT_DATA.scope?.providerLabel || 'Todas'}   |   Periodo: ${platPeriodLabel()}`,
      marginX,
      25.5
    );
    doc.text(
      `Generado: ${fmtBusinessDateTime()}   |   Total global plataformas: ${fmtMoney(summary.totalSales || 0)} (${summary.totalOrders || 0} pedidos · ${summary.platformSharePercent || 0}% del negocio)`,
      marginX,
      30
    );

    let cursorY = 35;

    doc.autoTable({
      startY: cursorY,
      theme: 'striped',
      head: [['Ranking', 'Plataforma', 'Pedidos', 'Venta total', 'Ticket promedio', '% de plataformas']],
      body: providers.map((p) => [
        `#${p.rank}${p.isLeader ? ' (Líder)' : ''}`,
        p.label,
        String(p.orders),
        fmtMoney(p.sales),
        fmtMoney(p.avgTicket),
        `${p.sharePercent}%`,
      ]),
      foot: [[
        'TOTAL',
        'Global Plataformas',
        String(summary.totalOrders || 0),
        fmtMoney(summary.totalSales || 0),
        fmtMoney(summary.avgTicket || 0),
        '100%',
      ]],
      styles: { fontSize: 8.5, cellPadding: 2.3 },
      headStyles: { fillColor: [6, 150, 105], textColor: 255, fontStyle: 'bold' },
      footStyles: { fillColor: [241, 245, 249], textColor: [15, 23, 42], fontStyle: 'bold' },
      columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
      margin: { left: marginX, right: marginX },
    });
    cursorY = (doc.lastAutoTable?.finalY || cursorY) + 7;

    if (branches.length) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(15, 23, 42);
      doc.text('Desglose por sucursal', marginX, cursorY);
      cursorY += 3;
      doc.autoTable({
        startY: cursorY,
        theme: 'striped',
        head: [['Sucursal', 'Uber Eats', 'Didi Food', 'Rappi', 'General', 'Pedidos', 'Total', '%']],
        body: branches.map((b) => [
          b.branchName,
          fmtMoney(b.uber || 0),
          fmtMoney(b.didi || 0),
          fmtMoney(b.rappi || 0),
          fmtMoney(b.other || 0),
          String(b.orders || 0),
          fmtMoney(b.total || 0),
          `${b.sharePercent}%`,
        ]),
        styles: { fontSize: 8, cellPadding: 2 },
        headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
        columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
        margin: { left: marginX, right: marginX },
      });
      cursorY = (doc.lastAutoTable?.finalY || cursorY) + 7;
    }

    if (orders.length) {
      if (cursorY > doc.internal.pageSize.getHeight() - 35) {
        doc.addPage();
        cursorY = 16;
      }
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(15, 23, 42);
      doc.text(`Detalle de pedidos (${orders.length})`, marginX, cursorY);
      cursorY += 3;
      doc.autoTable({
        startY: cursorY,
        theme: 'striped',
        head: [['Pedido', 'Fecha', 'Sucursal', 'Plataforma', 'Productos', 'Cobro plat.', 'Total']],
        body: orders.map((o) => [
          `#${o.id}`,
          o.createdAt,
          o.branchName,
          `${o.providerLabel}${o.mixed ? ' (Mixto)' : ''}`,
          o.itemsSummary || '—',
          fmtMoney(o.platformAmount),
          fmtMoney(o.orderTotal),
        ]),
        styles: { fontSize: 7.5, cellPadding: 1.8, overflow: 'linebreak' },
        headStyles: { fillColor: [51, 65, 85], textColor: 255, fontStyle: 'bold' },
        columnStyles: { 4: { cellWidth: 85 }, 5: { halign: 'right' }, 6: { halign: 'right' } },
        margin: { left: marginX, right: marginX, bottom: 13 },
      });
    }

    const pages = doc.internal.getNumberOfPages();
    for (let page = 1; page <= pages; page += 1) {
      doc.setPage(page);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text(`${biz} · Reporte de Plataformas`, marginX, doc.internal.pageSize.getHeight() - 6);
      doc.text(`Página ${page} de ${pages}`, pageW - marginX, doc.internal.pageSize.getHeight() - 6, { align: 'right' });
    }

    doc.save(`reporte_plataformas_${PLAT_DATA.period?.startDate || new Date().toISOString().slice(0, 10)}.pdf`);
    toast('PDF de plataformas descargado');
  }

  function exportPlatformsExcel() {
    if (!PLAT_DATA) return toast('No hay datos cargados para exportar', true);
    if (!globalThis.XLSX) return toast('No se pudo cargar la librería Excel', true);

    const wb = XLSX.utils.book_new();
    const resumenRows = (PLAT_DATA.providers || []).map((p) => ({
      Ranking: `#${p.rank}`,
      Plataforma: p.label,
      Pedidos: p.orders,
      VentaTotal: p.sales,
      TicketPromedio: p.avgTicket,
      ParticipacionPct: p.sharePercent,
    }));
    resumenRows.push({
      Ranking: 'TOTAL',
      Plataforma: 'Global Plataformas',
      Pedidos: PLAT_DATA.summary?.totalOrders || 0,
      VentaTotal: PLAT_DATA.summary?.totalSales || 0,
      TicketPromedio: PLAT_DATA.summary?.avgTicket || 0,
      ParticipacionPct: 100,
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resumenRows), 'Resumen');

    if (PLAT_DATA.branchBreakdown?.length) {
      const branchRows = PLAT_DATA.branchBreakdown.map((b) => ({
        Sucursal: b.branchName,
        UberEats: b.uber || 0,
        DidiFood: b.didi || 0,
        Rappi: b.rappi || 0,
        General: b.other || 0,
        Pedidos: b.orders || 0,
        TotalPlataformas: b.total || 0,
        ParticipacionPct: b.sharePercent || 0,
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(branchRows), 'Por sucursal');
    }

    const orderRows = (PLAT_DATA.orders || []).map((o) => ({
      Pedido: `#${o.id}`,
      Fecha: o.createdAt,
      Sucursal: o.branchName,
      Plataforma: o.providerLabel,
      PagoMixto: o.mixed ? 'Sí' : 'No',
      Productos: o.itemsSummary || '',
      CobroPlataforma: o.platformAmount,
      TotalPedido: o.orderTotal,
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(orderRows), 'Pedidos');

    XLSX.writeFile(wb, `reporte_plataformas_${PLAT_DATA.period?.startDate || new Date().toISOString().slice(0, 10)}.xlsx`);
    toast('Excel de plataformas descargado');
  }

  function bindPlatEvents() {
    if (PLAT_BOUND) return;
    PLAT_BOUND = true;

    $('#platPeriodFilter')?.querySelectorAll('[data-plat-period]').forEach((btn) => {
      btn.addEventListener('click', () => {
        PLAT_PERIOD = btn.dataset.platPeriod || 'day';
        syncPlatControls();
        if (PLAT_PERIOD !== 'custom') {
          loadPlatformsReport();
        } else {
          const today = PLAT_DATA?.period?.endDate || new Date().toISOString().slice(0, 10);
          if (!$('#platStartDate').value) $('#platStartDate').value = PLAT_START || today;
          if (!$('#platEndDate').value) $('#platEndDate').value = PLAT_END || today;
        }
      });
    });

    $('#platApplyRangeBtn')?.addEventListener('click', () => {
      const start = String($('#platStartDate')?.value || '');
      const end = String($('#platEndDate')?.value || '');
      if (!start || !end) return toast('Selecciona fecha inicial y final', true);
      if (start > end) return toast('La fecha inicial no puede ser mayor a la final', true);
      PLAT_START = start;
      PLAT_END = end;
      loadPlatformsReport();
    });

    $('#platBranchFilter')?.addEventListener('change', (e) => {
      PLAT_BRANCH = e.target.value || 'all';
      loadPlatformsReport();
    });

    $('#platProviderFilter')?.addEventListener('change', (e) => {
      PLAT_PROVIDER = e.target.value || 'all';
      loadPlatformsReport();
    });

    $('#platOrdersToggle')?.addEventListener('click', () => {
      PLAT_ORDERS_OPEN = !PLAT_ORDERS_OPEN;
      renderPlatOrders();
    });
    $('#platOrdersDay')?.addEventListener('change', (e) => {
      PLAT_ORDERS_DAY = e.target.value || 'all';
      loadPlatOrdersView();
    });
    $('#platOrdersBranch')?.addEventListener('change', (e) => {
      PLAT_ORDERS_BRANCH = e.target.value || 'all';
      loadPlatOrdersView();
    });

    $('#platRefreshBtn')?.addEventListener('click', loadPlatformsReport);
    $('#platPdfBtn')?.addEventListener('click', exportPlatformsPdf);
    $('#platExcelBtn')?.addEventListener('click', exportPlatformsExcel);
  }

  async function loadPlatformsReport() {
    bindPlatEvents();
    syncPlatControls();
    const params = new URLSearchParams();
    params.set('period', PLAT_PERIOD);
    if (PLAT_PERIOD === 'custom' && PLAT_START && PLAT_END) {
      params.set('startDate', PLAT_START);
      params.set('endDate', PLAT_END);
    }
    params.set('branch', PLAT_BRANCH);
    params.set('provider', PLAT_PROVIDER);

    try {
      PLAT_DATA = await api(`/api/sales/platforms?${params.toString()}`);
      // Un reporte nuevo cambia los días y sucursales disponibles: el detalle vuelve a "todos".
      PLAT_ORDERS_DAY = 'all';
      PLAT_ORDERS_BRANCH = 'all';
      PLAT_ORDERS_VIEW = null;
      PLAT_ORDERS_SEQ += 1;
      populatePlatBranches();
      renderPlatScope();
      renderPlatKpis();
      renderPlatCharts();
      renderPlatBranches();
      renderPlatOrders();
    } catch (err) {
      toast(err.message || 'Error al cargar reporte de plataformas', true);
    }
  }

  // Al entrar al módulo el detalle siempre arranca cerrado; los filtros de arriba lo recargan sin cerrarlo.
  window.loadPlatformsReport = () => {
    PLAT_ORDERS_OPEN = false;
    return loadPlatformsReport();
  };
})();
