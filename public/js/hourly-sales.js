/* ===== Ventas por hora ===== */
(() => {
  const STATE = {
    data: null, period: '7d', start: '', end: '', branch: 'all', metric: 'sales', compare: true,
    seq: 0, bound: false, chart: null,
  };

  const COLORS = { green: '#16a34a', yellow: '#f59e0b', red: '#dc2626', gray: '#cbd5e1', live: '#60a5fa' };
  const TONE_ICON = { good: 'ph-trend-up', bad: 'ph-trend-down', warn: 'ph-warning', info: 'ph-info' };
  const PERIOD_LABEL = { today: 'Hoy', yesterday: 'Ayer', '7d': 'Últimos 7 días', '30d': 'Últimos 30 días', month: 'Este mes', custom: 'Rango' };

  const el = (id) => document.getElementById(id);
  const todayIso = () => (typeof businessIsoDate === 'function' ? businessIsoDate() : new Date().toISOString().slice(0, 10));
  const longDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso || '');
  const shortDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : iso || '');
  const h12 = (hour) => (hour % 12 === 0 ? 12 : hour % 12);
  const axisHour = (hour) => `${h12(hour)} ${hour % 24 < 12 ? 'a.m.' : 'p.m.'}`;
  const compactHour = (hour) => `${h12(hour)}${hour < 12 ? 'a' : 'p'}`;
  const spanOf = (hour) => `${h12(hour)}:00 ${hour < 12 ? 'a.m.' : 'p.m.'} – ${h12((hour + 1) % 24)}:00 ${(hour + 1) % 24 < 12 ? 'a.m.' : 'p.m.'}`;
  const plural = (n, one, many) => (Number(n) === 1 ? one : many);

  const isSales = () => STATE.metric === 'sales';
  const fmtVal = (value) => {
    if (isSales()) return fmtMoney(value);
    const n = Number(value || 0);
    return `${n.toLocaleString('es-MX', { maximumFractionDigits: 1 })} ${n === 1 ? 'ticket' : 'tickets'}`;
  };
  // Eje Y: sin centavos para que no se corten las etiquetas.
  const fmtAxis = (value) => (isSales() && typeof formatCurrencyValue === 'function'
    ? formatCurrencyValue(value, undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })
    : (isSales() ? fmtMoney(value) : value));
  const fmtInt = (value) => Number(value || 0).toLocaleString('es-MX', { maximumFractionDigits: 0 });
  const compactNumber = (value) => {
    const n = Number(value || 0);
    if (!isSales()) return n >= 10 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, '');
    return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k` : String(Math.round(n));
  };
  const statusOf = (row) => row.status[STATE.metric];
  const avgOf = (row) => row.avg[STATE.metric];
  const prevAvgOf = (row) => (row.prev ? (isSales() ? row.prev.avgSales : row.prev.avgTickets) : null);
  const deltaOf = (row) => row.delta[STATE.metric];

  function statusLabel(status, state) {
    if (status === 'green') return 'Fuerte';
    if (status === 'yellow') return 'Media';
    if (status === 'red') return 'Crítica';
    if (status === 'live') return 'En curso';
    if (state === 'occasional') return 'Ocasional';
    if (state === 'open') return 'Sin datos';
    return 'Sin operación';
  }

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
    el('vhContent')?.classList.add('vh-loading');
    try {
      const data = await api(`/api/hourly-sales?${queryString()}`);
      if (seq !== STATE.seq) return;
      STATE.data = data;
      if (STATE.period === 'custom' && data.range) { STATE.start = data.range.start; STATE.end = data.range.end; }
      render();
    } catch (error) {
      if (seq !== STATE.seq) return;
      toast(error.message || 'No se pudieron cargar las ventas por hora', true);
    } finally {
      if (seq === STATE.seq) el('vhContent')?.classList.remove('vh-loading');
    }
  }

  function syncControls() {
    document.querySelectorAll('#vhPeriodFilter [data-vh-period]').forEach((btn) => btn.classList.toggle('on', btn.dataset.vhPeriod === STATE.period));
    document.querySelectorAll('#vhMetricToggle [data-vh-metric]').forEach((btn) => btn.classList.toggle('on', btn.dataset.vhMetric === STATE.metric));
    const custom = el('vhCustomDates');
    if (custom) custom.hidden = STATE.period !== 'custom';
    if (el('vhCompareToggle')) el('vhCompareToggle').checked = STATE.compare;
    if (STATE.period === 'custom') {
      if (el('vhStartDate') && !el('vhStartDate').value) el('vhStartDate').value = STATE.start || todayIso();
      if (el('vhEndDate') && !el('vhEndDate').value) el('vhEndDate').value = STATE.end || todayIso();
    }
  }

  function syncBranchFilter() {
    const select = el('vhBranchFilter');
    const list = STATE.data?.branchList;
    if (!select || !Array.isArray(list)) return;
    select.innerHTML = '<option value="all">Todas las sucursales (General)</option>'
      + list.map((b) => `<option value="${b.id}">${esc(b.name)}${b.active ? '' : ' · Inactiva'}</option>`).join('')
      + '<option value="general">Sin sucursal asignada</option>';
    select.value = STATE.branch;
    if (select.value !== STATE.branch) { STATE.branch = 'all'; select.value = 'all'; }
  }

  // ───────────────────────── Render ─────────────────────────

  function render() {
    const d = STATE.data;
    if (!d) return;
    syncBranchFilter();
    renderScope(d);
    const empty = !d.hasData || !d.window;
    el('vhEmpty').hidden = !empty;
    el('vhContent').hidden = empty;
    if (empty) {
      destroyChart();
      el('vhEmptyText').innerHTML = `No hay ventas ni cajas abiertas en <b>${esc(d.scope?.branchName || 'esta selección')}</b> para <b>${esc(rangeText(d.range))}</b>.`;
      return;
    }
    renderKpis(d);
    renderChart(d);
    renderInsights(d);
    renderHeatmap(d);
    renderBranches(d);
    renderTable(d);
  }

  function rangeText(range) {
    if (!range) return '';
    return range.start === range.end ? longDate(range.start) : `${longDate(range.start)} al ${longDate(range.end)}`;
  }

  function renderScope(d) {
    const chip = el('vhScopeChip');
    if (chip) {
      const cmp = d.compare?.available ? ` · Comparado con ${shortDate(d.compare.start)}${d.compare.start === d.compare.end ? '' : ` – ${shortDate(d.compare.end)}`}` : '';
      chip.innerHTML = `<i class="ph-bold ph-storefront"></i> ${esc(d.scope?.branchName || '')} · ${esc(PERIOD_LABEL[d.range.key] || '')} (${esc(rangeText(d.range))})${esc(cmp)}`;
    }
    const legend = el('vhLegend');
    if (legend) {
      const strong = Math.round((d.thresholds?.strong || 1.15) * 100);
      const weak = Math.round((d.thresholds?.weak || 0.6) * 100);
      legend.innerHTML = `
        <span title="Vende ${strong}% o más de tu promedio por hora con caja abierta"><i class="vh-dot green"></i> Fuerte (≥${strong}% del promedio)</span>
        <span><i class="vh-dot yellow"></i> Media</span>
        <span title="Vende menos de ${weak}% de tu promedio por hora con caja abierta"><i class="vh-dot red"></i> Crítica (&lt;${weak}%)</span>
        <span title="Horas sin caja abierta ni ventas, u horario ocasional"><i class="vh-dot gray"></i> Sin operación</span>`;
    }
  }

  function metricExtremes(d) {
    const scored = d.hours.filter((row) => ['green', 'yellow', 'red'].includes(statusOf(row)) && row.ratio[STATE.metric] !== null);
    if (!scored.length) return { peak: null, weak: null };
    const peak = scored.reduce((best, row) => (avgOf(row) > avgOf(best) ? row : best));
    const weak = scored.length > 1 ? scored.reduce((best, row) => (avgOf(row) < avgOf(best) ? row : best)) : null;
    return { peak, weak };
  }

  function deltaChip(pct, suffix) {
    if (pct === null || pct === undefined) return '';
    const up = pct >= 0;
    return `<span class="vh-delta ${up ? 'up' : 'down'}"><i class="ph-bold ph-arrow-${up ? 'up' : 'down'}-right"></i> ${Math.abs(pct).toFixed(1)}% ${suffix}</span>`;
  }

  const fmtRate = (value) => Number(value || 0).toLocaleString('es-MX', { maximumFractionDigits: 1 });

  // Ritmo de tickets: por hora de operación y por día trabajado, según el periodo elegido.
  function paceCards(d) {
    const p = d.pace;
    if (!p) return '';
    const cmp = d.compare?.available;
    const single = d.range.days === 1;
    const together = d.scope?.branch === 'all' && (d.branchRows || []).length > 1 ? ', todas las sucursales juntas' : '';
    const tickets = (n) => `${fmtInt(n)} ${plural(n, 'ticket', 'tickets')}`;
    const daySub = single
      ? (p.onlyToday ? 'Lo que va del día' : 'Total del día')
      : `${tickets(p.dayTickets)} en ${fmtInt(p.days)} ${plural(p.days, 'día trabajado', 'días trabajados')}${p.excludesToday ? ', sin contar hoy' : ''}`;
    const extremes = !single && p.best && p.low && p.best.tickets !== p.low.tickets
      ? `<span class="sub">Mejor día: ${esc(shortDate(p.best.date))} con ${fmtInt(p.best.tickets)}. Más bajo: ${esc(shortDate(p.low.date))} con ${fmtInt(p.low.tickets)}</span>`
      : '';
    return `<div class="card vh-kpi">
        <div class="vh-kpi-ic ic-teal"><i class="ph-bold ph-receipt"></i></div>
        <div><small>Tickets promedio por hora</small><strong>${p.perHour !== null ? fmtRate(p.perHour) : '—'}</strong>
          <span class="sub">${p.perHour !== null ? `${tickets(p.tickets)} en ${fmtRate(p.hours)} h de operación${together}` : (p.hours > 0 || p.onlyToday ? 'Se calcula tras media hora de operación' : 'Sin horas de operación en el periodo')}</span>
          ${cmp ? deltaChip(p.perHourDelta, 'vs anterior') : ''}</div>
      </div>
      <div class="card vh-kpi">
        <div class="vh-kpi-ic ic-pink"><i class="ph-bold ph-calendar-check"></i></div>
        <div><small>${single ? 'Tickets del día' : 'Tickets promedio por día'}</small><strong>${p.perDay !== null ? fmtRate(p.perDay) : '—'}</strong>
          <span class="sub">${p.perDay !== null ? daySub : 'Sin días trabajados en el periodo'}</span>${extremes}
          ${cmp ? deltaChip(p.perDayDelta, 'vs anterior') : ''}</div>
      </div>`;
  }

  function renderKpis(d) {
    const k = d.kpis;
    const { peak, weak } = metricExtremes(d);
    const counts = { green: 0, yellow: 0, red: 0 };
    d.hours.forEach((row) => { const s = statusOf(row); if (counts[s] !== undefined) counts[s] += 1; });
    const scored = counts.green + counts.yellow + counts.red;
    const single = d.range.days === 1;
    const per = single ? '' : ' por día abierto';
    const cmp = d.compare?.available;

    el('vhKpis').innerHTML = `
      <div class="card vh-kpi">
        <div class="vh-kpi-ic ic-blue"><i class="ph-bold ph-currency-dollar"></i></div>
        <div><small>Ventas del periodo</small><strong>${fmtMoney(k.totalSales)}</strong>
          <span class="sub">${fmtInt(k.totalTickets)} ticket${k.totalTickets === 1 ? '' : 's'} · ticket prom. ${fmtMoney(k.avgTicket)}</span>
          ${cmp ? deltaChip(k.meanDelta, 'por hora abierta vs anterior') : ''}</div>
      </div>
      ${paceCards(d)}
      <div class="card vh-kpi">
        <div class="vh-kpi-ic ic-violet"><i class="ph-bold ph-cash-register"></i></div>
        <div><small>Venta por hora de caja</small><strong>${k.salesPerOpenHour !== null ? fmtMoney(k.salesPerOpenHour) : '—'}</strong>
          <span class="sub">${k.salesPerOpenHour !== null ? `${Number(k.cashOpenHours).toLocaleString('es-MX', { maximumFractionDigits: 1 })} h de caja abierta en el periodo` : 'Sin turnos de caja en el periodo'}</span></div>
      </div>
      <div class="card vh-kpi tone-green">
        <div class="vh-kpi-ic ic-green"><i class="ph-bold ph-fire"></i></div>
        <div><small>Hora más fuerte</small><strong>${peak ? esc(axisHour(peak.hour)) : '—'}</strong>
          <span class="sub">${peak ? `Prom. ${fmtVal(avgOf(peak))}${per} · ${peak.ratio[STATE.metric].toFixed(1)}× tu promedio` : 'Aún sin horas que comparar'}</span></div>
      </div>
      <div class="card vh-kpi ${weak ? 'tone-red' : ''}">
        <div class="vh-kpi-ic ic-red"><i class="ph-bold ph-snowflake"></i></div>
        <div><small>Hora más débil</small><strong>${weak ? esc(axisHour(weak.hour)) : '—'}</strong>
          <span class="sub">${weak ? `Solo ${Math.round(weak.ratio[STATE.metric] * 100)}% de tu promedio por hora abierta` : 'Aún sin horas que comparar'}</span></div>
      </div>
      <div class="card vh-kpi">
        <div class="vh-kpi-ic ic-amber"><i class="ph-bold ph-clock"></i></div>
        <div><small>Horario típico de caja</small><strong style="font-size:${k.opensAt && k.closesAt ? '17px' : '22px'}">${k.opensAt ? `${esc(k.opensAt)}${k.closesAt ? ` – ${esc(k.closesAt)}` : ''}` : '—'}</strong>
          <span class="sub">Promedio de apertura y cierre de la caja</span></div>
      </div>
      <div class="card vh-kpi">
        <div class="vh-kpi-ic ic-ink"><i class="ph-bold ph-traffic-signal"></i></div>
        <div><small>Semáforo de horas</small>
          <div class="vh-counts">
            <span class="vh-count green" title="Horas fuertes">${counts.green} fuerte${counts.green === 1 ? '' : 's'}</span>
            <span class="vh-count yellow" title="Horas medias">${counts.yellow} media${counts.yellow === 1 ? '' : 's'}</span>
            <span class="vh-count red" title="Horas críticas">${counts.red} crítica${counts.red === 1 ? '' : 's'}</span>
          </div>
          <span class="sub">de ${scored} ${plural(scored, 'hora', 'horas')} con caja abierta${isSales() ? ` · las fuertes concentran ${k.strongShare}% de las ventas` : ''}</span></div>
      </div>`;
  }

  function destroyChart() {
    if (STATE.chart) { STATE.chart.destroy(); STATE.chart = null; }
  }

  function renderChart(d) {
    const canvas = el('vhChart');
    if (!canvas || typeof Chart === 'undefined') return;
    destroyChart();
    const rows = d.hours.slice(d.window.from, d.window.to + 1);
    const single = d.range.days === 1;
    const showPrev = STATE.compare && d.compare?.available;
    const metricName = isSales() ? 'ventas' : 'tickets';

    el('vhChartTitle').textContent = single ? `${isSales() ? 'Ventas' : 'Tickets'} por hora` : `${isSales() ? 'Venta' : 'Tickets'} promedio por hora`;
    el('vhChartSub').textContent = single
      ? `${rangeText(d.range)} · cada barra es el total de esa hora`
      : `Promedio por día abierto, de ${rangeText(d.range)} · pasa el cursor para ver los totales`;
    el('vhChartLegendPrev').hidden = !showPrev;

    const datasets = [
      {
        type: 'bar', label: metricName, order: 3,
        data: rows.map(avgOf),
        backgroundColor: rows.map((row) => COLORS[statusOf(row)]),
        hoverBackgroundColor: rows.map((row) => COLORS[statusOf(row)]),
        borderRadius: 8, maxBarThickness: 48,
      },
      {
        type: 'line', label: 'Promedio por hora abierta', order: 2,
        data: rows.map(() => d.mean[STATE.metric]),
        borderColor: '#64748b', borderDash: [6, 5], borderWidth: 1.6, pointRadius: 0, pointHoverRadius: 0, fill: false,
      },
    ];
    if (showPrev) {
      datasets.push({
        type: 'line', label: 'Periodo anterior', order: 1,
        data: rows.map(prevAvgOf),
        borderColor: '#7c3aed', backgroundColor: '#fff', borderWidth: 2.2, tension: 0.3, spanGaps: true,
        pointRadius: 4, pointHoverRadius: 6, pointBorderColor: '#7c3aed', pointBorderWidth: 2, pointBackgroundColor: '#fff',
      });
    }

    STATE.chart = new Chart(canvas.getContext('2d'), {
      data: { labels: rows.map((row) => axisHour(row.hour)), datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#0f172a', titleColor: '#f8fafc', bodyColor: '#e2e8f0', padding: 11, cornerRadius: 10, displayColors: false,
            filter: (item) => item.datasetIndex === 0,
            callbacks: {
              title: (items) => (items[0] ? spanOf(rows[items[0].dataIndex].hour) : ''),
              label(item) {
                const row = rows[item.dataIndex];
                const lines = [];
                lines.push(single ? `${isSales() ? 'Ventas' : 'Tickets'}: ${fmtVal(avgOf(row))}` : `Promedio por día abierto: ${fmtVal(avgOf(row))}`);
                if (!single) lines.push(`Total del periodo: ${fmtMoney(row.sales)} (${row.share}% de las ventas)`);
                lines.push(`Tickets: ${fmtInt(row.tickets)} · ticket prom. ${fmtMoney(row.avgTicket)}`);
                if (!single) lines.push(`Días abiertos: ${fmtInt(row.units)}`);
                const ratio = row.ratio[STATE.metric];
                lines.push(`Estado: ${statusLabel(statusOf(row), row.state)}${ratio !== null ? ` (${ratio.toFixed(1)}× tu promedio)` : ''}`);
                const prev = prevAvgOf(row);
                if (showPrev && prev !== null) {
                  const delta = deltaOf(row);
                  lines.push(`Antes: ${fmtVal(prev)}${delta !== null ? ` · ${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta)}%` : ''}`);
                }
                return lines;
              },
            },
          },
        },
        scales: {
          y: {
            beginAtZero: true,
            border: { display: false },
            grid: { color: '#edf2f7', drawTicks: false },
            ticks: { padding: 8, maxTicksLimit: 6, color: '#64748b', font: { family: 'Plus Jakarta Sans', size: 11, weight: 600 }, callback: (v) => fmtAxis(v) },
          },
          x: {
            border: { display: false },
            grid: { display: false },
            ticks: { padding: 6, maxRotation: 0, autoSkip: true, color: '#64748b', font: { family: 'Plus Jakarta Sans', size: 11, weight: 600 } },
          },
        },
      },
    });
  }

  function renderInsights(d) {
    const host = el('vhInsights');
    if (!host) return;
    if (!d.insights?.length) {
      host.innerHTML = '<p class="vh-heat-note">Aún no hay suficientes datos para sacar conclusiones.</p>';
      return;
    }
    host.innerHTML = d.insights.map((item) => `
      <div class="vh-insight ${esc(item.tone)}">
        <div class="vh-insight-ic"><i class="ph-bold ${TONE_ICON[item.tone] || 'ph-info'}"></i></div>
        <div><b>${esc(item.title)}</b><p>${richText(item.text)}</p></div>
      </div>`).join('');
  }

  function renderHeatmap(d) {
    const host = el('vhHeat');
    if (!host) return;
    const heat = d.heatmap;
    if (!heat?.show) {
      host.innerHTML = `<p class="vh-heat-note"><i class="ph-bold ph-calendar-dots"></i> Elige un periodo de ${heat?.minDays || 7} días o más para ver cómo se reparten las horas por día de la semana.</p>`;
      return;
    }
    const hours = [];
    for (let h = d.window.from; h <= d.window.to; h += 1) hours.push(h);
    const cols = `grid-template-columns: 92px repeat(${hours.length}, minmax(34px, 1fr));`;
    let html = `<div class="vh-heat-grid" style="${cols}"><div class="vh-heat-corner"></div>`
      + hours.map((h) => `<div class="vh-heat-hour">${compactHour(h)}</div>`).join('');
    for (const row of heat.rows) {
      html += `<div class="vh-heat-day">${esc(row.label)}</div>`;
      for (const h of hours) {
        const cell = row.hours[h];
        if (!cell) { html += '<div class="vh-heat-cell none"></div>'; continue; }
        const status = cell.status[STATE.metric];
        const value = isSales() ? cell.avgSales : cell.avgTickets;
        const tip = `${row.label} · ${spanOf(h)}\n${isSales() ? 'Promedio' : 'Tickets promedio'}: ${fmtVal(value)} por día abierto\nTotal: ${fmtMoney(cell.sales)} · ${fmtInt(cell.tickets)} ticket${cell.tickets === 1 ? '' : 's'}\n${fmtInt(cell.units)} ${plural(cell.units, 'día abierto', 'días abiertos')}`;
        html += `<div class="vh-heat-cell ${status}" title="${esc(tip)}">${compactNumber(value)}</div>`;
      }
    }
    host.innerHTML = `${html}</div>`;
  }

  function renderBranches(d) {
    const card = el('vhBranchCard');
    const rows = d.branchRows || [];
    const show = d.scope?.branch === 'all' && rows.length >= 2;
    card.hidden = !show;
    if (!show) return;
    const from = d.window.from;
    const to = d.window.to;
    const strip = (row) => `<span class="vh-strip">${row.strip[STATE.metric].slice(from, to + 1).map((status, i) => `<i class="${status}" title="${esc(`${axisHour(from + i)} · ${statusLabel(status, status === 'gray' ? 'closed' : 'open')}`)}"></i>`).join('')}</span>`;
    el('vhBranchBody').innerHTML = rows.map((row) => `
      <tr class="vh-branch-row" data-vh-branch="${row.id || 'general'}" title="Ver solo ${esc(row.name)}">
        <td><span class="vh-branch-name"><i class="ph-bold ph-storefront"></i>${esc(row.name)}</span></td>
        <td>${row.opensAt ? `${esc(row.opensAt)}${row.closesAt ? ` – ${esc(row.closesAt)}` : ''}` : '—'}<span class="vh-mini">${row.workedDays} ${plural(row.workedDays, 'día', 'días')} con caja</span></td>
        <td class="num"><b>${fmtMoney(row.sales)}</b><span class="vh-mini">${row.share}% del total</span></td>
        <td class="num">${row.salesPerOpenHour !== null ? `<b>${fmtMoney(row.salesPerOpenHour)}</b><span class="vh-mini">${row.openHours} h de caja</span>` : '—'}</td>
        <td class="num">${row.ticketsPerHour !== null ? `<b>${fmtRate(row.ticketsPerHour)}</b><span class="vh-mini">${fmtRate(row.ticketsPerDay)} por día</span>` : '—'}</td>
        <td>${row.peak ? `<span class="vh-pill green">${esc(axisHour(row.peak.hour))}</span>` : '—'}</td>
        <td>${row.weak ? `<span class="vh-pill red">${esc(axisHour(row.weak.hour))}</span>` : '—'}</td>
        <td>${strip(row)}</td>
      </tr>`).join('');
    const axis = el('vhBranchAxis');
    if (axis) axis.textContent = `${axisHour(from)} → ${axisHour(to)}`;
    el('vhBranchBody').querySelectorAll('[data-vh-branch]').forEach((tr) => {
      tr.addEventListener('click', () => {
        STATE.branch = tr.dataset.vhBranch || 'all';
        load();
      });
    });
  }

  function renderTable(d) {
    const body = el('vhTbody');
    const foot = el('vhTfoot');
    if (!body || !foot) return;
    const rows = d.hours.filter((row) => row.state !== 'closed' || row.sales > 0);
    const single = d.range.days === 1;
    el('vhAvgHead').textContent = single ? 'En la hora' : 'Prom. por día abierto';
    body.innerHTML = rows.map((row) => {
      const status = statusOf(row);
      const delta = deltaOf(row);
      const chg = delta === null || !(STATE.compare && d.compare?.available)
        ? '<span class="vh-chg flat">—</span>'
        : `<span class="vh-chg ${delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat'}">${delta > 0 ? '▲' : delta < 0 ? '▼' : '•'} ${Math.abs(delta)}%</span>`;
      return `<tr class="${row.state === 'occasional' ? 'is-dim' : ''}">
        <td><b>${esc(spanOf(row.hour))}</b></td>
        <td><span class="vh-pill ${status}"><i class="vh-dot ${status}"></i>${esc(statusLabel(status, row.state))}</span></td>
        <td class="num"><b>${fmtMoney(row.sales)}</b></td>
        <td><div class="vh-share"><div class="vh-share-bar"><i class="${status}" style="width:${Math.min(100, row.share)}%"></i></div><small>${row.share}%</small></div></td>
        <td class="num">${fmtInt(row.tickets)}</td>
        <td class="num">${row.tickets ? fmtMoney(row.avgTicket) : '—'}</td>
        <td class="num">${fmtMoney(row.avg.sales)}<span class="vh-mini">${Number(row.avg.tickets).toLocaleString('es-MX', { maximumFractionDigits: 1 })} ${Number(row.avg.tickets) === 1 ? 'ticket' : 'tickets'}</span></td>
        <td class="num">${fmtInt(row.units)}</td>
        <td class="num">${chg}</td>
      </tr>`;
    }).join('');
    const k = d.kpis;
    foot.innerHTML = `<tr>
      <td colspan="2"><b>TOTAL</b></td>
      <td class="num"><b>${fmtMoney(k.totalSales)}</b></td>
      <td><small>100%</small></td>
      <td class="num"><b>${fmtInt(k.totalTickets)}</b></td>
      <td class="num"><b>${k.totalTickets ? fmtMoney(k.avgTicket) : '—'}</b></td>
      <td class="num">${fmtMoney(k.meanPerOpenHour)}<span class="vh-mini">por hora abierta</span></td>
      <td class="num">—</td>
      <td class="num">${k.meanDelta !== null && STATE.compare ? `<span class="vh-chg ${k.meanDelta >= 0 ? 'up' : 'down'}">${k.meanDelta >= 0 ? '▲' : '▼'} ${Math.abs(k.meanDelta)}%</span>` : '—'}</td>
    </tr>`;
  }

  // ───────────────────────── Eventos ─────────────────────────

  function bind() {
    if (STATE.bound) return;
    const root = el('view-ventas-hora');
    if (!root) return;
    STATE.bound = true;

    el('vhPeriodFilter')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-vh-period]');
      if (!btn) return;
      STATE.period = btn.dataset.vhPeriod;
      if (STATE.period === 'custom') {
        // Arranca con el rango que se estaba viendo; el dueño lo ajusta y pulsa "Aplicar".
        STATE.start = STATE.start || STATE.data?.range?.start || todayIso();
        STATE.end = STATE.end || STATE.data?.range?.end || todayIso();
        if (el('vhStartDate')) el('vhStartDate').value = STATE.start;
        if (el('vhEndDate')) el('vhEndDate').value = STATE.end;
      }
      load();
    });
    el('vhApplyRangeBtn')?.addEventListener('click', () => {
      const start = el('vhStartDate')?.value;
      const end = el('vhEndDate')?.value;
      if (!start || !end) return toast('Selecciona fecha inicial y final', true);
      if (start > end) return toast('La fecha inicial no puede ser mayor que la final', true);
      STATE.start = start;
      STATE.end = end;
      load();
    });
    el('vhBranchFilter')?.addEventListener('change', (event) => { STATE.branch = event.target.value || 'all'; load(); });
    el('vhMetricToggle')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-vh-metric]');
      if (!btn || btn.dataset.vhMetric === STATE.metric) return;
      STATE.metric = btn.dataset.vhMetric;
      syncControls();
      if (STATE.data && STATE.data.hasData) render();
    });
    el('vhCompareToggle')?.addEventListener('change', (event) => { STATE.compare = event.target.checked; load(); });
    el('vhRefreshBtn')?.addEventListener('click', () => load());
  }

  window.loadHourlySales = load;
})();
