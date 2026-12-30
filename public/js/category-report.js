/* ===== Ventas por producto › Categorías ===== */
(() => {
  // Paleta categórica validada (orden fijo); la 7ª posición en adelante se agrupa en "Otras".
  const PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
  const OTHER_COLOR = '#b4bac9';
  const WEEKDAYS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  const INSIGHT_STYLE = {
    leader: { icon: 'ph-crown-simple', tone: 'green', tag: 'Fortalecer' },
    promote: { icon: 'ph-megaphone', tone: 'blue', tag: 'Impulsar' },
    cross: { icon: 'ph-handshake', tone: 'violet', tag: 'Venta cruzada' },
    margin: { icon: 'ph-percent', tone: 'amber', tag: 'Margen' },
    falling: { icon: 'ph-trend-down', tone: 'red', tag: 'Atención' },
    rising: { icon: 'ph-trend-up', tone: 'green', tag: 'En ascenso' },
    silent: { icon: 'ph-moon', tone: 'slate', tag: 'Sin ventas' },
    unsold: { icon: 'ph-package', tone: 'slate', tag: 'Catálogo' },
  };

  let DATA = null;
  let BUILT = false;
  let PRESET = '30';        // today | week | month | 30 | 90 | 365 | custom
  let BRANCH = 'all';
  let RANK_METRIC = 'sales';   // sales | units | profit
  let TREND_METRIC = 'sales';  // sales | units
  let SEQ = 0;
  const OPEN = new Set();
  const CHARTS = {};
  const SLOTS = new Map();  // id de categoría -> color: sigue a la categoría aunque cambien filtros

  // ---------- formato ----------
  const pane = () => document.querySelector('#sbpCategoryPane');
  const q = (selector) => pane()?.querySelector(selector);
  const num = (value, digits = 0) => (Number(value) || 0).toLocaleString('es-MX', { maximumFractionDigits: digits });
  const moneyShort = (value) => {
    const n = Number(value) || 0;
    if (Math.abs(n) >= 1e6) return `$${num(n / 1e6, 1)} M`;
    if (Math.abs(n) >= 10000) return `$${num(n / 1000, 1)} k`;
    return `$${num(n, 0)}`;
  };
  const pct = (value) => `${num(value, 1)}%`;
  const dmy = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? iso.split('-').reverse().join('/') : iso || '');
  const addDays = (iso, days) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const bucketLabel = (key, granularity) => {
    const [y, m, d] = key.split('-').map(Number);
    if (granularity === 'month') return `${MONTHS[m - 1]} ${String(y).slice(2)}`;
    return `${d} ${MONTHS[m - 1]}`;
  };

  function changePill(value) {
    if (value === null || value === undefined) return '<span class="cr-pill flat" title="Sin ventas en el periodo anterior">Sin comparación</span>';
    const tone = Math.abs(value) < 1 ? 'flat' : value > 0 ? 'up' : 'down';
    const icon = tone === 'up' ? 'ph-arrow-up-right' : tone === 'down' ? 'ph-arrow-down-right' : 'ph-minus';
    return `<span class="cr-pill ${tone}"><i class="ph-bold ${icon}"></i> ${value > 0 ? '+' : ''}${pct(value)}</span>`;
  }

  // ---------- color por categoría ----------
  function assignColors() {
    const top = (DATA?.categories || []).filter((c) => c.sales > 0).slice(0, PALETTE.length).map((c) => c.id);
    const used = new Set(top.filter((id) => SLOTS.has(id)).map((id) => SLOTS.get(id)));
    for (const id of top) {
      if (SLOTS.has(id)) continue;
      const slot = PALETTE.findIndex((_, index) => !used.has(index));
      SLOTS.set(id, slot);
      used.add(slot);
    }
    // Si dos categorías visibles heredaron el mismo color de filtros anteriores, se reacomoda una.
    const seen = new Set();
    for (const id of top) {
      if (seen.has(SLOTS.get(id))) SLOTS.set(id, PALETTE.findIndex((_, index) => !seen.has(index)));
      seen.add(SLOTS.get(id));
    }
    return new Set(top);
  }
  const colorOf = (id, top) => (top.has(id) ? PALETTE[SLOTS.get(id)] : OTHER_COLOR);

  // ---------- periodo ----------
  function range() {
    const today = businessIsoDate();
    if (PRESET === 'custom') {
      const start = q('#crStart')?.value || today;
      return { startDate: start, endDate: q('#crEnd')?.value || start };
    }
    if (PRESET === 'today') return { startDate: today, endDate: today };
    if (PRESET === 'week') {
      const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
      return { startDate: addDays(today, -weekday), endDate: today };
    }
    if (PRESET === 'month') return { startDate: `${today.slice(0, 7)}-01`, endDate: today };
    return { startDate: addDays(today, -(Number(PRESET) - 1)), endDate: today };
  }

  // ---------- estructura ----------
  function buildShell() {
    const host = pane();
    if (!host || BUILT) return;
    host.innerHTML = `
      <div class="card cr-toolbar">
        <div class="cr-toolbar-row">
          <div class="segmented" id="crPeriod" aria-label="Periodo del comparativo de categorías">
            <button type="button" data-cr-period="today">Hoy</button>
            <button type="button" data-cr-period="week">Semana</button>
            <button type="button" data-cr-period="month">Mes</button>
            <button type="button" data-cr-period="30">30 días</button>
            <button type="button" data-cr-period="90">90 días</button>
            <button type="button" data-cr-period="365">Año</button>
            <button type="button" data-cr-period="custom">Rango</button>
          </div>
          <div class="cr-custom" id="crCustom" hidden>
            <div class="field"><label for="crStart">Desde</label><input type="date" id="crStart" /></div>
            <div class="field"><label for="crEnd">Hasta</label><input type="date" id="crEnd" /></div>
            <button type="button" class="btn btn-primary" id="crApply"><i class="ph-bold ph-funnel"></i> Aplicar</button>
          </div>
          <div class="field cr-branch"><label for="crBranch">Sucursal</label><select id="crBranch"><option value="all">Todas las sucursales (General)</option></select></div>
          <div class="cr-actions">
            <button type="button" class="btn btn-ghost" id="crRefresh"><i class="ph-bold ph-arrows-clockwise"></i> Actualizar</button>
            <button type="button" class="btn btn-ghost" id="crExcel" disabled><i class="ph-bold ph-file-xls"></i> Excel</button>
            <button type="button" class="btn btn-primary" id="crPdf" disabled><i class="ph-bold ph-file-pdf"></i> PDF</button>
          </div>
        </div>
        <div class="cr-toolbar-foot"><span class="sbp-scope-badge" id="crScope">Cargando…</span><span class="hint" id="crCompare"></span></div>
      </div>

      <div id="crEmpty" class="card cr-empty" hidden></div>

      <div id="crBody">
        <div class="cr-kpis" id="crKpis"></div>

        <section class="card cr-card cr-insights-card" id="crInsightsCard">
          <header class="cr-head"><div><h3><i class="ph-bold ph-lightbulb"></i> Qué hacer</h3><p>Recomendaciones según las ventas del periodo.</p></div></header>
          <div class="cr-insights" id="crInsights"></div>
        </section>

        <div class="cr-grid cr-grid-rank">
          <section class="card cr-card">
            <header class="cr-head">
              <div><h3><i class="ph-bold ph-ranking"></i> Ranking de categorías</h3><p id="crRankNote"></p></div>
              <div class="segmented cr-mini-seg" id="crRankMetric">
                <button type="button" data-cr-rank="sales" class="on">Ventas</button>
                <button type="button" data-cr-rank="units">Unidades</button>
                <button type="button" data-cr-rank="profit">Utilidad</button>
              </div>
            </header>
            <div class="cr-rank" id="crRank"></div>
          </section>
          <section class="card cr-card">
            <header class="cr-head"><div><h3><i class="ph-bold ph-chart-donut"></i> Participación</h3><p id="crShareNote"></p></div></header>
            <div class="cr-donut"><canvas id="crDonut" role="img" aria-label="Participación de cada categoría"></canvas><div class="cr-donut-center" id="crDonutCenter"></div></div>
            <ul class="cr-legend" id="crLegend"></ul>
          </section>
        </div>

        <section class="card cr-card">
          <header class="cr-head">
            <div><h3><i class="ph-bold ph-chart-bar"></i> Evolución por categoría</h3><p id="crTrendNote"></p></div>
            <div class="segmented cr-mini-seg" id="crTrendMetric">
              <button type="button" data-cr-trend="sales" class="on">Ventas</button>
              <button type="button" data-cr-trend="units">Unidades</button>
            </div>
          </header>
          <div class="cr-chart cr-chart-trend"><canvas id="crTrend" role="img" aria-label="Ventas por categoría a lo largo del periodo"></canvas></div>
        </section>

        <div class="cr-grid">
          <section class="card cr-card">
            <header class="cr-head"><div><h3><i class="ph-bold ph-target"></i> Mapa de categorías</h3><p>Cuánto se vende (derecha) contra cuánto deja (arriba).</p></div></header>
            <div class="cr-chart cr-chart-matrix"><canvas id="crMatrix" role="img" aria-label="Mapa de categorías por unidades y margen"></canvas></div>
          </section>
          <section class="card cr-card">
            <header class="cr-head"><div><h3><i class="ph-bold ph-calendar-dots"></i> Qué día se vende cada una</h3><p>Más oscuro = más venta de esa categoría en ese día.</p></div></header>
            <div class="table-wrap" id="crWeekdays"></div>
          </section>
        </div>

        <div class="cr-grid">
          <section class="card cr-card" id="crBranchCard">
            <header class="cr-head"><div><h3><i class="ph-bold ph-storefront"></i> Categorías por sucursal</h3><p>Venta y peso de cada categoría dentro de su sucursal.</p></div></header>
            <div class="table-wrap" id="crBranchTable"></div>
          </section>
          <section class="card cr-card" id="crPairsCard">
            <header class="cr-head"><div><h3><i class="ph-bold ph-link"></i> Se compran juntas</h3><p>Base para armar combos.</p></div></header>
            <div class="cr-pairs" id="crPairs"></div>
          </section>
        </div>

        <section class="card cr-card">
          <header class="cr-head"><div><h3><i class="ph-bold ph-table"></i> Reporte por categoría</h3><p>Toca una categoría para ver sus productos más y menos vendidos.</p></div></header>
          <div class="table-wrap"><table class="sbp-table cr-table"><thead><tr>
            <th>Categoría</th><th class="num">Ventas</th><th class="num">vs. anterior</th><th class="num">Unidades</th><th class="num">Tickets</th>
            <th class="num">Precio prom.</th><th class="num">Prom. diario</th><th class="num">Utilidad</th><th class="num">Margen</th><th class="num">Productos</th>
          </tr></thead><tbody id="crTbody"></tbody><tfoot id="crTfoot"></tfoot></table></div>
        </section>
      </div>`;
    BUILT = true;

    host.querySelectorAll('[data-cr-period]').forEach((btn) => btn.addEventListener('click', () => {
      PRESET = btn.dataset.crPeriod;
      syncPeriod();
      if (PRESET !== 'custom') load();
    }));
    q('#crApply').addEventListener('click', () => {
      const { startDate, endDate } = range();
      if (startDate > endDate) return toast('La fecha inicial no puede ser mayor que la final', true);
      load();
    });
    q('#crBranch').addEventListener('change', (e) => { BRANCH = e.target.value; load(); });
    q('#crRefresh').addEventListener('click', () => load());
    q('#crExcel').addEventListener('click', exportExcel);
    q('#crPdf').addEventListener('click', exportPdf);
    host.querySelectorAll('[data-cr-rank]').forEach((btn) => btn.addEventListener('click', () => {
      RANK_METRIC = btn.dataset.crRank;
      host.querySelectorAll('[data-cr-rank]').forEach((b) => b.classList.toggle('on', b === btn));
      renderRank();
      renderShare();
    }));
    host.querySelectorAll('[data-cr-trend]').forEach((btn) => btn.addEventListener('click', () => {
      TREND_METRIC = btn.dataset.crTrend;
      host.querySelectorAll('[data-cr-trend]').forEach((b) => b.classList.toggle('on', b === btn));
      renderTrend();
    }));
    const toggle = (target) => {
      const row = target.closest?.('tr[data-cr-cat]');
      if (!row) return;
      const id = Number(row.dataset.crCat);
      if (OPEN.has(id)) OPEN.delete(id); else OPEN.add(id);
      renderTable();
      q(`tr[data-cr-cat="${id}"]`)?.focus();
    };
    q('#crTbody').addEventListener('click', (e) => toggle(e.target));
    q('#crTbody').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (!e.target.matches?.('tr[data-cr-cat]')) return;
      e.preventDefault();
      toggle(e.target);
    });
  }

  function syncPeriod() {
    pane()?.querySelectorAll('[data-cr-period]').forEach((btn) => btn.classList.toggle('on', btn.dataset.crPeriod === PRESET));
    if (q('#crCustom')) q('#crCustom').hidden = PRESET !== 'custom';
  }

  async function load() {
    buildShell();
    if (!BUILT) return;
    syncPeriod();
    const { startDate, endDate } = range();
    const params = new URLSearchParams({ startDate, endDate, branch: BRANCH });
    const seq = ++SEQ;   // si se cambia un filtro mientras carga, manda la última petición
    pane().classList.add('cr-loading');
    try {
      const data = await api(`/api/sales/by-category?${params}`);
      if (seq !== SEQ) return;
      DATA = data;
      OPEN.clear();
      if (q('#crStart')) q('#crStart').value = data.period.startDate;
      if (q('#crEnd')) q('#crEnd').value = data.period.endDate;
      render();
    } catch (error) {
      if (seq === SEQ) toast(error.message || 'No se pudo cargar el comparativo de categorías', true);
    } finally {
      if (seq === SEQ) pane().classList.remove('cr-loading');
    }
  }

  // ---------- render ----------
  function branchName() {
    if (BRANCH === 'all') return 'Todas las sucursales';
    if (BRANCH === 'general') return 'Sin sucursal';
    return DATA?.branches?.find((b) => String(b.id) === BRANCH)?.name || 'Sucursal';
  }
  function periodLabel() {
    const p = DATA.period;
    return p.startDate === p.effectiveEnd ? dmy(p.startDate) : `${dmy(p.startDate)} al ${dmy(p.effectiveEnd)}`;
  }

  function render() {
    const select = q('#crBranch');
    select.innerHTML = '<option value="all">Todas las sucursales (General)</option>'
      + DATA.branches.map((b) => `<option value="${b.id}">${esc(b.name)}${b.active ? '' : ' (inactiva)'}</option>`).join('');
    select.value = BRANCH;
    q('#crScope').textContent = `${branchName()} · ${periodLabel()}`;
    const { previous } = DATA;
    q('#crCompare').textContent = `Comparado con ${previous.startDate === previous.endDate ? dmy(previous.startDate) : `${dmy(previous.startDate)} al ${dmy(previous.endDate)}`} (mismos días, justo antes).`;

    const hasSales = DATA.summary.sales > 0;
    q('#crExcel').disabled = !hasSales;
    q('#crPdf').disabled = !hasSales;
    q('#crBody').hidden = !hasSales;
    const empty = q('#crEmpty');
    empty.hidden = hasSales;
    if (!hasSales) {
      empty.innerHTML = '<i class="ph-duotone ph-chart-pie-slice"></i><h3>Sin ventas en este periodo</h3><p>Elige un rango más amplio (30 o 90 días) u otra sucursal para comparar tus categorías.</p>';
      return;
    }
    renderKpis();
    renderInsights();
    renderRank();
    renderShare();
    renderTrend();
    renderMatrix();
    renderWeekdays();
    renderBranches();
    renderPairs();
    renderTable();
  }

  function renderKpis() {
    const s = DATA.summary;
    const sold = DATA.categories.filter((c) => c.sales > 0);
    const leader = sold[0];
    const real = sold.filter((c) => c.id);
    const weakest = real.length > 1 ? real[real.length - 1] : null;
    const tile = (tone, icon, label, value, foot) => `
      <article class="card cr-kpi tone-${tone}">
        <span class="cr-kpi-ic"><i class="ph-duotone ${icon}"></i></span>
        <div><small>${label}</small><strong title="${esc(String(value))}">${esc(String(value))}</strong><div class="cr-kpi-foot">${foot}</div></div>
      </article>`;
    q('#crKpis').innerHTML = [
      tile('blue', 'ph-currency-dollar', 'Ventas de productos', fmtMoney(s.sales), `${changePill(s.changePercent)}<span>${num(s.tickets)} tickets</span>`),
      tile('green', 'ph-crown-simple', 'Categoría líder', leader.name, `<span>${fmtMoney(leader.sales)} · ${pct(leader.sharePercent)}</span>`),
      tile('violet', 'ph-equals', 'Promedio por categoría', fmtMoney(s.avgPerCategory), `<span>${num(s.avgUnitsPerCategory, 1)} unidades · ${s.categoriesWithSales} con ventas</span>`),
      tile('amber', 'ph-coins', 'Utilidad bruta', fmtMoney(s.profit), `<span>Margen ${pct(s.marginPercent)} · ${fmtMoney(s.avgPerDay)} de venta al día</span>`),
      weakest
        ? tile('red', 'ph-lifebuoy', 'Categoría por reforzar', weakest.name, `<span>${fmtMoney(weakest.sales)} · ${pct(weakest.sharePercent)}</span>`)
        : tile('red', 'ph-lifebuoy', 'Categoría por reforzar', '—', '<span>Se necesitan al menos dos categorías con ventas</span>'),
    ].join('');
  }

  function renderInsights() {
    const list = DATA.insights || [];
    q('#crInsightsCard').hidden = !list.length;
    q('#crInsights').innerHTML = list.map((item) => {
      const style = INSIGHT_STYLE[item.kind] || INSIGHT_STYLE.unsold;
      return `<article class="cr-insight tone-${style.tone}">
        <span class="cr-insight-ic"><i class="ph-duotone ${style.icon}"></i></span>
        <div><em>${style.tag}</em><b>${esc(item.title)}</b><p>${esc(rw(item.text))}</p></div>
      </article>`;
    }).join('');
  }

  const metricValue = (category, metric) => (metric === 'units' ? category.units : metric === 'profit' ? category.profit : category.sales);
  const metricText = (value, metric) => (metric === 'units' ? `${num(value, 2)} u.` : fmtMoney(value));
  const metricName = (metric) => ({ sales: 'ventas', units: 'unidades', profit: 'utilidad' }[metric]);

  function renderRank() {
    const rows = [...DATA.categories].sort((a, b) => metricValue(b, RANK_METRIC) - metricValue(a, RANK_METRIC) || a.order - b.order);
    const max = Math.max(1, ...rows.map((c) => metricValue(c, RANK_METRIC)));
    const withValue = rows.filter((c) => c.sales > 0);
    const avg = withValue.length ? withValue.reduce((sum, c) => sum + metricValue(c, RANK_METRIC), 0) / withValue.length : 0;
    const total = rows.reduce((sum, c) => sum + Math.max(0, metricValue(c, RANK_METRIC)), 0);
    q('#crRankNote').textContent = `Por ${metricName(RANK_METRIC)}. La línea marca el promedio: ${metricText(avg, RANK_METRIC).replace(/\.$/, '')}.`;
    q('#crRank').innerHTML = rows.map((c, index) => {
      const value = metricValue(c, RANK_METRIC);
      const width = Math.max(0, (value / max) * 100);
      return `<div class="cr-rank-row${value < avg ? ' below' : ''}" title="${esc(c.name)}: ${metricText(value, RANK_METRIC)} (${total > 0 ? pct((Math.max(0, value) / total) * 100) : '0%'})">
        <span class="cr-rank-pos">${index + 1}</span>
        <div class="cr-rank-main">
          <div class="cr-rank-line"><b>${esc(c.name)}</b><span>${metricText(value, RANK_METRIC)}</span></div>
          <div class="cr-bar"><i style="width:${width.toFixed(2)}%"></i><u style="left:${((avg / max) * 100).toFixed(2)}%"></u></div>
        </div>
        ${changePill(c.changePercent)}
      </div>`;
    }).join('');
  }

  function chart(name, selector, config) {
    CHARTS[name]?.destroy();
    CHARTS[name] = null;
    const canvas = q(selector);
    if (!canvas || !globalThis.Chart) return;
    CHARTS[name] = new Chart(canvas, config);
  }

  const tooltipStyle = {
    backgroundColor: '#171c2e', titleColor: '#fff', bodyColor: '#e8ebf3', padding: 12, cornerRadius: 10,
    boxPadding: 4, usePointStyle: true, titleFont: { weight: '800' },
  };

  // Seis categorías con color propio y el resto junto en "Otras".
  function groupedSeries(pick) {
    const top = assignColors();
    const sold = DATA.categories.filter((c) => c.sales > 0);
    const groups = sold.filter((c) => top.has(c.id)).map((c) => ({ name: c.name, color: colorOf(c.id, top), members: [c] }));
    const rest = sold.filter((c) => !top.has(c.id));
    if (rest.length) groups.push({ name: rest.length === 1 ? rest[0].name : `Otras (${rest.length})`, color: OTHER_COLOR, members: rest });
    return groups.map((g) => ({ ...g, data: pick(g.members) }));
  }

  function renderShare() {
    // La utilidad negativa no cabe en un pastel: se muestra como cero.
    const groups = groupedSeries((members) => members.reduce((sum, c) => sum + Math.max(0, metricValue(c, RANK_METRIC)), 0));
    const total = groups.reduce((sum, g) => sum + g.data, 0);
    q('#crShareNote').textContent = `Reparto de ${metricName(RANK_METRIC)} entre categorías.`;
    q('#crDonutCenter').innerHTML = `<strong>${RANK_METRIC === 'units' ? num(total) : moneyShort(total)}</strong><span>${metricName(RANK_METRIC)}</span>`;
    q('#crLegend').innerHTML = groups.map((g) => `<li><i style="background:${g.color}"></i><span>${esc(g.name)}</span><b>${total > 0 ? pct((g.data / total) * 100) : '0%'}</b></li>`).join('');
    chart('donut', '#crDonut', {
      type: 'doughnut',
      data: {
        labels: groups.map((g) => g.name),
        datasets: [{ data: groups.map((g) => g.data), backgroundColor: groups.map((g) => g.color), borderColor: '#fff', borderWidth: 2, borderRadius: 6, hoverOffset: 8 }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: '70%', layout: { padding: 8 },
        plugins: { legend: { display: false }, tooltip: { ...tooltipStyle, callbacks: { label: (ctx) => ` ${metricText(ctx.parsed, RANK_METRIC)} · ${total > 0 ? pct((ctx.parsed / total) * 100) : '0%'}` } } },
      },
    });
  }

  function renderTrend() {
    const units = TREND_METRIC === 'units';
    const groups = groupedSeries((members) => DATA.buckets.map((_, i) => members.reduce((sum, c) => sum + (units ? c.unitsSeries : c.series)[i], 0)));
    const every = { day: 'por día', week: 'por semana (inicia lunes)', month: 'por mes' }[DATA.granularity];
    q('#crTrendNote').textContent = `${units ? 'Unidades' : 'Ventas'} ${every}.`;
    const format = (value) => (units ? `${num(value, 2)} u.` : fmtMoney(value));
    chart('trend', '#crTrend', {
      type: 'bar',
      data: {
        labels: DATA.buckets.map((key) => bucketLabel(key, DATA.granularity)),
        datasets: groups.map((g) => ({
          label: g.name, data: g.data, backgroundColor: g.color, hoverBackgroundColor: g.color,
          borderColor: '#fff', borderWidth: { top: 2, right: 0, bottom: 0, left: 0 }, borderRadius: 4, maxBarThickness: 46,
        })),
      },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { position: 'bottom', labels: { usePointStyle: true, pointStyle: 'circle', padding: 16, color: '#5c6378', font: { weight: '700' } } },
          tooltip: { ...tooltipStyle, filter: (item) => item.parsed.y > 0, callbacks: {
            label: (ctx) => ` ${ctx.dataset.label}: ${format(ctx.parsed.y)}`,
            footer: (items) => `Total: ${format(items.reduce((sum, item) => sum + item.parsed.y, 0))}`,
          } },
        },
        scales: {
          x: { stacked: true, grid: { display: false }, ticks: { color: '#9aa1b5', maxRotation: 0, autoSkipPadding: 12 } },
          y: { stacked: true, beginAtZero: true, border: { display: false }, grid: { color: '#eef0f6' }, ticks: { color: '#9aa1b5', callback: (v) => (units ? num(v) : moneyShort(v)) } },
        },
      },
    });
  }

  // Cuadrantes (unidades promedio × margen general) y nombre de cada punto.
  const matrixPlugin = {
    id: 'crQuadrants',
    beforeDatasetsDraw(chartRef, _args, opts) {
      const { ctx, chartArea: a, scales: { x, y } } = chartRef;
      const cx = Math.min(a.right, Math.max(a.left, x.getPixelForValue(opts.x)));
      const cy = Math.min(a.bottom, Math.max(a.top, y.getPixelForValue(opts.y)));
      ctx.save();
      const zones = [
        [cx, a.top, a.right - cx, cy - a.top, 'rgba(22,163,74,.07)', 'ESTRELLAS', 'right', 'top', '#15803d'],
        [a.left, a.top, cx - a.left, cy - a.top, 'rgba(37,99,235,.06)', 'POR IMPULSAR', 'left', 'top', '#1d4ed8'],
        [cx, cy, a.right - cx, a.bottom - cy, 'rgba(217,119,6,.07)', a.right - a.left < 340 ? 'POPULARES' : 'POPULARES, POCO MARGEN', 'right', 'bottom', '#b45309'],
        [a.left, cy, cx - a.left, a.bottom - cy, 'rgba(100,116,139,.07)', 'POR REPLANTEAR', 'left', 'bottom', '#475569'],
      ];
      ctx.font = '800 10px "Plus Jakarta Sans", system-ui, sans-serif';
      for (const [left, top, width, height, fill, label, h, v, ink] of zones) {
        ctx.fillStyle = fill;
        ctx.fillRect(left, top, width, height);
        ctx.fillStyle = ink;
        ctx.textAlign = h;
        ctx.textBaseline = v;
        ctx.fillText(label, h === 'left' ? a.left + 8 : a.right - 8, v === 'top' ? a.top + 8 : a.bottom - 8);
      }
      ctx.strokeStyle = '#cbd2e1';
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(cx, a.top); ctx.lineTo(cx, a.bottom);
      ctx.moveTo(a.left, cy); ctx.lineTo(a.right, cy);
      ctx.stroke();
      ctx.restore();
    },
    afterDatasetsDraw(chartRef) {
      const { ctx, chartArea: a } = chartRef;
      const points = chartRef.getDatasetMeta(0).data;
      const rows = chartRef.data.datasets[0].data;
      const taken = [];
      ctx.save();
      ctx.font = '700 11px "Plus Jakarta Sans", system-ui, sans-serif';
      ctx.fillStyle = '#171c2e';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      points.forEach((point, i) => {
        const name = rows[i].name.length > 18 ? `${rows[i].name.slice(0, 17)}…` : rows[i].name;
        const width = ctx.measureText(name).width;
        const r = point.options.radius;
        // Prueba derecha, izquierda, arriba y abajo; si no cabe sin encimarse, queda en el globo.
        const spots = [[point.x + r + 5, point.y], [point.x - r - 5 - width, point.y], [point.x - width / 2, point.y - r - 9], [point.x - width / 2, point.y + r + 9]];
        const spot = spots.find(([left, mid]) => left >= a.left && left + width <= a.right && mid - 7 >= a.top && mid + 7 <= a.bottom
          && !taken.some((box) => left < box.right && left + width > box.left && mid - 7 < box.bottom && mid + 7 > box.top));
        if (!spot) return;
        taken.push({ left: spot[0], right: spot[0] + width, top: spot[1] - 7, bottom: spot[1] + 7 });
        ctx.fillText(name, spot[0], spot[1]);
      });
      ctx.restore();
    },
  };

  function renderMatrix() {
    const sold = DATA.categories.filter((c) => c.sales > 0);
    const maxSales = Math.max(1, ...sold.map((c) => c.sales));
    const units = sold.map((c) => c.units);
    const wide = Math.max(...units) / Math.max(0.01, Math.min(...units)) > 25;
    const margins = sold.map((c) => c.marginPercent);
    chart('matrix', '#crMatrix', {
      type: 'scatter',
      data: {
        datasets: [{
          data: sold.map((c) => ({ x: c.units, y: c.marginPercent, name: c.name, sales: c.sales, profit: c.profit })),
          backgroundColor: 'rgba(79,70,229,.75)', borderColor: '#fff', borderWidth: 2,
          pointRadius: sold.map((c) => 6 + Math.sqrt(c.sales / maxSales) * 12),
          pointHoverRadius: sold.map((c) => 8 + Math.sqrt(c.sales / maxSales) * 12),
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, layout: { padding: 4 },
        plugins: {
          legend: { display: false },
          crQuadrants: { x: DATA.summary.avgUnitsPerCategory, y: DATA.summary.marginPercent },
          tooltip: { ...tooltipStyle, callbacks: {
            title: (items) => items[0].raw.name,
            label: (ctx) => [` ${num(ctx.raw.x, 2)} unidades · margen ${pct(ctx.raw.y)}`, ` Ventas ${fmtMoney(ctx.raw.sales)} · utilidad ${fmtMoney(ctx.raw.profit)}`],
          } },
        },
        scales: {
          x: { type: wide ? 'logarithmic' : 'linear', ...(wide ? {} : { beginAtZero: true, grace: '12%' }), title: { display: true, text: 'Unidades vendidas', color: '#9aa1b5', font: { weight: '700' } }, grid: { display: false }, ticks: { color: '#9aa1b5' } },
          y: { suggestedMin: Math.max(0, Math.min(...margins) - 12), suggestedMax: Math.min(100, Math.max(...margins) + 12), title: { display: true, text: 'Margen %', color: '#9aa1b5', font: { weight: '700' } }, border: { display: false }, grid: { color: '#eef0f6' }, ticks: { color: '#9aa1b5', callback: (v) => `${num(v)}%` } },
        },
      },
      plugins: [matrixPlugin],
    });
  }

  // Celda con intensidad de un solo tono (más oscuro = más).
  function heatCell(value, max, inner, title) {
    const level = value > 0 && max > 0 ? 0.1 + 0.85 * (value / max) : 0;
    return `<td class="cr-heat${level > 0.55 ? ' dark' : ''}" style="--heat:${level.toFixed(3)}" title="${esc(title)}">${inner}</td>`;
  }

  function renderWeekdays() {
    const sold = DATA.categories.filter((c) => c.sales > 0);
    const totals = WEEKDAYS.map((_, i) => sold.reduce((sum, c) => sum + c.weekday[i], 0));
    q('#crWeekdays').innerHTML = `<table class="cr-matrix"><thead><tr><th>Categoría</th>${WEEKDAYS.map((d) => `<th>${d}</th>`).join('')}</tr></thead><tbody>${sold.map((c) => {
      const max = Math.max(...c.weekday);
      return `<tr><th scope="row">${esc(c.name)}</th>${c.weekday.map((value, i) => heatCell(value, max, value > 0 ? moneyShort(value) : '—', `${c.name} · ${WEEKDAYS[i]}: ${fmtMoney(value)}`)).join('')}</tr>`;
    }).join('')}</tbody><tfoot><tr><th scope="row">Total</th>${totals.map((v) => `<td>${moneyShort(v)}</td>`).join('')}</tr></tfoot></table>`;
  }

  function renderBranches() {
    const branches = DATA.branchTotals;
    const card = q('#crBranchCard');
    card.hidden = branches.length < 2;
    card.parentElement.classList.toggle('cr-single', card.hidden);
    if (card.hidden) return;
    const sold = DATA.categories.filter((c) => c.sales > 0);
    q('#crBranchTable').innerHTML = `<table class="cr-matrix"><thead><tr><th>Categoría</th>${branches.map((b) => `<th>${esc(b.name)}</th>`).join('')}</tr></thead><tbody>${sold.map((c) => {
      const cells = branches.map((b) => {
        const hit = c.branches.find((x) => x.key === b.key);
        const value = hit?.sales || 0;
        return { b, value, share: b.sales > 0 ? (value / b.sales) * 100 : 0 };
      });
      const max = Math.max(...cells.map((cell) => cell.share));
      return `<tr><th scope="row">${esc(c.name)}</th>${cells.map((cell) => heatCell(cell.share, max,
        cell.value > 0 ? `${moneyShort(cell.value)}<small>${pct(cell.share)}</small>` : '—',
        `${c.name} en ${cell.b.name}: ${fmtMoney(cell.value)} (${pct(cell.share)} de esa sucursal)`)).join('')}</tr>`;
    }).join('')}</tbody><tfoot><tr><th scope="row">Total</th>${branches.map((b) => `<td>${moneyShort(b.sales)}</td>`).join('')}</tr></tfoot></table>`;
  }

  function renderPairs() {
    const max = Math.max(1, ...DATA.pairs.map((p) => p.tickets));
    q('#crPairs').innerHTML = DATA.pairs.length
      ? DATA.pairs.map((p) => `<div class="cr-pair">
          <div class="cr-pair-line"><b>${esc(p.a)}</b><i class="ph-bold ph-plus"></i><b>${esc(p.b)}</b><span>${num(p.tickets)} ${p.tickets === 1 ? 'ticket' : 'tickets'}</span></div>
          <div class="cr-bar"><i style="width:${((p.tickets / max) * 100).toFixed(1)}%"></i></div>
          <small>${pct(p.percentOfA)} de los tickets con ${esc(p.a)} también llevan ${esc(p.b)}</small>
        </div>`).join('')
      : '<p class="cr-note">Todavía no hay tickets que mezclen dos categorías en este periodo. Es una oportunidad: ofrece un combo.</p>';
  }

  function productList(title, icon, items, empty) {
    return `<div><h4><i class="ph-bold ${icon}"></i> ${title}</h4>${items.length
      ? `<ol>${items.map((p) => `<li><span>${esc(p.name)}</span><small>${num(p.units, 2)} u.</small><b>${fmtMoney(p.sales)}</b></li>`).join('')}</ol>`
      : `<p class="cr-note">${empty}</p>`}</div>`;
  }

  function detailRow(c) {
    const top = c.products.slice(0, 5);
    const bottom = c.products.slice(5).slice(-5).reverse();
    return `<tr class="cr-detail-row"><td colspan="10"><div class="cr-detail">
      ${productList('Más vendidos', 'ph-fire', top, 'Sin ventas en el periodo.')}
      ${productList('Menos vendidos', 'ph-arrow-down', bottom, c.soldProducts ? 'Todos sus productos vendidos están en la lista de la izquierda.' : 'Sin ventas en el periodo.')}
      <div><h4><i class="ph-bold ph-package"></i> A la venta sin venderse (${c.unsold.length})</h4>${c.unsold.length
        ? `<div class="cr-chips">${c.unsold.slice(0, 40).map((n) => `<span>${esc(n)}</span>`).join('')}${c.unsold.length > 40 ? `<span>+${c.unsold.length - 40} más</span>` : ''}</div>`
        : '<p class="cr-note">Todo lo que tienes a la venta se movió.</p>'}</div>
    </div></td></tr>`;
  }

  function renderTable() {
    const s = DATA.summary;
    q('#crTbody').innerHTML = DATA.categories.map((c) => `
      <tr class="cr-row" data-cr-cat="${c.id}" tabindex="0" aria-expanded="${OPEN.has(c.id)}">
        <td><i class="ph-bold ${OPEN.has(c.id) ? 'ph-caret-down' : 'ph-caret-right'}"></i> <b>${esc(c.name)}</b></td>
        <td class="num"><b>${fmtMoney(c.sales)}</b><small>${pct(c.sharePercent)}</small></td>
        <td class="num">${changePill(c.changePercent)}</td>
        <td class="num">${num(c.units, 2)}</td>
        <td class="num">${num(c.tickets)}<small>${pct(c.penetrationPercent)} de tickets</small></td>
        <td class="num">${fmtMoney(c.avgUnitPrice)}</td>
        <td class="num">${fmtMoney(c.avgDailySales)}<small>${num(c.avgDailyUnits, 1)} u.</small></td>
        <td class="num">${fmtMoney(c.profit)}</td>
        <td class="num">${c.sales > 0 ? pct(c.marginPercent) : '—'}</td>
        <td class="num">${c.soldProducts}<small>${c.availableProducts} a la venta</small></td>
      </tr>${OPEN.has(c.id) ? detailRow(c) : ''}`).join('');
    q('#crTfoot').innerHTML = `<tr><td>TOTAL (${s.categoriesWithSales} con ventas)</td><td class="num">${fmtMoney(s.sales)}</td><td class="num">${changePill(s.changePercent)}</td>
      <td class="num">${num(s.units, 2)}</td><td class="num">${num(s.tickets)}</td><td class="num">${fmtMoney(s.units ? s.sales / s.units : 0)}</td>
      <td class="num">${fmtMoney(s.avgPerDay)}</td><td class="num">${fmtMoney(s.profit)}</td><td class="num">${pct(s.marginPercent)}</td><td></td></tr>`;
  }

  // ---------- exportar ----------
  const fileBase = () => `categorias_${DATA.period.startDate}_a_${DATA.period.effectiveEnd}`;
  const business = () => ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';

  function exportExcel() {
    if (!DATA) return;
    if (!globalThis.XLSX) return toast('No se pudo preparar la librería de Excel', true);
    const wb = XLSX.utils.book_new();
    const add = (name, rows) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
    add('Categorías', [
      [business()], [`${branchName()} · ${periodLabel()}`], [],
      ['Categoría', 'Ventas', 'Participación %', 'Periodo anterior', 'Cambio %', 'Unidades', 'Tickets', '% de tickets', 'Precio prom.', 'Venta diaria prom.', 'Costo', 'Utilidad', 'Margen %', 'Productos vendidos', 'A la venta sin vender'],
      ...DATA.categories.map((c) => [c.name, c.sales, c.sharePercent, c.previousSales, c.changePercent ?? '', c.units, c.tickets, c.penetrationPercent, c.avgUnitPrice, c.avgDailySales, c.cogs, c.profit, c.marginPercent, c.soldProducts, c.unsold.length]),
    ]);
    add('Productos', [
      ['Categoría', 'Producto', 'Unidades', 'Ventas', 'Utilidad', 'Margen %'],
      ...DATA.categories.flatMap((c) => [
        ...c.products.map((p) => [c.name, p.name, p.units, p.sales, p.profit, p.marginPercent]),
        ...c.unsold.map((name) => [c.name, name, 0, 0, 0, '']),
      ]),
    ]);
    if (DATA.branchTotals.length > 1) {
      add('Por sucursal', [
        ['Categoría', ...DATA.branchTotals.map((b) => b.name)],
        ...DATA.categories.filter((c) => c.sales > 0).map((c) => [c.name, ...DATA.branchTotals.map((b) => c.branches.find((x) => x.key === b.key)?.sales || 0)]),
      ]);
    }
    add('Qué hacer', [['Acción', 'Detalle'], ...DATA.insights.map((i) => [i.title, i.text])]);
    XLSX.writeFile(wb, `${fileBase()}.xlsx`);
  }

  function exportPdf() {
    if (!DATA) return;
    const JsPdf = globalThis.jspdf?.jsPDF;
    if (!JsPdf) return toast('No se pudo preparar la librería de PDF', true);
    const doc = new JsPdf({ orientation: 'landscape' });
    doc.setFontSize(15);
    doc.text(`Comparativo de categorías · ${business()}`, 14, 14);
    doc.setFontSize(9);
    doc.text(`${branchName()} · ${periodLabel()} · Ventas ${fmtMoney(DATA.summary.sales)} · Utilidad ${fmtMoney(DATA.summary.profit)}`, 14, 20);
    doc.autoTable({
      startY: 24,
      head: [['Categoría', 'Ventas', '%', 'vs. anterior', 'Unidades', 'Tickets', 'Precio prom.', 'Utilidad', 'Margen', 'Sin vender']],
      body: DATA.categories.map((c) => [c.name, fmtMoney(c.sales), pct(c.sharePercent), c.changePercent === null ? '—' : `${c.changePercent > 0 ? '+' : ''}${pct(c.changePercent)}`, num(c.units, 2), num(c.tickets), fmtMoney(c.avgUnitPrice), fmtMoney(c.profit), c.sales > 0 ? pct(c.marginPercent) : '—', c.unsold.length]),
      styles: { fontSize: 8 }, headStyles: { fillColor: [67, 56, 202] },
    });
    if (DATA.insights.length) {
      doc.autoTable({
        startY: doc.lastAutoTable.finalY + 6,
        head: [['Qué hacer', 'Detalle']],
        body: DATA.insights.map((i) => [i.title, i.text]),
        styles: { fontSize: 8 }, headStyles: { fillColor: [67, 56, 202] }, columnStyles: { 0: { cellWidth: 70, fontStyle: 'bold' } },
      });
    }
    doc.save(`${fileBase()}.pdf`);
  }

  window.CategoryReport = { load };
})();
