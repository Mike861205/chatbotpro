// Conteo físico en la caja (cuenta, ve diferencias, guarda) y revisión de esos conteos por el
// administrador. Usa las utilidades globales del panel (api, esc, toast, invFmt, askConfirm).
(() => {
  const MAX_QTY = 99999999; // un código de barras escaneado en la casilla pasa de esto
  const TYPE_LABELS = { product: 'Productos', supply: 'Insumos', all: 'Todos' };

  const byId = (id) => document.getElementById(id);
  const root = () => byId('stockCountRoot');
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const newRequestId = () => (window.crypto?.randomUUID ? window.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const dateTime = (iso) => new Date(iso).toLocaleString('es-MX', {
    timeZone: businessTimeZone(), day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const signed = (value) => `${value > 0 ? '+' : ''}${invFmt(value)}`;

  // ───────────────────────────── Caja ─────────────────────────────

  let SHEET = null;          // { branch, items }
  let HISTORY = [];
  let TYPE = 'product';
  let CATEGORY = '';
  let SEARCH = '';
  let ONLY_PENDING = false;
  let VALUES = {};           // { productId: "texto capturado" }
  let SEEN = {};             // { productId: { seen, at } } lo que decía el sistema al capturar
  let READ_LOCAL = 0;        // cuándo se leyeron las existencias (reloj de este equipo)
  let NOTE = '';
  let REQUEST_ID = '';
  let RESULT = null;         // conteo recién guardado (o uno del historial) que se está mostrando
  let SAVING = false;
  let bound = false;

  const draftKey = () => `cbp_stockcount:${ME?.tenant?.slug || ''}:${ME?.branchId || ''}:${ME?.username || ''}`;

  // Lo capturado sobrevive a cambiar de pantalla o recargar, pero sólo el mismo día: un conteo
  // de ayer ya no dice nada de lo que hay hoy.
  function loadDraft() {
    VALUES = {}; SEEN = {}; NOTE = ''; REQUEST_ID = '';
    try {
      const draft = JSON.parse(localStorage.getItem(draftKey()) || 'null');
      if (draft?.day === businessIsoDate()) { VALUES = draft.values || {}; SEEN = draft.seen || {}; NOTE = draft.note || ''; REQUEST_ID = draft.requestId || ''; }
    } catch {}
  }
  function saveDraft() {
    try {
      if (!Object.keys(VALUES).length && !NOTE) localStorage.removeItem(draftKey());
      else localStorage.setItem(draftKey(), JSON.stringify({ day: businessIsoDate(), values: VALUES, seen: SEEN, note: NOTE, requestId: REQUEST_ID }));
    } catch {}
  }

  function countedValue(productId) {
    const raw = VALUES[productId];
    if (raw === undefined || raw === '') return null;
    const number = Number(raw);
    return Number.isFinite(number) && number >= 0 && number <= MAX_QTY ? number : null;
  }
  // Lo contado se compara con lo que había en sistema al capturarlo, no con lo de ahora.
  const systemOf = (item) => (countedValue(item.productId) !== null && SEEN[item.productId] ? Number(SEEN[item.productId].seen) : item.system);
  const differenceOf = (item) => {
    const counted = countedValue(item.productId);
    if (counted === null) return null;
    const diff = Number((Math.round(counted * 100) / 100 - systemOf(item)).toFixed(4));
    return Math.abs(diff) < 0.005 ? 0 : diff;
  };

  const typeItems = () => SHEET.items.filter((item) => TYPE === 'all' || item.type === TYPE);
  function visibleItems() {
    const query = SEARCH.toLocaleLowerCase('es');
    return typeItems().filter((item) => (!CATEGORY || item.category === CATEGORY)
      && (!query || item.name.toLocaleLowerCase('es').includes(query) || item.category.toLocaleLowerCase('es').includes(query))
      && (!ONLY_PENDING || countedValue(item.productId) === null));
  }

  function diffHtml(item) {
    if (VALUES[item.productId] !== undefined && VALUES[item.productId] !== '' && countedValue(item.productId) === null) {
      return '<span class="sc-diff is-bad">Cantidad no válida</span>';
    }
    const diff = differenceOf(item);
    if (diff === null) return '<span class="sc-diff">Sin contar</span>';
    if (diff === 0) return '<span class="sc-diff is-ok"><i class="ph-bold ph-check"></i> Cuadra</span>';
    return diff < 0
      ? `<span class="sc-diff is-short">Faltan ${invFmt(-diff)}</span>`
      : `<span class="sc-diff is-over">Sobran ${invFmt(diff)}</span>`;
  }
  const rowClass = (item) => {
    const diff = differenceOf(item);
    return diff === null ? '' : diff === 0 ? 'is-ok' : diff < 0 ? 'is-short' : 'is-over';
  };

  function listHtml() {
    const items = visibleItems();
    if (!items.length) {
      return `<div class="sc-empty">${ONLY_PENDING ? 'Ya contaste todo lo de este filtro.' : 'No hay artículos con este filtro.'}</div>`;
    }
    const groups = new Map();
    for (const item of items) {
      if (!groups.has(item.category)) groups.set(item.category, []);
      groups.get(item.category).push(item);
    }
    return [...groups].map(([category, rows]) => `
      <div class="sc-group">
        <h4>${esc(category)} <span>${rows.length}</span></h4>
        ${rows.map((item) => `
          <div class="sc-row ${rowClass(item)}" data-row="${item.productId}">
            <div class="sc-name"><b>${esc(item.name)}</b><small>Sistema: <strong data-system>${invFmt(systemOf(item))}</strong> ${esc(item.unit)}</small></div>
            <input class="sc-input" type="number" inputmode="decimal" min="0" step="any" placeholder="¿Cuántos?" autocomplete="off"
              data-id="${item.productId}" aria-label="Cantidad contada de ${esc(item.name)}" value="${esc(VALUES[item.productId] ?? '')}">
            <div class="sc-diff-cell">${diffHtml(item)}</div>
          </div>`).join('')}
      </div>`).join('');
  }

  function progress() {
    const items = typeItems();
    const counted = items.filter((item) => countedValue(item.productId) !== null);
    const different = counted.filter((item) => differenceOf(item) !== 0).length;
    const all = SHEET.items.filter((item) => countedValue(item.productId) !== null).length;
    return { total: items.length, counted: counted.length, different, all };
  }

  function updateProgress() {
    const state = progress();
    const text = byId('scProgressText');
    if (text) text.innerHTML = `<b>${state.counted}</b> de ${state.total} contados${state.different ? ` · <b class="sc-warn">${state.different} con diferencia</b>` : ''}`;
    const bar = byId('scProgressBar');
    if (bar) bar.style.width = `${state.total ? Math.round((state.counted / state.total) * 100) : 0}%`;
    const button = byId('scSave');
    if (button) {
      button.disabled = SAVING || !state.all;
      button.innerHTML = `<i class="ph-bold ph-floppy-disk"></i> ${SAVING ? 'Guardando…' : `Guardar conteo${state.all ? ` (${state.all})` : ''}`}`;
    }
  }

  function paintRow(item, row) {
    row.className = `sc-row ${rowClass(item)}`;
    row.querySelector('[data-system]').textContent = invFmt(systemOf(item));
    row.querySelector('.sc-diff-cell').innerHTML = diffHtml(item);
  }

  const capture = (item) => { SEEN[item.productId] = { seen: item.system, at: SHEET.readAt }; };

  // Vuelve a leer las existencias sin redibujar (no se pierde la casilla donde se escribe).
  async function refreshSystem() {
    if (!SHEET || RESULT || SAVING || Date.now() - READ_LOCAL < 15000) return;
    READ_LOCAL = Date.now();
    try {
      const fresh = await api('/api/stock-counts/sheet');
      SHEET = fresh;
      const active = document.activeElement;
      for (const row of root().querySelectorAll('[data-row]')) {
        const item = SHEET.items.find((entry) => entry.productId === Number(row.dataset.row));
        if (!item) continue;
        // La casilla que se está llenando en este momento se compara con lo recién leído.
        if (row.contains(active) && VALUES[item.productId] !== undefined) capture(item);
        paintRow(item, row);
      }
      saveDraft();
      updateProgress();
    } catch { READ_LOCAL = 0; }
  }

  const renderList = () => { const list = byId('scList'); if (list) list.innerHTML = listHtml(); updateProgress(); };

  function historyHtml() {
    if (!HISTORY.length) return '';
    return `<div class="sc-history">
      <h4><i class="ph-bold ph-clock-clockwise"></i> Últimos conteos de tu sucursal</h4>
      ${HISTORY.map((report) => `
        <button type="button" class="sc-history-row" data-open="${report.id}">
          <span><b>${esc(dateTime(report.createdAt))}</b><small>${esc(report.countedByName)}</small></span>
          <span>${plural(report.itemsCounted, 'artículo', 'artículos')}</span>
          <span class="${report.itemsMissing ? 'sc-warn' : ''}">${report.itemsMissing || report.itemsSurplus ? `${report.itemsMissing} faltan · ${report.itemsSurplus} sobran` : 'Todo cuadra'}</span>
        </button>`).join('')}
    </div>`;
  }

  function reportRows(items) {
    return items.map((item) => `
      <tr class="${item.diff < 0 ? 'is-short' : item.diff > 0 ? 'is-over' : ''}">
        <td><b>${esc(item.name)}</b><small>${esc(item.category)} · ${esc(item.unit)}</small></td>
        <td class="num">${invFmt(item.system)}</td>
        <td class="num">${invFmt(item.physical)}${item.after !== undefined && item.after !== item.physical ? `<small>quedó en ${invFmt(item.after)}</small>` : ''}</td>
        <td class="num sc-delta">${item.diff === 0 ? '<i class="ph-bold ph-check"></i>' : signed(item.diff)}</td>
      </tr>`).join('');
  }

  const sortedByDifference = (items) => [...items].sort((a, b) => (a.diff === 0) - (b.diff === 0) || a.diff - b.diff);

  function resultHtml() {
    const report = RESULT;
    return `<div class="sc-card sc-result">
      <div class="sc-result-head">
        <i class="ph-fill ph-check-circle"></i>
        <div>
          <h3>${report.justSaved ? 'Conteo guardado' : 'Conteo guardado anteriormente'}</h3>
          <p>${esc(dateTime(report.createdAt))} · ${esc(report.countedByName)} · ${esc(report.branchName)}${report.justSaved ? ' · Inventario ajustado y administrador avisado' : ''}</p>
        </div>
      </div>
      <div class="sc-stats">
        <div><b>${report.itemsCounted}</b><span>contados</span></div>
        <div class="is-ok"><b>${report.itemsCounted - report.itemsMissing - report.itemsSurplus}</b><span>cuadran</span></div>
        <div class="is-short"><b>${report.itemsMissing}</b><span>con faltante</span></div>
        <div class="is-over"><b>${report.itemsSurplus}</b><span>con sobrante</span></div>
      </div>
      ${report.note ? `<p class="sc-note-shown"><i class="ph-bold ph-note-pencil"></i> ${esc(report.note)}</p>` : ''}
      <div class="sc-table-wrap"><table class="sc-table">
        <thead><tr><th>Artículo</th><th class="num">Sistema</th><th class="num">Contado</th><th class="num">Diferencia</th></tr></thead>
        <tbody>${reportRows(sortedByDifference(report.items))}</tbody>
      </table></div>
      <div class="sc-result-actions"><button type="button" class="btn btn-primary" data-back><i class="ph-bold ph-arrow-left"></i> Volver al conteo</button></div>
    </div>`;
  }

  function sheetHtml() {
    const types = ['product', 'supply'].filter((type) => SHEET.items.some((item) => item.type === type));
    const categories = [...new Set(typeItems().map((item) => item.category))];
    return `<div class="sc-card">
      <div class="sc-head">
        <div>
          <h3><i class="ph-bold ph-clipboard-text"></i> Conteo físico · ${esc(SHEET.branch.name)}</h3>
          <p>Cuenta lo que hay y escribe la cantidad. Al guardar, el inventario queda con lo que contaste. Deja en blanco lo que no vayas a contar.</p>
        </div>
        ${types.length > 1 ? `<div class="segmented sc-types">${[...types, 'all'].map((type) => `<button type="button" class="${TYPE === type ? 'on' : ''}" data-type="${type}">${TYPE_LABELS[type]}</button>`).join('')}</div>` : ''}
      </div>
      <div class="sc-filters">
        <div class="sc-search"><i class="ph-bold ph-magnifying-glass"></i><input type="search" id="scSearch" placeholder="Buscar…" autocomplete="off" value="${esc(SEARCH)}"></div>
        <button type="button" class="sc-chip sc-pending ${ONLY_PENDING ? 'on' : ''}" data-pending><i class="ph-bold ph-funnel"></i> Faltan por contar</button>
      </div>
      ${categories.length > 1 ? `<div class="sc-cats">
        <button type="button" class="sc-chip ${CATEGORY ? '' : 'on'}" data-category="">Todas las categorías</button>
        ${categories.map((category) => `<button type="button" class="sc-chip ${CATEGORY === category ? 'on' : ''}" data-category="${esc(category)}">${esc(category)}</button>`).join('')}
      </div>` : ''}
      <div class="sc-progress"><div class="sc-progress-track"><span id="scProgressBar"></span></div><p id="scProgressText"></p></div>
      <div id="scList"></div>
      <div class="sc-footer">
        <input type="text" id="scNote" maxlength="200" placeholder="Nota (opcional): ej. conteo al cierre" value="${esc(NOTE)}">
        <button type="button" class="btn btn-ghost" data-clear>Borrar cantidades</button>
        <button type="button" class="btn btn-primary" id="scSave" data-save></button>
      </div>
    </div>${historyHtml()}`;
  }

  function render() {
    const host = root();
    if (!host) return;
    if (!SHEET) { host.innerHTML = '<div class="sc-card sc-empty">Cargando tu inventario…</div>'; return; }
    if (RESULT) { host.innerHTML = resultHtml(); return; }
    if (!SHEET.items.length) {
      host.innerHTML = '<div class="sc-card sc-empty">Todavía no hay productos ni insumos con existencia propia para contar.</div>';
      return;
    }
    host.innerHTML = sheetHtml();
    renderList();
  }

  async function save() {
    if (SAVING) return;
    const items = SHEET.items.filter((item) => countedValue(item.productId) !== null)
      .map((item) => ({
        productId: item.productId, qty: countedValue(item.productId),
        seen: SEEN[item.productId]?.seen, seenAt: SEEN[item.productId]?.at,
      }));
    if (!items.length) { toast('Escribe al menos una cantidad contada', true); return; }
    const invalid = SHEET.items.find((item) => VALUES[item.productId] && countedValue(item.productId) === null);
    if (invalid) { toast(`Revisa la cantidad de «${invalid.name}»`, true); return; }
    const differences = SHEET.items.filter((item) => differenceOf(item));
    const different = differences.length;
    // Las más grandes a la vista: ahí se cazan los dedazos antes de que muevan el inventario.
    const biggest = [...differences].sort((a, b) => Math.abs(differenceOf(b)) - Math.abs(differenceOf(a))).slice(0, 4)
      // Texto plano: el diálogo de confirmación lo pone como texto, no como HTML.
      .map((item) => [item.name, ': ', differenceOf(item) < 0 ? 'faltan ' : 'sobran ', invFmt(Math.abs(differenceOf(item)))].join('')).join('; ');
    const pending = typeItems().filter((item) => countedValue(item.productId) === null).length;
    const detail = [
      `Vas a guardar ${plural(items.length, 'artículo', 'artículos')}${different ? `, ${different} con diferencia` : ''}.`,
      biggest ? `Revisa: ${biggest}.` : '',
      pending ? `Quedan ${pending} sin contar: no cambian.` : '',
      'El inventario quedará con lo que escribiste y se avisará al administrador.',
    ].filter(Boolean).join(' ');
    if (!await askConfirm('¿Guardar conteo?', detail, { yesLabel: '<i class="ph-bold ph-floppy-disk"></i> Sí, guardar', tone: 'primary', icon: 'ph-clipboard-text' })) return;

    SAVING = true; updateProgress();
    REQUEST_ID = REQUEST_ID || newRequestId();
    saveDraft();
    try {
      const response = await api('/api/stock-counts', json({ requestId: REQUEST_ID, note: NOTE, items }));
      RESULT = { ...response.report, justSaved: true };
      VALUES = {}; SEEN = {}; NOTE = ''; REQUEST_ID = ''; READ_LOCAL = 0; CATEGORY = ''; SEARCH = ''; ONLY_PENDING = false;
      saveDraft();
      HISTORY = await api('/api/stock-counts/mine').catch(() => HISTORY);
      toast('Conteo guardado');
      render();
      resetMainScroll();
    } catch (error) {
      toast(error.message || 'No se pudo guardar el conteo', true);
      // La lista cambió: se vuelve a leer conservando lo capturado.
      if (/lista de inventario cambió/i.test(error.message || '')) await window.loadStockCount();
    } finally {
      SAVING = false; updateProgress();
    }
  }

  async function onClick(event) {
    const button = event.target.closest('button');
    if (!button) return;
    const d = button.dataset;
    if (d.type) { TYPE = d.type; CATEGORY = ''; render(); }
    else if (d.category !== undefined) { CATEGORY = d.category; render(); }
    else if (d.pending !== undefined) { ONLY_PENDING = !ONLY_PENDING; render(); }
    else if (d.save !== undefined) await save();
    else if (d.back !== undefined) { RESULT = null; await window.loadStockCount(); }
    else if (d.open) {
      try { RESULT = await api(`/api/stock-counts/mine/${d.open}`); render(); resetMainScroll(); } catch (error) { toast(error.message, true); }
    } else if (d.clear !== undefined && Object.keys(VALUES).length
      && await askConfirm('¿Borrar cantidades?', 'Se borra lo que llevas capturado y no se ha guardado.', { yesLabel: 'Borrar' })) {
      VALUES = {}; SEEN = {}; REQUEST_ID = ''; saveDraft(); render();
    }
  }

  function onInput(event) {
    const input = event.target;
    if (input.id === 'scSearch') { SEARCH = input.value.trim(); renderList(); return; }
    if (input.id === 'scNote') { NOTE = input.value; REQUEST_ID = ''; saveDraft(); return; }
    if (!input.classList.contains('sc-input')) return;
    const id = Number(input.dataset.id);
    const item = SHEET.items.find((row) => row.productId === id);
    if (!item) return;
    if (input.value === '') { delete VALUES[id]; delete SEEN[id]; } else { VALUES[id] = input.value; capture(item); }
    REQUEST_ID = ''; // cambió lo capturado: ya es otro envío
    saveDraft();
    paintRow(item, input.closest('.sc-row'));
    updateProgress();
  }

  // Enter pasa a la siguiente casilla; la rueda del mouse no cambia la cantidad sin querer.
  function onKeydown(event) {
    if (event.key !== 'Enter' || !event.target.classList.contains('sc-input')) return;
    event.preventDefault();
    const inputs = [...root().querySelectorAll('.sc-input')];
    const next = inputs[inputs.indexOf(event.target) + 1];
    if (next) { next.focus(); next.select(); } else event.target.blur();
  }
  function onWheel(event) {
    if (event.target.classList?.contains('sc-input') && document.activeElement === event.target) event.target.blur();
  }

  window.loadStockCount = async () => {
    const host = root();
    if (!host) return;
    if (!bound) {
      bound = true;
      host.addEventListener('click', onClick);
      host.addEventListener('input', onInput);
      host.addEventListener('keydown', onKeydown);
      host.addEventListener('wheel', onWheel, { passive: true });
      host.addEventListener('focusin', (event) => { if (event.target.classList.contains('sc-input')) refreshSystem(); });
    }
    loadDraft();
    if (!SHEET) render();
    try {
      const [sheet, history] = await Promise.all([api('/api/stock-counts/sheet'), api('/api/stock-counts/mine')]);
      const first = !SHEET;
      SHEET = sheet; HISTORY = history; READ_LOCAL = Date.now();
      // Por defecto, sus productos; si no tiene productos con existencia propia, todo.
      if (first) TYPE = sheet.items.some((item) => item.type === 'product') ? 'product' : 'all';
      if (CATEGORY && !sheet.items.some((item) => item.category === CATEGORY)) CATEGORY = '';
      render();
    } catch (error) {
      host.innerHTML = `<div class="sc-card sc-empty">${esc(error.message || 'No se pudo cargar el inventario')}</div>`;
    }
  };

  // ───────────────────────── Administrador ─────────────────────────

  let REPORTS = [];
  let DETAIL = null;
  let ONLY_DIFF = true;
  let BRANCH_FILTER = '';

  const canReview = () => ME?.role === 'owner' || (ME?.role === 'staff' && (ME.permissions || []).includes('inventarios'));

  window.refreshStockCountBadge = async () => {
    if (!canReview()) return;
    let pending = 0;
    try { pending = Number((await api('/api/stock-counts/reports/pending')).pending) || 0; } catch { return; }
    const nav = byId('stockCountNavBadge');
    if (nav) { nav.textContent = pending; nav.style.display = pending ? '' : 'none'; nav.title = plural(pending, 'conteo de caja sin revisar', 'conteos de caja sin revisar'); }
    const button = byId('stockCountBtnBadge');
    if (button) { button.textContent = pending; button.hidden = !pending; }
  };

  window.onStockCountActivity = (activity) => {
    if (activity?.kind !== 'stock_count' || !canReview()) return;
    toast(`${activity.title}: ${activity.body}`);
    window.refreshStockCountBadge();
    if (byId('stockCountReportsModal')?.classList.contains('show') && !DETAIL) openReports();
    if (CURRENT_VIEW === 'inventarios') loadInventarios();
  };

  function reportsListHtml() {
    if (!REPORTS.length) {
      return '<div class="sc-empty">Aún no hay conteos de caja. Cuando una caja guarde uno, aparecerá aquí y te llegará el aviso.</div>';
    }
    const branches = [...new Map(REPORTS.map((report) => [String(report.branchId), report.branchName]))];
    const shown = REPORTS.filter((report) => !BRANCH_FILTER || String(report.branchId) === BRANCH_FILTER);
    const filter = branches.length > 1 ? `<select id="scBranchFilter" class="sc-branch-filter" aria-label="Sucursal">
      <option value="">Todas las sucursales</option>
      ${branches.map(([id, name]) => `<option value="${id}" ${BRANCH_FILTER === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
    </select>` : '';
    return `${filter}<div class="sc-reports">${shown.map((report) => `
      <button type="button" class="sc-report ${report.reviewedAt ? '' : 'is-new'}" data-report="${report.id}">
        <span class="sc-report-main">
          <b>${esc(report.branchName)}${report.reviewedAt ? '' : ' <em>Nuevo</em>'}</b>
          <small>${esc(dateTime(report.createdAt))} · ${esc(report.countedByName)} · ${report.itemsCounted} de ${report.itemsTotal} contados</small>
        </span>
        <span class="sc-report-figures">
          ${report.itemsMissing ? `<span class="sc-diff is-short">${report.itemsMissing} faltan · ${fmtMoney(report.shortageValue)}</span>` : ''}
          ${report.itemsSurplus ? `<span class="sc-diff is-over">${report.itemsSurplus} sobran · ${fmtMoney(report.surplusValue)}</span>` : ''}
          ${!report.itemsMissing && !report.itemsSurplus ? '<span class="sc-diff is-ok">Todo cuadra</span>' : ''}
        </span>
        <i class="ph-bold ph-caret-right"></i>
      </button>`).join('')}</div>`;
  }

  function reportDetailHtml() {
    const report = DETAIL;
    const differences = report.items.filter((item) => item.diff !== 0);
    const shown = sortedByDifference(ONLY_DIFF && differences.length ? differences : report.items);
    return `<div class="sc-detail">
      <button type="button" class="btn btn-ghost btn-sm" data-list><i class="ph-bold ph-arrow-left"></i> Todos los conteos</button>
      <h4>${esc(report.branchName)} · ${esc(dateTime(report.createdAt))}</h4>
      <p class="hint">Contó ${esc(report.countedByName)} · ${report.itemsCounted} de ${report.itemsTotal} artículos</p>
      ${report.note ? `<p class="sc-note-shown"><i class="ph-bold ph-note-pencil"></i> ${esc(report.note)}</p>` : ''}
      <div class="sc-stats">
        <div><b>${report.itemsCounted}</b><span>contados</span></div>
        <div class="is-short"><b>${report.itemsMissing}</b><span>faltan · ${fmtMoney(report.shortageValue)}</span></div>
        <div class="is-over"><b>${report.itemsSurplus}</b><span>sobran · ${fmtMoney(report.surplusValue)}</span></div>
      </div>
      <div class="sc-detail-tools">
        ${differences.length ? `<label><input type="checkbox" id="scOnlyDiff" ${ONLY_DIFF ? 'checked' : ''}> Sólo con diferencia</label>` : '<span class="sc-diff is-ok">Todo cuadra</span>'}
        <button type="button" class="btn btn-ghost btn-sm" data-download><i class="ph-bold ph-download-simple"></i> Descargar reporte</button>
        <button type="button" class="btn btn-ghost btn-sm" data-inventory="${report.branchId}"><i class="ph-bold ph-package"></i> Ver en Inventarios</button>
      </div>
      <div class="sc-table-wrap"><table class="sc-table">
        <thead><tr><th>Artículo</th><th class="num">Sistema</th><th class="num">Contado</th><th class="num">Diferencia</th></tr></thead>
        <tbody>${reportRows(shown)}</tbody>
      </table></div>
      <p class="hint">Las existencias de la sucursal se ajustaron con este conteo; cada ajuste queda en Inventarios → Movimientos. Si una cantidad se capturó mal, corrígela en Stock por sucursal → Ajustar.</p>
    </div>`;
  }

  // Reporte del conteo para auditar (abre en Excel).
  function downloadReport(report) {
    // Un texto que empiece como fórmula no debe ejecutarse al abrirlo en Excel.
    const cell = (value) => {
      const text = String(value ?? '');
      return `"${(typeof value === 'string' && /^[=+\-@]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
    };
    const rows = [
      ['Conteo de inventario', report.id], ['Sucursal', report.branchName], ['Cajero', report.countedByName],
      ['Fecha y hora', new Date(report.createdAt).toLocaleString('es-MX', { timeZone: businessTimeZone() })],
      ['Nota', report.note], [],
      ['Artículo', 'Categoría', 'Unidad', 'Sistema', 'Contado', 'Diferencia', 'Quedó en', 'Valor de la diferencia'],
      ...sortedByDifference(report.items).map((item) => [item.name, item.category, item.unit, item.system, item.physical, item.diff,
        item.after ?? item.physical, Number((item.diff * (item.unitCost || 0)).toFixed(2))]),
    ];
    const blob = new Blob([`\ufeff${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `conteo-${report.id}-${report.branchName.replace(/[^\p{L}\p{N}]+/gu, '-')}-${report.createdAt.slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  const renderReports = () => { byId('stockCountReportsBody').innerHTML = DETAIL ? reportDetailHtml() : reportsListHtml(); };

  async function openReports() {
    DETAIL = null;
    byId('stockCountReportsBody').innerHTML = '<div class="sc-empty">Cargando…</div>';
    openModal('stockCountReportsModal');
    try { REPORTS = await api('/api/stock-counts/reports'); renderReports(); } catch (error) { toast(error.message, true); closeModal('stockCountReportsModal'); }
  }

  document.addEventListener('click', async (event) => {
    if (event.target.closest('#invCashierCountsBtn')) { await openReports(); return; }
    if (event.target.closest('#stockCountReportsClose')) { closeModal('stockCountReportsModal'); return; }
    const inside = event.target.closest('#stockCountReportsBody button');
    if (!inside) return;
    const d = inside.dataset;
    try {
      if (d.report) {
        DETAIL = await api(`/api/stock-counts/reports/${d.report}`);
        ONLY_DIFF = true;
        renderReports();
        if (!DETAIL.reviewedAt) {
          await api(`/api/stock-counts/reports/${d.report}/review`, json());
          const listed = REPORTS.find((report) => report.id === DETAIL.id);
          if (listed) listed.reviewedAt = new Date().toISOString();
          await window.refreshStockCountBadge();
        }
      } else if (d.list !== undefined) { DETAIL = null; renderReports(); }
      else if (d.download !== undefined) downloadReport(DETAIL);
      else if (d.inventory) {
        closeModal('stockCountReportsModal');
        INV_BRANCH = String(d.inventory);
        INV_PAGE = 1;
        await loadInventarios();
      }
    } catch (error) { toast(error.message, true); }
  });

  document.addEventListener('change', (event) => {
    if (event.target.id === 'scBranchFilter') { BRANCH_FILTER = event.target.value; renderReports(); return; }
    if (event.target.id !== 'scOnlyDiff') return;
    ONLY_DIFF = event.target.checked;
    renderReports();
  });
})();
