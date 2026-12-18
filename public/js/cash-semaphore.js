/* ===== Semáforo de cajas ===== */
(() => {
  const STATE = { data: null, period: 'today', start: '', end: '', branch: 'all', view: 'cards', bound: false, seq: 0 };

  const STATUS_LABEL = { green: 'Verde', yellow: 'Amarillo', red: 'Rojo', gray: 'Sin datos' };
  const STATUS_VERDICT = { green: 'Todo en orden', yellow: 'Conviene revisar', red: 'Revisar pronto', gray: 'Pocos datos todavía' };
  const CHIP_LABEL = { alert: 'Revisar', watch: 'Vigilar', ok: 'Normal', na: 'Sin datos', info: 'Referencia' };
  const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

  // Columnas de la matriz y qué lado es mejor al comparar sucursales (low = menos es mejor).
  const MATRIX_METRICS = ['cancel_rate', 'payment_edit_rate', 'cash_share', 'transfer_share', 'net_shortage', 'shortage_rate', 'withdrawals_rate', 'tickets_per_hour'];
  const BETTER = { cancel_rate: 'low', payment_edit_rate: 'low', cash_share: 'high', transfer_share: 'low', net_shortage: 'low', shortage_rate: 'low', withdrawals_rate: 'low', tickets_per_hour: 'high' };
  const BAD_WHEN_UP = new Set(['high', 'abs-high', 'exact']);

  const el = (id) => document.getElementById(id);
  const todayIso = () => (typeof businessIsoDate === 'function' ? businessIsoDate() : new Date().toISOString().slice(0, 10));
  const shortDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : iso || '');
  const longDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso || '');
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part[0] || '').join('').toUpperCase() || '?';

  function fmtMetric(metric, value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
    const v = Number(value);
    if (metric.unit === 'pct') return `${v.toFixed(1)}%`;
    if (metric.unit === 'per100') return `${v.toFixed(1)} /100`;
    if (metric.unit === 'rate') return `${v.toFixed(1)}/h`;
    if (metric.unit === 'money') return fmtMoney(v);
    return String(v);
  }

  function deltaInfo(metric, value, ref) {
    if (value === null || value === undefined || ref === null || ref === undefined) return null;
    const diff = Number(value) - Number(ref);
    if (Math.abs(diff) < 0.05) return { text: 'igual', cls: 'flat' };
    const up = diff > 0;
    let text;
    if (metric.unit === 'pct') text = `${up ? '+' : '−'}${Math.abs(diff).toFixed(1)} pts`;
    else if (metric.unit === 'rate' && Number(ref) > 0) text = `${up ? '+' : '−'}${Math.abs((diff / Number(ref)) * 100).toFixed(0)}%`;
    else text = `${up ? '+' : '−'}${Math.abs(diff).toFixed(1)}`;
    if (metric.kind === 'info') return { text, cls: 'flat' };
    const bad = BAD_WHEN_UP.has(metric.kind) ? up : !up;
    return { text, cls: bad ? 'bad' : 'good' };
  }

  // ───────────────────────── Carga ─────────────────────────

  function queryString() {
    const params = new URLSearchParams({ period: STATE.period });
    if (STATE.period === 'custom') { params.set('start', STATE.start); params.set('end', STATE.end); }
    return params.toString();
  }

  async function load() {
    const seq = ++STATE.seq;
    renderLoading();
    try {
      const data = await api(`/api/semaphore?${queryString()}`);
      if (seq !== STATE.seq) return;
      STATE.data = data;
      syncBranchFilter();
      render();
    } catch (error) {
      if (seq !== STATE.seq) return;
      STATE.data = null;
      renderError(error.message || 'No se pudo cargar el semáforo');
    }
  }

  function renderLoading() {
    el('semSummary').innerHTML = '';
    el('semBody').innerHTML = `<div class="sem-grid">${'<div class="sem-skeleton"></div>'.repeat(3)}</div>`;
  }

  function renderError(message) {
    el('semSummary').innerHTML = '';
    el('semScopeLine').innerHTML = '';
    el('semBody').innerHTML = `<div class="card sem-empty"><i class="ph-duotone ph-warning-circle"></i><b>No se pudo cargar</b><span>${esc(message)}</span><div style="margin-top:14px"><button type="button" class="btn btn-primary" id="semRetryBtn"><i class="ph-bold ph-arrows-clockwise"></i> Reintentar</button></div></div>`;
    el('semRetryBtn')?.addEventListener('click', load);
  }

  function syncBranchFilter() {
    const select = el('semBranchFilter');
    const data = STATE.data;
    if (!select || !data) return;
    const ids = new Set(data.cajas.map((caja) => String(caja.branchId)));
    const options = [{ id: 'all', name: 'Todas las sucursales' }];
    for (const branch of data.branchList || []) options.push({ id: String(branch.id), name: branch.name });
    if (ids.has('0')) options.push({ id: '0', name: 'General' });
    if (!options.some((option) => option.id === STATE.branch)) STATE.branch = 'all';
    select.innerHTML = options.map((option) => `<option value="${esc(option.id)}">${esc(option.name)}</option>`).join('');
    select.value = STATE.branch;
  }

  function visibleCajas() {
    const cajas = STATE.data?.cajas || [];
    return STATE.branch === 'all' ? cajas : cajas.filter((caja) => String(caja.branchId) === STATE.branch);
  }

  // ───────────────────────── Render ─────────────────────────

  function baselineText(data) {
    const b = data.baseline;
    if (!b) return '';
    if (b.mode === 'previous') return `el periodo anterior (${shortDate(b.start)} al ${shortDate(b.end)})`;
    if (b.mode === 'weekday') return `los mismos ${WEEKDAYS[new Date(`${data.period.start}T00:00:00Z`).getUTCDay()]} de las últimas ${b.weeks} semanas`;
    return `el promedio de los ${data.config.baselineDays} días anteriores`;
  }

  function renderScope() {
    const data = STATE.data;
    const line = el('semScopeLine');
    if (!data) { line.innerHTML = ''; return; }
    const p = data.period;
    const range = p.start === p.end ? longDate(p.start) : `${longDate(p.start)} al ${longDate(p.end)}`;
    const chips = [`<span class="sem-scope-chip"><i class="ph-bold ph-calendar-blank"></i> ${esc(range)}</span>`];
    const mode = data.config.compareMode;
    if (mode !== 'branches') {
      chips.push(`<span class="sem-scope-chip"><i class="ph-bold ph-clock-counter-clockwise"></i> Su historial: ${esc(baselineText(data))}${data.baseline.fallback ? ' (el mismo día de la semana sólo aplica al ver un día)' : ''}</span>`);
    }
    if (mode !== 'self') chips.push('<span class="sem-scope-chip"><i class="ph-bold ph-buildings"></i> Otras sucursales (si no hay, las demás cajas de su sucursal)</span>');
    chips.push(`<span class="sem-scope-chip"><i class="ph-bold ph-sliders-horizontal"></i> Sensibilidad ${esc({ low: 'baja', normal: 'normal', high: 'alta' }[data.config.sensitivity] || 'normal')}</span>`);
    line.innerHTML = chips.join('');
  }

  function renderSummary(list) {
    const count = (status) => list.filter((caja) => caja.status === status).length;
    const flags = list.reduce((sum, caja) => sum + caja.flags.length, 0);
    const tile = (tone, icon, label, value) => `<div class="card sem-stat" data-tone="${tone}"><span class="sem-stat-dot"><i class="${icon}"></i></span><div><small>${label}</small><strong>${value}</strong></div></div>`;
    el('semSummary').innerHTML = [
      tile('ink', 'ph-bold ph-cash-register', 'Cajas con actividad', list.length),
      tile('green', 'ph-fill ph-check-circle', 'En verde', count('green')),
      tile('yellow', 'ph-fill ph-warning', 'En amarillo', count('yellow')),
      tile('red', 'ph-fill ph-siren', 'En rojo', count('red')),
      tile('gray', 'ph-bold ph-hourglass-medium', 'Pocos datos', count('gray')),
      tile('ink', 'ph-bold ph-flag', 'Señales detectadas', flags),
    ].join('');
  }

  function sparkSvg(caja) {
    const days = caja.daily || [];
    if (!days.length) return '';
    const max = Math.max(...days.map((d) => d.sales), 1);
    const tolerance = Number(STATE.data?.config?.shortageTolerance) || 0;
    const w = 96;
    const h = 30;
    const gap = 2;
    const bw = Math.max(2, (w - gap * (days.length - 1)) / days.length);
    const bars = days.map((d, i) => {
      const bh = Math.max(2, (d.sales / max) * (h - 2));
      const cls = d.diff < -tolerance ? 'short' : i === days.length - 1 ? 'last' : '';
      return `<rect class="${cls}" x="${(i * (bw + gap)).toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5"><title>${esc(longDate(d.day))}: ${esc(fmtMoney(d.sales))}</title></rect>`;
    }).join('');
    return `<svg class="sem-spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Ventas por día">${bars}</svg>`;
  }

  function flagIcon(status) {
    return status === 'alert' ? 'ph-fill ph-siren' : 'ph-fill ph-warning';
  }

  function cardFlags(caja) {
    if (caja.status === 'gray') {
      return '<li class="muted"><i class="ph-bold ph-hourglass-medium"></i><span>Todavía hay pocas ventas o cortes para evaluar a esta caja con justicia.</span></li>';
    }
    if (!caja.flags.length) {
      const note = caja.comparable
        ? 'Sin desviaciones frente a su historial ni a las demás sucursales.'
        : 'Sin señales. Aún no hay suficiente historial para comparar.';
      return `<li class="calm"><i class="ph-fill ph-check-circle"></i><span>${note}</span></li>`;
    }
    const top = caja.flags.slice().sort((a, b) => (a.status === b.status ? 0 : a.status === 'alert' ? -1 : 1)).slice(0, 3);
    const more = caja.flags.length - top.length;
    return top.map((flag) => `<li data-status="${flag.status}"><i class="${flagIcon(flag.status)}"></i><span>${esc(flag.text)}</span></li>`).join('')
      + (more > 0 ? `<li class="more"><i class="ph-bold ph-dots-three"></i><span>y ${more} señal${more === 1 ? '' : 'es'} más</span></li>` : '');
  }

  function renderCards(list) {
    return `<div class="sem-grid">${list.map((caja) => {
      const diffClass = caja.totals.cashDiff < 0 ? 'neg' : '';
      return `<button type="button" class="sem-card" data-status="${caja.status}" data-sem-open="${esc(caja.key)}" aria-label="${esc(`${caja.name}, ${STATUS_LABEL[caja.status]}. Ver detalle`)}">
        <div class="sem-card-top">
          <span class="sem-avatar" data-status="${caja.status}">${esc(initials(caja.name))}</span>
          <div class="sem-card-id"><b>${esc(caja.name)}</b><span><i class="ph-bold ph-storefront"></i> ${esc(caja.branchName)}${caja.role === 'owner' || caja.role === 'staff' ? ' <em class="sem-role-chip">Administración</em>' : ''}</span></div>
          <div class="sem-card-score"><strong>${caja.score === null ? '—' : caja.score}</strong><small>${esc(STATUS_LABEL[caja.status])}</small></div>
          <span class="sem-light" data-status="${caja.status}" role="img" aria-label="${esc(STATUS_LABEL[caja.status])}"><i></i><i></i><i></i></span>
        </div>
        <ul class="sem-flags">${cardFlags(caja)}</ul>
        <div class="sem-card-foot">
          <div class="sem-card-nums">
            <div><small>Tickets</small><b>${caja.totals.tickets}</b></div>
            <div><small>Ventas</small><b>${esc(fmtMoney(caja.totals.sales))}</b></div>
            <div class="${diffClass}"><small>Dif. cortes</small><b>${esc(fmtMoney(caja.totals.cashDiff))}</b></div>
          </div>
          ${sparkSvg(caja)}
        </div>
      </button>`;
    }).join('')}</div>`;
  }

  function matrixCell(caja, id) {
    const metric = caja.metrics.find((m) => m.id === id);
    if (!metric || metric.value === null) return '<td><span class="sem-cell" data-status="na">—</span></td>';
    const ref = metric.self?.ref ?? metric.peers?.ref ?? null;
    const refLabel = metric.self?.ref !== null && metric.self?.ref !== undefined ? 'historial' : 'otras';
    const hint = ref === null || ref === undefined ? '' : `<small>${refLabel} ${esc(fmtMetric(metric, ref))}</small>`;
    return `<td><span class="sem-cell" data-status="${metric.status}" title="${esc(`${metric.label}: ${CHIP_LABEL[metric.status]}`)}">${esc(fmtMetric(metric, metric.value))}${hint}</span></td>`;
  }

  function renderMatrix(list) {
    const labels = new Map((list[0]?.metrics || []).map((m) => [m.id, m.label]));
    const head = MATRIX_METRICS.map((id) => `<th>${esc(labels.get(id) || id)}</th>`).join('');
    const rows = list.map((caja) => `<tr data-sem-open="${esc(caja.key)}" tabindex="0">
      <td><div class="sem-matrix-name"><span class="sem-light" data-status="${caja.status}" role="img" aria-label="${esc(STATUS_LABEL[caja.status])}"><i></i><i></i><i></i></span><div><b>${esc(caja.name)}</b><small>${esc(caja.branchName)} · ${caja.totals.tickets} tickets</small></div></div></td>
      <td><span class="sem-chip" data-status="${caja.status === 'red' ? 'alert' : caja.status === 'yellow' ? 'watch' : caja.status === 'green' ? 'ok' : 'na'}">${caja.score === null ? '—' : caja.score}</span></td>
      ${MATRIX_METRICS.map((id) => matrixCell(caja, id)).join('')}
    </tr>`).join('');
    return `<div class="card sem-matrix-card"><div class="sem-matrix-wrap"><table class="sem-matrix">
      <thead><tr><th>Caja</th><th>Puntaje</th>${head}</tr></thead><tbody>${rows}</tbody></table></div></div>${renderBranchTable()}`;
  }

  function renderBranchTable() {
    const branches = STATE.data?.branches || [];
    if (branches.length < 2) return '';
    const labels = new Map((STATE.data.cajas[0]?.metrics || []).map((m) => [m.id, { label: m.label, unit: m.unit }]));
    const extremes = {};
    for (const id of MATRIX_METRICS) {
      const values = branches.map((b) => b.metrics[id]).filter((v) => v !== null && v !== undefined);
      extremes[id] = values.length > 1 ? { min: Math.min(...values), max: Math.max(...values) } : null;
    }
    const heat = (id, value) => {
      const range = extremes[id];
      if (!range || value === null || value === undefined || range.min === range.max) return 'mid';
      const best = BETTER[id] === 'low' ? range.min : range.max;
      const worstValue = BETTER[id] === 'low' ? range.max : range.min;
      return value === best ? 'best' : value === worstValue ? 'worst' : 'mid';
    };
    const head = MATRIX_METRICS.map((id) => `<th>${esc(labels.get(id)?.label || id)}</th>`).join('');
    const rows = branches.map((b) => `<tr><td>${esc(b.name)}</td><td>${b.cajas}</td><td>${b.tickets}</td><td>${esc(fmtMoney(b.sales))}</td>${MATRIX_METRICS.map((id) => `<td><span class="sem-heat" data-heat="${heat(id, b.metrics[id])}">${esc(fmtMetric(labels.get(id) || { unit: 'pct' }, b.metrics[id]))}</span></td>`).join('')}</tr>`).join('');
    return `<div class="card sem-branches"><h3><i class="ph-bold ph-buildings"></i> Comparativo entre sucursales <span class="right hint" style="margin:0">Verde: el mejor valor · Rojo: el más alto de riesgo</span></h3>
      <div class="sem-metric-wrap"><table class="sem-branch-table"><thead><tr><th>Sucursal</th><th>Cajas</th><th>Tickets</th><th>Ventas</th>${head}</tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }

  function disclaimer() {
    return `<div class="sem-disclaimer"><i class="ph-bold ph-info"></i><div>El semáforo compara patrones y <b>no prueba nada por sí solo</b>: un cambio de turno, una promoción o un error de captura también mueven los números. Úsalo para decidir a quién revisar primero (un arqueo sorpresa, conciliar sus transferencias, hablar con la persona).</div></div>`;
  }

  function render() {
    const data = STATE.data;
    if (!data) return;
    renderScope();
    const list = visibleCajas();
    renderSummary(list);
    if (!list.length) {
      el('semBody').innerHTML = `<div class="card sem-empty"><i class="ph-duotone ph-cash-register"></i><b>No hay cajas con actividad en este periodo</b><span>Aparecerán aquí cuando abran turno y registren ventas.</span></div>`;
      return;
    }
    el('semBody').innerHTML = (STATE.view === 'matrix' ? renderMatrix(list) : renderCards(list)) + disclaimer();
  }

  // ───────────────────────── Detalle ─────────────────────────

  function mixBar(label, mix) {
    if (!mix) return `<div class="sem-mix-row"><span>${esc(label)}</span><div class="sem-mixbar empty">Sin datos</div></div>`;
    const seg = (k) => (mix[k] > 0 ? `<i data-k="${k}" style="flex:${mix[k]} 1 0" title="${esc(`${mix[k].toFixed(1)}%`)}">${mix[k] >= 9 ? `${Math.round(mix[k])}%` : ''}</i>` : '');
    return `<div class="sem-mix-row"><span>${esc(label)}</span><div class="sem-mixbar">${['cash', 'card', 'transfer', 'other'].map(seg).join('')}</div></div>`;
  }

  function metricRows(caja) {
    const mode = STATE.data.config.compareMode;
    let lastGroup = '';
    return caja.metrics.map((metric) => {
      const groupRow = metric.group !== lastGroup ? `<tr class="group"><td colspan="5">${esc(metric.groupLabel)}</td></tr>` : '';
      lastGroup = metric.group;
      const selfRef = metric.self?.ref ?? null;
      const peerRef = metric.peers?.ref ?? null;
      const cell = (ref) => {
        if (ref === null || ref === undefined) return '<td>—</td>';
        const delta = deltaInfo(metric, metric.value, ref);
        return `<td>${esc(fmtMetric(metric, ref))}${delta ? `<span class="sem-delta ${delta.cls}">${esc(delta.text)}</span>` : ''}</td>`;
      };
      return `${groupRow}<tr>
        <td>${esc(metric.label)}<span class="why">${esc(metric.why)}</span></td>
        <td class="own">${esc(fmtMetric(metric, metric.value))}</td>
        ${mode === 'branches' ? '<td>—</td>' : cell(selfRef)}
        ${mode === 'self' ? '<td>—</td>' : cell(peerRef)}
        <td><span class="sem-chip" data-status="${metric.status}">${CHIP_LABEL[metric.status] || ''}</span></td>
      </tr>`;
    }).join('');
  }

  function trendBars(caja) {
    const days = caja.daily || [];
    const max = Math.max(...days.map((d) => d.sales), 1);
    const tolerance = Number(STATE.data.config.shortageTolerance) || 0;
    const anyShort = days.some((d) => d.diff < -tolerance);
    return `<div class="sem-trend" role="img" aria-label="Ventas por día">${days.map((d) => `<div class="sem-trend-col" title="${esc(`${longDate(d.day)} · ${fmtMoney(d.sales)} · ${d.tickets} tickets · dif. ${fmtMoney(d.diff)}`)}"><span class="sem-trend-bar${d.diff < -tolerance ? ' short' : ''}" style="height:${Math.max(3, Math.round((d.sales / max) * 82))}px"></span><small>${esc(shortDate(d.day))}</small></div>`).join('')}</div>
      ${anyShort ? '<div class="sem-trend-note"><i></i>Rojo: día con faltante en el corte mayor a la tolerancia.</div>' : ''}`;
  }

  function openDetail(key) {
    const caja = (STATE.data?.cajas || []).find((c) => c.key === key);
    if (!caja) return;
    const C = 2 * Math.PI * 32;
    const offset = caja.score === null ? C : C * (1 - caja.score / 100);
    const flags = caja.status === 'gray'
      ? '<li class="muted"><i class="ph-bold ph-hourglass-medium"></i><span>Aún no hay suficientes ventas o cortes en este periodo para calificar a la caja.</span></li>'
      : caja.flags.length
        ? caja.flags.map((flag) => `<li data-status="${flag.status}"><i class="${flagIcon(flag.status)}"></i><span>${esc(flag.text)}</span></li>`).join('')
        : '<li class="calm"><i class="ph-fill ph-check-circle"></i><span>Sin desviaciones: todo está dentro de lo normal para esta caja.</span></li>';
    const peersLabel = caja.peerScope === 'same_branch' ? 'Otras cajas de su sucursal' : 'Otras sucursales';
    el('semDetailBody').innerHTML = `
      <div class="sem-detail-head">
        <span class="sem-avatar" data-status="${caja.status}">${esc(initials(caja.name))}</span>
        <div><h3 id="semDetailTitle">${esc(caja.name)}</h3><p><i class="ph-bold ph-storefront"></i> ${esc(caja.branchName)} · ${caja.totals.tickets} tickets · ${esc(fmtMoney(caja.totals.sales))} · ${caja.totals.sessions} turno${caja.totals.sessions === 1 ? '' : 's'}</p></div>
        <div class="sem-detail-verdict">
          <div class="sem-verdict-text"><strong>${esc(STATUS_VERDICT[caja.status])}</strong><span>${caja.alerts} área${caja.alerts === 1 ? '' : 's'} en rojo · ${caja.watches} a vigilar</span></div>
          <div class="sem-ring" data-status="${caja.status}"><svg width="74" height="74" viewBox="0 0 74 74"><circle class="track" cx="37" cy="37" r="32"/><circle class="bar" cx="37" cy="37" r="32" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"/></svg><b>${caja.score === null ? '—' : caja.score}</b></div>
          <span class="sem-light lg" data-status="${caja.status}" role="img" aria-label="${esc(STATUS_LABEL[caja.status])}"><i></i><i></i><i></i></span>
        </div>
      </div>
      <div class="sem-detail-body">
        <section><h4><i class="ph-bold ph-flag"></i> Qué se detectó</h4><ul class="sem-detail-flags">${flags}</ul></section>
        <section><h4><i class="ph-bold ph-chart-donut"></i> Cómo se reparten sus cobros</h4>
          <div class="sem-mix">${mixBar('Este periodo', caja.mix.own)}${STATE.data.config.compareMode !== 'branches' ? mixBar('Su historial', caja.mix.self) : ''}${STATE.data.config.compareMode !== 'self' ? mixBar(peersLabel, caja.mix.peers) : ''}</div>
          <div class="sem-legend"><span style="--c:#16a34a">Efectivo</span><span style="--c:#2563eb">Tarjeta</span><span style="--c:#7c3aed">Transferencia</span><span style="--c:#d97706">Plataformas y otros</span></div>
        </section>
        <section><h4><i class="ph-bold ph-list-checks"></i> Las medidas, una por una</h4>
          <div class="sem-metric-wrap"><table class="sem-metric-table"><thead><tr><th>Medida</th><th>Este periodo</th><th>Su historial</th><th>${esc(peersLabel)}</th><th>Estado</th></tr></thead><tbody>${metricRows(caja)}</tbody></table></div>
        </section>
        <section><h4><i class="ph-bold ph-chart-bar"></i> Ventas por día</h4>${trendBars(caja)}</section>
        <div class="sem-disclaimer" style="margin-top:0"><i class="ph-bold ph-lightbulb"></i><div><b>Qué hacer con esto:</b> una señal en rojo es motivo para un arqueo sorpresa, para conciliar sus transferencias contra el banco o para platicar con la persona; no es una conclusión.</div></div>
      </div>`;
    openModal('semDetailModal');
    el('semDetailClose')?.focus();
  }

  // ───────────────────────── Configuración ─────────────────────────

  const NUDGE_FIELDS = { enabled: 'semNudgeEnabled', greeting: 'semNudgeGreeting', saleConfirm: 'semNudgeSaleConfirm', mirror: 'semNudgeMirror', transparency: 'semNudgeTransparency', customerScreen: 'semNudgeCustomerScreen' };

  function setSensitivity(value) {
    document.querySelectorAll('#semCfgSensitivity [data-sem-sens]').forEach((button) => button.classList.toggle('on', button.dataset.semSens === value));
  }
  const currentSensitivity = () => document.querySelector('#semCfgSensitivity .on')?.dataset.semSens || 'normal';

  function syncConfigDependencies() {
    const enabled = el('semNudgeEnabled').checked;
    for (const [key, id] of Object.entries(NUDGE_FIELDS)) if (key !== 'enabled') el(id).disabled = !enabled;
    el('semCfgDaysField').hidden = el('semCfgBaseline').value === 'previous';
  }

  async function openConfig() {
    let config = STATE.data?.config;
    try { config = (await api('/api/semaphore/config')).config; } catch (error) { toast(error.message, true); if (!config) return; }
    el('semCfgCompare').value = config.compareMode;
    el('semCfgBaseline').value = config.selfBaseline;
    el('semCfgDays').value = config.baselineDays;
    el('semCfgMinTickets').value = config.minTickets;
    el('semCfgTolerance').value = config.shortageTolerance;
    setSensitivity(config.sensitivity);
    for (const [key, id] of Object.entries(NUDGE_FIELDS)) el(id).checked = Boolean(config.nudges[key]);
    syncConfigDependencies();
    openModal('semConfigModal');
  }

  async function saveConfig(event) {
    event.preventDefault();
    const button = el('semConfigSave');
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<i class="ph-bold ph-spinner-gap"></i> Guardando…';
    try {
      const nudges = {};
      for (const [key, id] of Object.entries(NUDGE_FIELDS)) nudges[key] = el(id).checked;
      await api('/api/semaphore/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            compareMode: el('semCfgCompare').value,
            selfBaseline: el('semCfgBaseline').value,
            baselineDays: Number(el('semCfgDays').value),
            sensitivity: currentSensitivity(),
            minTickets: Number(el('semCfgMinTickets').value),
            shortageTolerance: Number(el('semCfgTolerance').value),
            nudges,
          },
        }),
      });
      closeModal('semConfigModal');
      toast('Configuración del semáforo guardada');
      load();
    } catch (error) {
      toast(error.message, true);
    } finally {
      button.disabled = false;
      button.innerHTML = original;
    }
  }

  // ───────────────────────── Eventos ─────────────────────────

  function syncPeriodButtons() {
    document.querySelectorAll('#semPeriodFilter [data-sem-period]').forEach((button) => button.classList.toggle('on', button.dataset.semPeriod === STATE.period));
    el('semCustomDates').hidden = STATE.period !== 'custom';
  }

  function bindOnce() {
    if (STATE.bound) return;
    STATE.bound = true;
    STATE.start = STATE.end = todayIso();
    el('semStartDate').value = STATE.start;
    el('semEndDate').value = STATE.end;
    el('semPeriodFilter').addEventListener('click', (event) => {
      const button = event.target.closest('[data-sem-period]');
      if (!button) return;
      STATE.period = button.dataset.semPeriod;
      syncPeriodButtons();
      if (STATE.period !== 'custom') load();
    });
    el('semApplyRangeBtn').addEventListener('click', () => {
      const start = el('semStartDate').value;
      const end = el('semEndDate').value;
      if (!start || !end) return toast('Selecciona fecha inicial y fecha final', true);
      if (start > end) return toast('La fecha inicial no puede ser mayor que la fecha final', true);
      STATE.start = start;
      STATE.end = end;
      load();
    });
    el('semBranchFilter').addEventListener('change', (event) => { STATE.branch = event.target.value; render(); });
    el('semViewToggle').addEventListener('click', (event) => {
      const button = event.target.closest('[data-sem-view]');
      if (!button) return;
      STATE.view = button.dataset.semView;
      document.querySelectorAll('#semViewToggle [data-sem-view]').forEach((b) => b.classList.toggle('on', b === button));
      render();
    });
    el('semRefreshBtn').addEventListener('click', load);
    el('semConfigBtn').addEventListener('click', openConfig);
    const openFromEvent = (event) => {
      const target = event.target.closest('[data-sem-open]');
      if (target) openDetail(target.dataset.semOpen);
    };
    el('semBody').addEventListener('click', openFromEvent);
    el('semBody').addEventListener('keydown', (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('tr[data-sem-open]')) { event.preventDefault(); openFromEvent(event); }
    });
    el('semDetailClose').addEventListener('click', () => closeModal('semDetailModal'));
    el('semDetailModal').addEventListener('click', (event) => { if (event.target === el('semDetailModal')) closeModal('semDetailModal'); });
    el('semConfigCancel').addEventListener('click', () => closeModal('semConfigModal'));
    el('semConfigModal').addEventListener('click', (event) => { if (event.target === el('semConfigModal')) closeModal('semConfigModal'); });
    el('semConfigForm').addEventListener('submit', saveConfig);
    el('semNudgeEnabled').addEventListener('change', syncConfigDependencies);
    el('semCfgBaseline').addEventListener('change', syncConfigDependencies);
    el('semCfgSensitivity').addEventListener('click', (event) => {
      const button = event.target.closest('[data-sem-sens]');
      if (button) setSensitivity(button.dataset.semSens);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (el('semConfigModal').classList.contains('show')) closeModal('semConfigModal');
      else if (el('semDetailModal').classList.contains('show')) closeModal('semDetailModal');
    });
    syncPeriodButtons();
  }

  window.loadCashSemaphore = () => {
    bindOnce();
    return load();
  };
})();
