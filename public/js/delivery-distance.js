/* ===== Mi chatbot → Servicio a domicilio: elegir método (zonas con costo fijo | costo por distancia) y configurar el segundo ===== */
(() => {
  const el = (id) => document.getElementById(id);
  const COLORS = ['#2563eb', '#e8590c', '#0b8f6a', '#c2255c', '#7c3aed', '#c27c00', '#0e7c99', '#5c6b1f'];
  const FACTOR = { road: 1.3, straight: 1 }; // sólo para dibujar los círculos; el costo lo calcula el servidor
  const blank = () => ({ measure: 'road', tiers: [{ upTo: 3, fee: 50 }, { upTo: 4, fee: 60 }], tables: [], branches: [], areas: [] });
  let DRAFT = blank();
  let SAVED = JSON.stringify(DRAFT);
  let VIEW = 'zones';
  let TABLE = 'general';
  let TOOL = { type: 'none' };
  let TEST = null;
  let MAP = null;
  let LAYER = null;
  let SAVING = false;
  let testRun = 0;

  const dirty = () => JSON.stringify(DRAFT) !== SAVED;
  const activeMode = () => (SETTINGS?.delivery_mode === 'distance' ? 'distance' : 'zones');
  const branchList = () => BRANCHES.filter((branch) => Number(branch.active) !== 0);
  const located = (id) => DRAFT.branches.find((branch) => branch.id === Number(id));
  const nameOf = (id) => BRANCHES.find((branch) => Number(branch.id) === Number(id))?.name || located(id)?.name || 'Sucursal';
  const colorOf = (id) => COLORS[Math.max(0, BRANCHES.map((branch) => Number(branch.id)).sort((a, b) => a - b).indexOf(Number(id))) % COLORS.length];
  // Cada sucursal cobra con el tabulador al que está ligada; si no está en ninguno, con el general.
  const tableOf = (id) => DRAFT.tables.find((table) => table.branchIds.includes(Number(id))) || null;
  const tiersFor = (id) => tableOf(id)?.tiers || DRAFT.tiers;
  const lastKm = (branch) => Number(tiersFor(branch.id).at(-1)?.upTo) || 1;
  const circleKm = (branch) => (branch.coverage?.type === 'circle' ? branch.coverage.km : lastKm(branch));
  const metersOf = (value) => (value / FACTOR[DRAFT.measure]) * 1000;
  const round1 = (value) => Math.round(value * 10) / 10;
  /** Punto a `meters` del centro hacia `degrees` (0 = norte, 90 = este). */
  const pointAt = (branch, meters, degrees) => {
    const angle = (degrees * Math.PI) / 180;
    return [branch.lat + (meters * Math.cos(angle)) / 111195, branch.lng + (meters * Math.sin(angle)) / (111195 * Math.cos((branch.lat * Math.PI) / 180))];
  };
  const circlePoints = (branch, count) => Array.from({ length: count }, (_, index) => pointAt(branch, metersOf(circleKm(branch)), (index * 360) / count));
  const coverageLabel = (branch) => (branch.coverage?.type === 'shape' ? 'Área con forma libre' : `Área en círculo de ${circleKm(branch)} km`);
  const km = (value) => (value === '' || value === null || value === undefined ? '…' : String(value));

  function load() {
    if (!dirty()) {
      let stored = null;
      try { stored = JSON.parse(SETTINGS?.delivery_distance_json || 'null'); } catch { /* se empieza de cero */ }
      DRAFT = { ...blank(), ...(stored || {}) };
      // Lo guardado antes de los tabuladores: cada «tabla propia» pasa a ser el tabulador de su sucursal.
      if (!Array.isArray(stored?.tables)) DRAFT.tables = DRAFT.branches.filter((branch) => Array.isArray(branch.tiers)).map((branch) => ({ id: `branch-${branch.id}`, name: branch.name || nameOf(branch.id), branchIds: [branch.id], tiers: branch.tiers }));
      DRAFT.branches.forEach((branch) => { delete branch.tiers; });
      TABLE = 'general';
      SAVED = JSON.stringify(DRAFT);
      VIEW = activeMode();
    }
    render();
  }

  /* ---------- Pantalla ---------- */
  function render() {
    renderMethod();
    renderBranches();
    renderTiers();
    renderTool();
    renderSave();
    drawMap();
  }

  function renderMethod() {
    const mode = activeMode();
    el('deliveryMethodTabs').querySelectorAll('button').forEach((button) => {
      const selected = button.dataset.method === VIEW;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
      button.querySelector('.dd-inuse').hidden = button.dataset.method !== mode;
    });
    el('deliveryZonesPane').hidden = VIEW !== 'zones';
    el('deliveryDistancePane').hidden = VIEW !== 'distance';
    const using = VIEW === mode;
    el('deliveryMethodStatus').className = `dd-status ${using ? 'is-on' : ''}`;
    el('deliveryMethodStatus').innerHTML = using
      ? `<span><i class="ph-bold ph-check-circle"></i> Tus pedidos cobran el envío con este método.</span>`
      : `<span><i class="ph-bold ph-info"></i> Puedes configurarlo con calma: tus pedidos siguen usando «${mode === 'zones' ? 'Zonas con costo fijo' : 'Costo por distancia'}».</span>
        <button type="button" class="btn btn-primary" id="deliveryMethodUse">Usar este método</button>`;
  }

  function renderBranches() {
    const branches = branchList();
    el('ddBranches').innerHTML = branches.length ? branches.map((branch) => {
      const pin = located(branch.id);
      const placing = TOOL.type === 'pin' && TOOL.branchId === Number(branch.id);
      const areas = DRAFT.areas.filter((area) => area.branchId === Number(branch.id));
      return `<div class="dd-branch" style="--dd:${colorOf(branch.id)}">
        <div class="dd-branch-head"><span class="dd-dot"></span><div><b>${esc(branch.name)}</b><small>${pin ? coverageLabel(pin) : 'Falta ubicarla en el mapa'}${DRAFT.tables.length ? ` · ${esc(tableOf(branch.id)?.name || 'Tabulador general')}` : ''}</small></div>
          ${pin ? `<button type="button" class="btn btn-primary" data-dd-adjust="${branch.id}">Ajustar área</button>` : ''}<button type="button" class="btn ${pin ? 'btn-ghost' : 'btn-primary'}" data-dd-pin="${branch.id}">${placing ? 'Cancelar' : pin ? 'Mover' : 'Ubicar'}</button></div>
        ${pin ? `<div class="dd-areas">${areas.map((area) => `<div class="dd-area"><input type="text" maxlength="60" value="${esc(area.name)}" data-dd-area-name="${esc(area.id)}" aria-label="Nombre de la zona"><button type="button" class="btn btn-danger btn-icon" data-dd-area-del="${esc(area.id)}" title="Quitar zona" aria-label="Quitar ${esc(area.name)}"><i class="ph-bold ph-trash"></i></button></div>`).join('')}
          <button type="button" class="dd-link" data-dd-area="${branch.id}"><i class="ph-bold ph-polygon"></i> ${areas.length ? 'Agregar otra zona extra' : 'Agregar una zona extra (opcional)'}</button></div>` : ''}
      </div>`;
    }).join('') : emptyHTML('ph-storefront', 'Aún no tienes sucursales', 'Agrégalas en Mi negocio y vuelve aquí para ubicarlas.');
  }

  const currentTable = () => DRAFT.tables.find((table) => table.id === TABLE) || null;
  const tableTiers = () => currentTable()?.tiers || DRAFT.tiers;

  /** Pestañas de tabuladores y, del elegido, su nombre y las sucursales ligadas. */
  function renderTables() {
    const table = currentTable();
    const count = (id) => branchList().filter((branch) => (tableOf(branch.id)?.id || 'general') === id).length;
    const tab = (id, name) => `<button type="button" data-dd-table="${esc(id)}" aria-pressed="${TABLE === id}"><span>${esc(name)}</span><em>${count(id)}</em></button>`;
    el('ddTableTabs').innerHTML = `${tab('general', 'General')}${DRAFT.tables.map((item) => tab(item.id, item.name)).join('')}<button type="button" class="dd-new" data-dd-table-add="1"><i class="ph-bold ph-plus"></i> Nuevo tabulador</button>`;
    el('ddTableInfo').innerHTML = `${table ? `<div class="dd-table-name"><input type="text" id="ddTableName" maxlength="60" value="${esc(table.name)}" aria-label="Nombre del tabulador"><button type="button" class="btn btn-danger" data-dd-table-del="1"><i class="ph-bold ph-trash"></i> Eliminar</button></div>` : ''}
      <p class="dd-picks-title">${table ? 'Marca las sucursales que cobran con este tabulador' : 'Sucursales que cobran con el tabulador general'}</p>
      <div class="dd-picks">${branchList().map((branch) => {
        const own = tableOf(branch.id);
        const checked = (own?.id || 'general') === TABLE;
        // Del general no se «desmarca»: la sucursal sale de él al marcarla en otro tabulador.
        return `<label class="dd-pick${checked ? ' is-on' : ''}" style="--dd:${colorOf(branch.id)}"><input type="checkbox" data-dd-link="${branch.id}" ${checked ? 'checked' : ''} ${!table && checked ? 'disabled' : ''}><span class="dd-dot"></span><span><b>${esc(branch.name)}</b>${checked ? '' : `<small>Ahora en ${esc(own?.name || 'General')}</small>`}</span></label>`;
      }).join('')}</div>
      ${table && !count(table.id) ? '<p class="hint">Todavía no tiene sucursales: márcalas para que cobren con estos costos.</p>' : ''}`;
  }

  function renderTiers() {
    if (TABLE !== 'general' && !currentTable()) TABLE = 'general';
    renderTables();
    el('ddMeasure').value = DRAFT.measure;
    const tiers = tableTiers();
    el('ddTiers').innerHTML = `<div class="dd-tier dd-tier-head"><span>Desde</span><span>Hasta (km)</span><span>Costo</span><span></span></div>
      ${tiers.map((tier, index) => `<div class="dd-tier"><span class="dd-from">${index ? km(tiers[index - 1].upTo) : 0} km</span>
        <input type="number" inputmode="decimal" min="0.1" step="0.1" value="${esc(tier.upTo ?? '')}" data-dd-tier="${index}" data-field="upTo" aria-label="Hasta qué km llega el rango ${index + 1}">
        <input type="number" inputmode="decimal" min="0" step="0.01" value="${esc(tier.fee ?? '')}" data-dd-tier="${index}" data-field="fee" aria-label="Costo del rango ${index + 1}">
        <button type="button" class="btn btn-ghost btn-icon" data-dd-tier-del="${index}" title="Quitar rango" aria-label="Quitar rango ${index + 1}" ${tiers.length === 1 ? 'disabled' : ''}><i class="ph-bold ph-trash"></i></button></div>`).join('')}
      <div class="dd-tier-actions"><button type="button" class="btn btn-ghost" data-dd-tier-add="1"><i class="ph-bold ph-plus"></i> Agregar rango</button></div>
      <p class="hint" id="ddLimit"></p>`;
    renderLimit();
  }

  function renderLimit() {
    const tiers = tableTiers();
    if (el('ddLimit')) el('ddLimit').textContent = `A más de ${km(tiers[tiers.length - 1].upTo)} km se cobra este último costo si el cliente está dentro del área que ajustaste en el mapa. Fuera del área, el envío queda por confirmar.`;
  }

  function renderTool() {
    const box = el('ddTool');
    const testing = TOOL.type === 'test';
    if (TOOL.type === 'adjust') {
      const branch = located(TOOL.branchId);
      const shape = branch.coverage?.type === 'shape';
      box.innerHTML = `<div><b>Área que atiende ${esc(nameOf(branch.id))}</b><small>${shape ? 'Jala los puntos blancos para ampliar o recortar cada lado. Los puntos chicos agregan más detalle; doble clic en uno blanco lo quita.' : 'Jala un punto blanco para agrandar o achicar el círculo, o escribe los km.'}</small></div>
        <div class="dd-seg" role="group" aria-label="Forma del área"><button type="button" data-dd-shape="circle" aria-pressed="${!shape}"><i class="ph-bold ph-circle"></i> Círculo</button><button type="button" data-dd-shape="shape" aria-pressed="${shape}"><i class="ph-bold ph-polygon"></i> Forma libre</button></div>
        ${shape ? '<button type="button" class="btn btn-ghost" data-dd-redraw="1">Dibujar desde cero</button>' : `<label class="dd-km"><input type="number" id="ddCircleKm" inputmode="decimal" min="0.1" max="500" step="0.5" value="${circleKm(branch)}" aria-label="Tamaño del círculo en km"> km</label>`}
        <button type="button" class="btn btn-primary" data-dd-tool="none">Listo</button>`;
    } else if (TOOL.type === 'pin') {
      box.innerHTML = `<div><b>Toca el mapa donde está ${esc(nameOf(TOOL.branchId))}</b><small>Acércate para mayor precisión. También puedes pegar las coordenadas de Google Maps.</small></div>
        <form class="dd-coords" id="ddCoords"><input type="text" id="ddCoordsInput" placeholder="22.8909, -109.9124" aria-label="Coordenadas"><button class="btn btn-ghost">Ubicar ahí</button></form>
        <button type="button" class="btn btn-ghost" data-dd-tool="none">Cancelar</button>`;
    } else if (TOOL.type === 'draw') {
      box.innerHTML = `<div><b>Toca el contorno ${TOOL.target === 'coverage' ? 'del área que atiende' : 'de la zona extra que atiende'} ${esc(nameOf(TOOL.branchId))}</b><small>${TOOL.points.length < 3 ? `Llevas ${TOOL.points.length} de 3 puntos como mínimo.` : `${TOOL.points.length} puntos. Agrega más o termina.`} ${TOOL.target === 'coverage' ? '' : 'Esos pedidos siempre irán a esta sucursal.'}</small></div>
        <button type="button" class="btn btn-ghost" data-dd-undo="1" ${TOOL.points.length ? '' : 'disabled'}>Deshacer punto</button>
        <button type="button" class="btn btn-primary" data-dd-finish="1" ${TOOL.points.length < 3 ? 'disabled' : ''}>Terminar</button>
        <button type="button" class="btn btn-ghost" data-dd-tool="none">Cancelar</button>`;
    } else {
      let text = testing ? '<b>Toca el mapa donde estaría el cliente</b><small>Verás los km, el costo y la sucursal que lo atiende.</small>' : '<b>Prueba antes de usarlo</b><small>Simula la ubicación de un cliente y revisa cuánto se le cobraría.</small>';
      if (testing && TEST?.error) text = `<b class="dd-bad">${esc(TEST.error)}</b><small>Corrígelo y toca el mapa de nuevo.</small>`;
      if (testing && TEST?.quote) {
        const quote = TEST.quote;
        text = `<b>${quote.covered ? `Envío ${quote.fee ? fmtMoney(quote.fee) : 'gratis'}` : 'Envío por confirmar'}: ${quote.km} km, lo atiende ${esc(quote.branchName)}</b><small>${quote.areaName ? `Cae en «${esc(quote.areaName)}».` : quote.covered ? 'Está dentro de su área.' : 'Está fuera del área de todas tus sucursales.'}${quote.beyondTable ? ' Pasa de tu último rango, así que se cobra el último costo.' : ''} Toca otro punto para seguir probando.</small>`;
      }
      box.innerHTML = `<div>${text}</div><button type="button" class="btn btn-ghost" data-dd-tool="${testing ? 'none' : 'test'}" ${DRAFT.branches.length ? '' : 'disabled'}>${testing ? 'Terminar prueba' : 'Probar una ubicación'}</button>`;
    }
    box.classList.toggle('is-on', TOOL.type !== 'none');
    el('ddMap').classList.toggle('dd-picking', ['pin', 'draw', 'test'].includes(TOOL.type));
  }

  function renderSave() {
    const changed = dirty();
    el('ddSave').disabled = SAVING || !changed;
    el('ddSaveHint').textContent = changed ? 'Tienes cambios sin guardar.' : 'Todo está guardado.';
  }

  /* ---------- Mapa ---------- */
  function ensureMap() {
    if (MAP || !globalThis.L || el('deliveryDistancePane').hidden) return;
    MAP = L.map('ddMap').setView([23.6345, -102.5528], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap', maxZoom: 19 }).addTo(MAP);
    LAYER = L.layerGroup().addTo(MAP);
    MAP.on('click', (event) => onMapClick(event.latlng));
    // Al girar el teléfono o cambiar el ancho, Leaflet conserva el tamaño viejo si no se le avisa.
    new ResizeObserver(() => MAP.invalidateSize()).observe(el('ddMap'));
  }

  function drawMap() {
    if (!MAP) return;
    LAYER.clearLayers();
    const fixed = { interactive: false }; // el toque siempre llega al mapa
    for (const branch of DRAFT.branches) {
      const color = colorOf(branch.id);
      const shape = branch.coverage?.type === 'shape';
      // Anillos punteados = dónde cambia el costo; línea continua = hasta dónde atiende.
      for (const tier of tiersFor(branch.id)) {
        if (Number(tier.upTo) > 0 && (shape || Number(tier.upTo) < circleKm(branch))) L.circle([branch.lat, branch.lng], { ...fixed, radius: metersOf(Number(tier.upTo)), color, weight: 1, dashArray: '4,5', fill: false }).addTo(LAYER);
      }
      const editing = TOOL.type === 'adjust' && TOOL.branchId === branch.id;
      const style = { ...fixed, color, weight: editing ? 3 : 2, fillOpacity: editing ? 0.18 : 0.08 };
      const outline = (shape ? L.polygon(branch.coverage.points, style) : L.circle([branch.lat, branch.lng], { ...style, radius: metersOf(circleKm(branch)) })).addTo(LAYER);
      if (editing) (shape ? shapeHandles : circleHandles)(branch, outline, color);
    }
    for (const area of DRAFT.areas) L.polygon(area.points, { ...fixed, color: colorOf(area.branchId), weight: 2, fillOpacity: 0.22 }).addTo(LAYER);
    for (const branch of DRAFT.branches) {
      const icon = L.divIcon({ className: 'dd-pin', html: `<i class="ph-fill ph-map-pin" style="color:${colorOf(branch.id)}"></i><span>${esc(nameOf(branch.id))}</span>`, iconSize: [34, 34], iconAnchor: [17, 32] });
      const marker = L.marker([branch.lat, branch.lng], { icon, draggable: true, title: 'Arrastra para mover la sucursal' }).addTo(LAYER);
      marker.on('dragend', () => { const point = marker.getLatLng(); placeBranch(branch.id, point.lat, point.lng); });
      marker.on('click', () => (['none', 'adjust'].includes(TOOL.type) ? adjust(branch.id, false) : onMapClick(marker.getLatLng())));
    }
    if (TOOL.type === 'draw') {
      const color = colorOf(TOOL.branchId);
      TOOL.points.forEach((point) => L.circleMarker(point, { ...fixed, radius: 5, color, weight: 2, fillColor: '#fff', fillOpacity: 1 }).addTo(LAYER));
      if (TOOL.points.length > 1) (TOOL.points.length > 2 ? L.polygon : L.polyline)(TOOL.points, { ...fixed, color, weight: 2, dashArray: '6,6', fillOpacity: 0.18 }).addTo(LAYER);
    }
    if (TOOL.type === 'test' && TEST) L.circleMarker(TEST.point, { ...fixed, radius: 8, color: '#111827', weight: 3, fillColor: '#fde047', fillOpacity: 1 }).addTo(LAYER);
  }

  const handle = (point, color, small = false) => L.marker(point, {
    draggable: true, keyboard: false, zIndexOffset: 1000,
    icon: L.divIcon({ className: `dd-handle${small ? ' is-small' : ''}`, html: `<span style="--dd:${color}"></span>`, iconSize: [30, 30], iconAnchor: [15, 15] }),
  }).addTo(LAYER);

  function circleHandles(branch, outline, color) {
    const angles = [0, 90, 180, 270];
    const handles = angles.map((angle) => handle(pointAt(branch, metersOf(circleKm(branch)), angle), color));
    handles.forEach((marker, index) => {
      marker.on('drag', () => {
        const meters = MAP.distance([branch.lat, branch.lng], marker.getLatLng());
        const size = Math.min(500, Math.max(0.1, round1((meters * FACTOR[DRAFT.measure]) / 1000)));
        branch.coverage = { type: 'circle', km: size };
        outline.setRadius(metersOf(size));
        handles.forEach((other, at) => { if (at !== index) other.setLatLng(pointAt(branch, metersOf(size), angles[at])); });
        if (el('ddCircleKm')) el('ddCircleKm').value = size;
      });
      marker.on('dragend', render);
    });
  }

  function shapeHandles(branch, outline, color) {
    const { points } = branch.coverage;
    const follow = (marker, index) => {
      marker.on('drag', () => { const at = marker.getLatLng(); points[index()] = [at.lat, at.lng]; outline.setLatLngs(points); });
      marker.on('dragend', render);
    };
    points.forEach((point, index) => {
      const marker = handle(point, color);
      follow(marker, () => index);
      marker.on('dblclick', () => {
        if (points.length <= 3) { toast('El área necesita al menos 3 puntos', true); return; }
        points.splice(index, 1); render();
      });
    });
    if (points.length >= 200) return;
    points.forEach((point, index) => {
      const next = points[(index + 1) % points.length];
      const marker = handle([(point[0] + next[0]) / 2, (point[1] + next[1]) / 2], color, true);
      marker.on('dragstart', () => { const at = marker.getLatLng(); points.splice(index + 1, 0, [at.lat, at.lng]); });
      follow(marker, () => index + 1);
    });
  }

  /** Abre el área de una sucursal para editarla. `focus` acerca el mapa a ella. */
  function adjust(branchId, focus = true) {
    setTool({ type: 'adjust', branchId: Number(branchId) });
    if (focus) focusBranch(branchId);
  }

  function focusBranch(branchId) {
    const branch = located(branchId);
    if (!MAP || !branch) return;
    MAP.invalidateSize();
    MAP.fitBounds(L.latLngBounds(branch.coverage?.type === 'shape' ? branch.coverage.points : circlePoints(branch, 8)).pad(0.3), { maxZoom: 15 });
  }

  function fitMap() {
    if (!MAP) return;
    const points = [...DRAFT.branches.map((branch) => [branch.lat, branch.lng]), ...DRAFT.branches.flatMap((branch) => (branch.coverage?.type === 'shape' ? branch.coverage.points : circlePoints(branch, 8))), ...DRAFT.areas.flatMap((area) => area.points)];
    const bounds = L.latLngBounds(points.length ? points : DELIVERY_ZONES.flatMap((zone) => zone.points));
    if (bounds.isValid()) MAP.fitBounds(points.length ? bounds.pad(0.08) : bounds, { maxZoom: 14 });
  }

  function show() {
    if (VIEW !== 'distance') {
      ensureDeliveryZoneMap();
      setTimeout(() => { DELIVERY_ZONE_MAP?.invalidateSize(); fitDeliveryZonesBounds(); }, 80);
      return;
    }
    const first = !MAP;
    ensureMap();
    setTimeout(() => { MAP?.invalidateSize(); if (first) fitMap(); drawMap(); }, 80);
  }

  function onMapClick(point) {
    if (TOOL.type === 'pin') return placeBranch(TOOL.branchId, point.lat, point.lng);
    if (TOOL.type === 'draw') {
      if (TOOL.points.length >= 200) return undefined;
      TOOL.points.push([point.lat, point.lng]);
      renderTool(); drawMap();
    } else if (TOOL.type === 'test') runTest([point.lat, point.lng]);
    return undefined;
  }

  async function runTest(point) {
    const run = ++testRun;
    TEST = { point };
    drawMap();
    let result;
    try {
      result = { quote: await api('/api/settings/delivery-distance/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lat: point[0], lng: point[1], config: DRAFT }) }) };
    } catch (error) { result = { error: error.message }; }
    if (run !== testRun || TOOL.type !== 'test') return;
    TEST = { point, ...result };
    renderTool();
  }

  function placeBranch(id, lat, lng) {
    const current = located(id);
    if (current) {
      // La forma libre se mueve junto con su sucursal.
      if (current.coverage?.type === 'shape') current.coverage.points = current.coverage.points.map((point) => [point[0] + lat - current.lat, point[1] + lng - current.lng]);
      Object.assign(current, { lat, lng, name: nameOf(id) });
    } else DRAFT.branches.push({ id: Number(id), name: nameOf(id), lat, lng, coverage: null });
    // Recién ubicada, lo natural es ajustar hasta dónde llega.
    const placing = TOOL.type === 'pin';
    TOOL = { type: 'adjust', branchId: Number(id) };
    render();
    if (placing) focusBranch(id);
  }

  function setTool(tool) {
    TOOL = tool; TEST = null; testRun += 1;
    renderBranches(); renderTool(); drawMap();
    if (tool.type === 'draw') focusBranch(tool.branchId);
    if (tool.type === 'test') fitMap();
    if (tool.type !== 'none') el('ddMapCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* ---------- Guardar ---------- */
  async function put(values) {
    const fd = new FormData();
    Object.entries(values).forEach(([key, value]) => fd.append(key, value));
    await api('/api/settings', { method: 'PUT', body: fd });
    Object.assign(SETTINGS, values);
  }

  async function save(mode) {
    if (SAVING) return;
    const values = {};
    const snapshot = JSON.stringify(DRAFT);
    if (mode !== 'zones' && (mode || dirty())) values.delivery_distance_json = snapshot;
    if (mode) values.delivery_mode = mode;
    SAVING = true;
    renderSave();
    try {
      await put(values);
      if (values.delivery_distance_json) SAVED = snapshot;
      toast(mode === 'distance' ? 'Listo: tus pedidos cobran el envío por distancia' : mode === 'zones' ? 'Listo: tus pedidos cobran el envío por zonas' : 'Envío por distancia guardado');
    } catch (error) { toast(error.message, true); }
    SAVING = false;
    renderMethod(); renderSave();
  }

  /* ---------- Eventos ---------- */
  el('deliveryMethodTabs')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-method]');
    if (!button) return;
    VIEW = button.dataset.method;
    renderMethod();
    show();
  });
  el('deliveryMethodStatus')?.addEventListener('click', (event) => { if (event.target.closest('#deliveryMethodUse')) save(VIEW); });
  el('ddSave')?.addEventListener('click', () => save());
  const tablesChanged = () => { renderBranches(); renderTiers(); renderSave(); drawMap(); };
  el('ddTableTabs')?.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.ddTable) { TABLE = button.dataset.ddTable; renderTiers(); return; }
    if (DRAFT.tables.length >= 50) { toast('Puedes usar hasta 50 tabuladores', true); return; }
    let number = DRAFT.tables.length + 2;
    while (DRAFT.tables.some((table) => table.name === `Tabulador ${number}`)) number += 1;
    TABLE = `tab_${Date.now().toString(36)}`;
    // Empieza con los costos del general: casi siempre sólo cambian algunos.
    DRAFT.tables.push({ id: TABLE, name: `Tabulador ${number}`, branchIds: [], tiers: DRAFT.tiers.map((tier) => ({ ...tier })) });
    tablesChanged();
  });
  el('ddTableInfo')?.addEventListener('change', (event) => {
    const id = Number(event.target.dataset.ddLink);
    if (!id) return;
    DRAFT.tables.forEach((table) => { table.branchIds = table.branchIds.filter((item) => item !== id); });
    if (event.target.checked) currentTable()?.branchIds.push(id);
    tablesChanged();
  });
  el('ddTableInfo')?.addEventListener('input', (event) => {
    const table = currentTable();
    if (event.target.id !== 'ddTableName' || !table) return;
    table.name = event.target.value;
    // Sin volver a dibujar el campo, para no quitarle el cursor a quien escribe.
    el('ddTableTabs').querySelector('[aria-pressed="true"] span').textContent = table.name;
    renderBranches(); renderSave();
  });
  el('ddTableInfo')?.addEventListener('click', (event) => {
    if (!event.target.closest('[data-dd-table-del]')) return;
    DRAFT.tables = DRAFT.tables.filter((table) => table.id !== TABLE);
    TABLE = 'general';
    tablesChanged();
  });
  el('ddMeasure')?.addEventListener('change', (event) => { DRAFT.measure = event.target.value; renderSave(); drawMap(); });

  el('ddBranches')?.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const { ddPin, ddArea, ddAreaDel, ddAdjust } = button.dataset;
    if (ddAdjust) adjust(ddAdjust);
    if (ddPin) setTool(TOOL.type === 'pin' && TOOL.branchId === Number(ddPin) ? { type: 'none' } : { type: 'pin', branchId: Number(ddPin) });
    if (ddArea) setTool({ type: 'draw', branchId: Number(ddArea), points: [] });
    if (ddAreaDel) { DRAFT.areas = DRAFT.areas.filter((area) => area.id !== ddAreaDel); render(); }
  });
  el('ddBranches')?.addEventListener('input', (event) => {
    const area = DRAFT.areas.find((item) => item.id === event.target.dataset.ddAreaName);
    if (area) { area.name = event.target.value; renderSave(); }
  });

  el('ddTiers')?.addEventListener('input', (event) => {
    const tier = tableTiers()?.[Number(event.target.dataset.ddTier)];
    if (!tier) return;
    tier[event.target.dataset.field] = event.target.value === '' ? '' : Number(event.target.value);
    // Sólo se actualiza el «Desde» del siguiente renglón, para no quitarle el cursor a quien escribe.
    const next = el('ddTiers').querySelectorAll('.dd-from')[Number(event.target.dataset.ddTier) + 1];
    if (next && event.target.dataset.field === 'upTo') next.textContent = `${km(tier.upTo)} km`;
    renderLimit(); renderSave(); drawMap();
  });
  el('ddTiers')?.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const tiers = tableTiers();
    const { ddTierAdd, ddTierDel } = button.dataset;
    if (ddTierAdd) {
      if (tiers.length >= 20) { toast('Puedes usar hasta 20 rangos', true); return; }
      const last = tiers[tiers.length - 1];
      tiers.push({ upTo: Math.round((Number(last.upTo || 0) + 1) * 10) / 10, fee: '' });
    } else if (ddTierDel) tiers.splice(Number(ddTierDel), 1);
    renderTiers(); renderSave(); drawMap();
    if (ddTierAdd) el('ddTiers').querySelector(`[data-dd-tier="${tiers.length - 1}"][data-field="fee"]`)?.focus();
  });

  el('ddTool')?.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.ddTool) setTool({ type: button.dataset.ddTool });
    if (button.dataset.ddUndo) { TOOL.points.pop(); renderTool(); drawMap(); }
    if (button.dataset.ddShape) {
      const branch = located(TOOL.branchId);
      if (button.dataset.ddShape === 'shape' && branch.coverage?.type !== 'shape') branch.coverage = { type: 'shape', points: circlePoints(branch, 8) };
      if (button.dataset.ddShape === 'circle' && branch.coverage?.type === 'shape') branch.coverage = null;
      render(); focusBranch(branch.id);
    }
    if (button.dataset.ddRedraw) setTool({ type: 'draw', target: 'coverage', branchId: TOOL.branchId, points: [] });
    if (button.dataset.ddFinish && TOOL.target === 'coverage') {
      located(TOOL.branchId).coverage = { type: 'shape', points: TOOL.points };
      TOOL = { type: 'adjust', branchId: TOOL.branchId };
      render();
    } else if (button.dataset.ddFinish) {
      const count = DRAFT.areas.filter((area) => area.branchId === TOOL.branchId).length;
      DRAFT.areas.push({ id: `area_${Date.now()}`, name: `Zona ${nameOf(TOOL.branchId)}${count ? ` ${count + 1}` : ''}`.slice(0, 60), branchId: TOOL.branchId, color: colorOf(TOOL.branchId), points: TOOL.points });
      TOOL = { type: 'none' };
      render();
    }
  });
  el('ddTool')?.addEventListener('change', (event) => {
    if (event.target.id !== 'ddCircleKm') return;
    const size = round1(Number(event.target.value));
    if (size > 0 && size <= 500) located(TOOL.branchId).coverage = { type: 'circle', km: size };
    render(); focusBranch(TOOL.branchId);
  });
  el('ddTool')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const match = el('ddCoordsInput').value.match(/(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)/);
    if (!match || Math.abs(match[1]) > 90 || Math.abs(match[2]) > 180) { toast('Pega las coordenadas así: 22.8909, -109.9124', true); return; }
    placeBranch(TOOL.branchId, Number(match[1]), Number(match[2]));
  });

  window.DeliveryDistance = { load, show, branchesChanged: render };
})();
