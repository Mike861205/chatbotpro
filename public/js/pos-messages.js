// Módulo Mensajes en caja (panel): programar los recordatorios y ver quién los confirmó.
(() => {
  const { AREAS, ticket, clock, localClock } = window.PosMessageTicket;
  const DAYS = [[1, 'Lun', 'lunes'], [2, 'Mar', 'martes'], [3, 'Mié', 'miércoles'], [4, 'Jue', 'jueves'], [5, 'Vie', 'viernes'], [6, 'Sáb', 'sábado'], [0, 'Dom', 'domingo']];
  // Tareas comunes por área: un clic las agrega al mensaje.
  const IDEAS = {
    caja: ['Limpia la caja y el mostrador', 'Acomoda y rellena las bolsitas', 'Ten cambio suficiente', 'Revisa el rollo de tickets'],
    cocina: ['Evita el cruce de alimentos: separa crudos y cocidos', 'Limpia la cocina y las superficies', 'Cierne la freidora', 'Lávate las manos', 'Revisa la temperatura del refrigerador'],
    bodega: ['Acomoda la mercancía', 'Deja libres los pasillos', 'Rellena lo que falte en exhibición'],
    limpieza: ['Barre y trapea', 'Limpia los baños', 'Saca la basura', 'Limpia mesas y sillas'],
    sucursal: ['Revisa pisos, entrada y baños', 'Limpia lo que ve el cliente', 'Mantén el uniforme limpio'],
    cierre: ['Deja limpia tu área de trabajo', 'Apaga los equipos que no se usan', 'Revisa que puertas y caja queden seguras', 'Cierra las llaves de gas'],
    seguridad: ['Deja libre la salida de emergencia', 'Revisa que las puertas cierren bien', 'Guarda el efectivo que no necesites'],
    aviso: [],
  };
  const STATUS = {
    read: ['Confirmado', 'ph-check-circle'], missing: ['Sin confirmar', 'ph-warning-circle'], waiting: ['En espera', 'ph-hourglass-medium'], closed: ['Caja cerrada', 'ph-lock-key'],
  };

  let DATA = null; let TAB = 'mensajes'; let DAY = 1; let FOLLOW = null; let FOLLOW_DATE = ''; let DRAFT = null; let BUSY = false; let bound = false; let clockTimer = 0;
  const root = () => document.getElementById('posMessagesRoot');
  const dialog = () => document.getElementById('pmDialog');
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const weekday = (dateKey) => new Date(`${dateKey}T12:00:00Z`).getUTCDay();
  const today = () => businessIsoDate();
  const nowTime = () => new Intl.DateTimeFormat('en-GB', { timeZone: businessTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const shortDate = (dateKey) => new Date(`${dateKey}T12:00:00Z`).toLocaleDateString('es-MX', { timeZone: 'UTC', day: 'numeric', month: 'short' });
  const areaKeys = (keep) => Object.keys(AREAS).filter((key) => key !== 'cocina' || DATA.restaurant || keep === 'cocina');

  function daysText(days) {
    if (days.length === 7) return 'Todos los días';
    const key = [...days].sort().join('');
    if (key === '12345') return 'Lunes a viernes';
    if (key === '06') return 'Sábado y domingo';
    return DAYS.filter(([day]) => days.includes(day)).map(([, short]) => short).join(', ');
  }
  function branchesText(ids) {
    if (!ids.length) return 'Todas las cajas';
    const names = ids.map((id) => DATA.branches.find((branch) => branch.id === id)?.name).filter(Boolean);
    return names.length > 2 ? plural(names.length, 'sucursal', 'sucursales') : names.join(' y ') || 'Sucursal eliminada';
  }
  const datesText = (message) => (message.startDate && message.endDate ? `Del ${shortDate(message.startDate)} al ${shortDate(message.endDate)}`
    : message.startDate ? `Desde el ${shortDate(message.startDate)}` : message.endDate ? `Hasta el ${shortDate(message.endDate)}` : '');
  const switchHtml = (attrs, on, label) => `<label class="switch"><input type="checkbox" ${attrs} aria-label="${esc(label)}" ${on ? 'checked' : ''}><span class="track"></span></label>`;

  // ───────────────────────── El riel del día ─────────────────────────

  // Fecha de la próxima vez que cae el día elegido (hoy incluido), para respetar la vigencia.
  function dateFor(day) {
    const date = new Date(`${today()}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + ((day - date.getUTCDay() + 7) % 7));
    return date.toISOString().slice(0, 10);
  }

  function railHtml() {
    const date = dateFor(DAY);
    const isToday = date === today();
    const list = DATA.messages.filter((message) => message.active && message.days.includes(DAY) && !(message.startDate && date < message.startDate) && !(message.endDate && date > message.endDate));
    const byTime = new Map();
    list.forEach((message) => message.times.forEach((time) => { if (!byTime.has(time)) byTime.set(time, []); byTime.get(time).push(message); }));
    const times = [...byTime.keys()].sort();
    const current = nowTime();
    const next = isToday ? times.find((time) => time > current) : null;
    const marker = `<li class="pm-now"><span>Ahora</span><b>${clock(current)}</b></li>`;
    let placed = !isToday;
    const stops = times.map((time) => {
      const before = !placed && time > current ? (placed = true, marker) : '';
      return `${before}<li class="pm-stop ${isToday && time <= current ? 'past' : ''} ${time === next ? 'next' : ''}"><time>${clock(time)}</time>${byTime.get(time).map((message) => `<button type="button" class="pm-mini pm-${message.area}" data-pm-edit="${message.id}"><i class="ph-fill ${AREAS[message.area].icon}" aria-hidden="true"></i><b>${esc(message.title)}</b><span>${message.tasks.length ? plural(message.tasks.length, 'tarea', 'tareas') : 'Nota'}</span></button>`).join('')}</li>`;
    }).join('') + (placed ? '' : marker);
    return `<section class="pm-day ${DATA.paused ? 'paused' : ''}">
      <div class="pm-day-head"><h2>${isToday ? 'Hoy' : `El ${DAYS.find(([day]) => day === DAY)[2]}`} en tus cajas</h2>
        <div class="pm-week" role="group" aria-label="Ver otro día">${DAYS.map(([day, short, long]) => `<button type="button" data-pm-day="${day}" aria-label="${long}" aria-pressed="${day === DAY}" class="${day === DAY ? 'on' : ''}">${short}</button>`).join('')}</div></div>
      ${times.length ? `<ol class="pm-line" tabindex="0" aria-label="Mensajes en orden de hora">${stops}</ol>` : `<p class="pm-day-empty">No hay mensajes programados para este día.</p>`}
      ${DATA.paused ? '<p class="pm-day-paused"><i class="ph-bold ph-pause-circle"></i> Los mensajes están apagados: ninguna caja los recibe.</p>' : ''}
    </section>`;
  }

  // ───────────────────────── Lista ─────────────────────────

  function rowHtml(message) {
    const extra = [datesText(message), message.requireTasks ? 'Pide marcar las tareas' : ''].filter(Boolean);
    return `<li class="pm-row pm-${message.area} ${message.active ? '' : 'off'}">
      <div class="pm-row-when">${message.times.map((time) => `<b>${clock(time)}</b>`).join('')}</div>
      <div class="pm-row-main"><h3><i class="ph-fill ${AREAS[message.area].icon}" aria-hidden="true"></i> ${esc(message.title)}</h3>
        <p>${esc(message.tasks.length ? message.tasks.join('. ') : message.note)}</p>
        <ul class="pm-facts"><li>${daysText(message.days)}</li><li>${esc(branchesText(message.branches))}</li>${extra.map((text) => `<li>${esc(text)}</li>`).join('')}</ul></div>
      <div class="pm-row-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-pm-send="${message.id}"><i class="ph-bold ph-paper-plane-tilt"></i> Enviar ahora</button>
        <button type="button" class="pm-icon" data-pm-edit="${message.id}" title="Editar" aria-label="Editar ${esc(message.title)}"><i class="ph-bold ph-pencil-simple"></i></button>
        <button type="button" class="pm-icon" data-pm-copy="${message.id}" title="Duplicar" aria-label="Duplicar ${esc(message.title)}"><i class="ph-bold ph-copy"></i></button>
        <button type="button" class="pm-icon" data-pm-delete="${message.id}" title="Eliminar" aria-label="Eliminar ${esc(message.title)}"><i class="ph-bold ph-trash"></i></button>
        ${switchHtml(`data-pm-active="${message.id}"`, message.active, `Encender ${message.title}`)}
      </div></li>`;
  }

  const emptyHtml = () => `<section class="card pm-empty"><h2>Recuérdale a tu equipo lo que toca, a la hora que toca</h2>
    <p>Programa un mensaje y aparecerá en la pantalla de tus cajeros. Puedes empezar con estos cuatro y cambiarlos a tu gusto:</p>
    <ul><li><b>12:30 p.m.</b> Orden y limpieza de la caja</li><li><b>12:30 p.m.</b> ${DATA.restaurant ? 'Cocina: cruce de alimentos, limpieza y freidora' : 'Orden en la bodega'}</li><li><b>4:00 p.m.</b> Sucursal presentable</li><li><b>8:00 p.m.</b> Limpieza y seguridad antes del cierre</li></ul>
    <div class="pm-empty-actions"><button type="button" class="btn btn-primary" data-pm-starters><i class="ph-bold ph-sparkle"></i> Usar estos cuatro</button><button type="button" class="btn btn-ghost" data-pm-new><i class="ph-bold ph-plus"></i> Crear uno desde cero</button></div></section>`;

  function messagesTab() {
    if (!DATA.messages.length) return emptyHtml();
    const sorted = [...DATA.messages].sort((a, b) => a.times[0].localeCompare(b.times[0]) || a.id - b.id);
    return `${railHtml()}<section class="card pm-list"><h2>Todos los mensajes</h2><ul>${sorted.map(rowHtml).join('')}</ul></section>`;
  }

  // ───────────────────────── Seguimiento ─────────────────────────

  function followTab() {
    const head = `<div class="pm-follow-head"><label for="pmFollowDate">Día</label><input type="date" id="pmFollowDate" max="${today()}" value="${FOLLOW_DATE}"><button type="button" class="btn btn-ghost btn-sm" data-pm-refresh><i class="ph-bold ph-arrows-clockwise"></i> Actualizar</button></div>`;
    if (!FOLLOW) return `<section class="card">${head}<p class="pm-muted">Cargando…</p></section>`;
    if (!FOLLOW.rows.length) return `<section class="card">${head}<p class="pm-muted">Ese día todavía no hay mensajes enviados.</p></section>`;
    const all = FOLLOW.rows.flatMap((row) => row.branches);
    const read = all.filter((item) => item.status === 'read').length;
    const missing = all.filter((item) => item.status === 'missing').length;
    return `<section class="card">${head}<p class="pm-follow-sum"><b>${plural(read, 'mensaje confirmado', 'mensajes confirmados')}</b>${missing ? ` y <b class="bad">${missing} sin confirmar</b>` : ''}</p>
      <ul class="pm-follow">${FOLLOW.rows.map((row) => `<li class="pm-${row.area}"><div class="pm-follow-title"><time>${localClock(row.at)}</time><h3><i class="ph-fill ${(AREAS[row.area] || AREAS.aviso).icon}" aria-hidden="true"></i> ${esc(row.title)}</h3>${row.manual ? '<span class="pm-tag">Enviado a mano</span>' : ''}</div>
        <ul>${row.branches.map((item) => `<li class="${item.status}"><i class="ph-fill ${STATUS[item.status][1]}" aria-hidden="true"></i><b>${esc(item.branch)}</b><span>${item.reads.length ? item.reads.map((one) => `${esc(one.name)}, ${localClock(one.at)}${one.total ? ` (marcó ${one.done} de ${one.total})` : ''}`).join('<br>') : STATUS[item.status][0]}</span></li>`).join('') || '<li class="closed"><span>Sin cajas a las que enviarlo</span></li>'}</ul></li>`).join('')}</ul></section>`;
  }

  async function loadFollow() {
    const wanted = FOLLOW_DATE;
    FOLLOW = null; render();
    const data = await api(`/api/pos-messages/follow-up?date=${wanted}`);
    if (wanted !== FOLLOW_DATE) return; // ya eligió otro día
    FOLLOW = data;
    if (TAB === 'seguimiento') render();
  }

  // ───────────────────────── Pantalla ─────────────────────────

  function render() {
    const scroll = root().querySelector('.pm-line')?.scrollLeft;
    root().innerHTML = `<div class="pm-bar">
        <div class="pm-master ${DATA.paused ? '' : 'on'}">${switchHtml('id="pmMaster"', !DATA.paused, 'Mensajes en caja')}<div><b>${DATA.paused ? 'Mensajes apagados' : 'Mensajes encendidos'}</b><span>${DATA.cashiers ? `Los ven tus ${plural(DATA.cashiers, 'usuario cajero', 'usuarios cajeros')}` : 'Aún no tienes usuarios cajeros: créalos en Mi negocio'}</span></div></div>
        <div class="segmented" role="group" aria-label="Sección"><button type="button" data-pm-tab="mensajes" aria-pressed="${TAB === 'mensajes'}" class="${TAB === 'mensajes' ? 'on' : ''}">Mensajes</button><button type="button" data-pm-tab="seguimiento" aria-pressed="${TAB === 'seguimiento'}" class="${TAB === 'seguimiento' ? 'on' : ''}">Quién confirmó</button></div>
        <button type="button" class="btn btn-primary" data-pm-new><i class="ph-bold ph-plus"></i> Nuevo mensaje</button></div>
      ${TAB === 'mensajes' ? messagesTab() : followTab()}`;
    const line = root().querySelector('.pm-line');
    if (!line) return;
    if (scroll !== undefined) line.scrollLeft = scroll;
    else line.scrollLeft = Math.max(0, (line.querySelector('.pm-now')?.offsetLeft || 0) - 120);
  }

  /** Un cambio a la vez; cada respuesta trae el estado completo ya guardado. */
  async function change(path, options, done) {
    if (BUSY) return false;
    BUSY = true;
    try {
      DATA = await api(`/api/pos-messages${path}`, options);
      render();
      if (done) toast(done);
      return true;
    } catch (error) {
      if (dialog()?.open) document.getElementById('pmError').textContent = error.message;
      else { toast(error.message, true); render(); }
      return false;
    } finally { BUSY = false; }
  }

  // ───────────────────────── Editor ─────────────────────────

  function openEditor(message, isNew) {
    DRAFT = message ? JSON.parse(JSON.stringify(message)) : { area: 'caja', title: '', note: '', tasks: [''], times: ['12:30'], days: [0, 1, 2, 3, 4, 5, 6], branches: [], startDate: '', endDate: '', active: true, sound: true, requireTasks: false };
    if (isNew) delete DRAFT.id;
    if (!DRAFT.tasks.length) DRAFT.tasks = [''];
    DRAFT.allBranches = !DRAFT.branches.length;
    dialog()?.remove();
    const box = document.createElement('dialog');
    box.id = 'pmDialog';
    box.className = 'pm-dialog';
    box.setAttribute('aria-labelledby', 'pmDialogTitle');
    document.body.appendChild(box);
    box.innerHTML = `<form method="dialog" novalidate><header><h2 id="pmDialogTitle">${DRAFT.id ? 'Editar mensaje' : 'Nuevo mensaje'}</h2><button type="button" class="pm-icon" data-pm-close aria-label="Cerrar"><i class="ph-bold ph-x"></i></button></header>
      <div class="pm-editor"><div id="pmFields"></div><aside><h3>Así lo ve el cajero</h3><div id="pmPreview"></div></aside></div>
      <footer><p id="pmError" role="alert"></p><button type="button" class="btn btn-ghost" data-pm-close>Cancelar</button><button type="submit" class="btn btn-primary"><i class="ph-bold ph-floppy-disk"></i> Guardar mensaje</button></footer></form>`;
    box.addEventListener('close', () => box.remove());
    // Al corregir algo se quita el aviso de error anterior.
    box.addEventListener('input', (event) => { document.getElementById('pmError').textContent = ''; onDraftInput(event); });
    box.addEventListener('change', onDraftChange);
    box.addEventListener('click', onDraftClick);
    box.addEventListener('keydown', onDraftKey);
    box.querySelector('form').addEventListener('submit', (event) => { event.preventDefault(); save(); });
    renderFields();
    box.showModal();
    box.querySelector('#pmTitle').focus();
  }

  const check = (attrs, on, label) => `<label class="pm-check"><input type="checkbox" ${attrs} ${on ? 'checked' : ''}><span>${label}</span></label>`;

  function renderFields() {
    const d = DRAFT;
    const used = new Set(d.tasks.map((task) => task.trim().toLowerCase()));
    const ideas = (IDEAS[d.area] || []).filter((idea) => !used.has(idea.toLowerCase()) && (DATA.restaurant || !/gas/.test(idea)));
    const active = DATA.branches.filter((branch) => branch.active || d.branches.includes(branch.id));
    document.getElementById('pmFields').innerHTML = `
      <fieldset><legend>¿Para qué área es?</legend><div class="pm-areas">${areaKeys(d.area).map((key) => `<button type="button" class="pm-${key} ${d.area === key ? 'on' : ''}" data-pm-area="${key}" aria-pressed="${d.area === key}"><i class="ph-fill ${AREAS[key].icon}" aria-hidden="true"></i> ${AREAS[key].label}</button>`).join('')}</div></fieldset>
      <div class="pm-field"><label for="pmTitle">Título</label><input type="text" id="pmTitle" maxlength="${DATA.limits.title}" value="${esc(d.title)}" placeholder="Deja tu caja en orden"></div>
      <fieldset><legend>Tareas</legend><div class="pm-tasks">${d.tasks.map((task, index) => `<div><input type="text" data-pm-task-text="${index}" maxlength="${DATA.limits.task}" value="${esc(task)}" aria-label="Tarea ${index + 1}" placeholder="Escribe una tarea"><button type="button" class="pm-icon" data-pm-task-del="${index}" aria-label="Quitar tarea ${index + 1}"><i class="ph-bold ph-x"></i></button></div>`).join('')}</div>
        ${d.tasks.length < DATA.limits.tasks ? '<button type="button" class="pm-add" data-pm-task-add><i class="ph-bold ph-plus"></i> Agregar tarea</button>' : ''}
        ${ideas.length && d.tasks.length < DATA.limits.tasks ? `<div class="pm-ideas"><span>Ideas:</span>${ideas.map((idea) => `<button type="button" data-pm-idea="${esc(idea)}">${esc(idea)}</button>`).join('')}</div>` : ''}</fieldset>
      <div class="pm-field"><label for="pmNote">Nota (opcional)</label><textarea id="pmNote" rows="2" maxlength="${DATA.limits.note}" placeholder="Gracias por cuidar tu lugar de trabajo">${esc(d.note)}</textarea></div>
      <fieldset><legend>¿A qué hora?</legend><div class="pm-times">${d.times.map((time, index) => `<div><input type="time" data-pm-time="${index}" value="${esc(time)}" aria-label="Hora ${index + 1}">${d.times.length > 1 ? `<button type="button" class="pm-icon" data-pm-time-del="${index}" aria-label="Quitar hora ${index + 1}"><i class="ph-bold ph-x"></i></button>` : ''}</div>`).join('')}${d.times.length < DATA.limits.times ? '<button type="button" class="pm-add" data-pm-time-add><i class="ph-bold ph-plus"></i> Otra hora</button>' : ''}</div></fieldset>
      <fieldset><legend>¿Qué días?</legend><div class="pm-week">${DAYS.map(([day, short, long]) => `<button type="button" data-pm-weekday="${day}" aria-label="${long}" aria-pressed="${d.days.includes(day)}" class="${d.days.includes(day) ? 'on' : ''}">${short}</button>`).join('')}</div>
        <div class="pm-quick"><button type="button" data-pm-days="0123456">Todos</button><button type="button" data-pm-days="12345">Lunes a viernes</button><button type="button" data-pm-days="06">Fin de semana</button></div></fieldset>
      ${active.length ? `<fieldset><legend>¿En qué cajas?</legend>${check('id="pmAllBranches"', d.allBranches, 'Todas las cajas')}${d.allBranches ? '' : `<div class="pm-branches">${active.map((branch) => check(`data-pm-branch="${branch.id}"`, d.branches.includes(branch.id), esc(branch.name))).join('')}</div>`}</fieldset>` : ''}
      <fieldset><legend>Opciones</legend>${check('id="pmSound"', d.sound, 'Tocar una campanita al aparecer')}${check('id="pmRequire"', d.requireTasks, 'El cajero debe marcar todas las tareas para cerrarlo')}
        <div class="pm-dates"><div class="pm-field"><label for="pmStart">Desde (opcional)</label><input type="date" id="pmStart" value="${d.startDate}"></div><div class="pm-field"><label for="pmEnd">Hasta (opcional)</label><input type="date" id="pmEnd" value="${d.endDate}"></div></div></fieldset>`;
    renderPreview();
  }

  function renderPreview() {
    const tasks = DRAFT.tasks.map((task) => task.trim()).filter(Boolean);
    const time = DRAFT.times.find(Boolean);
    document.getElementById('pmPreview').innerHTML = `<div class="pm-rail" data-count="1">${ticket({ ...DRAFT, title: DRAFT.title.trim() || 'Título del mensaje', tasks, note: DRAFT.note.trim() }, { when: time ? clock(time) : '' })}</div>`;
  }

  function onDraftInput(event) {
    const { target } = event;
    if (target.id === 'pmTitle') DRAFT.title = target.value;
    else if (target.id === 'pmNote') DRAFT.note = target.value;
    else if (target.id === 'pmStart') DRAFT.startDate = target.value;
    else if (target.id === 'pmEnd') DRAFT.endDate = target.value;
    else if (target.dataset.pmTaskText) DRAFT.tasks[Number(target.dataset.pmTaskText)] = target.value;
    else if (target.dataset.pmTime) DRAFT.times[Number(target.dataset.pmTime)] = target.value;
    else return;
    renderPreview();
  }

  function onDraftChange({ target }) {
    if (target.id === 'pmSound') DRAFT.sound = target.checked;
    else if (target.id === 'pmRequire') DRAFT.requireTasks = target.checked;
    else if (target.id === 'pmAllBranches') { DRAFT.allBranches = target.checked; renderFields(); document.getElementById('pmAllBranches').focus(); }
    else if (target.dataset.pmBranch) {
      const id = Number(target.dataset.pmBranch);
      DRAFT.branches = target.checked ? [...DRAFT.branches, id] : DRAFT.branches.filter((item) => item !== id);
    }
  }

  function addTask(text = '') {
    if (DRAFT.tasks.length >= DATA.limits.tasks && !DRAFT.tasks.some((task) => !task.trim())) return;
    const empty = DRAFT.tasks.findIndex((task) => !task.trim());
    if (empty >= 0) DRAFT.tasks[empty] = text; else DRAFT.tasks.push(text);
    const index = empty >= 0 ? empty : DRAFT.tasks.length - 1;
    renderFields();
    if (!text) document.querySelector(`[data-pm-task-text="${index}"]`)?.focus();
  }

  function onDraftKey(event) {
    // Enter en una tarea pasa a la siguiente en vez de guardar el mensaje a medias.
    if (event.key !== 'Enter' || !event.target.dataset.pmTaskText) return;
    event.preventDefault();
    if (event.target.value.trim()) addTask();
  }

  function onDraftClick(event) {
    const button = event.target.closest('button');
    if (!button) return;
    const d = button.dataset;
    if ('pmClose' in d) return dialog().close();
    if (d.pmArea) DRAFT.area = d.pmArea;
    else if ('pmTaskAdd' in d) return addTask();
    else if (d.pmIdea) return addTask(d.pmIdea);
    else if (d.pmTaskDel) { DRAFT.tasks.splice(Number(d.pmTaskDel), 1); if (!DRAFT.tasks.length) DRAFT.tasks = ['']; }
    else if ('pmTimeAdd' in d) DRAFT.times.push('');
    else if (d.pmTimeDel) DRAFT.times.splice(Number(d.pmTimeDel), 1);
    else if (d.pmWeekday) { const day = Number(d.pmWeekday); DRAFT.days = DRAFT.days.includes(day) ? DRAFT.days.filter((item) => item !== day) : [...DRAFT.days, day]; }
    else if (d.pmDays) DRAFT.days = [...d.pmDays].map(Number);
    else return;
    renderFields();
    // Al redibujar se pierde el foco: se devuelve a donde estaba quien navega con teclado.
    const same = d.pmArea ? `[data-pm-area="${d.pmArea}"]` : d.pmWeekday ? `[data-pm-weekday="${d.pmWeekday}"]` : d.pmDays ? `[data-pm-days="${d.pmDays}"]` : 'pmTimeAdd' in d ? `[data-pm-time="${DRAFT.times.length - 1}"]` : '[data-pm-task-text="0"]';
    document.querySelector(`#pmDialog ${same}`)?.focus();
  }

  async function save() {
    document.getElementById('pmError').textContent = '';
    if (!DRAFT.allBranches && !DRAFT.branches.length) { document.getElementById('pmError').textContent = 'Elige al menos una sucursal'; return; }
    const { id, allBranches, ...body } = DRAFT;
    if (allBranches) body.branches = [];
    if (await change(id ? `/${id}` : '', json(id ? 'PUT' : 'POST', body), 'Mensaje guardado')) dialog()?.close();
  }

  // ───────────────────────── Eventos ─────────────────────────

  async function onClick(event) {
    const button = event.target.closest('button');
    if (!button || !DATA) return;
    const d = button.dataset;
    const find = (id) => DATA.messages.find((message) => message.id === Number(id));
    if (d.pmTab) { TAB = d.pmTab; render(); if (TAB === 'seguimiento') await loadFollow().catch((error) => toast(error.message, true)); }
    else if (d.pmDay) { DAY = Number(d.pmDay); render(); root().querySelector(`[data-pm-day="${DAY}"]`)?.focus(); }
    else if ('pmNew' in d) openEditor(null, true);
    else if ('pmStarters' in d) await change('/starters', json('POST'), 'Mensajes creados');
    else if ('pmRefresh' in d) await loadFollow().catch((error) => toast(error.message, true));
    else if (d.pmEdit) openEditor(find(d.pmEdit));
    else if (d.pmCopy) { const message = find(d.pmCopy); openEditor({ ...message, title: `${message.title} (copia)`.slice(0, DATA.limits.title) }, true); }
    else if (d.pmSend) {
      const message = find(d.pmSend);
      if (await askConfirm('¿Enviar ahora?', `«${message.title}» aparecerá en este momento en ${message.branches.length ? branchesText(message.branches) : 'todas tus cajas'}.`, { yesLabel: '<i class="ph-bold ph-paper-plane-tilt"></i> Enviar ahora', tone: 'primary', icon: 'ph-paper-plane-tilt' })) await change(`/${message.id}/send`, json('POST'), 'Mensaje enviado a las cajas');
    } else if (d.pmDelete) {
      const message = find(d.pmDelete);
      if (await askConfirm('¿Eliminar mensaje?', `«${message.title}» dejará de aparecer en las cajas. Las confirmaciones anteriores se conservan.`)) await change(`/${message.id}`, { method: 'DELETE' }, 'Mensaje eliminado');
    }
  }

  async function onChange({ target }) {
    if (target.id === 'pmMaster') await change('/paused', json('PUT', { paused: !target.checked }), target.checked ? 'Mensajes encendidos' : 'Mensajes apagados');
    else if (target.dataset.pmActive) await change(`/${target.dataset.pmActive}/active`, json('PATCH', { active: target.checked }), target.checked ? 'Mensaje encendido' : 'Mensaje apagado');
    else if (target.id === 'pmFollowDate' && target.value) { FOLLOW_DATE = target.value; await loadFollow().catch((error) => toast(error.message, true)); }
  }

  window.loadPosMessages = async () => {
    if (!bound) { bound = true; root().addEventListener('click', onClick); root().addEventListener('change', onChange); }
    DATA = await api('/api/pos-messages');
    DAY = weekday(today());
    FOLLOW_DATE = today();
    render();
    if (TAB === 'seguimiento') await loadFollow();
    // La marca «Ahora» avanza sola mientras el módulo está a la vista.
    clearInterval(clockTimer);
    clockTimer = setInterval(() => {
      if (CURRENT_VIEW !== 'mensajes-caja') { clearInterval(clockTimer); return; }
      const line = root().querySelector('.pm-day');
      if (line && !document.hidden && !line.contains(document.activeElement)) { const scroll = line.querySelector('.pm-line')?.scrollLeft || 0; line.outerHTML = railHtml(); const next = root().querySelector('.pm-line'); if (next) next.scrollLeft = scroll; }
    }, 60 * 1000);
  };
})();
