/* ===== Canales de venta: local · domicilio · plataformas ===== */
(() => {
  const STATE = {
    data: null, period: '30d', start: '', end: '', branch: 'all', compare: true,
    dailyMode: 'amount', branchMode: 'amount', seq: 0, bound: false,
    charts: { donut: null, daily: null, branch: null },
  };

  const PERIOD_LABEL = { today: 'Hoy', yesterday: 'Ayer', '7d': 'Últimos 7 días', '30d': 'Últimos 30 días', month: 'Este mes', custom: 'Rango' };
  const CHANNEL_ICON = { local: 'ph-storefront', delivery: 'ph-motorcycle', platform: 'ph-device-mobile' };
  const TONE_ICON = { good: 'ph-trend-up', bad: 'ph-trend-down', warn: 'ph-warning', info: 'ph-info' };
  const KEYS = ['local', 'delivery', 'platform'];
  const FONT = { family: 'Plus Jakarta Sans', size: 11, weight: 600 };

  const el = (id) => document.getElementById(id);
  const todayIso = () => (typeof businessIsoDate === 'function' ? businessIsoDate() : new Date().toISOString().slice(0, 10));
  const longDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso || '');
  const shortDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : iso || '');
  const weekday = (iso) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '';
    return new Date(`${iso}T12:00:00`).toLocaleDateString('es-MX', { weekday: 'short' }).replace('.', '');
  };
  const fmtInt = (value) => Number(value || 0).toLocaleString('es-MX', { maximumFractionDigits: 0 });
  const fmtPct = (value) => `${Number(value || 0).toLocaleString('es-MX', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const plural = (n, one, many) => (Number(n) === 1 ? one : many);
  const fmtAxis = (value) => (typeof formatCurrencyValue === 'function'
    ? formatCurrencyValue(value, undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })
    : fmtMoney(value));
  const compactMoney = (value) => {
    const n = Number(value || 0);
    if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k`;
    return String(Math.round(n));
  };
  const channelOf = (d, key) => d.channels.find((channel) => channel.key === key);
  const rangeText = (range) => {
    if (!range) return '';
    return range.start === range.end ? longDate(range.start) : `${longDate(range.start)} al ${longDate(range.end)}`;
  };

  // El texto del servidor trae los montos como {money:123.4}: se pintan con la moneda del negocio.
  function richText(text) {
    return esc(text).replace(/\{money:(-?\d+(?:\.\d+)?)\}/g, (_, amount) => `<strong>${esc(fmtMoney(Number(amount)))}</strong>`);
  }

  // ───────────────────────── Carga ─────────────────────────

  function queryString() {
    const params = new URLSearchParams({ period: STATE.period, branch: STATE.branch, compare: STATE.compare ? '1' : '0' });
    if (STATE.period === 'custom') { params.set('start', STATE.start); params.set('end', STATE.end); }
    return params.toString();
  }

  async function load() {
    const seq = ++STATE.seq;
    bind();
    syncControls();
    el('cvContent')?.classList.add('cv-loading');
    try {
      const data = await api(`/api/channel-mix?${queryString()}`);
      if (seq !== STATE.seq) return;
      STATE.data = data;
      if (STATE.period === 'custom' && data.range) { STATE.start = data.range.start; STATE.end = data.range.end; }
      render();
    } catch (error) {
      if (seq !== STATE.seq) return;
      toast(error.message || 'No se pudieron cargar los canales de venta', true);
    } finally {
      if (seq === STATE.seq) el('cvContent')?.classList.remove('cv-loading');
    }
  }

  function syncControls() {
    document.querySelectorAll('#cvPeriodFilter [data-cv-period]').forEach((btn) => btn.classList.toggle('on', btn.dataset.cvPeriod === STATE.period));
    document.querySelectorAll('#cvDailyMode [data-cv-daily]').forEach((btn) => btn.classList.toggle('on', btn.dataset.cvDaily === STATE.dailyMode));
    document.querySelectorAll('#cvBranchMode [data-cv-branch-mode]').forEach((btn) => btn.classList.toggle('on', btn.dataset.cvBranchMode === STATE.branchMode));
    const custom = el('cvCustomDates');
    if (custom) custom.hidden = STATE.period !== 'custom';
    if (el('cvCompareToggle')) el('cvCompareToggle').checked = STATE.compare;
    if (STATE.period === 'custom') {
      if (el('cvStartDate') && !el('cvStartDate').value) el('cvStartDate').value = STATE.start || todayIso();
      if (el('cvEndDate') && !el('cvEndDate').value) el('cvEndDate').value = STATE.end || todayIso();
    }
  }

  function syncBranchFilter() {
    const select = el('cvBranchFilter');
    const list = STATE.data?.branchList;
    if (!select || !Array.isArray(list)) return;
    select.innerHTML = '<option value="all">Todas las sucursales (General)</option>'
      + list.map((b) => `<option value="${b.id}">${esc(b.name)}${b.active ? '' : ' · Inactiva'}</option>`).join('')
      + '<option value="general">Sin sucursal asignada</option>';
    select.value = STATE.branch;
    if (select.value !== STATE.branch) { STATE.branch = 'all'; select.value = 'all'; }
  }

  // ───────────────────────── Render ─────────────────────────

  function destroyCharts() {
    for (const key of Object.keys(STATE.charts)) {
      if (STATE.charts[key]) { STATE.charts[key].destroy(); STATE.charts[key] = null; }
    }
  }

  function render() {
    const d = STATE.data;
    if (!d) return;
    syncBranchFilter();
    renderScope(d);
    const empty = !d.hasData;
    el('cvEmpty').hidden = !empty;
    el('cvContent').hidden = empty;
    if (el('cvExcelBtn')) el('cvExcelBtn').disabled = empty;
    if (el('cvPrintBtn')) el('cvPrintBtn').disabled = empty;
    if (empty) {
      destroyCharts();
      el('cvEmptyText').innerHTML = `No hay ventas cobradas en <b>${esc(d.scope?.branchName || 'esta selección')}</b> para <b>${esc(rangeText(d.range))}</b>.`;
      return;
    }
    renderKpis(d);
    renderDonut(d);
    renderDaily(d);
    renderBranches(d);
    renderDetail(d);
    renderPay(d);
    renderInsights(d);
  }

  function renderScope(d) {
    const chip = el('cvScopeChip');
    if (chip) {
      const cmp = d.compare ? ` · Comparado con ${shortDate(d.compare.start)}${d.compare.start === d.compare.end ? '' : ` – ${shortDate(d.compare.end)}`}` : '';
      chip.innerHTML = `<i class="ph-bold ph-storefront"></i> ${esc(d.scope?.branchName || '')} · ${esc(PERIOD_LABEL[d.range.key] || '')} (${esc(rangeText(d.range))})${esc(cmp)}`;
    }
    const legend = el('cvLegend');
    if (legend) {
      legend.innerHTML = d.channels
        .map((channel) => `<span title="${esc(channel.description)}"><i class="cv-dot ${channel.key}"></i> ${esc(channel.label)}</span>`)
        .join('');
    }
  }

  function deltaChip(pct, previousSales, currentSales, suffix) {
    if (pct === null || pct === undefined) {
      return Number(previousSales) === 0 && Number(currentSales) > 0
        ? '<span class="cv-delta new"><i class="ph-bold ph-sparkle"></i> Sin ventas en el periodo anterior</span>'
        : '';
    }
    if (Math.abs(pct) < 0.05) return `<span class="cv-delta flat"><i class="ph-bold ph-equals"></i> Igual ${esc(suffix)}</span>`;
    const up = pct > 0;
    return `<span class="cv-delta ${up ? 'up' : 'down'}"><i class="ph-bold ph-arrow-${up ? 'up' : 'down'}-right"></i> ${fmtPct(Math.abs(pct))} ${esc(suffix)}</span>`;
  }

  function renderKpis(d) {
    const t = d.total;
    const cmp = Boolean(d.compare);
    const leader = [...d.channels].sort((a, b) => b.sales - a.sales)[0];
    const total = `
      <div class="card cv-kpi total">
        <div class="cv-kpi-head"><div class="cv-kpi-ic"><i class="ph-bold ph-currency-dollar"></i></div><small>Ventas totales</small></div>
        <strong>${esc(fmtMoney(t.sales))}</strong>
        <span class="sub"><b>${fmtInt(t.tickets)}</b> ${plural(t.tickets, 'ticket', 'tickets')} · ticket prom. <b>${esc(fmtMoney(t.avgTicket))}</b></span>
        <span class="sub">Utilidad bruta <b>${esc(fmtMoney(t.grossProfit))}</b> · margen <b>${fmtPct(t.margin)}</b></span>
        <span class="sub">Canal líder: <b>${esc(leader.label)}</b> con ${fmtPct(leader.share)} de la venta</span>
        ${cmp ? deltaChip(t.delta?.sales, t.previous?.sales, t.sales, 'vs anterior') : ''}
      </div>`;
    const cards = d.channels.map((channel) => `
      <div class="card cv-kpi ${channel.key}" title="${esc(channel.description)}">
        <div class="cv-kpi-head"><div class="cv-kpi-ic"><i class="ph-bold ${CHANNEL_ICON[channel.key]}"></i></div><small>${esc(channel.label)}</small></div>
        <strong>${esc(fmtMoney(channel.sales))}</strong>
        <div class="cv-share"><b>${fmtPct(channel.share)}</b><span>de las ventas</span></div>
        <div class="cv-bar"><i style="width:${Math.min(100, Math.max(channel.sales > 0 ? 1.5 : 0, channel.share))}%"></i></div>
        <span class="sub"><b>${fmtInt(channel.tickets)}</b> ${plural(channel.tickets, 'ticket', 'tickets')} (${fmtPct(channel.ticketShare)}) · ticket prom. <b>${esc(fmtMoney(channel.avgTicket))}</b></span>
        <span class="sub">Margen bruto <b>${channel.sales > 0 ? fmtPct(channel.margin) : '—'}</b></span>
        ${cmp ? deltaChip(channel.delta?.sales, channel.previous?.sales, channel.sales, 'vs anterior') : ''}
        ${cmp && channel.delta && Math.abs(channel.delta.sharePoints) >= 0.1 ? `<span class="sub">Participación ${channel.delta.sharePoints > 0 ? '+' : ''}${channel.delta.sharePoints.toLocaleString('es-MX', { maximumFractionDigits: 1 })} pts</span>` : ''}
      </div>`).join('');
    el('cvKpis').innerHTML = total + cards;
  }

  // ───────────────────────── Gráficas ─────────────────────────

  const tooltipBase = {
    backgroundColor: '#0f172a', titleColor: '#f8fafc', bodyColor: '#e2e8f0', footerColor: '#f8fafc', padding: 11, cornerRadius: 10,
  };

  function renderDonut(d) {
    const canvas = el('cvDonut');
    if (canvas && typeof Chart !== 'undefined') {
      if (STATE.charts.donut) STATE.charts.donut.destroy();
      const centerText = {
        id: 'cvCenter',
        afterDraw(chart) {
          const { ctx, chartArea } = chart;
          if (!chartArea) return;
          const x = (chartArea.left + chartArea.right) / 2;
          const y = (chartArea.top + chartArea.bottom) / 2;
          ctx.save();
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#64748b';
          ctx.font = '700 11px "Plus Jakarta Sans", sans-serif';
          ctx.fillText('VENTAS', x, y - 15);
          ctx.fillStyle = '#0f172a';
          ctx.font = '900 20px "Plus Jakarta Sans", sans-serif';
          ctx.fillText(fmtMoney(d.total.sales), x, y + 4);
          ctx.fillStyle = '#64748b';
          ctx.font = '600 11px "Plus Jakarta Sans", sans-serif';
          ctx.fillText(`${fmtInt(d.total.tickets)} ${plural(d.total.tickets, 'ticket', 'tickets')}`, x, y + 24);
          ctx.restore();
        },
      };
      STATE.charts.donut = new Chart(canvas.getContext('2d'), {
        type: 'doughnut',
        data: {
          labels: d.channels.map((channel) => channel.label),
          datasets: [{
            data: d.channels.map((channel) => channel.sales),
            backgroundColor: d.channels.map((channel) => channel.color),
            borderColor: '#fff', borderWidth: 3, hoverOffset: 6,
          }],
        },
        options: {
          responsive: true, maintainAspectRatio: false, cutout: '70%',
          plugins: {
            legend: { display: false },
            tooltip: {
              ...tooltipBase, displayColors: true,
              callbacks: {
                label(item) {
                  const channel = d.channels[item.dataIndex];
                  return [` ${channel.label}: ${fmtMoney(channel.sales)} (${fmtPct(channel.share)})`, ` ${fmtInt(channel.tickets)} ${plural(channel.tickets, 'ticket', 'tickets')} · ticket prom. ${fmtMoney(channel.avgTicket)}`];
                },
              },
            },
          },
        },
        plugins: [centerText],
      });
    }
    el('cvMixList').innerHTML = d.channels.map((channel) => `
      <div class="cv-mix-row" title="${esc(channel.description)}">
        <i class="sw" style="background:${esc(channel.color)}"></i>
        <b>${esc(channel.label)}</b>
        <span class="amt">${esc(fmtMoney(channel.sales))}</span>
        <span class="pc">${fmtPct(channel.share)}</span>
      </div>`).join('');
  }

  function renderDaily(d) {
    const canvas = el('cvDaily');
    if (!canvas || typeof Chart === 'undefined') return;
    if (STATE.charts.daily) STATE.charts.daily.destroy();
    const percent = STATE.dailyMode === 'percent';
    const days = d.daily.days;
    const dayTotals = days.map((_, i) => KEYS.reduce((sum, key) => sum + (d.daily.sales[key][i] || 0), 0));
    const values = (key) => d.daily.sales[key].map((value, i) => (percent ? (dayTotals[i] > 0 ? (value / dayTotals[i]) * 100 : 0) : value));

    el('cvDailySub').textContent = percent
      ? 'Cómo se reparte la venta de cada día entre los tres canales (100% = ventas del día)'
      : (days.length === 1 ? `Ventas del ${longDate(days[0])} por canal` : 'Ventas diarias apiladas por canal');

    STATE.charts.daily = new Chart(canvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels: days.map((day) => (days.length <= 14 ? `${weekday(day)} ${shortDate(day)}` : shortDate(day))),
        datasets: d.channels.map((channel) => ({
          label: channel.label, data: values(channel.key), backgroundColor: channel.color, borderRadius: 3, maxBarThickness: 64, stack: 'ventas',
        })),
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: true, position: 'bottom', labels: { usePointStyle: true, pointStyle: 'rectRounded', boxWidth: 10, color: '#475569', font: { ...FONT, weight: 700 } } },
          tooltip: {
            ...tooltipBase,
            callbacks: {
              title: (items) => (items[0] ? `${weekday(days[items[0].dataIndex])} ${longDate(days[items[0].dataIndex])}` : ''),
              label(item) {
                const i = item.dataIndex;
                const key = KEYS[item.datasetIndex];
                const amount = d.daily.sales[key][i] || 0;
                const share = dayTotals[i] > 0 ? (amount / dayTotals[i]) * 100 : 0;
                const tickets = d.daily.tickets[key][i] || 0;
                return ` ${item.dataset.label}: ${fmtMoney(amount)} · ${fmtPct(share)} · ${fmtInt(tickets)} ${plural(tickets, 'ticket', 'tickets')}`;
              },
              footer: (items) => (items[0] ? `Total del día: ${fmtMoney(dayTotals[items[0].dataIndex])}` : ''),
            },
          },
        },
        scales: {
          x: { stacked: true, border: { display: false }, grid: { display: false }, ticks: { color: '#64748b', font: FONT, maxRotation: 0, autoSkip: true, maxTicksLimit: 16 } },
          y: {
            stacked: true, beginAtZero: true, border: { display: false }, grid: { color: '#edf2f7', drawTicks: false },
            ...(percent ? { max: 100 } : {}),
            ticks: { padding: 8, maxTicksLimit: 6, color: '#64748b', font: FONT, callback: (v) => (percent ? `${v}%` : fmtAxis(v)) },
          },
        },
      },
    });
  }

  function dominantChip(row) {
    if (!row.dominant || row.sales <= 0) return '<span class="cv-muted">—</span>';
    const label = d_label(row.dominant);
    if (row.balanced) return `<span class="cv-chip balanced" title="Ningún canal llega al 50% de la venta"><i class="ph-bold ph-equals"></i> Equilibrada</span>`;
    return `<span class="cv-chip ${row.dominant}"><i class="ph-bold ${CHANNEL_ICON[row.dominant]}"></i> ${esc(label)} ${fmtPct(row.dominantShare)}</span>`;
  }

  function d_label(key) {
    return STATE.data?.channels.find((channel) => channel.key === key)?.label || key;
  }

  function renderBranches(d) {
    const card = el('cvBranchCard');
    const rows = d.branches || [];
    const show = rows.length >= 2;
    card.hidden = !show;
    if (!show) {
      if (STATE.charts.branch) { STATE.charts.branch.destroy(); STATE.charts.branch = null; }
      return;
    }

    const wrap = el('cvBranchChartWrap');
    wrap.style.height = `${Math.max(190, rows.length * 46 + 78)}px`;
    const canvas = el('cvBranchChart');
    if (canvas && typeof Chart !== 'undefined') {
      if (STATE.charts.branch) STATE.charts.branch.destroy();
      const percent = STATE.branchMode === 'percent';
      STATE.charts.branch = new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: {
          labels: rows.map((row) => row.name),
          datasets: d.channels.map((channel) => ({
            label: channel.label,
            data: rows.map((row) => (percent ? row.mix[channel.key].share : row.mix[channel.key].sales)),
            backgroundColor: channel.color, borderRadius: 3, maxBarThickness: 34, stack: 'sucursal',
          })),
        },
        options: {
          indexAxis: 'y', responsive: true, maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { display: true, position: 'bottom', labels: { usePointStyle: true, pointStyle: 'rectRounded', boxWidth: 10, color: '#475569', font: { ...FONT, weight: 700 } } },
            tooltip: {
              ...tooltipBase,
              callbacks: {
                label(item) {
                  const row = rows[item.dataIndex];
                  const mix = row.mix[KEYS[item.datasetIndex]];
                  return ` ${item.dataset.label}: ${fmtMoney(mix.sales)} · ${fmtPct(mix.share)} de la sucursal · ${fmtInt(mix.tickets)} ${plural(mix.tickets, 'ticket', 'tickets')}`;
                },
                footer: (items) => (items[0] ? `Total de la sucursal: ${fmtMoney(rows[items[0].dataIndex].sales)}` : ''),
              },
            },
          },
          scales: {
            x: {
              stacked: true, beginAtZero: true, border: { display: false }, grid: { color: '#edf2f7', drawTicks: false },
              ...(percent ? { max: 100 } : {}),
              ticks: {
                padding: 6, maxTicksLimit: 6, maxRotation: 0, color: '#64748b', font: FONT,
                callback: (v) => (percent ? `${v}%` : (window.innerWidth < 640 ? `$${compactMoney(v)}` : fmtAxis(v))),
              },
            },
            y: { stacked: true, border: { display: false }, grid: { display: false }, ticks: { color: '#334155', font: { ...FONT, weight: 700 } } },
          },
        },
      });
    }

    el('cvBranchBody').innerHTML = rows.map((row) => {
      const cell = (key) => `<td class="num">${row.mix[key].sales > 0 ? esc(fmtMoney(row.mix[key].sales)) : '<span class="cv-muted">—</span>'}<small>${row.mix[key].sales > 0 ? fmtPct(row.mix[key].share) : ''}</small></td>`;
      return `<tr>
        <td><b>${esc(row.name)}</b></td>
        <td class="num"><b>${esc(fmtMoney(row.sales))}</b><small>${fmtInt(row.tickets)} ${plural(row.tickets, 'ticket', 'tickets')}</small></td>
        ${cell('local')}${cell('delivery')}${cell('platform')}
        <td><div class="cv-stack" aria-hidden="true">${KEYS.map((key) => `<i class="${key}" style="width:${row.mix[key].share}%"></i>`).join('')}</div></td>
        <td>${dominantChip(row)}</td>
        <td class="num">${esc(fmtMoney(row.avgTicket))}</td>
        <td class="num">${row.sales > 0 ? fmtPct(row.margin) : '—'}</td>
      </tr>`;
    }).join('');

    const t = d.total;
    const tfootCell = (key) => {
      const channel = channelOf(d, key);
      return `<td class="num">${esc(fmtMoney(channel.sales))}<small>${fmtPct(channel.share)}</small></td>`;
    };
    el('cvBranchFoot').innerHTML = `<tr>
      <td>Total</td>
      <td class="num">${esc(fmtMoney(t.sales))}<small>${fmtInt(t.tickets)} ${plural(t.tickets, 'ticket', 'tickets')}</small></td>
      ${tfootCell('local')}${tfootCell('delivery')}${tfootCell('platform')}
      <td></td><td></td>
      <td class="num">${esc(fmtMoney(t.avgTicket))}</td>
      <td class="num">${fmtPct(t.margin)}</td>
    </tr>`;
  }

  // ───────────────────────── Estado de resultados ─────────────────────────

  function variationCell(delta, previousSales, sales) {
    if (delta === null || delta === undefined) {
      return Number(previousSales) === 0 && Number(sales) > 0 ? '<span class="cv-muted">Nuevo</span>' : '<span class="cv-muted">—</span>';
    }
    const cls = delta > 0 ? 'cv-pos' : delta < 0 ? 'cv-neg' : 'cv-muted';
    return `<span class="${cls}">${delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : ''}${fmtPct(delta)}</span>`;
  }

  function renderDetail(d) {
    const cmp = Boolean(d.compare);
    document.querySelectorAll('#view-canales-venta .cv-prev-col').forEach((node) => { node.style.display = cmp ? '' : 'none'; });
    const prevCells = (item) => (cmp
      ? `<td class="num">${esc(fmtMoney(item.previous?.sales || 0))}</td><td class="num">${variationCell(item.delta?.sales, item.previous?.sales, item.sales)}</td>`
      : '');
    el('cvDetailBody').innerHTML = d.channels.map((channel) => `<tr>
      <td><span class="cv-name"><i class="sw" style="background:${esc(channel.color)}"></i>${esc(channel.label)}</span></td>
      <td class="num">${fmtInt(channel.tickets)}</td>
      <td class="num"><b>${esc(fmtMoney(channel.sales))}</b></td>
      <td class="num">${fmtPct(channel.share)}</td>
      <td class="num">${esc(fmtMoney(channel.avgTicket))}</td>
      <td class="num">${esc(fmtMoney(channel.cogs))}</td>
      <td class="num">${esc(fmtMoney(channel.grossProfit))}</td>
      <td class="num">${channel.sales > 0 ? fmtPct(channel.margin) : '—'}</td>
      ${prevCells(channel)}
    </tr>`).join('');
    const t = d.total;
    el('cvDetailFoot').innerHTML = `<tr>
      <td>Total</td>
      <td class="num">${fmtInt(t.tickets)}</td>
      <td class="num">${esc(fmtMoney(t.sales))}</td>
      <td class="num">${t.sales > 0 ? '100.0%' : '—'}</td>
      <td class="num">${esc(fmtMoney(t.avgTicket))}</td>
      <td class="num">${esc(fmtMoney(t.cogs))}</td>
      <td class="num">${esc(fmtMoney(t.grossProfit))}</td>
      <td class="num">${fmtPct(t.margin)}</td>
      ${prevCells(t)}
    </tr>`;

    const r = d.reconciliation;
    const recon = el('cvRecon');
    recon.classList.toggle('bad', !r.ok);
    const parts = d.channels.map((channel) => `${esc(channel.label)} <b>${esc(fmtMoney(channel.sales))}</b>`).join(' + ');
    recon.innerHTML = r.ok
      ? `<i class="ph-bold ph-seal-check"></i><div><b>Conciliado.</b> ${parts} = <b>${esc(fmtMoney(r.channelsSales))}</b>, igual a las ventas cobradas del periodo (${fmtInt(r.controlTickets)} ${plural(r.controlTickets, 'ticket', 'tickets')}). Ningún ticket se cuenta dos veces ni se queda fuera.</div>`
      : `<i class="ph-bold ph-warning-octagon"></i><div><b>No cuadra.</b> Los canales suman <b>${esc(fmtMoney(r.channelsSales))}</b> y las ventas cobradas del periodo son <b>${esc(fmtMoney(r.controlSales))}</b> (diferencia ${esc(fmtMoney(r.diff))}; ${fmtInt(r.diffTickets)} ${plural(Math.abs(r.diffTickets), 'ticket', 'tickets')}). Revisa los pedidos del periodo antes de usar estas cifras.</div>`;
  }

  // ───────────────────────── Cómo se cobra ─────────────────────────

  function payRows(items) {
    const rows = items.filter((item) => item.sales > 0);
    if (!rows.length) return '<p class="cv-pay-empty">Sin ventas en este canal.</p>';
    return rows.map((item) => `
      <div class="cv-pay-row"${item.color ? ` style="--cv-row:${esc(item.color)}"` : ''}>
        <b>${esc(item.label)}</b>
        <span class="amt">${esc(fmtMoney(item.sales))}<small>${fmtPct(item.share)}</small></span>
        <div class="cv-bar"><i style="width:${Math.min(100, Math.max(1.5, item.share))}%"></i></div>
      </div>`).join('');
  }

  function renderPay(d) {
    const local = channelOf(d, 'local');
    const delivery = channelOf(d, 'delivery');
    const platform = channelOf(d, 'platform');
    const feeShare = delivery.sales > 0 ? (delivery.deliveryFee / delivery.sales) * 100 : 0;
    const providerItems = d.providers.map((provider) => ({
      ...provider,
      label: `${provider.label}${provider.tickets ? ` · ${fmtInt(provider.tickets)} ${plural(provider.tickets, 'ticket', 'tickets')}` : ''}`,
    }));
    el('cvPay').innerHTML = `
      <div class="card local">
        <h4><i class="ph-bold ${CHANNEL_ICON.local}"></i> Local · cómo pagan</h4>
        <span class="hint">Forma de pago de la venta en sucursal (sin domicilio)</span>
        ${payRows(local.methods)}
      </div>
      <div class="card delivery">
        <h4><i class="ph-bold ${CHANNEL_ICON.delivery}"></i> Domicilio · cómo pagan</h4>
        <span class="hint">Forma de pago de los pedidos con entrega</span>
        ${payRows(delivery.methods)}
        ${delivery.sales > 0 ? `<div class="cv-pay-extra">Envío cobrado en estos pedidos: <b>${esc(fmtMoney(delivery.deliveryFee))}</b> (${fmtPct(feeShare)} de la venta a domicilio, ya incluido en las ventas).</div>` : ''}
      </div>
      <div class="card platform">
        <h4><i class="ph-bold ${CHANNEL_ICON.platform}"></i> Plataformas · cuál vende más</h4>
        <span class="hint">Reparto entre Uber Eats, Didi Food, Rappi y otras</span>
        ${platform.sales > 0 ? payRows(providerItems) : '<p class="cv-pay-empty">Sin ventas por plataforma en este periodo.</p>'}
        ${platform.sales > 0 ? `<div class="cv-pay-extra">Ticket promedio: <b>${esc(fmtMoney(platform.avgTicket))}</b>. Las comisiones que cobra cada plataforma no están descontadas.</div>` : ''}
      </div>`;
  }

  function renderInsights(d) {
    const box = el('cvInsights');
    if (!d.insights?.length) {
      box.innerHTML = '<p class="cv-note">Aún no hay suficientes ventas para sacar conclusiones.</p>';
      return;
    }
    box.innerHTML = d.insights.map((item) => `
      <div class="cv-insight ${esc(item.tone || 'info')}">
        <div class="cv-insight-ic"><i class="ph-bold ${esc(item.icon || TONE_ICON[item.tone] || 'ph-info')}"></i></div>
        <div><b>${esc(item.title)}</b><p>${richText(item.text)}</p></div>
      </div>`).join('');
  }

  // ───────────────────────── Excel ─────────────────────────

  function fileBase(d) {
    return `canales-de-venta_${d.range.start}_${d.range.end}`;
  }

  function exportExcel() {
    const d = STATE.data;
    if (!d?.hasData) return toast('No hay ventas para exportar', true);
    if (typeof XLSX === 'undefined') return toast('No se pudo cargar la librería de Excel', true);
    const cmp = Boolean(d.compare);
    const businessName = ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';
    const wb = XLSX.utils.book_new();

    const summary = [
      ['Canales de venta', businessName],
      ['Sucursal', d.scope?.branchName || ''],
      ['Periodo', rangeText(d.range)],
      ['Comparado con', cmp ? `${rangeText(d.compare)} (${d.compare.label})` : 'Sin comparación'],
      [],
      ['Canal', 'Tickets', 'Ventas', '% de ventas', 'Ticket promedio', 'Costo de ventas', 'Utilidad bruta', 'Margen %', ...(cmp ? ['Ventas periodo anterior', 'Variación %'] : [])],
      ...d.channels.map((c) => [c.label, c.tickets, c.sales, c.share, c.avgTicket, c.cogs, c.grossProfit, c.margin, ...(cmp ? [c.previous?.sales ?? 0, c.delta?.sales ?? ''] : [])]),
      ['Total', d.total.tickets, d.total.sales, d.total.sales > 0 ? 100 : 0, d.total.avgTicket, d.total.cogs, d.total.grossProfit, d.total.margin, ...(cmp ? [d.total.previous?.sales ?? 0, d.total.delta?.sales ?? ''] : [])],
      [],
      ['Conciliación', ''],
      ['Suma de canales', d.reconciliation.channelsSales],
      ['Ventas cobradas del periodo', d.reconciliation.controlSales],
      ['Diferencia', d.reconciliation.diff],
      ['Estado', d.reconciliation.ok ? 'Conciliado' : 'No cuadra'],
      [],
      ['Nota', rw('Margen = ventas menos costo de ventas con receta vigente. No incluye comisiones de plataforma ni gastos de reparto.')],
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summary), 'Resumen');

    if (d.branches.length) {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(d.branches.map((row) => ({
        Sucursal: row.name,
        'Ventas totales': row.sales,
        Tickets: row.tickets,
        'Local $': row.mix.local.sales, 'Local %': row.mix.local.share,
        'Domicilio $': row.mix.delivery.sales, 'Domicilio %': row.mix.delivery.share,
        'Plataformas $': row.mix.platform.sales, 'Plataformas %': row.mix.platform.share,
        'Canal fuerte': row.balanced ? 'Equilibrada' : d_label(row.dominant),
        'Ticket promedio': row.avgTicket,
        'Utilidad bruta': row.grossProfit,
        'Margen %': row.margin,
      }))), 'Por sucursal');
    }

    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(d.daily.days.map((day, i) => {
      const local = d.daily.sales.local[i];
      const delivery = d.daily.sales.delivery[i];
      const platform = d.daily.sales.platform[i];
      return {
        Fecha: day,
        'Local $': local, 'Domicilio $': delivery, 'Plataformas $': platform,
        'Total $': Math.round((local + delivery + platform) * 100) / 100,
        'Tickets local': d.daily.tickets.local[i], 'Tickets domicilio': d.daily.tickets.delivery[i], 'Tickets plataformas': d.daily.tickets.platform[i],
      };
    })), 'Por día');

    const payRowsXlsx = [];
    for (const channel of d.channels) {
      if (channel.key === 'platform') {
        for (const provider of d.providers) payRowsXlsx.push({ Canal: channel.label, Concepto: provider.label, Tickets: provider.tickets, Ventas: provider.sales, '% del canal': provider.share });
      } else {
        for (const method of channel.methods) payRowsXlsx.push({ Canal: channel.label, Concepto: method.label, Tickets: '', Ventas: method.sales, '% del canal': method.share });
        if (channel.key === 'delivery') payRowsXlsx.push({ Canal: channel.label, Concepto: 'Envío cobrado (incluido en ventas)', Tickets: '', Ventas: channel.deliveryFee, '% del canal': channel.sales > 0 ? Math.round((channel.deliveryFee / channel.sales) * 1000) / 10 : 0 });
      }
    }
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(payRowsXlsx), 'Forma de cobro');
    XLSX.writeFile(wb, `${fileBase(d)}.xlsx`);
  }

  // ───────────────────────── Impresión ─────────────────────────

  function chartImage(chart) {
    try { return chart ? chart.toBase64Image('image/png', 1) : ''; } catch { return ''; }
  }

  function printReport() {
    const d = STATE.data;
    if (!d?.hasData) return toast('No hay ventas para imprimir', true);
    const cmp = Boolean(d.compare);
    const businessName = ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';
    const donut = chartImage(STATE.charts.donut);
    const daily = chartImage(STATE.charts.daily);
    const branchImg = d.branches.length >= 2 ? chartImage(STATE.charts.branch) : '';
    const money = (value) => esc(fmtMoney(value));
    const w = window.open('', '_blank', 'width=1000,height=760');
    if (!w) return toast('Permite ventanas emergentes para imprimir el reporte', true);
    const r = d.reconciliation;
    w.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8" /><title>Canales de venta · ${esc(businessName)}</title>
      <style>
        body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;margin:24px;font-size:12px}
        h1{margin:0;font-size:20px} h2{margin:4px 0 8px;font-size:14px;color:#1d4ed8} h3{margin:18px 0 8px;font-size:13px}
        .meta{color:#475569;margin-bottom:14px;font-size:11.5px}
        .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:16px}
        .kpi{border:1px solid #cbd5e1;border-radius:10px;padding:10px 12px;background:#f8fafc;border-top:4px solid var(--c,#0f172a)}
        .kpi small{display:block;color:#64748b;font-size:10.5px;font-weight:700;text-transform:uppercase}
        .kpi b{font-size:16px;display:block;margin:2px 0} .kpi span{color:#475569;font-size:11px}
        table{width:100%;border-collapse:collapse;margin-bottom:14px}
        th,td{border-bottom:1px solid #e2e8f0;padding:6px 8px;text-align:left}
        th{background:#f1f5f9;font-size:10.5px;text-transform:uppercase;letter-spacing:.3px}
        .num{text-align:right}
        tfoot td{background:#eff6ff;font-weight:800;border-top:2px solid #1d4ed8}
        .charts{display:grid;grid-template-columns:1fr 2fr;gap:14px;align-items:center;margin-bottom:10px}
        .charts img,.wide img{max-width:100%}
        .recon{border:1px solid ${r.ok ? '#bbf7d0' : '#fecaca'};background:${r.ok ? '#f0fdf4' : '#fef2f2'};border-radius:10px;padding:9px 12px;margin:6px 0 14px}
        .note{color:#64748b;font-size:10.5px;margin-top:10px}
        @media print { body{margin:10mm} }
      </style></head><body>
      <h1>${esc(businessName)}</h1>
      <h2>Reporte de Canales de venta</h2>
      <div class="meta"><b>Sucursal:</b> ${esc(d.scope?.branchName || '')} &nbsp;·&nbsp; <b>Periodo:</b> ${esc(rangeText(d.range))}${cmp ? ` &nbsp;·&nbsp; <b>Comparado con:</b> ${esc(rangeText(d.compare))}` : ''} &nbsp;·&nbsp; <b>Generado:</b> ${esc(typeof fmtBusinessDateTime === 'function' ? fmtBusinessDateTime() : new Date().toLocaleString('es-MX'))}</div>
      <div class="kpis">
        <div class="kpi"><small>Ventas totales</small><b>${money(d.total.sales)}</b><span>${fmtInt(d.total.tickets)} tickets · prom. ${money(d.total.avgTicket)}</span></div>
        ${d.channels.map((c) => `<div class="kpi" style="--c:${esc(c.color)}"><small>${esc(c.label)}</small><b>${money(c.sales)} · ${fmtPct(c.share)}</b><span>${fmtInt(c.tickets)} tickets · prom. ${money(c.avgTicket)}</span></div>`).join('')}
      </div>
      <div class="charts">${donut ? `<img src="${donut}" alt="Mezcla de ventas" />` : '<span></span>'}${daily ? `<img src="${daily}" alt="Ventas por día" />` : ''}</div>
      <h3>Estado de resultados por canal</h3>
      <table>
        <thead><tr><th>Canal</th><th class="num">Tickets</th><th class="num">Ventas</th><th class="num">% ventas</th><th class="num">Ticket prom.</th><th class="num">Costo de ventas</th><th class="num">Utilidad bruta</th><th class="num">Margen</th>${cmp ? '<th class="num">Periodo anterior</th><th class="num">Variación</th>' : ''}</tr></thead>
        <tbody>${d.channels.map((c) => `<tr><td><b>${esc(c.label)}</b></td><td class="num">${fmtInt(c.tickets)}</td><td class="num">${money(c.sales)}</td><td class="num">${fmtPct(c.share)}</td><td class="num">${money(c.avgTicket)}</td><td class="num">${money(c.cogs)}</td><td class="num">${money(c.grossProfit)}</td><td class="num">${c.sales > 0 ? fmtPct(c.margin) : '—'}</td>${cmp ? `<td class="num">${money(c.previous?.sales || 0)}</td><td class="num">${c.delta?.sales === null || c.delta?.sales === undefined ? '—' : `${c.delta.sales > 0 ? '+' : ''}${fmtPct(c.delta.sales)}`}</td>` : ''}</tr>`).join('')}</tbody>
        <tfoot><tr><td>Total</td><td class="num">${fmtInt(d.total.tickets)}</td><td class="num">${money(d.total.sales)}</td><td class="num">100.0%</td><td class="num">${money(d.total.avgTicket)}</td><td class="num">${money(d.total.cogs)}</td><td class="num">${money(d.total.grossProfit)}</td><td class="num">${fmtPct(d.total.margin)}</td>${cmp ? `<td class="num">${money(d.total.previous?.sales || 0)}</td><td class="num">${d.total.delta?.sales === null || d.total.delta?.sales === undefined ? '—' : `${d.total.delta.sales > 0 ? '+' : ''}${fmtPct(d.total.delta.sales)}`}</td>` : ''}</tr></tfoot>
      </table>
      <div class="recon"><b>${r.ok ? 'Conciliado' : 'No cuadra'}:</b> suma de canales ${money(r.channelsSales)} · ventas cobradas del periodo ${money(r.controlSales)} · diferencia ${money(r.diff)}.</div>
      ${d.branches.length >= 2 ? `<h3>Por sucursal</h3>
      ${branchImg ? `<div class="wide"><img src="${branchImg}" alt="Ventas por sucursal" /></div>` : ''}
      <table>
        <thead><tr><th>Sucursal</th><th class="num">Ventas</th><th class="num">Local</th><th class="num">Domicilio</th><th class="num">Plataformas</th><th>Canal fuerte</th><th class="num">Ticket prom.</th><th class="num">Margen</th></tr></thead>
        <tbody>${d.branches.map((row) => `<tr><td><b>${esc(row.name)}</b></td><td class="num">${money(row.sales)}</td>${KEYS.map((key) => `<td class="num">${money(row.mix[key].sales)} (${fmtPct(row.mix[key].share)})</td>`).join('')}<td>${row.balanced ? 'Equilibrada' : esc(d_label(row.dominant))}</td><td class="num">${money(row.avgTicket)}</td><td class="num">${fmtPct(row.margin)}</td></tr>`).join('')}</tbody>
      </table>` : ''}
      <div class="note">Cada ticket cuenta en un solo canal: Plataformas (pago por plataforma), Domicilio (pedido con entrega) o Local (el resto). Ventas cobradas y sin cancelar, por fecha de cobro. ${rw('El margen es ventas menos costo de ventas con receta vigente; no descuenta comisiones de plataforma ni gastos de reparto.')}</div>
      <script>window.onload=()=>setTimeout(()=>window.print(),250)<\/script>
      </body></html>`);
    w.document.close();
  }

  // ───────────────────────── Eventos ─────────────────────────

  function bind() {
    if (STATE.bound) return;
    const root = el('view-canales-venta');
    if (!root) return;
    STATE.bound = true;

    el('cvPeriodFilter')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cv-period]');
      if (!btn) return;
      STATE.period = btn.dataset.cvPeriod;
      if (STATE.period === 'custom') {
        // Arranca con el rango que se estaba viendo; se ajusta y se pulsa "Aplicar".
        STATE.start = STATE.start || STATE.data?.range?.start || todayIso();
        STATE.end = STATE.end || STATE.data?.range?.end || todayIso();
        if (el('cvStartDate')) el('cvStartDate').value = STATE.start;
        if (el('cvEndDate')) el('cvEndDate').value = STATE.end;
      }
      load();
    });
    el('cvApplyRangeBtn')?.addEventListener('click', () => {
      const start = el('cvStartDate')?.value;
      const end = el('cvEndDate')?.value;
      if (!start || !end) return toast('Selecciona fecha inicial y final', true);
      if (start > end) return toast('La fecha inicial no puede ser mayor que la final', true);
      STATE.start = start;
      STATE.end = end;
      load();
    });
    el('cvBranchFilter')?.addEventListener('change', (event) => { STATE.branch = event.target.value || 'all'; load(); });
    el('cvCompareToggle')?.addEventListener('change', (event) => { STATE.compare = event.target.checked; load(); });
    el('cvRefreshBtn')?.addEventListener('click', () => load());
    el('cvDailyMode')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cv-daily]');
      if (!btn || btn.dataset.cvDaily === STATE.dailyMode) return;
      STATE.dailyMode = btn.dataset.cvDaily;
      syncControls();
      if (STATE.data?.hasData) renderDaily(STATE.data);
    });
    el('cvBranchMode')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cv-branch-mode]');
      if (!btn || btn.dataset.cvBranchMode === STATE.branchMode) return;
      STATE.branchMode = btn.dataset.cvBranchMode;
      syncControls();
      if (STATE.data?.hasData) renderBranches(STATE.data);
    });
    el('cvExcelBtn')?.addEventListener('click', exportExcel);
    el('cvPrintBtn')?.addEventListener('click', printReport);
  }

  window.loadChannelMix = load;
})();
