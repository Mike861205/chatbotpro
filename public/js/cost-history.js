/* ===== Ventas por producto › Historial de costos ===== */
(() => {
  const DAY = 86400000;
  let CH_DATA = null;
  let CH_DAYS = 30;               // 7 | 30 | 90 | 365 | 'custom'
  let CH_TYPE = 'all';
  let CH_SOURCE = 'all';
  let CH_SHOW = 'moved';          // moved | up | down | pricier | all
  let CH_SEARCH = '';
  let CH_SORT_KEY = 'deltaPercent';
  let CH_SORT_DIR = 'desc';
  let CH_BUILT = false;
  let CH_LOADING = false;
  const CH_OPEN = new Set();

  const SOURCE_LABEL = { all: 'Todos los orígenes', purchase: 'Compras y entradas', recipe: 'Cambios por receta', manual: 'Ediciones y altas' };
  const GROUP_ICON = { purchase: 'ph-shopping-cart', recipe: 'ph-cooking-pot', manual: 'ph-pencil-simple' };

  // ---------- formato ----------
  function chMoney(value) {
    const n = Number(value) || 0;
    if (n !== 0 && Math.abs(n) < 1) {
      const sign = n < 0 ? '-' : '';
      let text = Math.abs(n).toFixed(4).replace(/0+$/, '');
      if ((text.split('.')[1] || '').length < 2) text = Math.abs(n).toFixed(2);
      return `${sign}$${text}`;
    }
    return fmtMoney(n);
  }
  function chSigned(value) {
    const n = Number(value) || 0;
    if (Math.abs(n) < 0.00005) return chMoney(0);
    return `${n > 0 ? '+' : '−'}${chMoney(Math.abs(n))}`;
  }
  function chPct(value, digits = 1) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
    const n = Number(value);
    return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(digits)}%`;
  }
  function chDate(iso) {
    return /^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? iso.split('-').reverse().join('/') : (iso || '');
  }
  // Un costo que SUBE es malo (rojo); uno que BAJA es bueno (verde).
  function chTone(delta) {
    if (Math.abs(Number(delta) || 0) < 0.005) return 'flat';
    return Number(delta) > 0 ? 'up' : 'down';
  }
  function chArrow(tone) {
    return tone === 'up' ? 'ph-arrow-up-right' : tone === 'down' ? 'ph-arrow-down-right' : 'ph-minus';
  }
  function chPeriodLabel() {
    const p = CH_DATA?.period;
    if (!p) return '';
    const names = { 7: 'Últimos 7 días', 30: 'Últimos 30 días', 90: 'Últimos 90 días', 365: 'Último año' };
    const head = CH_DAYS === 'custom' ? 'Rango' : (names[CH_DAYS] || `Últimos ${p.days} días`);
    return `${head} · ${chDate(p.startDate)} al ${chDate(p.endDate)}`;
  }

  // ---------- datos ----------
  function chEventsByItem() {
    const map = new Map();
    for (const ev of CH_DATA?.events || []) {
      if (!map.has(ev.productId)) map.set(ev.productId, []);
      map.get(ev.productId).push(ev);
    }
    return map;
  }

  // Filtros que no dependen de "Mostrar": así las tarjetas resumen cuentan sobre el mismo universo.
  function chBaseItems() {
    const q = CH_SEARCH.trim().toLowerCase();
    return (CH_DATA?.items || []).filter((item) => {
      if (CH_TYPE !== 'all' && item.itemType !== CH_TYPE) return false;
      if (CH_SOURCE !== 'all' && !(item.sources?.[CH_SOURCE] > 0)) return false;
      if (q && !`${item.name} ${item.categoryName}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function chMatchesShow(item) {
    if (CH_SHOW === 'all') return true;
    if (CH_SHOW === 'up') return item.direction === 'up';
    if (CH_SHOW === 'down') return item.direction === 'down';
    if (CH_SHOW === 'pricier') return (item.purchases?.higher || 0) > 0;
    return item.events > 0;
  }

  function chRows() {
    const rows = chBaseItems().filter(chMatchesShow);
    const key = CH_SORT_KEY;
    const dir = CH_SORT_DIR === 'asc' ? 1 : -1;
    const val = (item) => {
      if (key === 'name') return String(item.name || '');
      if (key === 'last') return item.last?.atMs ?? -Infinity;
      if (key === 'deltaPercent') return item.deltaPercent === null || item.deltaPercent === undefined ? -Infinity : Number(item.deltaPercent);
      if (key === 'marginDrop') return item.marginNow === null || item.marginStart === null ? -Infinity : Number(item.marginStart) - Number(item.marginNow);
      const n = Number(item[key]);
      return Number.isFinite(n) ? n : -Infinity;
    };
    rows.sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (typeof va === 'string') {
        const cmp = va.localeCompare(vb, 'es-MX');
        return dir === 1 ? cmp : -cmp;
      }
      if (va !== vb) return (va < vb ? -1 : 1) * dir;
      return String(a.name).localeCompare(String(b.name), 'es-MX');
    });
    return rows;
  }

  function chSummary(items) {
    const moved = items.filter((i) => i.events > 0);
    const up = items.filter((i) => i.direction === 'up');
    const down = items.filter((i) => i.direction === 'down');
    const avg = (list) => (list.length ? list.reduce((s, i) => s + Number(i.deltaPercent || 0), 0) / list.length : 0);
    const biggestUp = up.reduce((best, i) => (!best || (i.deltaPercent ?? 0) > (best.deltaPercent ?? 0) ? i : best), null);
    const biggestDown = down.reduce((best, i) => (!best || (i.deltaPercent ?? 0) < (best.deltaPercent ?? 0) ? i : best), null);
    const pricier = items.reduce((s, i) => s + (i.purchases?.higher || 0), 0);
    const cheaper = items.reduce((s, i) => s + (i.purchases?.lower || 0), 0);
    const marginHit = items.filter((i) => i.marginNow !== null && i.marginStart !== null && i.marginStart - i.marginNow >= 2);
    return { moved, up, down, avgUp: avg(up), avgDown: avg(down), biggestUp, biggestDown, pricier, cheaper, marginHit };
  }

  // ---------- piezas visuales ----------
  function chSparkline(item) {
    const pts = item.trend || [];
    if (pts.length < 2) return '<span class="ch-muted">—</span>';
    const w = 104;
    const h = 30;
    const pad = 4;
    const t0 = pts[0].t;
    const t1 = pts[pts.length - 1].t;
    const costs = pts.map((p) => p.c);
    const lo = Math.min(...costs);
    const hi = Math.max(...costs);
    const x = (t) => (t1 > t0 ? pad + ((t - t0) / (t1 - t0)) * (w - pad * 2) : w / 2);
    const y = (c) => (hi > lo ? h - pad - ((c - lo) / (hi - lo)) * (h - pad * 2) : h / 2);
    let d = `M${x(pts[0].t).toFixed(1)} ${y(pts[0].c).toFixed(1)}`;
    for (let i = 1; i < pts.length; i += 1) {
      d += ` H${x(pts[i].t).toFixed(1)} V${y(pts[i].c).toFixed(1)}`;
    }
    const tone = chTone(item.deltaAmount);
    const last = pts[pts.length - 1];
    return `<svg class="ch-spark ${tone}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Tendencia del costo"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${x(last.t).toFixed(1)}" cy="${y(last.c).toFixed(1)}" r="2.6" fill="currentColor"/></svg>`;
  }

  function chDeltaPill(amount, percent) {
    const tone = chTone(amount);
    const pctText = percent === null || percent === undefined ? '' : ` <small>${chPct(percent)}</small>`;
    return `<span class="ch-delta ${tone}"><i class="ph-bold ${chArrow(tone)}"></i> ${chSigned(amount)}${pctText}</span>`;
  }

  function chStatCard({ icon, tone, label, value, sub, show }) {
    return `<button type="button" class="card ch-stat ${show ? 'is-link' : ''}" ${show ? `data-ch-show="${show}"` : 'tabindex="-1"'}>
      <div class="ch-stat-ic ${tone}"><i class="ph-bold ${icon}"></i></div>
      <div><small>${label}</small><strong>${value}</strong><span>${sub}</span></div>
    </button>`;
  }

  function renderStats() {
    const host = $('#chStats');
    if (!host) return;
    const s = chSummary(chBaseItems());
    host.innerHTML = [
      chStatCard({
        icon: 'ph-clock-counter-clockwise', tone: 'ic-blue', label: 'Con movimientos', show: 'moved',
        value: String(s.moved.length),
        sub: `${CH_DATA.eventsTotal} movimiento${CH_DATA.eventsTotal === 1 ? '' : 's'} en el periodo`,
      }),
      chStatCard({
        icon: 'ph-trend-up', tone: 'ic-red', label: 'Subieron de costo', show: 'up',
        value: String(s.up.length),
        sub: s.up.length ? `Promedio ${chPct(s.avgUp)}` : 'Ninguno subió',
      }),
      chStatCard({
        icon: 'ph-trend-down', tone: 'ic-green', label: 'Bajaron de costo', show: 'down',
        value: String(s.down.length),
        sub: s.down.length ? `Promedio ${chPct(s.avgDown)}` : 'Ninguno bajó',
      }),
      chStatCard({
        icon: 'ph-fire', tone: 'ic-amber', label: 'Mayor aumento',
        value: s.biggestUp ? chPct(s.biggestUp.deltaPercent) : '—',
        sub: s.biggestUp ? esc(s.biggestUp.name) : 'Sin aumentos',
      }),
      chStatCard({
        icon: 'ph-shopping-cart', tone: 'ic-violet', label: 'Compras más caras', show: 'pricier',
        value: String(s.pricier),
        sub: `${s.cheaper} más barata${s.cheaper === 1 ? '' : 's'} que la anterior`,
      }),
      chStatCard({
        icon: 'ph-percent', tone: s.marginHit.length ? 'ic-red' : 'ic-slate', label: 'Margen afectado',
        value: String(s.marginHit.length),
        sub: s.marginHit.length ? 'Productos que perdieron 2+ puntos' : 'Sin pérdida de margen',
      }),
    ].join('');
    host.querySelectorAll('[data-ch-show]').forEach((btn) => btn.addEventListener('click', () => {
      CH_SHOW = btn.dataset.chShow;
      if ($('#chShow')) $('#chShow').value = CH_SHOW;
      renderAll();
    }));
  }

  function renderMargin(item) {
    if (item.marginNow === null) return '<span class="ch-muted">—</span>';
    if (item.marginStart === null || Math.abs(item.marginStart - item.marginNow) < 0.1) return `<b>${item.marginNow.toFixed(1)}%</b>`;
    const drop = item.marginStart - item.marginNow;
    return `<span class="ch-margin ${drop > 0 ? 'up' : 'down'}" title="Margen bruto contra el precio de venta actual"><span class="ch-muted">${item.marginStart.toFixed(1)}%</span> <i class="ph-bold ph-arrow-right"></i> <b>${item.marginNow.toFixed(1)}%</b></span>`;
  }

  function renderLast(item) {
    if (!item.last) return '<span class="ch-muted">Sin movimientos</span>';
    const tone = chTone(item.last.delta);
    return `<div class="ch-last"><span class="ch-kind k-${item.last.group}"><i class="ph-bold ${GROUP_ICON[item.last.group] || 'ph-pencil-simple'}"></i> ${esc(item.last.kind)}</span><small>${esc(item.last.atLabel)}${Math.abs(item.last.delta) > 0.00005 ? ` · <span class="ch-tone ${tone}">${chSigned(item.last.delta)}</span>` : ''}</small></div>`;
  }

  function renderRow(item) {
    const open = CH_OPEN.has(item.id);
    const tone = item.direction === 'new' ? 'new' : chTone(item.deltaAmount);
    const pills = [
      `<span class="ch-type ${item.itemType}">${item.itemType === 'supply' ? 'Insumo' : 'Producto'}</span>`,
      item.isResale ? '<span class="ch-type resale">Reventa</span>' : '',
      item.hasRecipe ? `<span class="ch-type recipe">${rw('Receta')}</span>` : '',
    ].join('');
    const delta = item.direction === 'new'
      ? '<span class="ch-delta new"><i class="ph-bold ph-plus-circle"></i> Nuevo costo</span>'
      : item.events === 0
        ? '<span class="ch-muted">Sin cambios</span>'
        : chDeltaPill(item.deltaAmount, item.deltaPercent);
    const srcTitle = `Compras/entradas: ${item.sources.purchase || 0} · ${rw('Receta')}: ${item.sources.recipe || 0} · Ediciones/altas: ${item.sources.manual || 0}`;
    return `<tr class="ch-row ${open ? 'is-open' : ''} tone-${tone}" data-ch-id="${item.id}" tabindex="0">
      <td class="ch-caret"><i class="ph-bold ph-caret-right"></i></td>
      <td><b>${esc(item.name)}</b><div class="ch-sub">${pills}<span>${esc(item.categoryName || '')}${item.unit && item.itemType === 'supply' ? ` · por ${esc(item.unit)}` : ''}</span></div></td>
      <td class="num">${item.events ? chMoney(item.startCost) : '<span class="ch-muted">—</span>'}</td>
      <td class="num"><b>${chMoney(item.currentCost)}</b></td>
      <td class="num">${delta}</td>
      <td class="ch-spark-cell">${chSparkline(item)}</td>
      <td class="num" title="${esc(srcTitle)}">${item.events || '<span class="ch-muted">0</span>'}</td>
      <td>${renderLast(item)}</td>
      <td class="num">${renderMargin(item)}</td>
    </tr>`;
  }

  function renderTimeline(item, events) {
    if (!events.length) return '<p class="ch-muted">Sin movimientos en este periodo.</p>';
    const list = [...events].sort((a, b) => b.atMs - a.atMs || b.id - a.id);
    return `<ol class="ch-timeline">${list.map((ev) => {
      const tone = chTone(ev.delta);
      const moved = Math.abs(ev.delta) > 0.00005;
      const paid = ev.isPaid
        ? `<div class="ch-ev-paid">Pagaste <b>${chMoney(ev.entryCost)}</b> × ${Number(ev.entryQuantity).toLocaleString('es-MX', { maximumFractionDigits: 3 })}${ev.paidChangePercent === null
          ? ''
          : ` · <span class="ch-tone ${chTone(ev.paidChangePercent)}">${chPct(ev.paidChangePercent)} vs. la compra anterior</span>`}</div>`
        : '';
      const costLine = ev.previousCost > 0 || ev.newCost > 0
        ? `<div class="ch-ev-nums">${chMoney(ev.previousCost)} <i class="ph-bold ph-arrow-right"></i> <b>${chMoney(ev.newCost)}</b> ${moved ? chDeltaPill(ev.delta, ev.deltaPercent) : '<span class="ch-muted">costo sin cambio</span>'}</div>`
        : '';
      const meta = [ev.atLabel, ev.branchName, ev.actor].filter(Boolean).map(esc).join(' · ');
      return `<li class="ch-ev g-${ev.group}">
        <span class="ch-ev-dot ${moved ? tone : 'flat'}"><i class="ph-bold ${GROUP_ICON[ev.group] || 'ph-pencil-simple'}"></i></span>
        <div class="ch-ev-body"><div class="ch-ev-head"><b>${esc(rw(ev.title))}</b><small>${meta}</small></div>${costLine}${paid}</div>
      </li>`;
    }).join('')}</ol>`;
  }

  function renderRecipeImpact(item) {
    const recipe = item.recipe;
    if (!recipe) return '';
    const rows = recipe.components;
    const total = item.deltaAmount;
    return `<section class="ch-panel">
      <h4><i class="ph-bold ph-cooking-pot"></i> ${rw('Qué movió el costo de la receta')}</h4>
      <div class="table-wrap"><table class="ch-mini">
        <thead><tr><th>Componente</th><th class="num">Cant.</th><th class="num">Costo antes</th><th class="num">Costo hoy</th><th class="num">Impacto</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${esc(r.name)} <span class="ch-type ${r.itemType}">${r.itemType === 'supply' ? 'Insumo' : 'Producto'}</span></td>
          <td class="num">${Number(r.quantity).toLocaleString('es-MX', { maximumFractionDigits: 4 })}${r.unit ? ` ${esc(r.unit)}` : ''}</td>
          <td class="num">${chMoney(r.startCost)}</td>
          <td class="num">${chMoney(r.currentCost)} ${Math.abs(r.currentCost - r.startCost) > 0.00005 ? `<small class="ch-tone ${chTone(r.currentCost - r.startCost)}">${chPct(r.deltaPercent)}</small>` : ''}</td>
          <td class="num"><b class="ch-tone ${chTone(r.impact)}">${Math.abs(r.impact) < 0.005 ? '—' : chSigned(r.impact)}</b></td>
        </tr>`).join('')}
        ${Math.abs(recipe.residual) >= 0.005 ? `<tr class="ch-resid"><td colspan="4">${rw('Cambio de receta o del costo de compra del artículo')}</td><td class="num"><b class="ch-tone ${chTone(recipe.residual)}">${chSigned(recipe.residual)}</b></td></tr>` : ''}
        </tbody>
        <tfoot><tr><td colspan="4">Cambio total del costo del producto</td><td class="num"><b class="ch-tone ${chTone(total)}">${chSigned(total)}</b></td></tr></tfoot>
      </table></div>
      <p class="ch-note">Impacto = cantidad × cambio de costo del componente en el periodo.</p>
    </section>`;
  }

  function renderPaidPanel(item, events) {
    const paid = events.filter((e) => e.isPaid).sort((a, b) => b.atMs - a.atMs);
    if (!paid.length) return '';
    const p = item.purchases;
    return `<section class="ch-panel">
      <h4><i class="ph-bold ph-shopping-cart"></i> Precios pagados en compras</h4>
      <div class="ch-chips">
        <span>Más barato <b>${chMoney(p.minPaid)}</b></span><span>Más caro <b>${chMoney(p.maxPaid)}</b></span><span>Promedio <b>${chMoney(p.avgPaid)}</b></span>
        <span>${p.higher} compra${p.higher === 1 ? '' : 's'} más cara${p.higher === 1 ? '' : 's'} · ${p.lower} más barata${p.lower === 1 ? '' : 's'}</span>
      </div>
      <div class="table-wrap"><table class="ch-mini">
        <thead><tr><th>Fecha</th><th>Referencia</th><th class="num">Cantidad</th><th class="num">Precio pagado</th><th class="num">vs. anterior</th></tr></thead>
        <tbody>${paid.slice(0, 40).map((e) => `<tr>
          <td>${esc(e.atLabel)}</td><td>${esc(e.label || e.kind)}</td>
          <td class="num">${Number(e.entryQuantity).toLocaleString('es-MX', { maximumFractionDigits: 3 })}</td>
          <td class="num"><b>${chMoney(e.entryCost)}</b></td>
          <td class="num">${e.paidChangePercent === null ? '<span class="ch-muted">—</span>' : `<b class="ch-tone ${chTone(e.paidChangePercent)}">${chPct(e.paidChangePercent)}</b>`}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </section>`;
  }

  function renderDetail(item) {
    const events = chEventsByItem().get(item.id) || [];
    const chips = [
      item.events ? `Mínimo <b>${chMoney(item.minCost)}</b>` : '',
      item.events ? `Máximo <b>${chMoney(item.maxCost)}</b>` : '',
      item.price > 0 ? `Precio de venta <b>${chMoney(item.price)}</b>` : '',
      item.marginNow !== null ? `Margen hoy <b>${item.marginNow.toFixed(1)}%</b>` : '',
    ].filter(Boolean).map((c) => `<span>${c}</span>`).join('');
    return `<div class="ch-detail">
      ${chips ? `<div class="ch-chips">${chips}</div>` : ''}
      <div class="ch-detail-grid">
        <section class="ch-panel"><h4><i class="ph-bold ph-clock-counter-clockwise"></i> Línea de tiempo</h4>${renderTimeline(item, events)}</section>
        <div class="ch-detail-side">${renderRecipeImpact(item)}${renderPaidPanel(item, events)}</div>
      </div>
    </div>`;
  }

  function renderTable() {
    const tbody = $('#chTbody');
    if (!tbody) return;
    const rows = chRows();
    document.querySelectorAll('#chTable th[data-ch-sort]').forEach((th) => {
      th.classList.remove('sort-asc', 'sort-desc');
      if (th.dataset.chSort === CH_SORT_KEY) th.classList.add(CH_SORT_DIR === 'asc' ? 'sort-asc' : 'sort-desc');
    });
    ['#chExcelBtn', '#chPdfBtn'].forEach((sel) => { if ($(sel)) $(sel).disabled = !rows.length; });
    $('#chCount').textContent = `${rows.length} ${rows.length === 1 ? 'producto o insumo' : 'productos e insumos'}`;

    if (!rows.length) {
      const hasAny = (CH_DATA?.items || []).some((i) => i.events > 0);
      tbody.innerHTML = `<tr><td colspan="9"><div class="empty-cell">${hasAny
        ? 'Ningún producto o insumo coincide con los filtros elegidos.'
        : `No hay cambios de costo registrados en <b>${esc(chPeriodLabel())}</b>. ${rw('El historial se llena cuando entra una compra, se edita el costo de un insumo o se cambia una receta.')}`}</div></td></tr>`;
      return;
    }
    tbody.innerHTML = rows.map((item) => renderRow(item)
      + (CH_OPEN.has(item.id) ? `<tr class="ch-detail-row" data-ch-detail="${item.id}"><td colspan="9">${renderDetail(item)}</td></tr>` : '')).join('');
  }

  function renderAll() {
    if (!CH_DATA) return;
    if ($('#chScope')) $('#chScope').textContent = chPeriodLabel();
    renderStats();
    renderTable();
    const note = $('#chTruncated');
    if (note) note.hidden = !CH_DATA.truncated;
  }

  // ---------- estructura ----------
  function buildShell() {
    const host = $('#sbpCostPane');
    if (!host || CH_BUILT) return;
    host.innerHTML = `
      <div class="card ch-toolbar">
        <div class="ch-toolbar-row">
          <div class="segmented" id="chPeriod" aria-label="Periodo del historial">
            <button type="button" data-ch-days="7">7 días</button>
            <button type="button" class="on" data-ch-days="30">30 días</button>
            <button type="button" data-ch-days="90">90 días</button>
            <button type="button" data-ch-days="365">Año</button>
            <button type="button" data-ch-days="custom">Rango</button>
          </div>
          <div class="ch-custom" id="chCustom" hidden>
            <div class="field"><label for="chStart">Desde</label><input type="date" id="chStart" /></div>
            <div class="field"><label for="chEnd">Hasta</label><input type="date" id="chEnd" /></div>
            <button type="button" class="btn btn-primary" id="chApplyRange"><i class="ph-bold ph-funnel"></i> Aplicar</button>
          </div>
          <div class="field"><label for="chType">Tipo</label>
            <select id="chType"><option value="all">Productos e insumos</option><option value="product">Solo productos</option><option value="supply">Solo insumos</option></select></div>
          <div class="field"><label for="chSource">Origen del cambio</label>
            <select id="chSource">${Object.entries(SOURCE_LABEL).map(([k, v]) => `<option value="${k}">${rw(v)}</option>`).join('')}</select></div>
          <div class="field"><label for="chShow">Mostrar</label>
            <select id="chShow">
              <option value="moved">Con movimientos</option>
              <option value="up">Subieron de costo</option>
              <option value="down">Bajaron de costo</option>
              <option value="pricier">Con compras más caras</option>
              <option value="all">Todos (incluye sin cambios)</option>
            </select></div>
          <div class="inv-search-wrap ch-search"><i class="ph-bold ph-magnifying-glass"></i><input type="text" id="chSearch" placeholder="Buscar producto o insumo…" autocomplete="off" /></div>
        </div>
        <div class="ch-toolbar-foot">
          <div class="ch-foot-info">
            <span class="sbp-scope-badge" id="chScope">Cargando…</span>
            <span class="hint" style="margin:0">Costo que sube = rojo, que baja = verde. Haz clic en una fila para ver su línea de tiempo.</span>
          </div>
          <div class="ch-actions">
            <button type="button" class="btn btn-ghost" id="chRefresh"><i class="ph-bold ph-arrows-clockwise"></i> Actualizar</button>
            <button type="button" class="btn btn-ghost" id="chExcelBtn" disabled><i class="ph-bold ph-file-xls"></i> Excel</button>
            <button type="button" class="btn btn-primary" id="chPdfBtn" disabled><i class="ph-bold ph-file-pdf"></i> PDF</button>
          </div>
        </div>
      </div>
      <div class="ch-stats" id="chStats"></div>
      <div class="ch-truncated" id="chTruncated" hidden><i class="ph-bold ph-warning"></i> Hay más movimientos de los que se pueden mostrar; acorta el periodo para ver el detalle completo.</div>
      <div class="card ch-table-card">
        <div class="ch-table-head"><h3><i class="ph-bold ph-clock-counter-clockwise"></i> Costos por producto e insumo</h3><span id="chCount"></span></div>
        <div class="table-wrap">
          <table class="sbp-table ch-table" id="chTable">
            <thead><tr>
              <th></th>
              <th class="sbp-sortable" data-ch-sort="name">Producto / insumo</th>
              <th class="num sbp-sortable" data-ch-sort="startCost">Costo inicial</th>
              <th class="num sbp-sortable" data-ch-sort="currentCost">Costo actual</th>
              <th class="num sbp-sortable sort-desc" data-ch-sort="deltaPercent">Variación</th>
              <th>Tendencia</th>
              <th class="num sbp-sortable" data-ch-sort="events">Mov.</th>
              <th class="sbp-sortable" data-ch-sort="last">Último movimiento</th>
              <th class="num sbp-sortable" data-ch-sort="marginDrop">Margen</th>
            </tr></thead>
            <tbody id="chTbody"></tbody>
          </table>
        </div>
      </div>`;
    CH_BUILT = true;

    host.querySelectorAll('#chPeriod [data-ch-days]').forEach((btn) => btn.addEventListener('click', () => {
      const v = btn.dataset.chDays;
      CH_DAYS = v === 'custom' ? 'custom' : Number(v);
      syncPeriodButtons();
      if (CH_DAYS !== 'custom') chLoad();
    }));
    $('#chApplyRange')?.addEventListener('click', () => { CH_DAYS = 'custom'; chLoad(); });
    $('#chType')?.addEventListener('change', (e) => { CH_TYPE = e.target.value; renderAll(); });
    $('#chSource')?.addEventListener('change', (e) => { CH_SOURCE = e.target.value; renderAll(); });
    $('#chShow')?.addEventListener('change', (e) => { CH_SHOW = e.target.value; renderAll(); });
    $('#chSearch')?.addEventListener('input', (e) => { CH_SEARCH = String(e.target.value || ''); renderAll(); });
    $('#chRefresh')?.addEventListener('click', () => chLoad());
    $('#chExcelBtn')?.addEventListener('click', exportExcel);
    $('#chPdfBtn')?.addEventListener('click', exportPdf);

    host.querySelectorAll('#chTable th[data-ch-sort]').forEach((th) => th.addEventListener('click', () => {
      const key = th.dataset.chSort;
      if (CH_SORT_KEY === key) CH_SORT_DIR = CH_SORT_DIR === 'asc' ? 'desc' : 'asc';
      else { CH_SORT_KEY = key; CH_SORT_DIR = key === 'name' ? 'asc' : 'desc'; }
      renderTable();
    }));
    const toggleRow = (tr) => {
      const id = Number(tr.dataset.chId);
      if (CH_OPEN.has(id)) CH_OPEN.delete(id); else CH_OPEN.add(id);
      renderTable();
    };
    $('#chTbody')?.addEventListener('click', (e) => {
      const tr = e.target.closest?.('tr.ch-row');
      if (tr) toggleRow(tr);
    });
    $('#chTbody')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest?.('tr.ch-row');
      if (tr) { e.preventDefault(); toggleRow(tr); }
    });
  }

  function syncPeriodButtons() {
    document.querySelectorAll('#chPeriod [data-ch-days]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.chDays === String(CH_DAYS));
    });
    if ($('#chCustom')) $('#chCustom').hidden = CH_DAYS !== 'custom';
  }

  async function chLoad() {
    if (CH_LOADING) return;
    buildShell();
    syncPeriodButtons();
    const params = new URLSearchParams();
    if (CH_DAYS === 'custom') {
      const start = $('#chStart')?.value;
      const end = $('#chEnd')?.value;
      if (start) params.set('startDate', start);
      if (end) params.set('endDate', end);
    } else {
      params.set('days', String(CH_DAYS));
    }
    CH_LOADING = true;
    const refresh = $('#chRefresh');
    if (refresh) refresh.disabled = true;
    try {
      CH_DATA = await api(`/api/sales/cost-history?${params.toString()}`);
      if ($('#chStart') && !$('#chStart').value) $('#chStart').value = CH_DATA.period.startDate;
      if ($('#chEnd') && !$('#chEnd').value) $('#chEnd').value = CH_DATA.period.endDate;
      renderAll();
    } catch (error) {
      toast(error.message || 'No se pudo cargar el historial de costos', true);
    } finally {
      CH_LOADING = false;
      if (refresh) refresh.disabled = false;
    }
  }

  // ---------- pestañas ----------
  function selectTab(tab) {
    const cashier = typeof isCashierUser === 'function' && isCashierUser();
    const current = !cashier && (tab === 'costs' || tab === 'categories') ? tab : 'sales';
    document.querySelectorAll('#sbpTabs [data-sbp-tab]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.sbpTab === current);
    });
    if ($('#sbpSalesPane')) $('#sbpSalesPane').hidden = current !== 'sales';
    if ($('#sbpHeroActions')) $('#sbpHeroActions').hidden = current !== 'sales';
    if ($('#sbpCostPane')) $('#sbpCostPane').hidden = current !== 'costs';
    if ($('#sbpCategoryPane')) $('#sbpCategoryPane').hidden = current !== 'categories';
    if (current === 'costs') chLoad();
    if (current === 'categories') window.CategoryReport?.load();
  }

  function syncTabsVisibility() {
    const cashier = typeof isCashierUser === 'function' && isCashierUser();
    if ($('#sbpTabs')) $('#sbpTabs').hidden = cashier;
  }

  document.querySelectorAll('#sbpTabs [data-sbp-tab]').forEach((btn) => {
    btn.addEventListener('click', () => selectTab(btn.dataset.sbpTab));
  });

  // Entrar al módulo siempre empieza en Ventas (de hoy), como antes.
  const originalLoad = window.loadSalesByProduct;
  if (typeof originalLoad === 'function') {
    window.loadSalesByProduct = (...args) => {
      syncTabsVisibility();
      selectTab('sales');
      return originalLoad(...args);
    };
  }

  // ---------- exportar ----------
  function fileBase() {
    const p = CH_DATA?.period || {};
    return `historial_de_costos_${p.startDate || 'inicio'}_a_${p.endDate || 'hoy'}`;
  }
  function businessName() {
    return ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';
  }
  function filterLabel() {
    return [
      CH_TYPE === 'product' ? 'Solo productos' : CH_TYPE === 'supply' ? 'Solo insumos' : 'Productos e insumos',
      rw(SOURCE_LABEL[CH_SOURCE]),
      { moved: 'Con movimientos', up: 'Subieron', down: 'Bajaron', pricier: 'Compras más caras', all: 'Todos' }[CH_SHOW],
      CH_SEARCH.trim() ? `Búsqueda: "${CH_SEARCH.trim()}"` : '',
    ].filter(Boolean).join(' · ');
  }
  function sourceEvents(rows) {
    const ids = new Set(rows.map((r) => r.id));
    return (CH_DATA?.events || []).filter((ev) => ids.has(ev.productId) && (CH_SOURCE === 'all' || ev.group === CH_SOURCE));
  }

  function exportExcel() {
    const rows = chRows();
    if (!rows.length) return toast('No hay datos para exportar', true);
    if (!globalThis.XLSX) return toast('No se pudo preparar la librería de Excel', true);
    const s = chSummary(chBaseItems());
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['Reporte', 'Historial de costos'],
      ['Negocio', businessName()],
      ['Periodo', chPeriodLabel()],
      ['Filtros', filterLabel()],
      ['Generado', fmtBusinessDateTime()],
      [],
      ['Con movimientos', s.moved.length],
      ['Subieron de costo', s.up.length],
      ['Bajaron de costo', s.down.length],
      ['Compras más caras que la anterior', s.pricier],
      ['Compras más baratas que la anterior', s.cheaper],
    ]), 'Resumen');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.map((i) => ({
      Nombre: i.name,
      Tipo: i.itemType === 'supply' ? 'Insumo' : 'Producto',
      Categoría: i.categoryName,
      'Costo inicial': i.events ? i.startCost : '',
      'Costo actual': i.currentCost,
      'Variación $': i.events ? i.deltaAmount : 0,
      'Variación %': i.deltaPercent ?? '',
      Movimientos: i.events,
      'Compras/entradas': i.sources.purchase,
      [rw('Por receta')]: i.sources.recipe,
      'Ediciones/altas': i.sources.manual,
      'Mínimo del periodo': i.events ? i.minCost : '',
      'Máximo del periodo': i.events ? i.maxCost : '',
      'Último precio pagado': i.purchases?.lastPaid ?? '',
      'Compras más caras': i.purchases?.higher ?? '',
      'Compras más baratas': i.purchases?.lower ?? '',
      'Precio de venta': i.price || '',
      'Margen inicial %': i.marginStart ?? '',
      'Margen actual %': i.marginNow ?? '',
      'Último movimiento': i.last ? `${i.last.atLabel} · ${rw(i.last.title)}` : '',
    }))), 'Costos');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sourceEvents(rows).map((ev) => {
      const item = CH_DATA.items.find((i) => i.id === ev.productId);
      return {
        Fecha: ev.atLabel,
        Nombre: item?.name || `#${ev.productId}`,
        Tipo: item?.itemType === 'supply' ? 'Insumo' : 'Producto',
        Origen: rw(ev.kind),
        Detalle: rw(ev.title),
        'Costo anterior': ev.previousCost,
        'Costo nuevo': ev.newCost,
        'Cambio $': ev.delta,
        'Cambio %': ev.deltaPercent ?? '',
        'Precio pagado': ev.isPaid ? ev.entryCost : '',
        'Cantidad comprada': ev.isPaid ? ev.entryQuantity : '',
        'vs. compra anterior %': ev.paidChangePercent ?? '',
        Sucursal: ev.branchName,
        Usuario: ev.actor,
        Nota: rw(ev.notes),
      };
    })), 'Movimientos');
    XLSX.writeFile(wb, `${fileBase()}.xlsx`);
    toast(`Excel descargado (${rows.length} renglón${rows.length === 1 ? '' : 'es'})`);
  }

  function exportPdf() {
    const rows = chRows();
    if (!rows.length) return toast('No hay datos para exportar', true);
    if (!globalThis.jspdf?.jsPDF) return toast('No se pudo preparar la librería PDF', true);
    const s = chSummary(chBaseItems());
    const doc = new globalThis.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'letter' });
    doc.setFontSize(16);
    doc.setTextColor(15, 23, 42);
    doc.text(String(businessName()), 14, 15);
    doc.setFontSize(11.5);
    doc.setTextColor(79, 70, 229);
    doc.text('Historial de costos de productos e insumos', 14, 21.5);
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(`Periodo: ${chPeriodLabel()}`, 14, 27);
    doc.text(`${filterLabel()}   |   Generado: ${fmtBusinessDateTime()}`, 14, 31.8);
    doc.autoTable({
      startY: 35,
      theme: 'grid',
      head: [['Con movimientos', 'Subieron', 'Bajaron', 'Mayor aumento', 'Compras más caras', 'Compras más baratas']],
      body: [[
        String(s.moved.length),
        `${s.up.length}${s.up.length ? ` (prom. ${chPct(s.avgUp)})` : ''}`,
        `${s.down.length}${s.down.length ? ` (prom. ${chPct(s.avgDown)})` : ''}`,
        s.biggestUp ? `${s.biggestUp.name} ${chPct(s.biggestUp.deltaPercent)}` : '—',
        String(s.pricier),
        String(s.cheaper),
      ]],
      styles: { fontSize: 8.5, halign: 'center', cellPadding: 2.5 },
      headStyles: { fillColor: [30, 27, 75], textColor: 255, fontStyle: 'bold' },
      bodyStyles: { fontStyle: 'bold', textColor: [15, 23, 42] },
      margin: { left: 14, right: 14 },
    });
    doc.autoTable({
      startY: (doc.lastAutoTable?.finalY || 52) + 5,
      theme: 'striped',
      head: [['Producto / insumo', 'Tipo', 'Costo inicial', 'Costo actual', 'Variación $', 'Variación %', 'Mov.', 'Último movimiento', 'Margen']],
      body: rows.map((i) => [
        i.name,
        i.itemType === 'supply' ? 'Insumo' : 'Producto',
        i.events ? chMoney(i.startCost) : '—',
        chMoney(i.currentCost),
        i.events ? chSigned(i.deltaAmount) : '—',
        i.direction === 'new' ? 'Nuevo' : chPct(i.deltaPercent),
        String(i.events),
        i.last ? `${i.last.atLabel} · ${rw(i.last.title)}` : '—',
        i.marginNow === null ? '—' : i.marginStart !== null && Math.abs(i.marginStart - i.marginNow) >= 0.1
          ? `${i.marginStart.toFixed(1)}% → ${i.marginNow.toFixed(1)}%` : `${i.marginNow.toFixed(1)}%`,
      ]),
      styles: { fontSize: 7.6, cellPadding: 2, overflow: 'linebreak' },
      headStyles: { fillColor: [79, 70, 229], textColor: 255, fontStyle: 'bold' },
      columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right', fontStyle: 'bold' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right', cellWidth: 11 } },
      didParseCell: (hook) => {
        if (hook.section !== 'body' || (hook.column.index !== 4 && hook.column.index !== 5)) return;
        const item = rows[hook.row.index];
        if (!item || item.direction === 'flat' || item.direction === 'new') return;
        hook.cell.styles.textColor = item.direction === 'up' ? [185, 28, 28] : [4, 120, 87];
      },
      margin: { left: 14, right: 14, bottom: 14 },
    });
    const pages = doc.internal.getNumberOfPages();
    for (let page = 1; page <= pages; page += 1) {
      doc.setPage(page);
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text(`Página ${page} de ${pages}`, doc.internal.pageSize.getWidth() - 14, doc.internal.pageSize.getHeight() - 7, { align: 'right' });
    }
    doc.save(`${fileBase()}.pdf`);
    toast(`PDF descargado (${rows.length} renglón${rows.length === 1 ? '' : 'es'})`);
  }

  // Para pruebas de interfaz en un entorno aislado.
  window.__costHistory = { chMoney, chSigned, chPct, chSparkline, chSummary };
})();
