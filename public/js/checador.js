/**
 * Reloj checador — panel del administrador.
 *
 * Carga perezosa: `window.loadChecador()` es el enganche que usa el router de
 * app.js. Reutiliza los helpers globales del panel (`api`, `toast`, `esc`,
 * `askConfirm`, `ME`) para no duplicar infraestructura.
 */
(() => {
  const $c = (selector) => document.querySelector(selector);
  const $$c = (selector) => [...document.querySelectorAll(selector)];
  // Una caja con el checador sólo consulta la distribución de horas de su sucursal.
  const cashierMode = () => typeof isCashierUser === 'function' && isCashierUser();
  const employeeViewMode = () => cashierMode() || (typeof ME !== 'undefined' && ME?.role === 'staff');

  const WEEKDAYS = [
    [1, 'Lunes'], [2, 'Martes'], [3, 'Miércoles'], [4, 'Jueves'],
    [5, 'Viernes'], [6, 'Sábado'], [0, 'Domingo'],
  ];
  const PUNCH_LABELS = {
    in: 'Entrada', out: 'Salida', break_start: 'Inicio de comida', break_end: 'Fin de comida',
  };
  const METHOD_LABELS = {
    pin: 'NIP', qr: 'Credencial QR', biometric: 'Biometría/FIDO2', device: 'Lector externo', manual: 'Manual', photo: 'Foto',
  };
  const PAY_TYPE_LABELS = {
    monthly: 'Mensual', biweekly: 'Quincenal', weekly: 'Semanal', daily: 'Por día', hourly: 'Por hora',
  };
  const STATUS_META = {
    antes_inicio: ['Antes del inicio', 'rest'],
    fuera_medicion: ['Fuera de medición', 'rest'],
    trabajado: ['Trabajado', 'ok'],
    falta: ['Falta', 'bad'],
    pendiente: ['Pendiente', 'rest'],
    sin_entrada: ['Sin entrada', 'warn'],
    descanso: ['Descanso', 'rest'],
    sin_horario: ['Sin horario', 'rest'],
    vacaciones: ['Vacaciones', 'info'],
    incapacidad: ['Incapacidad', 'info'],
    permiso_con_goce: ['Permiso con goce', 'info'],
    permiso_sin_goce: ['Permiso sin goce', 'warn'],
    festivo: ['Día festivo', 'info'],
    descanso_otorgado: ['Descanso', 'rest'],
    suspension: ['Suspensión', 'bad'],
  };

  let BASE = null;            // { config, branches, schedules, devices, incidence_types, timezone, today }
  let EMPLOYEES = [];
  let OVERVIEW = null;
  let ATTENDANCE = null;
  let PAYROLL = null;
  let PERIODS = [];
  let ADVANCES = [];
  let INCIDENCES = [];
  let TAB = 'board';
  let BOOTED = false;
  let RANGE = { preset: 'current', from: '', to: '' };
  let PAY_RANGE = { preset: 'current', from: '', to: '' };
  let SCHEDULE_DRAFT = [];
  let BADGE_EMPLOYEE = null;
  let LINK_DEVICE = null;
  let OPEN_PERIOD = null;
  let EMPLOYEE_PHOTO_DATA = '';
  let EMPLOYEE_CAMERA_STREAM = null;

  /* ═══════════ Formato ═══════════ */
  const currency = (value) => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(Number(value) || 0);
  const pad = (n) => String(n).padStart(2, '0');

  function hours(minutes) {
    const total = Math.round(Number(minutes) || 0);
    const sign = total < 0 ? '-' : '';
    const absolute = Math.abs(total);
    return `${sign}${Math.floor(absolute / 60)}:${pad(absolute % 60)}`;
  }

  function dayLabel(isoDate) {
    if (!isoDate) return '—';
    const date = new Date(`${isoDate}T12:00:00`);
    return date.toLocaleDateString('es-MX', { weekday: 'short', day: '2-digit', month: 'short' });
  }

  function timeLabel(value) {
    if (!value) return '—';
    return new Date(value).toLocaleTimeString('es-MX', {
      hour: '2-digit', minute: '2-digit', timeZone: BASE?.timezone || undefined,
    });
  }

  function dateTimeLabel(value) {
    if (!value) return '—';
    return new Date(value).toLocaleString('es-MX', {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: BASE?.timezone || undefined,
    });
  }

  function initials(name) {
    return String(name || '?').split(/\s+/).slice(0, 2).map((word) => word[0] || '').join('').toUpperCase();
  }

  function tenantSlug() {
    return String(ME?.tenant?.slug || '').trim();
  }

  function deviceLink(device) {
    return `${location.origin}/checador/${tenantSlug()}/${device.access_token}`;
  }

  function qrImage(data, size = 200) {
    return `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&margin=6&data=${encodeURIComponent(data)}`;
  }

  function emptyState(icon, title, text) {
    return `<div class="chk-empty"><i class="ph-bold ${icon}"></i><h4>${esc(title)}</h4><p>${esc(text)}</p></div>`;
  }

  /* ═══════════ Avance contra la jornada semanal ═══════════ */
  const PROGRESS_META = {
    pending: ['Por iniciar', 'info', 'ph-calendar-plus'],
    done: ['Jornada completa', 'ok', 'ph-seal-check'],
    ahead: ['Adelantado', 'ok', 'ph-trend-up'],
    on_track: ['En ritmo', 'info', 'ph-gauge'],
    behind: ['Atrasado', 'warn', 'ph-trend-down'],
    none: ['Sin meta', 'rest', 'ph-minus-circle'],
  };

  function formatDuration(minutes) {
    const total = Math.max(0, Math.round(Number(minutes) || 0));
    if (total < 60) return `${total} min`;
    const rest = total % 60;
    return rest ? `${Math.floor(total / 60)} h ${rest} min` : `${Math.floor(total / 60)} h`;
  }

  function pct(value) {
    const n = Math.round((Number(value) || 0) * 10) / 10;
    return `${Number.isInteger(n) ? n : n.toFixed(1)}%`;
  }

  /** Desglose de la meta y de las fechas que sí participan en el seguimiento. */
  function goalCalculation(progress) {
    if (employeeViewMode()) return '';
    const calculation = progress?.calculation;
    if (!calculation) return '';
    const formula = calculation.basis === 'weekly_daily'
      ? calculation.capped_to_period
        ? `Base semanal: ${hours(calculation.reference_weekly_minutes)} h ÷ ${calculation.reference_work_days} días. Se aplica el tope del periodo (${hours(calculation.period_minutes)} h); meta computable: ${hours(progress.goal_minutes)} h.`
        : `${hours(calculation.reference_weekly_minutes)} h semanales ÷ ${calculation.reference_work_days} días de referencia × ${calculation.goal_days} días computables = ${hours(progress.goal_minutes)} h.`
      : calculation.basis === 'period_goal' && calculation.period_minutes && calculation.period_work_days
      ? `${hours(calculation.period_minutes)} h ÷ ${calculation.period_work_days} días laborables del periodo × ${calculation.goal_days} días computables = ${hours(progress.goal_minutes)} h.`
      : `Meta proporcional al periodo de referencia del negocio: ${calculation.goal_days} días computables = ${hours(progress.goal_minutes)} h.`;
    return `<div class="chk-goal-calculation"><b>Cómo se calcula:</b> ${esc(formula)}
      ${calculation.basis === 'weekly_daily' ? `<span>Meta del periodo completo: ${hours(calculation.period_minutes)} h. El prorrateo semanal aplica al arranque parcial.</span>` : ''}
      <span>Periodo consultado: ${calculation.calendar_days} días calendario · ${calculation.period_work_days} laborables · ${calculation.period_rest_days} descansos${progress.work_days_per_week ? ' según el horario' : ' (sin horario: se usan días calendario)'}.</span>
      ${calculation.tracking_from ? `<span>Seguimiento: ${esc(dayLabel(calculation.tracking_from))} a ${esc(dayLabel(calculation.tracking_to))}, ambos incluidos · ${calculation.tracking_work_days} días laborables.</span>` : ''}
      ${calculation.excluded_start_work_days ? `<span>Se excluyen ${calculation.excluded_start_work_days} días laborables anteriores al inicio.</span>` : ''}
      ${calculation.excluded_incidence_work_days ? `<span>Se excluyen ${calculation.excluded_incidence_work_days} días de la meta por incidencias sin horas trabajadas.</span>` : ''}
      ${calculation.excluded_calendar_days ? `<span>El día 31 queda fuera de esta medición. Sus checadas se conservan para consulta${calculation.excluded_calendar_worked_minutes ? `: ${hours(calculation.excluded_calendar_worked_minutes)} h registradas que no se aplican a la meta` : ''}.</span>` : ''}
    </div>`;
  }

  /** Barra de progreso de horas trabajadas contra la meta, con la marca de «dónde debería ir hoy». */
  function progressBar(progress, { compact = false } = {}) {
    if (!progress || !progress.goal_minutes) return '';
    if (employeeViewMode()) return employeeProgressBar(progress);
    const [label, tone, icon] = PROGRESS_META[progress.status] || PROGRESS_META.none;
    const fill = Math.max(0, Math.min(100, progress.percent));
    const pace = Math.max(0, Math.min(100, progress.pace_percent));
    const showPace = pace > 0 && pace < 100 && progress.status !== 'done';
    const paceTitle = `Al cierre de hoy debería llevar ${hours(progress.pace_minutes)} h`;
    const detail = progress.status === 'pending'
      ? '<span><i class="ph-bold ph-calendar-plus"></i> El seguimiento aún no comienza.</span>'
      : progress.status === 'done'
      ? `<span><i class="ph-bold ph-confetti"></i> Jornada cubierta${progress.extra_minutes ? ` · ${hours(progress.extra_minutes)} h extra` : ''}</span>`
      : `<span><i class="ph-bold ph-hourglass-medium"></i> Faltan <b>${hours(progress.remaining_minutes)} h</b></span>
         ${progress.days_left ? `<span><i class="ph-bold ph-calendar-dots"></i> ≈ ${hours(progress.needed_per_day_minutes)} h/día en ${progress.days_left} día(s)</span>` : ''}
         ${showPace ? `<span><i class="ph-bold ph-flag-pennant"></i> ${esc(paceTitle)}</span>` : ''}`;
    return `<div class="chk-progress tone-${tone} ${compact ? 'compact' : ''}" style="--chk-fill:${fill}%;--chk-pace:${pace}%">
      <div class="chk-progress-top">
        <span class="chk-progress-value"><b>${hours(progress.worked_minutes)}</b><small> / ${hours(progress.goal_minutes)} h</small><em>${pct(progress.percent)}</em></span>
        <span class="chk-tag ${tone}"><i class="ph-bold ${icon}"></i> ${label}</span>
      </div>
      <div class="chk-progress-track" role="progressbar" aria-label="Horas trabajadas contra la meta"
        aria-valuemin="0" aria-valuemax="${progress.goal_minutes}" aria-valuenow="${Math.min(progress.worked_minutes, progress.goal_minutes)}"
        aria-valuetext="${hours(progress.worked_minutes)} de ${hours(progress.goal_minutes)} horas">
        <span class="chk-progress-fill"></span>
        ${showPace ? `<span class="chk-progress-pace" title="${esc(paceTitle)}"></span>` : ''}
      </div>
      ${compact ? '' : `<div class="chk-progress-foot">${detail}</div>`}
      ${compact ? '' : goalCalculation(progress)}
    </div>`;
  }

  function noticeChips(notices = []) {
    return notices.map((notice) => (
      `<span class="chk-notice ${esc(notice.tone)}"><i class="ph-bold ${esc(notice.icon || 'ph-info')}"></i> ${esc(notice.text)}</span>`
    )).join('');
  }

  function openModal(id) { $c(`#${id}`)?.classList.add('show'); }
  function closeModal(id) { $c(`#${id}`)?.classList.remove('show'); }

  function printDocument(title, body, extraCss = '') {
    const win = window.open('', '_blank', 'width=900,height=700');
    if (!win) { toast('Permite las ventanas emergentes para imprimir', true); return; }
    win.document.write(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8" /><title>${esc(title)}</title>
      <style>
        body{font-family:system-ui,sans-serif;color:#171c2e;padding:26px}
        h1{font-size:19px;margin-bottom:4px}h2{font-size:15px;margin:18px 0 8px}
        .meta{color:#5c6378;font-size:12px;margin-bottom:16px}
        table{width:100%;border-collapse:collapse;font-size:12px}
        th,td{border:1px solid #d9dee9;padding:6px 8px;text-align:left}
        th{background:#f3f5fa;font-weight:700}
        td.num,th.num{text-align:right}
        ${extraCss}
      </style></head><body>${body}</body></html>`);
    win.document.close();
    win.focus();
    // Imprimir hasta que carguen logos y fotos (con tope), para que no salgan en blanco.
    const pending = [...win.document.images].filter((image) => !image.complete)
      .map((image) => new Promise((resolve) => { image.onload = resolve; image.onerror = resolve; }));
    const fonts = win.document.fonts?.ready || Promise.resolve();
    Promise.race([Promise.all([...pending, fonts]), new Promise((resolve) => setTimeout(resolve, 4000))])
      .then(() => setTimeout(() => win.print(), 150));
  }

  function exportSheet(rows, sheetName, fileName) {
    if (!rows.length) { toast('No hay datos para exportar', true); return; }
    if (typeof XLSX === 'undefined') { toast('El exportador no está disponible', true); return; }
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), sheetName);
    XLSX.writeFile(book, fileName);
  }

  /* ═══════════ Carga de datos ═══════════ */
  function rangeQuery(range) {
    const params = new URLSearchParams();
    if (range.preset === 'custom') {
      if (!range.from || !range.to) return null;
      params.set('from', range.from);
      params.set('to', range.to);
    } else {
      params.set('preset', range.preset);
    }
    return params;
  }

  async function loadBase() {
    const [config, employees] = await Promise.all([
      api('/api/checador/config'),
      api('/api/checador/employees?include_inactive=1'),
    ]);
    BASE = config;
    EMPLOYEES = employees;
    if (!BOOTED) applyDefaultPeriod();
    renderTrackingNotice();
    fillSelectors();
  }

  async function loadBoard() {
    OVERVIEW = await api('/api/checador/overview');
    renderKpis();
    renderBoard();
  }

  async function loadAttendance() {
    const params = rangeQuery(RANGE);
    if (!params) { toast('Selecciona las dos fechas del rango', true); return; }
    params.set('group', employeeViewMode() ? 'day' : $c('#chkGroup').value);
    if ($c('#chkBranchFilter').value) params.set('branch_id', $c('#chkBranchFilter').value);
    if ($c('#chkEmployeeFilter').value) params.set('employee_id', $c('#chkEmployeeFilter').value);
    ATTENDANCE = await api(`/api/checador/reports/attendance?${params}`);
    if (RANGE.preset === 'current' && ATTENDANCE.measurement_period) RANGE.preset = ATTENDANCE.measurement_period;
    $$c('#chkPresets button').forEach((button) => button.classList.toggle('on', button.dataset.preset === RANGE.preset));
    renderTrackingNotice(ATTENDANCE.tracking, ATTENDANCE.measurement_period);
    if (employeeViewMode() && !$c('#chkEmployeeFilter').value) {
      // La caja no consulta el directorio de empleados: arma el filtro con el personal de su sucursal.
      EMPLOYEES = ATTENDANCE.rows.map((row) => ({ id: row.employee.id, name: row.employee.name, emp_code: row.employee.emp_code, active: 1 }));
      $c('#chkEmployeeFilter').innerHTML = employeeOptions('');
    }
    RANGE.from = ATTENDANCE.from;
    RANGE.to = ATTENDANCE.to;
    $c('#chkFrom').value = ATTENDANCE.from;
    $c('#chkTo').value = ATTENDANCE.to;
    renderAttendance();
  }

  async function loadPayroll() {
    const params = rangeQuery(PAY_RANGE);
    if (!params) { toast('Selecciona las dos fechas del periodo', true); return; }
    if ($c('#chkPayBranch').value) params.set('branch_id', $c('#chkPayBranch').value);
    PAYROLL = await api(`/api/checador/payroll/preview?${params}`);
    PAY_RANGE.from = PAYROLL.from;
    PAY_RANGE.to = PAYROLL.to;
    $c('#chkPayFrom').value = PAYROLL.from;
    $c('#chkPayTo').value = PAYROLL.to;
    renderPayroll();
  }

  async function loadPeriods() {
    [PERIODS, ADVANCES] = await Promise.all([api('/api/checador/payroll/periods'), api('/api/checador/payroll/advances')]);
    renderPeriods();
    renderAdvances();
  }

  async function loadIncidences() {
    const data = await api('/api/checador/incidences?preset=month');
    INCIDENCES = data.incidences || [];
    renderIncidences();
  }

  /* ═══════════ Selectores compartidos ═══════════ */
  function applyDefaultPeriod() {
    const preset = { weekly: 'week', biweekly: 'biweek', monthly: 'month' }[BASE?.config?.default_payroll_period] || 'biweek';
    RANGE = { preset, from: '', to: '' };
    PAY_RANGE = { preset, from: '', to: '' };
    $$c('#chkPresets button, #chkPayrollPresets button').forEach((button) => button.classList.toggle('on', button.dataset.preset === preset));
  }

  function renderTrackingNotice(tracking = null, preset = '') {
    if (employeeViewMode()) {
      $c('#chkTrackingNotice').hidden = true;
      $c('#chkTrackingNotice').innerHTML = '';
      return;
    }
    const config = BASE?.config || {};
    const start = tracking?.start_date ?? config.attendance_start_date;
    const enabled = tracking?.enabled ?? Boolean(config.attendance_start_enabled);
    const period = preset || { weekly: 'week', biweekly: 'biweek', monthly: 'month' }[config.default_payroll_period] || 'biweek';
    const closed = (tracking?.period_mode ?? config.attendance_period_mode) === 'closed_30';
    const labels = { week: 'Semanal', biweek: closed ? 'Quincenal · del 1 al 15 y del 16 al 30 (febrero: 28 o 29)' : 'Quincenal · del 1 al 15 y del 16 al último día del mes', month: closed ? 'Mensual · del 1 al 30 (febrero: 28 o 29)' : 'Mensual · mes calendario completo' };
    const note = $c('#chkTrackingNotice');
    note.hidden = false;
    note.innerHTML = `<b>Periodo de referencia:</b> ${esc(labels[period] || labels.biweek)}`
      + (enabled && start ? `<br><b>Contar asistencia desde ${esc(new Date(`${start}T12:00:00`).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' }))}.</b> Los días anteriores no generan faltas ni horas por completar.` : '')
      + (closed ? '<br>El día 31 se conserva para consulta y no suma horas ni faltas a las metas quincenal y mensual.' : '');
  }

  function branchOptions(selected = '', allLabel = 'Todas las sucursales') {
    return [`<option value="">${allLabel}</option>`]
      .concat((BASE?.branches || []).map((branch) => (
        `<option value="${branch.id}" ${String(selected) === String(branch.id) ? 'selected' : ''}>${esc(branch.name)}</option>`
      ))).join('');
  }

  function employeeOptions(selected = '', allLabel = 'Todos los empleados') {
    return [`<option value="">${allLabel}</option>`]
      .concat(EMPLOYEES.filter((employee) => employee.active).map((employee) => (
        `<option value="${employee.id}" ${String(selected) === String(employee.id) ? 'selected' : ''}>${esc(employee.name)}${employee.emp_code ? ` · ${esc(employee.emp_code)}` : ''}</option>`
      ))).join('');
  }

  function scheduleOptions(selected = '') {
    return ['<option value="">Sin horario asignado</option>']
      .concat((BASE?.schedules || []).map((schedule) => (
        `<option value="${schedule.id}" ${String(selected) === String(schedule.id) ? 'selected' : ''}>${esc(schedule.name)}</option>`
      ))).join('');
  }

  function fillSelectors() {
    $c('#chkBranchFilter').innerHTML = branchOptions($c('#chkBranchFilter').value);
    $c('#chkPayBranch').innerHTML = branchOptions($c('#chkPayBranch').value);
    $c('#chkEmployeeFilter').innerHTML = employeeOptions($c('#chkEmployeeFilter').value);
  }

  /* ═══════════ KPIs ═══════════ */
  function renderKpis() {
    if (!OVERVIEW) return;
    const cards = [
      ['#6c47ff', 'ph-users-three', OVERVIEW.employees_tracked, 'Empleados en el checador'],
      ['#10b981', 'ph-user-check', OVERVIEW.present_now, 'Dentro ahora mismo'],
      ['#f59e0b', 'ph-timer', OVERVIEW.late_today, 'Retardos de hoy'],
      ['#ef4444', 'ph-user-minus', OVERVIEW.absent_today, 'Faltas o sin entrada hoy'],
      ['#3b82f6', 'ph-hourglass-medium', `${hours(OVERVIEW.totals_week.worked_minutes)} h`, `Horas ${OVERVIEW.period?.scope_label || 'esta semana'}`],
      ['#ec4899', 'ph-arrow-fat-line-up', `${hours(OVERVIEW.week_extra_minutes ?? 0)} h`, `Extra de ${OVERVIEW.period?.label || 'la semana'}`],
    ];
    $c('#chkKpis').innerHTML = cards.map(([color, icon, value, label]) => `
      <div class="chk-kpi">
        <span class="chk-kpi-icon" style="background:${color}1f;color:${color}"><i class="ph-fill ${icon}"></i></span>
        <div><b>${esc(String(value))}</b><small>${esc(label)}</small></div>
      </div>`).join('');
  }

  /* ═══════════ Tablero ═══════════ */
  function renderBoard() {
    if (!OVERVIEW) return;
    $c('#chkBoardDate').textContent = `${dayLabel(OVERVIEW.today)} · zona horaria ${BASE?.timezone || ''}`;

    const rows = OVERVIEW.today_rows || [];
    $c('#chkTodayGrid').innerHTML = rows.length
      ? rows.map(({ employee, day, week_progress: weekProgress }) => {
        const [label, tone] = STATUS_META[day.status] || [day.status, 'rest'];
        const live = day.open_shift;
        return `<article class="chk-today-card ${live ? 'live' : ''}">
          <span class="chk-avatar" style="background:${esc(employee.avatar_color || '#6c47ff')}">${employee.photo_url ? `<img src="${esc(employee.photo_url)}" alt="" />` : esc(initials(employee.name))}</span>
          <div class="chk-today-info">
            <b>${esc(employee.name)}</b>
            <small>${esc([employee.emp_code && `No. ${employee.emp_code}`, employee.branch_name, employee.schedule_name].filter(Boolean).join(' · ') || 'Sin horario')}</small>
            <div class="chk-today-times">
              <span><i class="ph-bold ph-sign-in"></i> ${timeLabel(day.first_in)}</span>
              <span><i class="ph-bold ph-sign-out"></i> ${timeLabel(day.last_out)}</span>
              <span><i class="ph-bold ph-hourglass-medium"></i> ${hours(day.worked_minutes)} h</span>
            </div>
          </div>
          <div class="chk-today-state">
            <span class="chk-tag ${tone}">${esc(label)}</span>
            ${day.late_minutes ? `<span class="chk-tag warn">+${day.late_minutes} min tarde</span>` : ''}
            ${day.missing_punch ? `<span class="chk-tag warn">Sin ${day.missing_punch === 'in' ? 'entrada' : 'salida'} · jornada promedio</span>` : ''}
            ${day.overtime_minutes ? `<span class="chk-tag info">Extra ${hours(day.overtime_minutes)} h</span>` : ''}
          </div>
          ${weekProgress?.goal_minutes ? `<div class="chk-today-week"><small>${esc(OVERVIEW.period?.label || 'Semana')}</small>${progressBar(weekProgress, { compact: true })}</div>` : ''}
        </article>`;
      }).join('')
      : emptyState('ph-user-plus', 'Aún no hay empleados en el checador', 'Da de alta a tu personal en la pestaña Empleados y asígnales un horario.');

    const punches = OVERVIEW.recent_punches || [];
    $c('#chkRecentTable').innerHTML = punches.length
      ? punchesTable(punches)
      : emptyState('ph-clock-countdown', 'Sin movimientos hoy', 'Las checadas aparecerán aquí en cuanto el personal use la liga del checador.');
  }

  const PUNCH_META = {
    in: ['ok', 'ph-sign-in'], out: ['bad', 'ph-sign-out'], break_start: ['warn', 'ph-fork-knife'], break_end: ['info', 'ph-arrow-u-up-left'],
  };
  const METHOD_ICONS = {
    pin: 'ph-password', qr: 'ph-qr-code', biometric: 'ph-fingerprint', device: 'ph-plugs', manual: 'ph-pencil-simple', photo: 'ph-camera',
  };

  function punchesTable(punches) {
    return `<table class="chk-table chk-mov-table">
      <thead><tr><th>Hora</th><th>Empleado</th><th>Movimiento</th><th>Método</th><th>Dispositivo</th><th>Evidencia</th><th></th></tr></thead>
      <tbody>${punches.map((punch) => {
        const [tone, icon] = PUNCH_META[punch.punch_type] || ['rest', 'ph-clock'];
        const employee = EMPLOYEES.find((item) => String(item.id) === String(punch.employee_id));
        const device = punch.device_name || (punch.source === 'admin' ? 'Capturada en el panel' : '');
        return `<tr class="tone-${tone}${punch.status === 'valid' ? '' : ' chk-punch-voided'}">
          <td class="chk-mov-time"><div class="chk-mov-cell"><span class="chk-mov-icon"><i class="ph-bold ${icon}"></i></span><b>${timeLabel(punch.punched_at)}</b></div></td>
          <td class="chk-mov-emp"><div class="chk-mov-cell">
            <span class="chk-avatar sm" style="background:${esc(employee?.avatar_color || '#6c47ff')}">${employee?.photo_url ? `<img src="${esc(employee.photo_url)}" alt="" />` : esc(initials(punch.employee_name))}</span>
            <div><b>${esc(punch.employee_name)}</b>${punch.emp_code ? `<small>No. ${esc(punch.emp_code)}</small>` : ''}</div>
          </div></td>
          <td class="chk-mov-type"><span class="chk-tag ${tone}"><i class="ph-bold ${icon}"></i> ${esc(PUNCH_LABELS[punch.punch_type] || punch.punch_type)}</span></td>
          <td class="chk-mov-method"><span class="chk-chip"><i class="ph-bold ${METHOD_ICONS[punch.method] || 'ph-dots-three'}"></i> ${esc(METHOD_LABELS[punch.method] || punch.method)}</span></td>
          <td class="chk-mov-device">${device || punch.branch_name ? `<div class="chk-mov-cell"><i class="ph-bold ph-device-mobile"></i><div><b>${esc(device || '—')}</b>${punch.branch_name ? `<small>${esc(punch.branch_name)}</small>` : ''}</div></div>` : '<span class="chk-mov-none">—</span>'}</td>
          <td class="chk-mov-proof">${punch.photo_url ? `<a href="${esc(punch.photo_url)}" target="_blank" rel="noopener" title="Ver foto"><img class="chk-thumb" src="${esc(punch.photo_url)}" alt="Foto de la checada" /></a>` : '<span class="chk-mov-none"><i class="ph-bold ph-image-broken"></i> Sin foto</span>'}</td>
          <td class="num chk-mov-action">${punch.status === 'valid'
            ? `<button class="btn btn-ghost btn-sm chk-mov-void" type="button" data-chk-punch-void="${punch.id}" title="Anular checada"><i class="ph-bold ph-prohibit"></i> Anular</button>`
            : '<span class="chk-tag rest">Anulada</span>'}</td>
        </tr>`;
      }).join('')}
      </tbody></table>`;
  }

  /* ═══════════ Asistencia ═══════════ */
  function kpiCards(cards) {
    return cards.map(([color, icon, value, label]) => `
      <div class="chk-kpi">
        <span class="chk-kpi-icon" style="background:${color}1f;color:${color}"><i class="ph-fill ${icon}"></i></span>
        <div><b>${esc(String(value))}</b><small>${esc(label)}</small></div>
      </div>`).join('');
  }

  /** Meta completa del periodo o referencia proporcional para rangos libres. */
  function goalCaption(goal) {
    if (!goal) return '';
    if (goal.minutes) return `${hours(goal.minutes)} h por ${goal.label}`;
    if (goal.reference_minutes) return `${hours(goal.reference_minutes)} h/${goal.reference_label}, proporcional al ${goal.label}`;
    return `${hours(goal.weekly_minutes)} h/semana, proporcional al ${goal.label}`;
  }

  /** Extra sólo cuando rebasa la jornada del periodo; si no la cubre, lo que falta por completar. */
  function extraCell(progress) {
    if (!progress?.goal_minutes) return '<span class="chk-pill">—</span>';
    if (progress.status === 'pending') return '<span class="chk-tag info">Por iniciar</span>';
    if (progress.extra_minutes > 0) {
      return `<span class="chk-pill ok"><i class="ph-bold ph-arrow-fat-line-up"></i> +${hours(progress.extra_minutes)} h extra</span>`;
    }
    if (progress.remaining_minutes > 0) {
      return `<span class="chk-pill warn" title="Horas que le faltan para completar su jornada"><i class="ph-bold ph-hourglass-medium"></i> Faltan ${hours(progress.remaining_minutes)} h</span>`;
    }
    return '<span class="chk-pill ok"><i class="ph-bold ph-check"></i> Jornada completa</span>';
  }

  function teamProgress(rows) {
    const withGoal = rows.map((row) => row.progress).filter((progress) => progress?.goal_minutes);
    if (!withGoal.length) return null;
    const sum = (key) => withGoal.reduce((total, progress) => total + (progress[key] || 0), 0);
    const goal = sum('goal_minutes');
    const worked = sum('worked_minutes');
    return {
      goal,
      worked,
      extra: sum('extra_minutes'),
      remaining: sum('remaining_minutes'),
      percent: goal ? (worked / goal) * 100 : 0,
      behind: withGoal.filter((progress) => progress.status === 'behind').length,
      pending: withGoal.every((progress) => progress.status === 'pending'),
    };
  }

  function employeeProgressBar(progress) {
    if (!progress?.goal_minutes) return '';
    const fill = Math.max(0, Math.min(100, Number(progress.percent) || 0));
    const label = progress.status === 'pending' ? 'Por iniciar' : progress.status === 'done' ? 'Meta alcanzada' : 'En progreso';
    return `<div class="chk-employee-progress">
      <div><b>${hours(progress.worked_minutes)} h</b> de ${hours(progress.goal_minutes)} h <span>${pct(progress.percent)} · ${label}</span></div>
      <div class="chk-progress-track" role="progressbar" aria-label="Progreso individual" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${fill}" style="--chk-fill:${fill}%"><span class="chk-progress-fill"></span></div>
    </div>`;
  }

  function employeeClockTime(minutes) {
    if (minutes === null || minutes === undefined || !Number.isFinite(Number(minutes))) return '—';
    const value = Number(minutes);
    return `${pad(Math.floor(value / 60))}:${pad(value % 60)}`;
  }

  function renderEmployeeAttendance() {
    $c('#chkAttendanceTotals').hidden = true;
    $c('#chkAttendanceTotals').innerHTML = '';
    $c('#chkAttendanceRange').textContent = `${dayLabel(ATTENDANCE.from)} — ${dayLabel(ATTENDANCE.to)}`;
    $c('#chkAttendanceTable').innerHTML = ATTENDANCE.rows.length ? `<div class="chk-employee-attendance-list">${ATTENDANCE.rows.map((row) => `
      <article class="chk-employee-attendance" data-chk-employee="${row.employee.id}">
        <div class="chk-cell-emp"><span class="chk-avatar sm" style="background:${esc(row.employee.avatar_color || '#6c47ff')}">${esc(initials(row.employee.name))}</span>
          <div><b>${esc(row.employee.name)}</b><small>${row.employee.emp_code ? `No. ${esc(row.employee.emp_code)}` : ''}</small></div>
        </div>
        ${employeeProgressBar(row.progress)}
        ${row.days.length ? `<div class="table-wrap"><table class="chk-table chk-table-compact chk-employee-day-table">
          <thead><tr><th>Fecha</th><th>Entrada</th><th>Salida</th><th>Retardo</th><th class="num">Horas del día</th></tr></thead>
          <tbody>${row.days.map((day) => `<tr>
            <td>${esc(dayLabel(day.date))}${day.counts_toward_progress === false ? ' <span class="chk-tag rest" title="Estas horas no suman al progreso">Solo consulta</span>' : ''}</td><td>${employeeClockTime(day.entry_minutes)}</td>
            <td>${day.open_shift ? '<span class="chk-tag info">En turno</span>' : employeeClockTime(day.exit_minutes)}</td>
            <td>${day.late_minutes ? `<span class="chk-tag warn">${day.late_minutes} min</span>` : '—'}</td>
            <td class="num"><b>${hours(day.worked_minutes)} h</b></td>
          </tr>`).join('')}</tbody>
        </table></div>` : '<p class="hint chk-employee-no-punches">Sin entradas o salidas registradas en este periodo.</p>'}
      </article>`).join('')}</div>` : emptyState('ph-users', 'Sin empleados en el rango', 'No hay registros para los filtros seleccionados.');
  }

  function renderAttendance() {
    if (!ATTENDANCE) return;
    if (employeeViewMode()) return renderEmployeeAttendance();
    $c('#chkAttendanceTotals').hidden = false;
    const cashier = cashierMode();
    const goalVisible = !cashier || ATTENDANCE.goal?.visible !== false;
    const weeklyHours = ATTENDANCE.goal?.weekly_hours ?? BASE?.config?.standard_weekly_hours;
    const periodGoal = goalVisible ? ATTENDANCE.period_goal : null;
    const team = goalVisible ? teamProgress(ATTENDANCE.rows) : null;
    const totals = ATTENDANCE.totals;
    const cards = [['#3b82f6', 'ph-hourglass-medium', `${hours(totals.worked_minutes)} h`, 'Horas trabajadas']];
    if (team) {
      cards.push(
        ['#6c47ff', 'ph-target', `${hours(team.goal)} h`, `Jornada · ${goalCaption(periodGoal)}`],
        ['#10b981', 'ph-arrow-fat-line-up', `${hours(team.extra)} h`, 'Extra sobre la jornada'],
        ['#f97316', 'ph-hourglass-medium', `${hours(team.remaining)} h`, 'Por completar'],
      );
    }
    cards.push(
      ['#f59e0b', 'ph-timer', `${totals.late_count}`, 'Retardos'],
      ['#ef4444', 'ph-user-minus', `${totals.absent_days}`, 'Faltas'],
      ['#14b8a6', 'ph-calendar-check', `${totals.worked_days}`, 'Días laborados'],
    );
    if (team) cards.push(['#0ea5e9', 'ph-flag-checkered', pct(team.percent), 'Avance de la jornada']);
    $c('#chkAttendanceTotals').innerHTML = kpiCards(cards);
    $c('#chkAttendanceRange').textContent = `${dayLabel(ATTENDANCE.from)} — ${dayLabel(ATTENDANCE.to)} · ${ATTENDANCE.rows.length} empleado(s)`
      + (periodGoal ? ` · Jornada: ${goalCaption(periodGoal)}` : '')
      + (team?.behind ? ` · ${team.behind} atrasado(s)` : '');

    if (!ATTENDANCE.rows.length) {
      $c('#chkAttendanceTable').innerHTML = emptyState('ph-calendar-x', 'Sin datos en el rango', 'Verifica que tu personal tenga el checador habilitado y un horario asignado.');
      return;
    }

    // Horarios que programan más horas que la jornada semanal: un aviso por horario, no por empleado.
    const overSchedules = new Map();
    const noRestSchedules = new Set();
    if (!cashier) {
      for (const row of ATTENDANCE.rows) {
        const progress = row.progress;
        if (progress?.work_days_per_week === 7) noRestSchedules.add(row.employee.schedule_name || 'Sin horario');
        if (!progress?.goal_minutes || !progress.work_days_per_week || !progress.goal_days) continue;
        const weekly = Math.round((progress.scheduled_minutes / progress.goal_days) * progress.work_days_per_week);
        if (weekly <= weeklyHours * 60) continue;
        const name = row.employee.schedule_name || 'Sin horario';
        const current = overSchedules.get(name) || { weekly: 0, people: 0 };
        overSchedules.set(name, { weekly: Math.max(current.weekly, weekly), people: current.people + 1 });
      }
    }
    const scheduleAlerts = [...noRestSchedules].map((name) => (
      `<span class="chk-notice warn"><i class="ph-bold ph-calendar-x"></i> Hay empleados del horario «${esc(name)}» con los 7 días laborables. Asigna su descanso en Empleados → Editar → Descanso semanal, o define los descansos del horario.</span>`
    )).join('') + [...overSchedules.entries()].map(([name, info]) => (
      `<span class="chk-notice warn"><i class="ph-bold ph-scales"></i> El horario «${esc(name)}» programa ${hours(info.weekly)} h por semana, ${hours(info.weekly - weeklyHours * 60)} h más que la jornada de ${esc(String(weeklyHours))} h (${info.people} empleado(s)).</span>`
    )).join('');

    const headers = ['Empleado', 'Horario', 'Días', 'Trabajadas', 'Jornada', 'Extra / Por completar', 'Retardos', 'Faltas', ''];
    const cell = (index, content, className = '') => `<td class="${className}" data-label="${esc(headers[index])}">${content}</td>`;

    $c('#chkAttendanceTable').innerHTML = `${scheduleAlerts ? `<div class="chk-schedule-alerts">${scheduleAlerts}</div>` : ''}<table class="chk-table chk-att-table">
      <thead><tr>
        <th>Empleado</th><th>Horario</th><th class="num">Días</th><th class="num">Trabajadas</th>
        <th class="num" title="${esc(goalCaption(periodGoal))}">Jornada</th><th class="num">Extra / Por completar</th>
        <th class="num">Retardos</th><th class="num">Faltas</th><th></th>
      </tr></thead>
      ${ATTENDANCE.rows.map((row) => {
        const progress = goalVisible ? row.progress : null;
        const notices = noticeChips(row.notices);
        const late = row.totals.late_count
          ? `<span class="chk-pill warn">${row.totals.late_count}<small>${formatDuration(row.totals.late_minutes)}</small></span>`
          : '<span class="chk-pill">0</span>';
        const early = row.totals.early_leave_count
          ? ` <span class="chk-pill warn" title="Salidas anticipadas"><i class="ph-bold ph-sign-out"></i>${row.totals.early_leave_count}</span>`
          : '';
        return `<tbody class="chk-emp-block">
          <tr class="chk-emp-main">
            <td class="chk-emp-cell" data-label="Empleado">
              <div class="chk-cell-emp">
                <span class="chk-avatar sm" style="background:${esc(row.employee.avatar_color)}">${esc(initials(row.employee.name))}</span>
                <div><b>${esc(row.employee.name)}</b><small>${esc([row.employee.emp_code && `No. ${row.employee.emp_code}`, row.employee.branch_name].filter(Boolean).join(' · '))}</small></div>
              </div>
            </td>
            ${cell(1, `<span class="chk-chip"><i class="ph-bold ph-calendar-dots"></i> ${esc(row.employee.schedule_name || 'Sin horario')}</span>${row.employee.rest_weekday != null ? `<small>Descanso: ${esc(WEEKDAYS.find(([day]) => day === Number(row.employee.rest_weekday))?.[1] || '')}</small>` : ''}`)}
            ${cell(2, `${row.totals.worked_days}/${row.totals.scheduled_days}`, 'num')}
            ${cell(3, `<b>${hours(row.totals.worked_minutes)}</b>`, 'num')}
            ${cell(4, progress?.goal_minutes ? hours(progress.goal_minutes) : '—', 'num')}
            ${cell(5, extraCell(progress), 'num')}
            ${cell(6, late + early, 'num')}
            ${cell(7, row.totals.absent_days ? `<span class="chk-pill bad">${row.totals.absent_days}</span>` : '<span class="chk-pill">0</span>', 'num')}
            <td class="num chk-emp-action">${cashier ? '' : `<button class="btn btn-ghost btn-sm" type="button" data-chk-detail="${row.employee.id}"><i class="ph-bold ph-list-magnifying-glass"></i> Detalle</button>`}</td>
          </tr>
          ${progress?.goal_minutes || notices ? `<tr class="chk-progress-row">
            <td colspan="9">
              <div class="chk-progress-wrap">
                ${progressBar(progress)}
                ${notices ? `<div class="chk-notices">${notices}</div>` : ''}
              </div>
            </td>
          </tr>` : ''}
        </tbody>`;
      }).join('')}
      <tfoot><tr>
        <td colspan="3"><b>Totales</b></td>
        <td class="num" data-label="Trabajadas"><b>${hours(totals.worked_minutes)}</b></td>
        <td class="num" data-label="Jornada">${team ? hours(team.goal) : '—'}</td>
        <td class="num" data-label="Extra / Por completar">${team?.pending ? '<span class="chk-tag info">Por iniciar</span>' : team
          ? `${team.extra ? `<span class="chk-pill ok">+${hours(team.extra)} h extra</span> ` : ''}${team.remaining ? `<span class="chk-pill warn">Faltan ${hours(team.remaining)} h</span>` : ''}${!team.extra && !team.remaining ? '<span class="chk-pill ok">Jornada completa</span>' : ''}`
          : '—'}</td>
        <td class="num" data-label="Retardos">${totals.late_count}</td>
        <td class="num" data-label="Faltas">${totals.absent_days}</td>
        <td></td>
      </tr></tfoot>
    </table>`;
  }

  function renderDetail(employeeId) {
    if (employeeViewMode()) return;
    const row = ATTENDANCE?.rows.find((item) => Number(item.employee.id) === Number(employeeId));
    if (!row) return;
    $c('#chkDetailName').textContent = row.employee.name;
    $c('#chkDetailCard').hidden = false;

    const buckets = row.buckets.length > 1 ? `
      <h4 class="chk-subhead"><i class="ph-bold ph-chart-bar"></i> Distribución por ${{ day: 'día', week: 'semana', biweek: 'quincena', month: 'mes' }[ATTENDANCE.grouping]}</h4>
      <table class="chk-table chk-table-compact">
        <thead><tr><th>Periodo</th><th class="num">Trabajadas</th><th class="num">Esperadas</th><th class="num">Extra diario</th><th class="num">Retardos</th><th class="num">Faltas</th></tr></thead>
        <tbody>${row.buckets.map((bucket) => `<tr>
          <td>${esc(bucket.label)}</td>
          <td class="num"><b>${hours(bucket.totals.worked_minutes)}</b></td>
          <td class="num">${hours(bucket.totals.expected_minutes)}</td>
          <td class="num">${hours(bucket.totals.overtime_minutes)}</td>
          <td class="num">${bucket.totals.late_count}</td>
          <td class="num">${bucket.totals.absent_days}</td>
        </tr>`).join('')}</tbody>
      </table>` : '';

    $c('#chkDetailTable').innerHTML = `${buckets}
      <h4 class="chk-subhead"><i class="ph-bold ph-calendar-dots"></i> Día por día</h4>
      <table class="chk-table chk-table-compact">
        <thead><tr><th>Fecha</th><th>Horario</th><th>Entrada</th><th>Salida</th><th class="num">Trabajadas</th><th class="num">Comida</th><th class="num">Extra del día</th><th>Estado</th></tr></thead>
        <tbody>${row.days.map((day) => {
          const [label, tone] = STATUS_META[day.status] || [day.status, 'rest'];
          const record = day.recorded || day;
          return `<tr class="${day.counts_absent ? 'is-absent' : ''}">
            <td><b>${dayLabel(day.date)}</b></td>
            <td>${day.schedule ? `${esc(day.schedule.start)}–${esc(day.schedule.end)}` : '—'}</td>
            <td>${employeeClockTime(record.first_in ? record.first_in_minutes : null)}${day.late_minutes ? ` <span class="chk-tag warn">+${day.late_minutes}m</span>` : ''}</td>
            <td>${record.open_shift ? '<span class="chk-tag warn">Turno abierto</span>' : employeeClockTime(record.last_out ? record.last_out_minutes : null)}${day.early_leave_minutes ? ` <span class="chk-tag warn">-${day.early_leave_minutes}m</span>` : ''}</td>
            <td class="num"><b>${hours(record.worked_minutes)}</b>${day.recorded ? ' <span class="chk-tag rest">Solo consulta</span>' : ''}${day.missing_punch ? ` <span class="chk-tag warn" title="Se contó la jornada promedio, sin tiempo extra">Sin ${day.missing_punch === 'in' ? 'entrada' : 'salida'} · promedio</span>` : ''}</td>
            <td class="num">${hours(record.break_minutes)}</td>
            <td class="num">${hours(day.overtime_minutes)}</td>
            <td><span class="chk-tag ${tone}">${esc(day.incidence ? day.incidence.label : label)}</span></td>
          </tr>`;
        }).join('')}</tbody>
      </table>`;
    $c('#chkDetailCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* ═══════════ Empleados ═══════════ */
  function renderEmployees() {
    const grid = $c('#chkEmployeeGrid');
    if (!EMPLOYEES.length) {
      grid.innerHTML = emptyState('ph-user-plus', 'Todavía no hay empleados', 'Crea el primero con “Nuevo empleado”: define su NIP, su horario y su sueldo.');
      return;
    }
    grid.innerHTML = EMPLOYEES.map((employee) => `
      <article class="chk-emp-card ${employee.active ? '' : 'off'}">
        <div class="chk-emp-head">
          <span class="chk-avatar" style="background:${esc(employee.avatar_color || '#6c47ff')}">${employee.photo_url ? `<img src="${esc(employee.photo_url)}" alt="" />` : esc(initials(employee.name))}</span>
          <div>
            <b>${esc(employee.name)}</b>
            <small>${esc([employee.emp_code && `No. ${employee.emp_code}`, employee.position, employee.branch_name].filter(Boolean).join(' · ') || 'Sin datos')}</small>
          </div>
          <span class="chk-tag ${employee.active ? (employee.clock_enabled ? 'ok' : 'warn') : 'bad'}">
            ${employee.active ? (employee.clock_enabled ? 'Activo' : 'Sin checador') : 'Baja'}
          </span>
        </div>
        <div class="chk-emp-meta">
          <span class="chk-emp-branches"><i class="ph-bold ph-buildings"></i> ${esc((employee.branch_ids?.length || 1) > 1 ? 'Rotativo' : 'Fijo')} · ${esc(employee.branch_names?.join(', ') || employee.branch_name || 'Sin sucursal')}</span>
          <span><i class="ph-bold ph-calendar-dots"></i> ${esc(employee.schedule_name || 'Sin horario')}</span>
          <span><i class="ph-bold ph-bed"></i> Descanso: ${esc(employee.rest_weekday != null ? WEEKDAYS.find(([day]) => day === Number(employee.rest_weekday))?.[1] || '' : 'según horario')}</span>
          <span><i class="ph-bold ph-money"></i> ${esc(PAY_TYPE_LABELS[employee.pay_type] || employee.pay_type)} · ${currency(employee.pay_rate)}</span>
          <span class="${employee.has_pin ? 'ok' : 'warn'}"><i class="ph-bold ph-password"></i> ${employee.has_pin ? 'NIP configurado' : 'Sin NIP'}</span>
          <span><i class="ph-bold ph-fingerprint"></i> ${employee.credentials.length} credencial(es) del equipo</span>
          ${employee.external_biometric_id ? '<span class="ok"><i class="ph-bold ph-plugs"></i> Lector externo vinculado</span>' : ''}
        </div>
        <div class="chk-emp-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-chk-emp-edit="${employee.id}"><i class="ph-bold ph-pencil-simple"></i> Editar</button>
          <button class="btn btn-ghost btn-sm" type="button" data-chk-emp-badge="${employee.id}"><i class="ph-bold ph-qr-code"></i> Gafete</button>
          ${employee.credentials.length ? `<button class="btn btn-ghost btn-sm" type="button" data-chk-emp-creds="${employee.id}"><i class="ph-bold ph-trash"></i> Borrar credenciales</button>` : ''}
          ${employee.active ? `<button class="btn btn-danger btn-icon btn-sm" type="button" data-chk-emp-del="${employee.id}" title="Dar de baja"><i class="ph-bold ph-user-minus"></i></button>` : ''}
          <button class="btn btn-danger btn-icon btn-sm" type="button" data-chk-emp-purge="${employee.id}" title="Eliminar definitivamente" aria-label="Eliminar definitivamente"><i class="ph-bold ph-trash"></i></button>
        </div>
      </article>`).join('');
  }

  /* ═══════════ Nómina ═══════════ */
  function renderPayroll() {
    if (!PAYROLL) return;
    const totals = PAYROLL.totals;
    $c('#chkPayrollTotals').innerHTML = [
      ['#10b981', 'ph-money', currency(totals.gross_pay), 'Percepciones'],
      ['#ef4444', 'ph-minus-circle', currency(totals.deductions), 'Deducciones'],
      ['#6c47ff', 'ph-hand-coins', currency(totals.net_pay), 'Neto a pagar'],
      ['#ec4899', 'ph-arrow-fat-line-up', currency(totals.overtime_pay), 'Tiempo extra'],
      ['#3b82f6', 'ph-hourglass-medium', `${hours(totals.worked_minutes)} h`, 'Horas del periodo'],
    ].map(([color, icon, value, label]) => `
      <div class="chk-kpi">
        <span class="chk-kpi-icon" style="background:${color}1f;color:${color}"><i class="ph-fill ${icon}"></i></span>
        <div><b>${esc(value)}</b><small>${esc(label)}</small></div>
      </div>`).join('');

    $c('#chkPayrollRange').textContent = `${dayLabel(PAYROLL.from)} — ${dayLabel(PAYROLL.to)}`;
    $c('#chkPayrollTable').innerHTML = PAYROLL.items.length
      ? `<table class="chk-table">
          <thead><tr>
            <th>Empleado</th><th>Esquema</th><th class="num">Días</th><th class="num">Horas</th>
            <th class="num">Extra</th><th class="num">Sueldo</th><th class="num">Extra $</th>
            <th class="num">Faltas $</th><th class="num">Retardos $</th><th class="num">Adelantos $</th><th class="num">Neto</th><th></th>
          </tr></thead>
          <tbody>${PAYROLL.items.map((item) => `<tr>
            <td><b>${esc(item.employee_name)}</b><small> ${esc(item.emp_code || '')}</small></td>
            <td>${esc(PAY_TYPE_LABELS[item.pay_type])}<small> · ${currency(item.daily_rate)}/día</small></td>
            <td class="num">${item.worked_days}/${item.scheduled_days}</td>
            <td class="num">${hours(item.worked_minutes)}</td>
            <td class="num">${hours(item.overtime_minutes)}</td>
            <td class="num">${currency(item.base_pay)}</td>
            <td class="num">${currency(item.overtime_pay + item.premium_pay)}</td>
            <td class="num ${item.absence_deduction ? 'neg' : ''}">${currency(item.absence_deduction)}</td>
            <td class="num ${item.late_deduction ? 'neg' : ''}">${currency(item.late_deduction)}</td>
            <td class="num ${item.other_deductions ? 'neg' : ''}">${currency(item.other_deductions)}</td>
            <td class="num"><b>${currency(item.net_pay)}</b></td>
            <td class="num"><button class="btn btn-ghost btn-sm" type="button" data-chk-receipt="${item.employee_id}" title="Recibo en PDF"><i class="ph-bold ph-file-pdf"></i> Recibo</button></td>
          </tr>`).join('')}</tbody>
        </table>`
      : emptyState('ph-money', 'Sin empleados en el periodo', 'Habilita el checador en al menos un empleado para calcular su nómina.');
  }

  /* ═══════════ Recibos de nómina (PDF interno) ═══════════ */
  const RECEIPT_STATUS = { draft: 'Borrador', approved: 'Autorizada', paid: 'Pagada' };

  function receiptFileSlug(text) {
    return String(text || '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').toLowerCase() || 'empleado';
  }

  /** Dibuja una hoja carta con el recibo de un empleado. */
  function drawPayrollReceipt(doc, item, ctx) {
    const detail = item.detail || {};
    const pick = (key) => item[key] ?? detail[key];
    const width = doc.internal.pageSize.getWidth();
    const margin = 14;
    const business = ME?.tenant?.businessName || 'Negocio';
    const money = (value) => currency(value);
    const adjustments = item.adjustments || [];
    const earnings = adjustments.filter((adjustment) => adjustment.kind === 'earning');
    const deductions = adjustments.filter((adjustment) => adjustment.kind !== 'earning');
    const calendarDays = pick('calendar_days') ?? (Math.round((new Date(`${ctx.to}T12:00:00`) - new Date(`${ctx.from}T12:00:00`)) / 86400000) + 1);
    const folio = ctx.periodId ? `NOM-${ctx.periodId}-${item.emp_code || detail.emp_code || item.employee_id}` : `PRE-${ctx.from.replace(/-/g, '')}-${item.emp_code || item.employee_id}`;
    const tableBase = { theme: 'grid', styles: { fontSize: 8.5, cellPadding: 1.8, lineColor: [210, 214, 220], lineWidth: 0.2, textColor: [30, 35, 45] }, margin: { left: margin, right: margin } };
    const labelStyle = { fontStyle: 'bold', fillColor: [243, 244, 246], textColor: [75, 85, 99] };
    const heading = (text, y) => { doc.setFont('helvetica', 'bold'); doc.setFontSize(9.5); doc.setTextColor(31, 41, 55); doc.text(text.toUpperCase(), margin, y); };

    // Encabezado
    doc.setFillColor(31, 41, 55);
    doc.rect(0, 0, width, 26, 'F');
    let textX = margin;
    if (ctx.logo) {
      // Logo del negocio sobre una placa blanca, escalado sin deformarse.
      const box = 18;
      const scale = Math.min((box - 2) / ctx.logo.width, (box - 2) / ctx.logo.height);
      const logoW = ctx.logo.width * scale;
      const logoH = ctx.logo.height * scale;
      doc.setFillColor(255, 255, 255);
      doc.roundedRect(margin, 4, box, box, 2, 2, 'F');
      doc.addImage(ctx.logo.data, 'PNG', margin + (box - logoW) / 2, 4 + (box - logoH) / 2, logoW, logoH);
      textX = margin + box + 4;
    }
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
    doc.text(business, textX, 12);
    doc.setFontSize(13);
    doc.text('RECIBO DE NÓMINA', width - margin, 12, { align: 'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
    doc.text('Comprobante interno de pago · sin validez fiscal', textX, 19);
    doc.text(`Folio ${folio}`, width - margin, 19, { align: 'right' });

    doc.autoTable({
      ...tableBase, startY: 31, body: [
        ['Periodo', `${ctx.from} al ${ctx.to} (${calendarDays} días)`, 'Estado', ctx.periodId ? (RECEIPT_STATUS[ctx.status] || ctx.status || '—') : 'Periodo sin guardar'],
        ['Nómina', ctx.periodName || '—', 'Fecha de emisión', new Date().toLocaleDateString('es-MX', { day: '2-digit', month: 'long', year: 'numeric' })],
      ],
      columnStyles: { 0: { ...labelStyle, cellWidth: 28 }, 1: { cellWidth: 70 }, 2: { ...labelStyle, cellWidth: 32 } },
    });

    heading('Datos del empleado', doc.lastAutoTable.finalY + 7);
    const salaryText = item.pay_type === 'hourly' ? `${money(item.pay_rate)} por hora` : `${money(item.pay_rate)} ${(PAY_TYPE_LABELS[item.pay_type] || '').toLowerCase()}`;
    doc.autoTable({
      ...tableBase, startY: doc.lastAutoTable.finalY + 9, body: [
        ['Nombre', item.employee_name, 'No. de empleado', item.emp_code || detail.emp_code || '—'],
        ['Puesto', pick('position') || '—', 'Departamento', pick('department') || '—'],
        ['Sucursal', pick('branch_name') || '—', 'Fecha de ingreso', pick('hire_date') || '—'],
        ['Esquema de pago', PAY_TYPE_LABELS[item.pay_type] || '—', 'Sueldo', salaryText],
        ['Salario diario', money(item.daily_rate), 'Valor por hora', money(item.hourly_rate)],
      ],
      columnStyles: { 0: { ...labelStyle, cellWidth: 28 }, 1: { cellWidth: 70 }, 2: { ...labelStyle, cellWidth: 32 } },
    });

    heading('Asistencia del periodo', doc.lastAutoTable.finalY + 7);
    const scheduled = pick('scheduled_days');
    doc.autoTable({
      ...tableBase, startY: doc.lastAutoTable.finalY + 9, body: [
        ['Días laborados', `${item.worked_days}${scheduled != null ? ` de ${scheduled} programados` : ''}`, 'Faltas', String(item.absent_days)],
        ['Descansos', String(item.rest_days), 'Permisos / incidencias pagadas', String(item.paid_leave_days)],
        ['Horas trabajadas', hours(item.worked_minutes), 'Horas esperadas', hours(item.expected_minutes)],
        ['Tiempo extra', hours(item.overtime_minutes), 'Dobles / triples', `${hours(item.double_overtime_minutes)} / ${hours(item.triple_overtime_minutes)}`],
        ['Retardos', `${item.late_count} (${item.late_minutes} min)`, 'Domingos / festivos trabajados', `${detail.sundays_worked || 0} / ${detail.holidays_worked || 0}`],
      ],
      columnStyles: { 0: { ...labelStyle, cellWidth: 28 }, 1: { cellWidth: 70 }, 2: { ...labelStyle, cellWidth: 48 } },
    });

    // Percepciones y deducciones lado a lado
    const top = doc.lastAutoTable.finalY + 7;
    heading('Percepciones', top);
    doc.text('DEDUCCIONES', margin + 96, top);
    const half = (width - margin * 2 - 4) / 2;
    const perceptions = [['Sueldo base', money(item.base_pay)]];
    if (item.overtime_pay) perceptions.push(['Tiempo extra', money(item.overtime_pay)]);
    if (item.premium_pay) perceptions.push(['Primas (dominical / festivos)', money(item.premium_pay)]);
    earnings.forEach((adjustment) => perceptions.push([adjustment.concept, money(adjustment.amount)]));
    const deductionRows = [];
    if (item.absence_deduction) deductionRows.push(['Descuento por faltas', money(item.absence_deduction)]);
    if (item.late_deduction) deductionRows.push(['Descuento por retardos', money(item.late_deduction)]);
    deductions.forEach((adjustment) => deductionRows.push([adjustment.concept, money(adjustment.amount)]));
    const itemized = deductions.reduce((sum, adjustment) => sum + Number(adjustment.amount || 0), 0);
    if (Number(item.other_deductions) - itemized > 0.005) deductionRows.push(['Otras deducciones', money(Number(item.other_deductions) - itemized)]);
    if (!deductionRows.length) deductionRows.push(['Sin deducciones', money(0)]);
    const totalDeductions = Number(item.absence_deduction) + Number(item.late_deduction) + Number(item.other_deductions);
    const sideOptions = (left) => ({ ...tableBase, startY: top + 2, margin: { left, right: width - left - half }, tableWidth: half, columnStyles: { 1: { halign: 'right', cellWidth: 32 } } });
    doc.autoTable({ ...sideOptions(margin), head: [['Concepto', { content: 'Importe', styles: { halign: 'right' } }]], body: perceptions, foot: [['Total percepciones', { content: money(item.gross_pay), styles: { halign: 'right' } }]], headStyles: { fillColor: [22, 101, 52], textColor: [255, 255, 255] }, footStyles: { fillColor: [220, 252, 231], textColor: [22, 101, 52] } });
    const perceptionsEnd = doc.lastAutoTable.finalY;
    doc.autoTable({ ...sideOptions(margin + half + 4), head: [['Concepto', { content: 'Importe', styles: { halign: 'right' } }]], body: deductionRows, foot: [['Total deducciones', { content: money(totalDeductions), styles: { halign: 'right' } }]], headStyles: { fillColor: [185, 28, 28], textColor: [255, 255, 255] }, footStyles: { fillColor: [254, 226, 226], textColor: [185, 28, 28] } });
    const sectionEnd = Math.max(perceptionsEnd, doc.lastAutoTable.finalY);

    // Neto
    const netTop = sectionEnd + 8;
    doc.setFillColor(31, 41, 55);
    doc.roundedRect(margin, netTop, width - margin * 2, 16, 2, 2, 'F');
    doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold');
    doc.setFontSize(11); doc.text('NETO A PAGAR', margin + 6, netTop + 10);
    doc.setFontSize(16); doc.text(money(item.net_pay), width - margin - 6, netTop + 10.5, { align: 'right' });

    // Conformidad y firmas
    doc.setTextColor(75, 85, 99); doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
    const legend = doc.splitTextToSize(`Recibí de ${business} la cantidad indicada como neto a pagar por concepto de sueldo y demás percepciones del periodo señalado, y estoy conforme con los descuentos aplicados, incluidos los adelantos de nómina que se me entregaron.`, width - margin * 2);
    doc.text(legend, margin, netTop + 24);
    const signY = netTop + 24 + legend.length * 4 + 22;
    doc.setDrawColor(120, 125, 135); doc.setLineWidth(0.3);
    doc.line(margin + 8, signY, margin + 78, signY);
    doc.line(width - margin - 78, signY, width - margin - 8, signY);
    doc.setFontSize(8.5);
    doc.text(item.employee_name, margin + 43, signY + 5, { align: 'center' });
    doc.text('Firma del empleado', margin + 43, signY + 9.5, { align: 'center' });
    doc.text('Autorizó', width - margin - 43, signY + 5, { align: 'center' });
    doc.text('Recursos humanos / dueño', width - margin - 43, signY + 9.5, { align: 'center' });

    doc.setFontSize(7); doc.setTextColor(150, 155, 165);
    doc.text('Documento interno de control. No es un CFDI ni tiene validez fiscal.', width / 2, doc.internal.pageSize.getHeight() - 8, { align: 'center' });
  }

  let RECEIPT_LOGO = null; // { url, data, width, height } | { url, data: null }

  /**
   * Logo configurado del negocio como PNG reducido para el PDF.
   * Solo se lee del mismo origen de la aplicación; si falla, el recibo sale sin logo.
   */
  async function loadReceiptLogo() {
    const raw = String((typeof SETTINGS !== 'undefined' && SETTINGS?.logo) || ME?.tenant?.logo || '').trim();
    if (!raw) return null;
    let url;
    try { url = new URL(raw, location.origin); } catch { return null; }
    if (url.origin !== location.origin) return null;
    if (RECEIPT_LOGO?.url === url.href) return RECEIPT_LOGO.data ? RECEIPT_LOGO : null;
    RECEIPT_LOGO = { url: url.href, data: null };
    try {
      const response = await fetch(url.href, { credentials: 'same-origin' });
      if (!response.ok || !String(response.headers.get('content-type') || '').startsWith('image/')) return null;
      const bitmap = await createImageBitmap(await response.blob());
      const scale = Math.min(1, 300 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      RECEIPT_LOGO = { url: url.href, data: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
      return RECEIPT_LOGO;
    } catch { return null; }
  }

  /** Genera un PDF con un recibo por hoja y lo descarga. */
  function downloadPayrollReceipts(items, ctx, fileName) {
    const jsPDF = globalThis.jspdf?.jsPDF;
    if (!jsPDF) { toast('El generador de PDF no está disponible', true); return; }
    if (!items.length) { toast('No hay recibos para imprimir', true); return; }
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
    items.forEach((item, index) => {
      if (index) doc.addPage();
      drawPayrollReceipt(doc, item, ctx);
    });
    doc.save(fileName);
  }

  function receiptContext(source) {
    if (source === 'period') {
      const { period, items } = OPEN_PERIOD;
      return { from: period.start_date, to: period.end_date, periodId: period.id, periodName: period.name, status: period.status, items };
    }
    return { from: PAYROLL.from, to: PAYROLL.to, periodId: null, periodName: `Nómina ${PAYROLL.from} al ${PAYROLL.to}`, status: '', items: PAYROLL.items };
  }

  /** Recibo de un empleado (`employeeId`) o de todos, del periodo guardado (`period`) o del calculado (`preview`). */
  async function printReceipts(source, employeeId) {
    if (source === 'period' ? !OPEN_PERIOD : !PAYROLL) return;
    const ctx = { ...receiptContext(source), logo: await loadReceiptLogo() };
    const items = employeeId ? ctx.items.filter((item) => Number(item.employee_id) === Number(employeeId)) : ctx.items;
    const name = employeeId && items[0] ? `recibo_nomina_${receiptFileSlug(items[0].employee_name)}` : 'recibos_nomina';
    downloadPayrollReceipts(items, ctx, `${name}_${ctx.from}_${ctx.to}.pdf`);
  }

  function renderAdvances() {
    $c('#chkPayrollAdvances').innerHTML = ADVANCES.length
      ? `<table class="chk-table">
          <thead><tr><th>Fecha</th><th>Empleado</th><th>Sucursal</th><th>Origen</th><th class="num">Monto</th><th>Estado</th></tr></thead>
          <tbody>${ADVANCES.map((advance) => `<tr>
            <td>${dayLabel(advance.advance_date)}</td>
            <td><b>${esc(advance.employee_name)}</b>${advance.note ? `<small> ${esc(advance.note)}</small>` : ''}</td>
            <td>${esc(advance.branch_name || '—')}</td>
            <td>${advance.source === 'pos' ? 'Caja POS' : 'Gasto manual'}</td>
            <td class="num"><b>${currency(advance.amount)}</b></td>
            <td>${advance.period_id
              ? `<span class="chk-tag ok">Descontado · ${esc(advance.period_name || '')}</span>`
              : '<span class="chk-tag warn">Pendiente de descontar</span>'}</td>
          </tr>`).join('')}</tbody>
        </table>`
      : emptyState('ph-hand-coins', 'Sin adelantos de nómina', 'Registra un gasto de categoría NOMINA en caja o en Gastos y elige al empleado: aparecerá aquí y se descontará en su nómina.');
  }

  function renderPeriods() {
    $c('#chkPayrollPeriods').innerHTML = PERIODS.length
      ? `<table class="chk-table">
          <thead><tr><th>Periodo</th><th>Rango</th><th class="num">Empleados</th><th class="num">Percepciones</th><th class="num">Deducciones</th><th class="num">Neto</th><th>Estado</th><th></th></tr></thead>
          <tbody>${PERIODS.map((period) => {
            const tone = period.status === 'paid' ? 'ok' : period.status === 'approved' ? 'info' : 'warn';
            const label = { draft: 'Borrador', approved: 'Autorizada', paid: 'Pagada' }[period.status] || period.status;
            return `<tr>
              <td><b>${esc(period.name)}</b><small> ${esc(period.branch_name || 'Todas las sucursales')}</small></td>
              <td>${dayLabel(period.start_date)} — ${dayLabel(period.end_date)}</td>
              <td class="num">${period.employees_count}</td>
              <td class="num">${currency(period.total_gross)}</td>
              <td class="num">${currency(period.total_deductions)}</td>
              <td class="num"><b>${currency(period.total_net)}</b></td>
              <td><span class="chk-tag ${tone}">${esc(label)}</span></td>
              <td class="num chk-row-actions">
                <button class="btn btn-ghost btn-sm" type="button" data-chk-period="${period.id}"><i class="ph-bold ph-eye"></i> Ver</button>
                ${period.status !== 'paid' ? `<button class="btn btn-danger btn-icon btn-sm" type="button" data-chk-period-del="${period.id}" title="Eliminar"><i class="ph-bold ph-trash"></i></button>` : ''}
              </td>
            </tr>`;
          }).join('')}</tbody>
        </table>`
      : emptyState('ph-archive', 'Aún no guardas ningún periodo', 'Calcula la nómina y pulsa “Guardar periodo” para conservarla y autorizarla.');
  }

  async function openPeriod(periodId) {
    OPEN_PERIOD = await api(`/api/checador/payroll/periods/${periodId}`);
    renderPeriodDetail();
    openModal('chkPayrollModal');
  }

  function renderPeriodDetail() {
    const { period, items } = OPEN_PERIOD;
    const label = { draft: 'Borrador', approved: 'Autorizada', paid: 'Pagada' }[period.status] || period.status;
    $c('#chkPayrollModalTitle').innerHTML = `<i class="ph-bold ph-receipt"></i> ${esc(period.name)}`;
    $c('#chkPayrollDetail').innerHTML = `
      <div class="chk-period-head">
        <span class="chk-tag ${period.status === 'paid' ? 'ok' : period.status === 'approved' ? 'info' : 'warn'}">${esc(label)}</span>
        <span>${dayLabel(period.start_date)} — ${dayLabel(period.end_date)}</span>
        <span>Neto: <b>${currency(period.total_net)}</b></span>
        <div class="chk-period-actions">
          ${period.status === 'draft' ? '<button class="btn btn-primary btn-sm" type="button" data-chk-period-status="approved"><i class="ph-bold ph-check"></i> Autorizar</button>' : ''}
          ${period.status === 'approved' ? '<button class="btn btn-primary btn-sm" type="button" data-chk-period-status="paid"><i class="ph-bold ph-hand-coins"></i> Marcar pagada</button>' : ''}
          ${period.status === 'paid' ? '' : '<button class="btn btn-ghost btn-sm" type="button" data-chk-period-status="draft"><i class="ph-bold ph-arrow-counter-clockwise"></i> Volver a borrador</button>'}
        </div>
      </div>
      <div class="table-wrap">
        <table class="chk-table chk-table-compact">
          <thead><tr><th>Empleado</th><th class="num">Horas</th><th class="num">Extra</th><th class="num">Sueldo</th><th class="num">Percepciones</th><th class="num">Deducciones</th><th class="num">Neto</th><th></th></tr></thead>
          <tbody>${items.map((item) => `
            <tr>
              <td><b>${esc(item.employee_name)}</b><small> ${esc(PAY_TYPE_LABELS[item.pay_type] || '')}</small></td>
              <td class="num">${hours(item.worked_minutes)}</td>
              <td class="num">${hours(item.overtime_minutes)}</td>
              <td class="num">${currency(item.base_pay)}</td>
              <td class="num">${currency(item.overtime_pay + item.premium_pay + item.other_earnings)}</td>
              <td class="num ${(item.absence_deduction + item.late_deduction + item.other_deductions) ? 'neg' : ''}">${currency(item.absence_deduction + item.late_deduction + item.other_deductions)}</td>
              <td class="num"><b>${currency(item.net_pay)}</b></td>
              <td class="num chk-row-actions"><button class="btn btn-ghost btn-sm" type="button" data-chk-receipt="${item.employee_id}" title="Recibo en PDF"><i class="ph-bold ph-file-pdf"></i></button>${period.status === 'paid' ? '' : `<button class="btn btn-ghost btn-sm" type="button" data-chk-adjust="${item.employee_id}" data-name="${esc(item.employee_name)}" title="Agregar percepción o deducción"><i class="ph-bold ph-plus-minus"></i></button>`}</td>
            </tr>
            ${item.adjustments.length ? `<tr class="chk-adjust-row"><td colspan="8">${item.adjustments.map((adjustment) => `
              <span class="chk-adjust ${adjustment.kind === 'earning' ? 'pos' : 'neg'}">
                ${adjustment.kind === 'earning' ? '+' : '−'} ${esc(adjustment.concept)}: ${currency(adjustment.amount)}
                ${period.status === 'paid' ? '' : `<button type="button" data-chk-adjust-del="${adjustment.id}" title="Quitar"><i class="ph-bold ph-x"></i></button>`}
              </span>`).join('')}</td></tr>` : ''}
          `).join('')}</tbody>
        </table>
      </div>`;
  }

  /* ═══════════ Configuración ═══════════ */
  function renderDevices() {
    const grid = $c('#chkDeviceGrid');
    const devices = BASE?.devices || [];
    grid.innerHTML = devices.length
      ? devices.map((device) => `
        <article class="chk-device-card ${device.active ? '' : 'off'}">
          <div class="chk-device-head">
            <span class="chk-device-icon"><i class="ph-bold ph-clock-user"></i></span>
            <div><b>${esc(device.name)}</b><small>${esc(device.branch_name || 'Todas las sucursales')}</small></div>
            <span class="chk-tag ${device.active ? 'ok' : 'bad'}">${device.active ? 'Activa' : 'Pausada'}</span>
          </div>
          <div class="chk-device-chips">
            ${device.methods.map((method) => `<span class="chk-chip">${esc(METHOD_LABELS[method] || method)}</span>`).join('')}
            ${device.require_photo ? '<span class="chk-chip"><i class="ph-bold ph-camera"></i> Foto</span>' : ''}
            ${device.require_geo ? `<span class="chk-chip"><i class="ph-bold ph-map-pin-area"></i> ${device.geo_radius_m} m</span>` : ''}
            ${device.lock_to_branch ? '<span class="chk-chip"><i class="ph-bold ph-lock-key"></i> Sólo su sucursal</span>' : ''}
          </div>
          <div class="chk-device-link"><code>${esc(deviceLink(device))}</code></div>
          <small class="chk-device-last">${device.last_used_at ? `Último uso: ${dateTimeLabel(device.last_used_at)}` : 'Sin uso todavía'}</small>
          <div class="chk-device-actions">
            <a class="btn btn-primary btn-sm" href="${esc(deviceLink(device))}" target="_blank" rel="noopener"><i class="ph-bold ph-arrow-square-out"></i> Abrir</a>
            <button class="btn btn-ghost btn-sm" type="button" data-chk-dev-link="${device.id}"><i class="ph-bold ph-qr-code"></i> Liga y QR</button>
            <button class="btn btn-ghost btn-sm" type="button" data-chk-dev-edit="${device.id}"><i class="ph-bold ph-gear"></i> Configurar</button>
            <button class="btn btn-danger btn-icon btn-sm" type="button" data-chk-dev-del="${device.id}" title="Eliminar"><i class="ph-bold ph-trash"></i></button>
          </div>
        </article>`).join('')
      : emptyState('ph-device-tablet', 'Crea tu primera liga', 'Con “Nueva liga” generas la dirección que abrirás en la tableta o celular que funcionará como reloj checador.');
  }

  function renderSchedules() {
    const list = $c('#chkScheduleList');
    const schedules = BASE?.schedules || [];
    list.innerHTML = schedules.length
      ? schedules.map((schedule) => {
        const workDays = WEEKDAYS.filter(([weekday]) => schedule.days[weekday] && !schedule.days[weekday].is_rest);
        const sample = workDays[0] ? schedule.days[workDays[0][0]] : null;
        const assigned = EMPLOYEES.filter((employee) => Number(employee.schedule_id) === Number(schedule.id)).length;
        return `<div class="chk-schedule-row" style="--chk-sch:${esc(schedule.color || '#6c47ff')}">
          <div>
            <b>${esc(schedule.name)}</b>
            <small>${workDays.length} día(s) laborables${sample ? ` · ${esc(sample.start_time)}–${esc(sample.end_time)}` : ''} · ${assigned} empleado(s)</small>
          </div>
          <div class="chk-row-actions">
            <button class="btn btn-ghost btn-sm" type="button" data-chk-sch-edit="${schedule.id}"><i class="ph-bold ph-pencil-simple"></i></button>
            <button class="btn btn-danger btn-icon btn-sm" type="button" data-chk-sch-del="${schedule.id}"><i class="ph-bold ph-trash"></i></button>
          </div>
        </div>`;
      }).join('')
      : emptyState('ph-calendar-dots', 'Sin horarios', 'Define al menos un horario para poder medir retardos, faltas y tiempo extra.');
  }

  function renderIncidences() {
    $c('#chkIncidenceTable').innerHTML = INCIDENCES.length
      ? `<table class="chk-table chk-table-compact">
          <thead><tr><th>Empleado</th><th>Tipo</th><th>Rango</th><th class="num">Pago</th><th></th></tr></thead>
          <tbody>${INCIDENCES.map((incidence) => {
            const meta = (BASE?.incidence_types || []).find((type) => type.key === incidence.incidence_type);
            return `<tr>
              <td>${esc(incidence.employee_name || 'Todo el personal')}</td>
              <td>${esc(meta?.label || incidence.incidence_type)}</td>
              <td>${dayLabel(incidence.date_from)} — ${dayLabel(incidence.date_to)}</td>
              <td class="num">${Math.round(Number(incidence.pay_factor) * 100)}%</td>
              <td class="num"><button class="btn btn-danger btn-icon btn-sm" type="button" data-chk-inc-del="${incidence.id}"><i class="ph-bold ph-trash"></i></button></td>
            </tr>`;
          }).join('')}</tbody>
        </table>`
      : emptyState('ph-first-aid-kit', 'Sin incidencias este mes', 'Registra vacaciones, permisos, incapacidades o días festivos para que la nómina los considere.');
  }

  function renderRules() {
    const config = BASE?.config || {};
    $c('#chkTrackingEnabled').checked = Boolean(config.attendance_start_enabled);
    $c('#chkTrackingStartDate').value = config.attendance_start_date || '';
    $c('#chkMeasurementPeriod').value = config.default_payroll_period || 'biweekly';
    $c('#chkWeekStartsOn').value = String(config.week_starts_on ?? 1);
    $c('#chkPeriodMode').value = config.attendance_period_mode || 'calendar';
    $c('#chkProrationBasis').value = config.attendance_proration_basis || 'period_workdays';
    $c('#chkReferenceWorkdays').value = config.attendance_reference_workdays ?? 6;
    $c('#chkStdDaily').value = config.standard_daily_hours;
    $c('#chkStdWeekly').value = config.standard_weekly_hours;
    $c('#chkGoalBiweekly').value = config.goal_biweekly_hours;
    $c('#chkGoalMonthly').value = config.goal_monthly_hours;
    // Vinculadas si ya guardan la proporción 1 : 2 : 4.
    $c('#chkGoalLinked').checked = Math.abs(config.goal_biweekly_hours - config.standard_weekly_hours * 2) < 0.01
      && Math.abs(config.goal_monthly_hours - config.standard_weekly_hours * 4) < 0.01;
    $c('#chkLateTolerance').value = config.late_tolerance_min;
    $c('#chkEarlyTolerance').value = config.early_leave_tolerance_min;
    $c('#chkOvertimeMode').value = config.overtime_mode;
    $c('#chkOvertimeMultiplier').value = config.overtime_multiplier;
    $c('#chkOvertimeGrace').value = config.overtime_daily_grace_min;
    $c('#chkOvertimeMax').value = config.overtime_max_daily_min;
    $c('#chkLateMode').value = config.late_mode;
    $c('#chkLateAmount').value = config.late_amount;
    $c('#chkAbsenceExtra').value = config.absence_extra_days;
    $c('#chkAutoClose').value = config.auto_close_hours;
    $c('#chkMinGap').value = config.min_punch_gap_min;
    $c('#chkRound').value = String(config.round_minutes);
    $c('#chkSundayPct').value = config.sunday_premium_pct;
    $c('#chkHolidayMultiplier').value = config.holiday_multiplier;
    $c('#chkAbsenceDeduction').checked = Boolean(config.absence_deduction);
    $c('#chkSundayPremium').checked = Boolean(config.sunday_premium);
    $c('#chkRestOvertime').checked = Boolean(config.rest_day_counts_as_overtime);
    $c('#chkOpenShiftPay').checked = Boolean(config.allow_open_shift_pay);
    $c('#chkBlockEarlyIn').checked = Boolean(config.block_early_in);
    $c('#chkEarlyInMargin').value = config.early_in_margin_min ?? 0;
    $c('#chkBlockEarlyOut').checked = Boolean(config.block_early_out);
    $c('#chkEarlyOutMargin').value = config.early_out_margin_min ?? 0;
    $c('#chkCreditMissing').checked = Boolean(config.credit_missing_punch);
    $c('#chkShowProgress').checked = Boolean(config.show_progress_to_employees);
    $c('#chkWarnLate').checked = Boolean(config.warn_late_entry);
    $c('#chkWarnEarly').checked = Boolean(config.warn_early_leave);
    $c('#chkWarningNote').value = config.warning_note || '';
    syncRuleVisibility();
  }

  function syncRuleVisibility() {
    const tracking = $c('#chkTrackingEnabled').checked;
    $c('#chkTrackingStartFields').hidden = !tracking;
    $c('#chkTrackingStartDate').disabled = !tracking;
    $c('#chkTrackingStartDate').required = tracking;
    $c('#chkWeekStartsOn').disabled = $c('#chkMeasurementPeriod').value !== 'weekly';
    const weeklyProration = $c('#chkProrationBasis').value === 'weekly_daily';
    $c('#chkReferenceWorkdaysField').hidden = !weeklyProration;
    $c('#chkReferenceWorkdays').disabled = !weeklyProration;
    $c('#chkEarlyInMarginField').hidden = !$c('#chkBlockEarlyIn').checked;
    $c('#chkEarlyOutMarginField').hidden = !$c('#chkBlockEarlyOut').checked;
    $c('#chkOvertimeMultiplierField').hidden = $c('#chkOvertimeMode').value !== 'flat';
    $c('#chkLateAmountField').hidden = !['per_minute', 'per_incident'].includes($c('#chkLateMode').value);
  }

  async function saveRules() {
    if ($c('#chkTrackingEnabled').checked && !$c('#chkTrackingStartDate').reportValidity()) return;
    if ($c('#chkProrationBasis').value === 'weekly_daily' && !$c('#chkReferenceWorkdays').reportValidity()) return;
    const payload = {
      attendance_start_enabled: $c('#chkTrackingEnabled').checked ? 1 : 0,
      attendance_start_date: $c('#chkTrackingStartDate').value,
      default_payroll_period: $c('#chkMeasurementPeriod').value,
      week_starts_on: Number($c('#chkWeekStartsOn').value),
      attendance_period_mode: $c('#chkPeriodMode').value,
      attendance_proration_basis: $c('#chkProrationBasis').value,
      attendance_reference_workdays: Number($c('#chkReferenceWorkdays').value),
      standard_daily_hours: Number($c('#chkStdDaily').value),
      standard_weekly_hours: Number($c('#chkStdWeekly').value),
      goal_biweekly_hours: Number($c('#chkGoalBiweekly').value),
      goal_monthly_hours: Number($c('#chkGoalMonthly').value),
      late_tolerance_min: Number($c('#chkLateTolerance').value),
      early_leave_tolerance_min: Number($c('#chkEarlyTolerance').value),
      overtime_mode: $c('#chkOvertimeMode').value,
      overtime_multiplier: Number($c('#chkOvertimeMultiplier').value),
      overtime_daily_grace_min: Number($c('#chkOvertimeGrace').value),
      overtime_max_daily_min: Number($c('#chkOvertimeMax').value),
      late_mode: $c('#chkLateMode').value,
      late_amount: Number($c('#chkLateAmount').value),
      absence_extra_days: Number($c('#chkAbsenceExtra').value),
      auto_close_hours: Number($c('#chkAutoClose').value),
      min_punch_gap_min: Number($c('#chkMinGap').value),
      round_minutes: Number($c('#chkRound').value),
      sunday_premium_pct: Number($c('#chkSundayPct').value),
      holiday_multiplier: Number($c('#chkHolidayMultiplier').value),
      absence_deduction: $c('#chkAbsenceDeduction').checked ? 1 : 0,
      sunday_premium: $c('#chkSundayPremium').checked ? 1 : 0,
      rest_day_counts_as_overtime: $c('#chkRestOvertime').checked ? 1 : 0,
      allow_open_shift_pay: $c('#chkOpenShiftPay').checked ? 1 : 0,
      block_early_in: $c('#chkBlockEarlyIn').checked ? 1 : 0,
      early_in_margin_min: Number($c('#chkEarlyInMargin').value),
      block_early_out: $c('#chkBlockEarlyOut').checked ? 1 : 0,
      early_out_margin_min: Number($c('#chkEarlyOutMargin').value),
      credit_missing_punch: $c('#chkCreditMissing').checked ? 1 : 0,
      show_progress_to_employees: $c('#chkShowProgress').checked ? 1 : 0,
      warn_late_entry: $c('#chkWarnLate').checked ? 1 : 0,
      warn_early_leave: $c('#chkWarnEarly').checked ? 1 : 0,
      warning_note: $c('#chkWarningNote').value.trim(),
    };
    const result = await api('/api/checador/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    BASE.config = result.config;
    ATTENDANCE = null;
    PAYROLL = null;
    applyDefaultPeriod();
    renderTrackingNotice();
    renderRules();
    await loadBoard();
    toast('Reglas de cálculo guardadas');
  }


  /* ═══════════ Adelantos de nómina en cajas: candados y autorizaciones ═══════════ */
  let ADV_AUTH = { items: [], pending_count: 0, code_minutes: 30 };
  const ADV_CODES = new Map();   // id → clave recién generada (sólo vive aquí, el servidor guarda su huella)
  const ADV_SEEN = new Set();
  let ADV_SEEN_READY = false;
  let ADV_TIMER = null;
  const ADV_PERIOD_WORD = { biweekly: 'quincena', weekly: 'semana', monthly: 'mes' };

  function syncAdvanceVisibility() {
    $c('#chkAdvFields').hidden = !$c('#chkAdvEnabled').checked;
    $c('#chkAdvAlertField').hidden = !$c('#chkAdvAlertOn').checked;
    $c('#chkAdvLimitField').hidden = !$c('#chkAdvLimitOn').checked;
  }

  function renderAdvancePolicy() {
    const policy = BASE?.advance_policy || {};
    $c('#chkAdvEnabled').checked = Boolean(policy.enabled);
    $c('#chkAdvPeriod').value = policy.period || 'biweekly';
    $c('#chkAdvAlertOn').checked = policy.alert_enabled !== false;
    $c('#chkAdvAlertPct').value = policy.alert_percent ?? 50;
    $c('#chkAdvLimitOn').checked = policy.limit_enabled !== false;
    $c('#chkAdvLimitPct').value = policy.limit_percent ?? 100;
    syncAdvanceVisibility();
  }

  async function saveAdvancePolicy() {
    const alertOn = $c('#chkAdvAlertOn').checked;
    const limitOn = $c('#chkAdvLimitOn').checked;
    const payload = {
      enabled: $c('#chkAdvEnabled').checked,
      period: $c('#chkAdvPeriod').value,
      alert_enabled: alertOn,
      limit_enabled: limitOn,
    };
    if (alertOn) payload.alert_percent = Number($c('#chkAdvAlertPct').value);
    if (limitOn) payload.limit_percent = Number($c('#chkAdvLimitPct').value);
    const result = await api('/api/checador/advance-policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    BASE.advance_policy = result.policy;
    renderAdvancePolicy();
    toast(result.policy.enabled ? 'Candados de adelantos guardados: las cajas ya los usan' : 'Candados guardados (apagados): las cajas dan adelantos como siempre');
  }

  function advAgo(iso) {
    const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
    if (minutes < 1) return 'hace un momento';
    if (minutes < 60) return `hace ${minutes} min`;
    const hours = Math.round(minutes / 60);
    return hours < 24 ? `hace ${hours} h` : new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' });
  }

  function advClock(iso) {
    return new Date(iso).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function renderAdvAuthBanner() {
    const pending = ADV_AUTH.items.filter((item) => item.status === 'pending');
    const hidden = cashierMode() || employeeViewMode() || !pending.length;
    $c('#chkAdvAuthBanner').hidden = hidden;
    $c('#chkAdvAuthBannerTitle').textContent = pending.length === 1
      ? 'Hay 1 solicitud de adelanto por autorizar'
      : `Hay ${pending.length} solicitudes de adelanto por autorizar`;
    const badge = $c('#chkAdvAuthCount');
    badge.hidden = !pending.length;
    badge.textContent = String(pending.length);
  }

  function advAuthCard(item) {
    const approved = item.status === 'approved';
    const period = ADV_PERIOD_WORD[item.period_kind] || 'periodo';
    const code = ADV_CODES.get(item.id);
    const codeBlock = !approved ? ''
      : code
        ? `<div class="chk-adv-code"><small>Clave para la caja</small><strong>${esc(code.slice(0, 3))} ${esc(code.slice(3))}</strong><span>Díctasela a ${esc(item.requested_by)}. Vale ${ADV_AUTH.code_minutes} min y se usa una sola vez.</span></div>`
        : '<p class="hint">Ya está autorizada. La clave sólo se muestra al generarla: si no la anotaste, genera otra.</p>';
    return `<article class="chk-adv-card ${approved ? 'is-approved' : ''}">
      <div class="chk-adv-card-head">
        <div><b>${esc(item.employee_name)}</b><span>${esc(item.branch_name || 'Sin sucursal')} · pide ${esc(item.requested_by)} · ${esc(advAgo(item.requested_at))}</span></div>
        <strong class="chk-adv-amount">${currency(item.amount)}</strong>
      </div>
      <div class="chk-adv-facts">
        <span>Adelantos de la ${period} (${item.advance_count}): <b>${currency(item.accumulated)}</b></span>
        <span>Con este adelanto: <b>${currency(item.accumulated + item.amount)}</b></span>
        <span>Sueldo de la ${period}: <b>${item.salary ? currency(item.salary) : '—'}</b>${item.percent !== null ? ` · <b>${item.percent} %</b>` : ''}</span>
      </div>
      ${codeBlock}
      <div class="chk-adv-actions">
        <button type="button" class="btn ${approved ? 'btn-ghost' : 'btn-primary'} btn-sm" data-adv-approve="${item.id}"><i class="ph-bold ph-key"></i> ${approved ? 'Generar otra clave' : 'Autorizar y ver clave'}</button>
        <button type="button" class="btn btn-ghost btn-sm" data-adv-reject="${item.id}"><i class="ph-bold ph-x"></i> Rechazar</button>
      </div>
    </article>`;
  }

  function renderAdvAuthModal() {
    const open = ADV_AUTH.items.filter((item) => ['pending', 'approved'].includes(item.status));
    const done = ADV_AUTH.items.filter((item) => !['pending', 'approved'].includes(item.status)).slice(0, 12);
    $c('#chkAdvAuthOpen').innerHTML = open.length
      ? open.map(advAuthCard).join('')
      : emptyState('ph-check-circle', 'Sin solicitudes abiertas', 'Cuando una caja pida un adelanto que rebase el límite aparecerá aquí.');
    const tags = {
      used: '<span class="chk-tag ok">Usada</span>', rejected: '<span class="chk-tag bad">Rechazada</span>',
      expired: '<span class="chk-tag rest">Venció</span>',
    };
    $c('#chkAdvAuthHistory').innerHTML = done.length
      ? `<table class="chk-table"><thead><tr><th>Fecha</th><th>Empleado</th><th>Pidió</th><th class="num">Monto</th><th>Estado</th></tr></thead><tbody>${done.map((item) => `<tr>
          <td>${esc(advClock(item.requested_at))}</td><td><b>${esc(item.employee_name)}</b></td>
          <td>${esc(item.requested_by)}${item.branch_name ? `<small> ${esc(item.branch_name)}</small>` : ''}</td>
          <td class="num">${currency(item.amount)}</td><td>${tags[item.status] || esc(item.status)}</td></tr>`).join('')}</tbody></table>`
      : '<p class="hint">Todavía no hay solicitudes anteriores.</p>';
  }

  async function loadAdvAuth({ silent = false } = {}) {
    if (cashierMode() || employeeViewMode()) return;
    const data = await api('/api/checador/advance-authorizations');
    const fresh = data.items.filter((item) => item.status === 'pending' && !ADV_SEEN.has(item.id));
    data.items.forEach((item) => ADV_SEEN.add(item.id));
    if (fresh.length && ADV_SEEN_READY && silent) toast(`Una caja pide autorizar un adelanto de ${fresh[0].employee_name}`);
    ADV_SEEN_READY = true;
    ADV_AUTH = data;
    // Una clave mostrada se olvida cuando la solicitud ya no está autorizada (usada, vencida…).
    for (const id of [...ADV_CODES.keys()]) {
      if (!data.items.some((item) => item.id === id && item.status === 'approved')) ADV_CODES.delete(id);
    }
    renderAdvAuthBanner();
    if ($c('#chkAdvAuthModal')?.classList.contains('show')) renderAdvAuthModal();
  }

  function startAdvAuthPolling() {
    if (ADV_TIMER) return;
    ADV_TIMER = setInterval(() => {
      const visible = document.visibilityState === 'visible' && $c('#view-checador')?.classList.contains('active');
      if (!visible || cashierMode() || employeeViewMode()) return;
      loadAdvAuth({ silent: true }).catch(() => {});
    }, 15000);
  }

  async function openAdvAuthModal() {
    renderAdvAuthModal();
    openModal('chkAdvAuthModal');
    await loadAdvAuth();
    renderAdvAuthModal();
  }

  async function approveAdvAuth(id) {
    const result = await api(`/api/checador/advance-authorizations/${id}/approve`, { method: 'POST' });
    ADV_CODES.set(id, String(result.code));
    ADV_AUTH.code_minutes = result.code_minutes || ADV_AUTH.code_minutes;
    await loadAdvAuth();
    toast('Autorizado: díctale la clave a la caja');
  }

  async function rejectAdvAuth(id) {
    const ok = await askConfirm('¿Rechazar el adelanto?', 'La caja verá que no se autorizó y no podrá registrarlo con esta solicitud.', { yesLabel: '<i class="ph-bold ph-x"></i> Sí, rechazar' });
    if (!ok) return;
    await api(`/api/checador/advance-authorizations/${id}/reject`, { method: 'POST' });
    ADV_CODES.delete(id);
    await loadAdvAuth();
    toast('Solicitud rechazada');
  }

  /* ═══════════ Modales: dispositivos ═══════════ */
  function openDeviceModal(device = null) {
    $c('#chkDeviceModalTitle').innerHTML = device
      ? '<i class="ph-bold ph-gear"></i> Configurar liga'
      : '<i class="ph-bold ph-device-tablet"></i> Nueva liga de checador';
    $c('#chkDeviceId').value = device?.id || '';
    $c('#chkDeviceName').value = device?.name || '';
    $c('#chkDeviceBranch').innerHTML = branchOptions(device?.branch_id || '', 'Todas / sin sucursal');
    const methods = device?.methods || ['pin'];
    $$c('#chkDeviceModal .chk-method-picker input').forEach((input) => {
      input.checked = methods.includes(input.value);
    });
    $c('#chkDeviceLock').checked = device ? device.lock_to_branch : true;
    $c('#chkDevicePhoto').checked = Boolean(device?.require_photo);
    $c('#chkDeviceGeo').checked = Boolean(device?.require_geo);
    $c('#chkDeviceLat').value = device?.geo_lat ?? '';
    $c('#chkDeviceLng').value = device?.geo_lng ?? '';
    $c('#chkDeviceRadius').value = device?.geo_radius_m || 150;
    $c('#chkDeviceActive').checked = device ? device.active : true;
    $c('#chkDeviceGeoFields').hidden = !$c('#chkDeviceGeo').checked;
    openModal('chkDeviceModal');
    setTimeout(() => $c('#chkDeviceName').focus(), 60);
  }

  function openLinkModal(device) {
    LINK_DEVICE = device;
    const url = deviceLink(device);
    const endpoint = `${url.replace('/checador/', '/api/checador/kiosk/')}/device-punch`;
    $c('#chkLinkUrl').value = url;
    $c('#chkLinkQr').src = qrImage(url, 220);
    $c('#chkApiEndpoint').value = endpoint;
    $c('#chkApiKey').value = device.api_key;
    $c('#chkApiSample').textContent = `curl -X POST "${endpoint}" \\
  -H "Content-Type: application/json" \\
  -H "x-checador-key: ${device.api_key}" \\
  -d '{"external_id":"ID_DEL_LECTOR","type":"in"}'`;
    openModal('chkLinkModal');
  }

  /* ═══════════ Modales: horarios ═══════════ */
  function renderScheduleDraft() {
    $c('#chkScheduleDays').innerHTML = WEEKDAYS.map(([weekday, name]) => {
      const day = SCHEDULE_DRAFT.find((item) => item.weekday === weekday)
        || { weekday, is_rest: 1, start_time: '09:00', end_time: '18:00', break_minutes: 0 };
      return `<div class="chk-week-row ${day.is_rest ? 'is-rest' : ''}" data-weekday="${weekday}">
        <label class="chk-week-day"><input type="checkbox" data-field="work" ${day.is_rest ? '' : 'checked'} /><span>${name}</span></label>
        <input type="time" data-field="start" value="${esc(day.start_time)}" ${day.is_rest ? 'disabled' : ''} />
        <input type="time" data-field="end" value="${esc(day.end_time)}" ${day.is_rest ? 'disabled' : ''} />
        <input type="number" data-field="break" min="0" max="480" step="5" value="${Number(day.break_minutes) || 0}" ${day.is_rest ? 'disabled' : ''} />
      </div>`;
    }).join('');
  }

  function collectScheduleDraft() {
    return $$c('#chkScheduleDays .chk-week-row').map((row) => ({
      weekday: Number(row.dataset.weekday),
      is_rest: row.querySelector('[data-field="work"]').checked ? 0 : 1,
      start_time: row.querySelector('[data-field="start"]').value || '09:00',
      end_time: row.querySelector('[data-field="end"]').value || '18:00',
      break_minutes: Number(row.querySelector('[data-field="break"]').value) || 0,
    }));
  }

  function openScheduleModal(schedule = null) {
    $c('#chkScheduleModalTitle').innerHTML = schedule
      ? '<i class="ph-bold ph-pencil-simple"></i> Editar horario'
      : '<i class="ph-bold ph-calendar-dots"></i> Nuevo horario';
    $c('#chkScheduleId').value = schedule?.id || '';
    $c('#chkScheduleName').value = schedule?.name || '';
    $c('#chkScheduleNotes').value = schedule?.notes || '';
    $c('#chkScheduleBranch').innerHTML = branchOptions(schedule?.branch_id || '', 'Todas / sin sucursal');
    SCHEDULE_DRAFT = schedule
      ? Object.values(schedule.days).map((day) => ({ ...day, is_rest: day.is_rest ? 1 : 0 }))
      : WEEKDAYS.map(([weekday]) => ({
        weekday,
        is_rest: weekday === 0 ? 1 : 0,
        start_time: '09:00',
        end_time: weekday === 6 ? '14:00' : '18:00',
        break_minutes: weekday === 6 ? 0 : 60,
      }));
    renderScheduleDraft();
    openModal('chkScheduleModal');
    setTimeout(() => $c('#chkScheduleName').focus(), 60);
  }

  /* ═══════════ Modales: empleados ═══════════ */
  function syncRateHint() {
    const labels = {
      monthly: 'Se divide entre 30 días para obtener el salario diario.',
      biweekly: 'Se divide entre 15 días para obtener el salario diario.',
      weekly: 'Se divide entre 7 días para obtener el salario diario.',
      daily: 'Importe por cada día efectivamente laborado.',
      hourly: 'Importe por cada hora ordinaria registrada.',
    };
    $c('#chkEmpRateHint').textContent = labels[$c('#chkEmpPayType').value] || '';
  }

  function openEmployeeModal(employee = null) {
    stopEmployeeCamera();
    EMPLOYEE_PHOTO_DATA = '';
    $c('#chkEmployeeModalTitle').innerHTML = employee
      ? '<i class="ph-bold ph-pencil-simple"></i> Editar empleado'
      : '<i class="ph-bold ph-user-plus"></i> Nuevo empleado';
    $c('#chkEmployeeId').value = employee?.id || '';
    $c('#chkEmpName').value = employee?.name || '';
    $c('#chkEmpCodeInput').value = employee?.emp_code || '';
    $c('#chkEmpPosition').value = employee?.position || '';
    $c('#chkEmpBranch').innerHTML = branchOptions(employee?.branch_id || '', 'Selecciona una sucursal');
    renderEmployeeBranches(employee?.branch_ids || []);
    $c('#chkEmpSchedule').innerHTML = scheduleOptions(employee?.schedule_id || '');
    $c('#chkEmpRestWeekday').value = employee?.rest_weekday ?? '';
    $c('#chkEmpHireDate').value = employee?.hire_date ? String(employee.hire_date).slice(0, 10) : '';
    $c('#chkEmpPayType').value = employee?.pay_type || 'monthly';
    $c('#chkEmpPayRate').value = employee?.pay_rate || '';
    $c('#chkEmpPhone').value = employee?.phone || '';
    $c('#chkEmpEmail').value = employee?.email || '';
    $c('#chkEmpPin').value = '';
    $c('#chkEmpExternalBioId').value = employee?.external_biometric_id || '';
    $c('#chkEmpPinHint').textContent = employee?.has_pin
      ? 'Ya tiene NIP. Escribe uno nuevo sólo si quieres reemplazarlo.'
      : 'El empleado usará este NIP junto con su número para checar.';
    $c('#chkEmpClockEnabled').checked = employee ? employee.clock_enabled : true;
    $c('#chkEmpActive').checked = employee ? employee.active : true;
    populateEmployeeBioDevices(employee);
    const preview = $c('#chkEmpPhotoPreview');
    preview.src = employee?.photo_url || '';
    preview.hidden = !employee?.photo_url;
    $c('#chkEmpPhotoHint').textContent = 'La foto se guarda al guardar el empleado.';
    $c('#chkEmpPhotoFile').value = '';
    syncRateHint();
    openModal('chkEmployeeModal');
    setTimeout(() => $c('#chkEmpName').focus(), 60);
  }

  function selectedEmployeeBranches() {
    return [...new Set([
      Number($c('#chkEmpBranch').value || 0),
      ...$$c('#chkEmpBranches input:checked').map((input) => Number(input.value)),
    ].filter(Boolean))];
  }

  function renderEmployeeBranches(selected = []) {
    const primary = Number($c('#chkEmpBranch').value || 0);
    $c('#chkEmpBranches').innerHTML = (BASE?.branches || [])
      .filter((branch) => Number(branch.id) !== primary)
      .map((branch) => `<label class="chk-branch-option"><input type="checkbox" value="${Number(branch.id)}" ${selected.map(Number).includes(Number(branch.id)) ? 'checked' : ''} /><span>${esc(branch.name)}</span></label>`).join('')
      || '<span class="hint">No hay otras sucursales activas.</span>';
  }

  function populateEmployeeBioDevices(employee) {
    const branchIds = selectedEmployeeBranches();
    const eligibleDevices = (BASE?.devices || []).filter((device) => device.active
      && device.methods.includes('biometric') && device.methods.includes('pin')
      && (!device.lock_to_branch || !device.branch_id || branchIds.includes(Number(device.branch_id))));
    $c('#chkEmpBioDevice').innerHTML = eligibleDevices.length
      ? eligibleDevices.map((device) => `<option value="${device.id}">${esc(device.name)}${device.branch_name ? ` · ${esc(device.branch_name)}` : ''}</option>`).join('')
      : '<option value="">Sin liga compatible</option>';
    $c('#chkEmpBioDevice').disabled = !employee || !eligibleDevices.length;
    $c('#chkEmpBioOpen').disabled = !employee || !eligibleDevices.length;
    $c('#chkEmpBioCopy').disabled = !employee || !eligibleDevices.length;
    updateEmployeeBioStatus(employee);
  }

  function selectedBioDevice() {
    return BASE?.devices?.find((device) => String(device.id) === $c('#chkEmpBioDevice').value);
  }

  function updateEmployeeBioStatus(employee) {
    const device = selectedBioDevice();
    const count = (employee?.credentials || []).filter((credential) => Number(credential.device_id) === Number(device?.id)).length;
    $c('#chkEmpBioStatus').textContent = !employee
      ? 'Guarda al empleado antes de registrar la biometría en la liga.'
      : !device ? 'Crea una liga activa con NIP y biometría para registrar a este empleado.'
        : count ? `${count} credencial(es) registrada(s) para esta liga.`
          : 'Sin credencial en esta liga. Abre la liga en el equipo y registra al empleado con su NIP.';
  }

  function stopEmployeeCamera() {
    EMPLOYEE_CAMERA_STREAM?.getTracks().forEach((track) => track.stop());
    EMPLOYEE_CAMERA_STREAM = null;
    $c('#chkEmpPhotoVideo').srcObject = null;
    $c('#chkEmpPhotoVideo').hidden = true;
    $c('#chkEmpPhotoTake').hidden = true;
  }

  function setEmployeePhotoFromImage(image) {
    const canvas = document.createElement('canvas');
    const width = image.videoWidth || image.naturalWidth;
    const height = image.videoHeight || image.naturalHeight;
    if (!width || !height) throw new Error('La cámara aún no tiene imagen; intenta de nuevo.');
    const scale = Math.min(1, 640 / Math.max(width, height));
    canvas.width = Math.round((image.videoWidth || image.naturalWidth) * scale);
    canvas.height = Math.round((image.videoHeight || image.naturalHeight) * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const photo = canvas.toDataURL('image/jpeg', 0.78);
    if (photo.length > 900 * 1024) throw new Error('La foto es demasiado grande; elige otra imagen.');
    EMPLOYEE_PHOTO_DATA = photo;
    $c('#chkEmpPhotoPreview').src = EMPLOYEE_PHOTO_DATA;
    $c('#chkEmpPhotoPreview').hidden = false;
    $c('#chkEmpPhotoHint').textContent = 'Foto lista. Guarda el empleado para conservarla.';
  }

  /* ═══════════ Gafete / credencial del empleado ═══════════ */
  // Un solo diseño para vista previa, impresión (CR80: 54 × 85.6 mm) y la imagen descargable.
  const BADGE_CSS = `
    .idc{--brand:#6c47ff;--brand-ink:#fff;position:relative;width:54mm;height:85.6mm;font-size:2.35mm;box-sizing:border-box;
      display:flex;flex-direction:column;align-items:center;overflow:hidden;border-radius:3.2mm;background:#fff;color:#0f172a;
      font-family:'Plus Jakarta Sans',system-ui,-apple-system,sans-serif;box-shadow:0 0 0 .25mm #dfe3ec;
      -webkit-print-color-adjust:exact;print-color-adjust:exact;break-inside:avoid;page-break-inside:avoid}
    .idc *{box-sizing:border-box;margin:0}
    .idc-band{position:absolute;inset:0 0 auto 0;height:12.6em;background:linear-gradient(135deg,var(--brand),color-mix(in srgb,var(--brand) 62%,#000));
      clip-path:ellipse(95% 100% at 50% 0)}
    .idc-band::after{content:'';position:absolute;right:-3em;top:-3em;width:10em;height:10em;border-radius:50%;background:rgba(255,255,255,.12)}
    .idc-top{position:relative;z-index:1;width:100%;display:flex;align-items:center;gap:.9em;padding:1.3em 1.4em 0;color:var(--brand-ink)}
    .idc-logo{width:3.6em;height:3.6em;border-radius:1em;background:#fff;display:grid;place-items:center;overflow:hidden;flex:0 0 auto;
      box-shadow:0 .3em .8em rgba(0,0,0,.18);color:var(--brand);font-weight:800;font-size:1.05em}
    .idc-logo img{width:100%;height:100%;object-fit:contain;padding:.25em}
    .idc-biz{min-width:0;line-height:1.15}
    .idc-biz b{display:block;font-size:1.12em;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .idc-biz small{display:block;font-size:.72em;font-weight:700;letter-spacing:.08em;text-transform:uppercase;opacity:.85}
    .idc-photo{position:relative;z-index:1;margin-top:1.5em;width:7.6em;height:7.6em;border-radius:50%;border:.38em solid #fff;
      background:var(--avatar,#6c47ff);display:grid;place-items:center;overflow:hidden;color:#fff;font-weight:800;font-size:1.05em;
      box-shadow:0 .4em 1.1em rgba(15,23,42,.2)}
    .idc-photo span{font-size:2.3em}
    .idc-photo img{width:100%;height:100%;object-fit:cover}
    .idc-name{margin-top:.75em;padding:0 1.2em;text-align:center;font-size:1.35em;font-weight:800;line-height:1.15;letter-spacing:-.01em;
      display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .idc-role{margin-top:.3em;padding:0 1.2em;text-align:center;font-size:.86em;font-weight:650;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
    .idc-qr{margin-top:auto;width:12.4em;height:12.4em;padding:.45em;border-radius:1em;background:#fff;border:.13em solid #e2e8f0}
    .idc-qr svg{display:block;width:100%;height:100%}
    .idc-code{margin-top:.45em;font-size:.95em;font-weight:800;letter-spacing:.06em;color:#0f172a}
    .idc-foot{width:100%;margin-top:.7em;padding:.75em 1em;text-align:center;background:var(--brand);color:var(--brand-ink);
      font-size:.74em;font-weight:800;letter-spacing:.06em;text-transform:uppercase}
    .idc-sheet{display:flex;flex-wrap:wrap;gap:6mm}
    .idc-cut{padding:1.2mm;border:.2mm dashed #cbd5e1;border-radius:4mm}
    @page{size:letter;margin:12mm}
  `;

  function ensureBadgeStyles() {
    if (document.getElementById('chkBadgeStyles')) return;
    const style = document.createElement('style');
    style.id = 'chkBadgeStyles';
    style.textContent = BADGE_CSS;
    document.head.appendChild(style);
  }

  function absoluteUrl(url) {
    if (!url) return '';
    try { return new URL(url, location.origin).href; } catch { return ''; }
  }

  function brandInfo() {
    const color = /^#[0-9a-f]{6}$/i.test(ME?.tenant?.primaryColor || '') ? ME.tenant.primaryColor : '#6c47ff';
    const [r, g, b] = [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
    // Texto oscuro sobre colores de marca claros (amarillos, verdes limón…).
    const light = (0.299 * r + 0.587 * g + 0.114 * b) > 170;
    return {
      name: ME?.tenant?.businessName || 'Mi negocio',
      logo: absoluteUrl(ME?.tenant?.logo),
      color,
      ink: light ? '#0f172a' : '#ffffff',
    };
  }

  function badgeRole(badge) {
    return [badge.position, badge.branch_name].filter(Boolean).join(' · ') || 'Personal';
  }

  function badgeCard(badge, brand = brandInfo()) {
    const photo = badge.photo_url
      ? `<img src="${esc(absoluteUrl(badge.photo_url))}" alt="" />`
      : `<span>${esc(initials(badge.name))}</span>`;
    // El SVG del QR lo genera el servidor (librería qrcode) a partir del token del empleado.
    return `<article class="idc" style="--brand:${brand.color};--brand-ink:${brand.ink};--avatar:${esc(badge.avatar_color || '#6c47ff')}">
      <div class="idc-band"></div>
      <header class="idc-top">
        <span class="idc-logo">${brand.logo ? `<img src="${esc(brand.logo)}" alt="" />` : esc(initials(brand.name))}</span>
        <div class="idc-biz"><b>${esc(brand.name)}</b><small>Credencial de personal</small></div>
      </header>
      <div class="idc-photo">${photo}</div>
      <h2 class="idc-name">${esc(badge.name)}</h2>
      <p class="idc-role">${esc(badgeRole(badge))}</p>
      <div class="idc-qr">${badge.qr_svg}</div>
      <p class="idc-code">No. ${esc(badge.emp_code || '—')}</p>
      <footer class="idc-foot">Escanea al entrar y salir</footer>
    </article>`;
  }

  async function fetchBadges(employeeId = 0) {
    const data = await api(`/api/checador/badges${employeeId ? `?employee_id=${encodeURIComponent(employeeId)}` : ''}`);
    return data.badges || [];
  }

  function printBadges(badges, title) {
    const brand = brandInfo();
    printDocument(title, `<h1>${esc(title)}</h1>
      <p class="meta">${esc(brand.name)} · ${badges.length} empleado(s) · Recorta por la línea punteada (tamaño credencial 54 × 85.6 mm)</p>
      <div class="idc-sheet">${badges.map((badge) => `<div class="idc-cut">${badgeCard(badge, brand)}</div>`).join('')}</div>`, BADGE_CSS);
  }

  /* — Imagen descargable (PNG) para el celular del empleado — */
  function loadImage(src, { cors = false } = {}) {
    return new Promise((resolve) => {
      if (!src) { resolve(null); return; }
      const image = new Image();
      // Con CORS el canvas no queda «contaminado»; si el servidor no lo permite se dibuja sin esa imagen.
      if (cors) image.crossOrigin = 'anonymous';
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = src;
    });
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawCover(ctx, image, x, y, w, h, contain = false) {
    const scale = contain ? Math.min(w / image.width, h / image.height) : Math.max(w / image.width, h / image.height);
    const dw = image.width * scale;
    const dh = image.height * scale;
    ctx.drawImage(image, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }

  function fitText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1);
    return `${out}…`;
  }

  function wrapLines(ctx, text, maxWidth, maxLines) {
    const words = String(text).split(/\s+/);
    const lines = [];
    let line = '';
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (ctx.measureText(next).width <= maxWidth || !line) line = next;
      else { lines.push(line); line = word; }
    }
    if (line) lines.push(line);
    if (lines.length > maxLines) {
      const kept = lines.slice(0, maxLines);
      kept[maxLines - 1] = fitText(ctx, `${kept[maxLines - 1]} ${lines.slice(maxLines).join(' ')}`, maxWidth);
      return kept;
    }
    return lines;
  }

  async function badgeCanvas(badge) {
    const brand = brandInfo();
    const W = 720;
    const H = Math.round(W * (85.6 / 54));
    const font = "'Plus Jakarta Sans', system-ui, -apple-system, sans-serif";
    await document.fonts?.ready;
    const qrSvg = String(badge.qr_svg).replace('<svg ', '<svg width="900" height="900" ');
    const [logo, photo, qr] = await Promise.all([
      loadImage(brand.logo, { cors: true }),
      loadImage(absoluteUrl(badge.photo_url), { cors: true }),
      loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`),
    ]);

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    roundRect(ctx, 0, 0, W, H, 44);
    ctx.save();
    ctx.clip();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);

    // Banda superior con la curva del diseño impreso.
    const band = ctx.createLinearGradient(0, 0, W, 380);
    band.addColorStop(0, brand.color);
    band.addColorStop(1, `color-mix(in srgb, ${brand.color} 62%, #000)`);
    ctx.fillStyle = band;
    if (ctx.fillStyle === '#000000') ctx.fillStyle = brand.color; // navegadores sin color-mix en canvas
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(W, 0);
    ctx.lineTo(W, 300);
    ctx.quadraticCurveTo(W / 2, 430, 0, 300);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.arc(W - 40, 20, 150, 0, Math.PI * 2);
    ctx.fill();

    // Logo y negocio.
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.18)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    roundRect(ctx, 44, 44, 112, 112, 28);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.restore();
    if (logo) {
      ctx.save();
      roundRect(ctx, 52, 52, 96, 96, 22);
      ctx.clip();
      drawCover(ctx, logo, 52, 52, 96, 96, true);
      ctx.restore();
    } else {
      ctx.fillStyle = brand.color;
      ctx.font = `800 40px ${font}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initials(brand.name), 100, 102);
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = brand.ink;
    ctx.font = `800 38px ${font}`;
    ctx.fillText(fitText(ctx, brand.name, W - 230), 182, 96);
    ctx.globalAlpha = 0.85;
    ctx.font = `700 19px ${font}`;
    ctx.fillText('CREDENCIAL DE PERSONAL', 182, 130);
    ctx.globalAlpha = 1;

    // Foto o iniciales.
    const cx = W / 2;
    const cy = 330;
    const radius = 118;
    ctx.save();
    ctx.shadowColor = 'rgba(15,23,42,0.22)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 10;
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 12, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = badge.avatar_color || '#6c47ff';
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    if (photo) drawCover(ctx, photo, cx - radius, cy - radius, radius * 2, radius * 2);
    else {
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 92px ${font}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initials(badge.name), cx, cy + 4);
    }
    ctx.restore();

    // Nombre y puesto.
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#0f172a';
    ctx.font = `800 48px ${font}`;
    const nameLines = wrapLines(ctx, badge.name, W - 90, 2);
    let y = 520;
    nameLines.forEach((line) => { ctx.fillText(line, cx, y); y += 54; });
    ctx.fillStyle = '#64748b';
    ctx.font = `650 26px ${font}`;
    ctx.fillText(fitText(ctx, badgeRole(badge), W - 90), cx, y + 2);

    // QR, número y pie.
    const footH = 74;
    const codeY = H - footH - 34;
    const qrSize = 380;
    const qrY = codeY - 44 - qrSize;
    roundRect(ctx, cx - qrSize / 2 - 16, qrY - 16, qrSize + 32, qrSize + 32, 30);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#e2e8f0';
    ctx.stroke();
    if (qr) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(qr, cx - qrSize / 2, qrY, qrSize, qrSize);
      ctx.imageSmoothingEnabled = true;
    }
    ctx.fillStyle = '#0f172a';
    ctx.font = `800 30px ${font}`;
    ctx.fillText(`No. ${badge.emp_code || '—'}`, cx, codeY);
    ctx.fillStyle = brand.color;
    ctx.fillRect(0, H - footH, W, footH);
    ctx.fillStyle = brand.ink;
    ctx.font = `800 22px ${font}`;
    ctx.fillText('ESCANEA AL ENTRAR Y SALIR', cx, H - footH / 2 + 8);
    ctx.restore();
    return canvas;
  }

  function badgeFileName(badge) {
    const slug = String(badge.name || 'empleado').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return `gafete-${badge.emp_code || badge.id}-${slug || 'empleado'}.png`;
  }

  async function badgeBlob(badge) {
    const canvas = await badgeCanvas(badge);
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No se pudo generar la imagen del gafete'))), 'image/png');
    });
  }

  async function downloadBadge(badge) {
    const blob = await badgeBlob(badge);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = badgeFileName(badge);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
    toast('Gafete descargado');
  }

  async function shareBadge(badge) {
    const file = new File([await badgeBlob(badge)], badgeFileName(badge), { type: 'image/png' });
    if (!navigator.canShare?.({ files: [file] })) { await downloadBadge(badge); return; }
    try {
      await navigator.share({ files: [file], title: `Gafete de ${badge.name}`, text: 'Muestra este QR en el checador al entrar y salir.' });
    } catch (error) {
      if (error?.name !== 'AbortError') throw error;
    }
  }

  async function openBadgeModal(employee) {
    if (!employee) return;
    ensureBadgeStyles();
    const [badge] = await fetchBadges(employee.id);
    if (!badge) { toast('Este empleado no tiene código de gafete', true); return; }
    BADGE_EMPLOYEE = badge;
    $c('#chkBadgeBody').innerHTML = `
      <div class="chk-badge-preview">${badgeCard(badge)}</div>
      <p class="hint">QR único de ${esc(badge.name)}. Imprímelo como credencial o descárgalo para que lo muestre desde su celular en el checador. Al renovar el código, el anterior deja de funcionar.</p>`;
    $c('#chkBadgeShare').hidden = !navigator.canShare;
    openModal('chkBadgeModal');
  }

  /* ═══════════ Pestañas ═══════════ */
  async function openTab(name) {
    if (employeeViewMode() && name !== 'attendance') return;
    TAB = name;
    $$c('#chkTabs button').forEach((button) => button.classList.toggle('on', button.dataset.chkTab === name));
    $c('#chkPanelBoard').hidden = name !== 'board';
    $c('#chkPanelAttendance').hidden = name !== 'attendance';
    $c('#chkPanelEmployees').hidden = name !== 'employees';
    $c('#chkPanelPayroll').hidden = name !== 'payroll';
    $c('#chkPanelConfig').hidden = name !== 'config';

    try {
      if (name === 'board') await loadBoard();
      if (name === 'attendance' && !ATTENDANCE) await loadAttendance();
      if (name === 'employees') renderEmployees();
      if (name === 'payroll') {
        if (!PAYROLL) await loadPayroll();
        await loadPeriods();
      }
      if (name === 'config') {
        renderDevices();
        renderSchedules();
        renderRules();
        renderAdvancePolicy();
        await loadIncidences();
      }
    } catch (error) {
      toast(error.message, true);
    }
  }

  async function refreshCurrentTab() {
    if (cashierMode()) {
      await loadCashierProgress({ silent: true });
      toast('Información actualizada');
      return;
    }
    if (employeeViewMode()) {
      await loadAttendance();
      toast('Información actualizada');
      return;
    }
    await loadBase();
    if (TAB === 'attendance') await loadAttendance();
    else if (TAB === 'payroll') { await loadPayroll(); await loadPeriods(); }
    else await openTab(TAB);
    toast('Información actualizada');
  }

  /* ═══════════ Avance de horas (cajas) ═══════════ */
  // Lo único que ve una caja: por cada empleado de su sucursal, cuántas horas lleva contra su meta
  // del periodo configurado. El turno en curso se muestra aparte y suma a la barra al checar salida.
  let CASHIER_PROGRESS_TIMER = null;

  function cashierProgressCard(row) {
    const progress = row.progress;
    const header = `<div class="chk-cell-emp"><span class="chk-avatar sm" style="background:${esc(row.employee.avatar_color || '#6c47ff')}">${esc(initials(row.employee.name))}</span>
      <div><b>${esc(row.employee.name)}</b><small>${row.employee.emp_code ? `No. ${esc(row.employee.emp_code)}` : ''}</small></div></div>`;
    if (!progress?.goal_minutes) {
      return `<article class="chk-cprogress-card" data-chk-employee="${row.employee.id}">${header}
        <p class="hint chk-cprogress-none"><i class="ph-bold ph-minus-circle"></i> Sin meta de horas asignada.</p></article>`;
    }
    const goal = progress.goal_minutes;
    const live = Math.max(0, Number(row.live_minutes) || 0);
    const fill = Math.max(0, Math.min(100, Number(progress.percent) || 0));
    const liveFill = Math.max(0, Math.min(100 - fill, (live / goal) * 100));
    const done = progress.status === 'done';
    const tone = done ? 'ok' : progress.status === 'pending' ? 'info' : 'brand';
    const foot = done
      ? `<span class="chk-cprogress-ok"><i class="ph-bold ph-seal-check"></i> Meta alcanzada${progress.extra_minutes ? ` · +${hours(progress.extra_minutes)} h extra` : ''}</span>`
      : progress.status === 'pending'
        ? '<span><i class="ph-bold ph-calendar-plus"></i> El seguimiento aún no comienza</span>'
        : `<span><i class="ph-bold ph-hourglass-medium"></i> Faltan <b>${hours(progress.remaining_minutes)} h</b></span>`;
    const liveNote = live
      ? `<span class="chk-cprogress-live-note"><i class="ph-bold ph-timer"></i> En turno: ${hours(live)} h · se suma al checar tu salida</span>`
      : '';
    return `<article class="chk-cprogress-card tone-${tone}" data-chk-employee="${row.employee.id}">
      <div class="chk-cprogress-head">${header}${live ? '<span class="chk-tag info"><i class="ph-bold ph-broadcast"></i> En turno</span>' : ''}</div>
      <div class="chk-cprogress-numbers">
        <span><b>${hours(progress.worked_minutes)}</b><small> / ${hours(goal)} h</small></span>
        <strong>${pct(progress.percent)}</strong>
      </div>
      <div class="chk-progress-track chk-cprogress-track" role="progressbar" aria-label="Horas trabajadas contra la meta"
        aria-valuemin="0" aria-valuemax="${goal}" aria-valuenow="${Math.min(progress.worked_minutes, goal)}"
        aria-valuetext="${hours(progress.worked_minutes)} de ${hours(goal)} horas" style="--chk-fill:${fill}%;--chk-live:${liveFill}%">
        <span class="chk-progress-fill"></span>${live ? '<span class="chk-cprogress-livebar"></span>' : ''}
      </div>
      <div class="chk-cprogress-foot">${foot}${liveNote}</div>
    </article>`;
  }

  function renderCashierProgress(data) {
    const title = `<i class="ph-bold ph-target"></i> Avance de horas · ${esc(data.period?.label ? `esta ${data.period.label}` : 'del periodo')}`;
    $c('#chkAttendanceTitle').innerHTML = title;
    const clock = new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' });
    $c('#chkAttendanceRange').textContent = `${dayLabel(data.from)} — ${dayLabel(data.to)} · actualizado ${clock}`;
    if (!data.enabled) {
      $c('#chkAttendanceTable').innerHTML = emptyState('ph-eye-slash', 'El avance de horas no está disponible', 'El administrador no lo tiene activado para el personal.');
      return;
    }
    $c('#chkAttendanceTable').innerHTML = data.rows.length
      ? `<div class="chk-cprogress-list">${data.rows.map(cashierProgressCard).join('')}</div>`
      : emptyState('ph-users', 'Sin empleados en esta sucursal', 'Aún no hay personal con el checador habilitado en esta sucursal.');
  }

  async function loadCashierProgress({ silent = false } = {}) {
    const data = await api('/api/checador/reports/progress');
    renderCashierProgress(data);
    if (!silent) startCashierProgressRefresh();
  }

  /** Mientras la pantalla está a la vista, se refresca sola cada minuto para que la barra avance. */
  function startCashierProgressRefresh() {
    if (CASHIER_PROGRESS_TIMER) return;
    CASHIER_PROGRESS_TIMER = setInterval(() => {
      const visible = document.visibilityState === 'visible' && $c('#view-checador')?.classList.contains('active');
      if (!visible || !cashierMode()) return;
      loadCashierProgress({ silent: true }).catch(() => {});
    }, 60000);
  }

  /** Botón de la caja que abre el checador de su sucursal para que el personal registre entrada o salida. */
  async function loadCashierKiosk() {
    const card = $c('#chkCashierPunch');
    card.hidden = false;
    try {
      const data = await api('/api/checador/cashier-kiosk', { method: 'POST' });
      card.innerHTML = `<div><b><i class="ph-bold ph-clock-user"></i> Registrar entrada o salida</b><span>${esc(data.name)} · cada empleado usa su número y NIP o su credencial</span></div>
        <a class="btn btn-primary" href="${esc(data.path)}" target="_blank" rel="noopener"><i class="ph-bold ph-arrow-square-out"></i> Abrir checador</a>`;
    } catch (error) {
      card.innerHTML = `<div><b><i class="ph-bold ph-warning-circle"></i> Checador no disponible</b><span>${esc(error.message)}</span></div>`;
    }
  }

  /* ═══════════ Punto de entrada ═══════════ */
  async function loadCashierChecador() {
    try {
      if (cashierMode()) {
        TAB = 'attendance';
        ['#chkPanelBoard', '#chkPanelEmployees', '#chkPanelPayroll', '#chkPanelConfig', '#chkDetailCard'].forEach((selector) => {
          const element = $c(selector);
          if (element) element.hidden = true;
        });
        $c('#chkPanelAttendance').hidden = false;
        $c('#view-checador').classList.add('chk-employee-view', 'chk-progress-only');
        ['#chkKpis', '#chkTabs', '#chkGroup', '#chkExportBtn', '#chkBranchFilter', '#chkTrackingNotice', '#chkAttendanceTotals'].forEach((selector) => { $c(selector).hidden = true; });
        loadCashierKiosk();
        await loadCashierProgress();
        return;
      }
      $c('#view-checador').classList.remove('chk-progress-only');
      $c('#chkCashierPunch').hidden = true;
      TAB = 'attendance';
      ['#chkPanelBoard', '#chkPanelEmployees', '#chkPanelPayroll', '#chkPanelConfig', '#chkDetailCard'].forEach((selector) => {
        const element = $c(selector);
        if (element) element.hidden = true;
      });
      $c('#chkPanelAttendance').hidden = false;
      $c('#view-checador').classList.add('chk-employee-view');
      ['#chkKpis', '#chkTabs', '#chkGroup', '#chkExportBtn', '#chkBranchFilter', '#chkTrackingNotice', '#chkAttendanceTotals'].forEach((selector) => { $c(selector).hidden = true; });
      $c('#chkAttendanceTitle').innerHTML = '<i class="ph-bold ph-users"></i> Asistencia por empleado';
      $c('#chkBranchFilter').value = '';
      await loadAttendance();
    } catch (error) {
      toast(error.message || 'No se pudo cargar el reloj checador', true);
    }
  }

  async function loadChecador() {
    if (cashierMode()) return loadCashierChecador();
    if (employeeViewMode()) return loadCashierChecador();
    $c('#view-checador').classList.remove('chk-employee-view', 'chk-progress-only');
    $c('#chkCashierPunch').hidden = true;
    ['#chkKpis', '#chkTabs', '#chkGroup', '#chkExportBtn', '#chkBranchFilter'].forEach((selector) => { $c(selector).hidden = false; });
    $c('#chkAttendanceTitle').innerHTML = '<i class="ph-bold ph-table"></i> Distribución de horas';
    try {
      await loadBase();
      if (!BOOTED) {
        BOOTED = true;
        const today = BASE.today;
        $c('#chkPunchDate').value = today;
        $c('#chkIncidenceFrom').value = today;
        $c('#chkIncidenceTo').value = today;
        $c('#chkIncidenceType').innerHTML = (BASE.incidence_types || [])
          .map((type) => `<option value="${esc(type.key)}" data-factor="${type.payFactor}">${esc(type.label)}</option>`).join('');
        $c('#chkIncidenceFactor').value = BASE.incidence_types?.[0]?.payFactor ?? 0;
      }
      await openTab(TAB);
      // Solicitudes de adelantos de las cajas: se ven en todas las pestañas y se refrescan solas.
      loadAdvAuth({ silent: true }).catch(() => {});
      startAdvAuthPolling();
    } catch (error) {
      toast(error.message || 'No se pudo cargar el reloj checador', true);
    }
  }

  /* ═══════════ Eventos ═══════════ */
  const guard = (handler) => async (...args) => {
    try { await handler(...args); } catch (error) { toast(error.message, true); }
  };

  $c('#chkTabs')?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-chk-tab]');
    if (button) openTab(button.dataset.chkTab);
  });
  $c('#chkRefreshBtn')?.addEventListener('click', guard(refreshCurrentTab));

  /* — Asistencia — */
  $c('#chkPresets')?.addEventListener('click', guard(async (event) => {
    const button = event.target.closest('button[data-preset]');
    if (!button) return;
    $$c('#chkPresets button').forEach((item) => item.classList.toggle('on', item === button));
    RANGE.preset = button.dataset.preset;
    if (RANGE.preset !== 'custom') await loadAttendance();
  }));
  $c('#chkApplyBtn')?.addEventListener('click', guard(async () => {
    RANGE.from = $c('#chkFrom').value;
    RANGE.to = $c('#chkTo').value;
    if (RANGE.from && RANGE.to) {
      RANGE.preset = 'custom';
      $$c('#chkPresets button').forEach((item) => item.classList.toggle('on', item.dataset.preset === 'custom'));
    }
    await loadAttendance();
  }));
  $c('#chkGroup')?.addEventListener('change', guard(loadAttendance));
  $c('#chkEmployeeFilter')?.addEventListener('change', guard(loadAttendance));
  $c('#chkAttendanceTable')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-chk-detail]');
    if (button && !cashierMode()) renderDetail(button.dataset.chkDetail);
  });
  $c('#chkDetailClose')?.addEventListener('click', () => { $c('#chkDetailCard').hidden = true; });
  $c('#chkExportBtn')?.addEventListener('click', () => {
    if (!ATTENDANCE || cashierMode()) return;
    if (employeeViewMode()) return;
    exportSheet(ATTENDANCE.rows.map((row) => ({
      Empleado: row.employee.name,
      Numero: row.employee.emp_code,
      Sucursal: row.employee.branch_name,
      Horario: row.employee.schedule_name,
      'Dias laborados': row.totals.worked_days,
      'Dias programados': row.totals.scheduled_days,
      'Horas trabajadas': hours(row.totals.worked_minutes),
      'Jornada del periodo': hours(row.progress?.goal_minutes),
      'Extra sobre la jornada': hours(row.progress?.extra_minutes),
      'Por completar': hours(row.progress?.remaining_minutes),
      'Horas programadas por horario': hours(row.totals.expected_minutes),
      'Extra diario 2x (nómina)': hours(row.totals.double_overtime_minutes),
      'Extra diario 3x (nómina)': hours(row.totals.triple_overtime_minutes),
      Retardos: row.totals.late_count,
      'Minutos de retardo': row.totals.late_minutes,
      'Salidas anticipadas': row.totals.early_leave_count,
      'Minutos de salida anticipada': row.totals.early_leave_minutes,
      Faltas: row.totals.absent_days,
      'Avance de la jornada': pct(row.progress?.percent),
      Ritmo: (PROGRESS_META[row.progress?.status] || PROGRESS_META.none)[0],
    })), 'Asistencia', `asistencia_${ATTENDANCE.from}_${ATTENDANCE.to}.xlsx`);
  });

  /* — Empleados — */
  $c('#chkAddEmployeeBtn')?.addEventListener('click', () => {
    if (!BASE?.branches?.length) { toast('Primero crea una sucursal en Mi negocio', true); return; }
    openEmployeeModal();
  });
  $c('#chkEmpPayType')?.addEventListener('change', syncRateHint);
  $c('#chkEmpBranch')?.addEventListener('change', () => {
    const additional = $$c('#chkEmpBranches input:checked').map((input) => Number(input.value));
    renderEmployeeBranches(additional);
    const employee = EMPLOYEES.find((item) => String(item.id) === $c('#chkEmployeeId').value);
    populateEmployeeBioDevices(employee);
  });
  $c('#chkEmpBranches')?.addEventListener('change', () => {
    const employee = EMPLOYEES.find((item) => String(item.id) === $c('#chkEmployeeId').value);
    populateEmployeeBioDevices(employee);
  });
  $c('#chkEmployeeCancel')?.addEventListener('click', () => { stopEmployeeCamera(); closeModal('chkEmployeeModal'); });
  new MutationObserver(() => {
    if (!$c('#chkEmployeeModal').classList.contains('show')) stopEmployeeCamera();
  }).observe($c('#chkEmployeeModal'), { attributes: true, attributeFilter: ['class'] });
  $c('#chkEmpBioDevice')?.addEventListener('change', () => {
    const employee = EMPLOYEES.find((item) => String(item.id) === $c('#chkEmployeeId').value);
    updateEmployeeBioStatus(employee);
  });
  $c('#chkEmpBioOpen')?.addEventListener('click', () => {
    const device = selectedBioDevice();
    if (device) window.open(deviceLink(device), '_blank', 'noopener');
  });
  $c('#chkEmpBioCopy')?.addEventListener('click', guard(async () => {
    const device = selectedBioDevice();
    if (device) { await navigator.clipboard.writeText(deviceLink(device)); toast('Liga copiada'); }
  }));
  $c('#chkEmpPhotoCamera')?.addEventListener('click', guard(async () => {
    stopEmployeeCamera();
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Este equipo no permite abrir la cámara; elige una foto.');
    EMPLOYEE_CAMERA_STREAM = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
    const video = $c('#chkEmpPhotoVideo');
    video.srcObject = EMPLOYEE_CAMERA_STREAM;
    video.hidden = false;
    $c('#chkEmpPhotoTake').hidden = false;
    await video.play();
  }));
  $c('#chkEmpPhotoTake')?.addEventListener('click', guard(() => {
    setEmployeePhotoFromImage($c('#chkEmpPhotoVideo'));
    stopEmployeeCamera();
  }));
  $c('#chkEmpPhotoFile')?.addEventListener('change', guard(async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) throw new Error('Elige un archivo de imagen.');
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      setEmployeePhotoFromImage(image);
      stopEmployeeCamera();
    } finally { URL.revokeObjectURL(url); }
  }));
  $c('#chkEmployeeForm')?.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const id = $c('#chkEmployeeId').value;
    const payload = {
      name: $c('#chkEmpName').value,
      emp_code: $c('#chkEmpCodeInput').value,
      position: $c('#chkEmpPosition').value,
      branch_id: $c('#chkEmpBranch').value,
      branch_ids: selectedEmployeeBranches(),
      schedule_id: $c('#chkEmpSchedule').value,
      rest_weekday: $c('#chkEmpRestWeekday').value === '' ? null : Number($c('#chkEmpRestWeekday').value),
      hire_date: $c('#chkEmpHireDate').value,
      pay_type: $c('#chkEmpPayType').value,
      pay_rate: $c('#chkEmpPayRate').value,
      phone: $c('#chkEmpPhone').value,
      email: $c('#chkEmpEmail').value,
      external_biometric_id: $c('#chkEmpExternalBioId').value,
      clock_enabled: $c('#chkEmpClockEnabled').checked,
      active: $c('#chkEmpActive').checked,
    };
    const pin = $c('#chkEmpPin').value.trim();
    let savedId = id;
    if (id) {
      await api(`/api/checador/employees/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      if (pin) {
        await api(`/api/checador/employees/${id}/pin`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }),
        });
      }
    } else {
      const created = await api('/api/checador/employees', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, pin }),
      });
      savedId = created.id;
    }
    if (EMPLOYEE_PHOTO_DATA) {
      try {
        await api(`/api/checador/employees/${savedId}/photo`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ photo: EMPLOYEE_PHOTO_DATA }),
        });
      } catch (error) {
        $c('#chkEmployeeId').value = savedId;
        throw new Error(`Empleado guardado, pero la foto no se pudo guardar: ${error.message}`);
      }
    }
    stopEmployeeCamera();
    closeModal('chkEmployeeModal');
    toast(id ? 'Empleado actualizado' : 'Empleado creado');
    await loadBase();
    renderEmployees();
    ATTENDANCE = null;
    PAYROLL = null;
    await loadBoard();
  }));

  // Jornada por periodo: con la proporción vinculada, al escribir una se calculan las otras dos.
  $$c('[data-goal-factor]').forEach((input) => {
    input.addEventListener('input', () => {
      if (!$c('#chkGoalLinked').checked) return;
      const value = Number(input.value);
      if (!(value > 0)) return;
      const weekly = value / Number(input.dataset.goalFactor);
      $$c('[data-goal-factor]').forEach((other) => {
        if (other !== input) other.value = String(Math.round(weekly * Number(other.dataset.goalFactor) * 100) / 100);
      });
    });
  });
  $c('#chkGoalLinked')?.addEventListener('change', (event) => {
    if (event.target.checked) $c('#chkStdWeekly').dispatchEvent(new Event('input'));
  });

  $c('#chkRecentTable')?.addEventListener('click', guard(async (event) => {
    const button = event.target.closest('[data-chk-punch-void]');
    if (!button) return;
    const ok = await askConfirm('¿Anular esta checada?', 'Deja de contar para asistencia y nómina; el empleado podrá volver a registrar ese movimiento.', { yesLabel: '<i class="ph-bold ph-prohibit"></i> Sí, anular' });
    if (!ok) return;
    await api(`/api/checador/punches/${button.dataset.chkPunchVoid}/void`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Anulada desde el panel' }),
    });
    await loadBoard();
    toast('Checada anulada');
  }));

  $c('#chkEmployeeGrid')?.addEventListener('click', guard(async (event) => {
    const edit = event.target.closest('[data-chk-emp-edit]');
    if (edit) { openEmployeeModal(EMPLOYEES.find((item) => String(item.id) === edit.dataset.chkEmpEdit)); return; }

    const badge = event.target.closest('[data-chk-emp-badge]');
    if (badge) { await openBadgeModal({ id: badge.dataset.chkEmpBadge }); return; }

    const creds = event.target.closest('[data-chk-emp-creds]');
    if (creds) {
      const employee = EMPLOYEES.find((item) => String(item.id) === creds.dataset.chkEmpCreds);
      const ok = await askConfirm('¿Borrar las credenciales registradas?', `${employee.name} tendrá que volver a registrar su biometría o llave en cada equipo.`, { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, borrar' });
      if (!ok) return;
      for (const credential of employee.credentials) {
        await api(`/api/checador/credentials/${credential.id}`, { method: 'DELETE' });
      }
      toast('Credenciales eliminadas');
      await loadBase();
      renderEmployees();
      return;
    }

    const purge = event.target.closest('[data-chk-emp-purge]');
    if (purge) {
      const employee = EMPLOYEES.find((item) => String(item.id) === purge.dataset.chkEmpPurge);
      const ok = await askConfirm('¿Eliminar definitivamente al empleado?', `Se borrará a ${employee.name} de la base de datos junto con sus checadas, incidencias, credenciales y adelantos pendientes de descontar. Las nóminas ya aprobadas o pagadas y los gastos de caja se conservan. No se puede deshacer. Si sólo dejó de trabajar, usa "Dar de baja".`, { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, eliminar' });
      if (!ok) return;
      await api(`/api/checador/employees/${employee.id}/permanent`, { method: 'DELETE' });
      toast('Empleado eliminado');
      await loadBase();
      renderEmployees();
      return;
    }

    const remove = event.target.closest('[data-chk-emp-del]');
    if (remove) {
      const employee = EMPLOYEES.find((item) => String(item.id) === remove.dataset.chkEmpDel);
      const ok = await askConfirm('¿Dar de baja al empleado?', `${employee.name} dejará de aparecer en el checador, pero su historial se conserva.`, { yesLabel: '<i class="ph-bold ph-user-minus"></i> Sí, dar de baja' });
      if (!ok) return;
      await api(`/api/checador/employees/${employee.id}`, { method: 'DELETE' });
      toast('Empleado dado de baja');
      await loadBase();
      renderEmployees();
    }
  }));

  $c('#chkBadgeRotate')?.addEventListener('click', guard(async () => {
    const ok = await askConfirm('¿Renovar el código del gafete?', 'El gafete impreso anterior dejará de funcionar.', { yesLabel: '<i class="ph-bold ph-arrows-clockwise"></i> Sí, renovar' });
    if (!ok) return;
    await api(`/api/checador/employees/${BADGE_EMPLOYEE.id}/qr/rotate`, { method: 'POST' });
    await loadBase();
    await openBadgeModal({ id: BADGE_EMPLOYEE.id });
    toast('Código renovado');
  }));
  $c('#chkBadgePrint')?.addEventListener('click', () => {
    if (BADGE_EMPLOYEE) printBadges([BADGE_EMPLOYEE], `Gafete de ${BADGE_EMPLOYEE.name}`);
  });
  $c('#chkBadgeDownload')?.addEventListener('click', guard(async () => {
    if (BADGE_EMPLOYEE) await downloadBadge(BADGE_EMPLOYEE);
  }));
  $c('#chkBadgeShare')?.addEventListener('click', guard(async () => {
    if (BADGE_EMPLOYEE) await shareBadge(BADGE_EMPLOYEE);
  }));
  $c('#chkPrintBadgesBtn')?.addEventListener('click', guard(async () => {
    const badges = await fetchBadges();
    if (!badges.length) { toast('No hay empleados activos con checador', true); return; }
    printBadges(badges, 'Gafetes del reloj checador');
  }));

  /* — Nómina — */
  $c('#chkPayrollPresets')?.addEventListener('click', guard(async (event) => {
    const button = event.target.closest('button[data-preset]');
    if (!button) return;
    $$c('#chkPayrollPresets button').forEach((item) => item.classList.toggle('on', item === button));
    PAY_RANGE.preset = button.dataset.preset;
    if (PAY_RANGE.preset !== 'custom') await loadPayroll();
  }));
  $c('#chkPayPreviewBtn')?.addEventListener('click', guard(async () => {
    PAY_RANGE.from = $c('#chkPayFrom').value;
    PAY_RANGE.to = $c('#chkPayTo').value;
    if (PAY_RANGE.from && PAY_RANGE.to) {
      PAY_RANGE.preset = 'custom';
      $$c('#chkPayrollPresets button').forEach((item) => item.classList.toggle('on', item.dataset.preset === 'custom'));
    }
    await loadPayroll();
  }));
  $c('#chkPaySaveBtn')?.addEventListener('click', guard(async () => {
    if (!PAYROLL) { toast('Calcula la nómina antes de guardarla', true); return; }
    const ok = await askConfirm(
      'Guardar periodo de nómina',
      `Se guardarán ${PAYROLL.items.length} recibo(s) del ${PAYROLL.from} al ${PAYROLL.to} por ${currency(PAYROLL.totals.net_pay)}.`,
      { yesLabel: '<i class="ph-bold ph-floppy-disk"></i> Guardar' }
    );
    if (!ok) return;
    await api('/api/checador/payroll/periods', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `Nómina ${dayLabel(PAYROLL.from)} — ${dayLabel(PAYROLL.to)}`,
        period_type: PAY_RANGE.preset === 'custom' ? 'custom' : (PAY_RANGE.preset.includes('biweek') ? 'biweekly' : PAY_RANGE.preset === 'week' ? 'weekly' : 'monthly'),
        start_date: PAYROLL.from,
        end_date: PAYROLL.to,
        branch_id: $c('#chkPayBranch').value || null,
      }),
    });
    toast('Periodo de nómina guardado');
    await loadPeriods();
  }));
  $c('#chkPayExportBtn')?.addEventListener('click', () => {
    if (!PAYROLL) return;
    exportSheet(PAYROLL.items.map((item) => ({
      Empleado: item.employee_name,
      Numero: item.emp_code,
      Esquema: PAY_TYPE_LABELS[item.pay_type],
      'Salario diario': item.daily_rate,
      'Dias laborados': item.worked_days,
      Faltas: item.absent_days,
      'Horas trabajadas': hours(item.worked_minutes),
      'Tiempo extra': hours(item.overtime_minutes),
      Sueldo: item.base_pay,
      'Tiempo extra $': item.overtime_pay,
      Primas: item.premium_pay,
      'Descuento faltas': item.absence_deduction,
      'Descuento retardos': item.late_deduction,
      'Otras deducciones': item.other_deductions,
      Percepciones: item.gross_pay,
      Neto: item.net_pay,
    })), 'Nomina', `nomina_${PAYROLL.from}_${PAYROLL.to}.xlsx`);
  });

  $c('#chkPayrollPeriods')?.addEventListener('click', guard(async (event) => {
    const open = event.target.closest('[data-chk-period]');
    if (open) { await openPeriod(open.dataset.chkPeriod); return; }
    const remove = event.target.closest('[data-chk-period-del]');
    if (remove) {
      const ok = await askConfirm('¿Eliminar el periodo?', 'Se borrarán sus recibos y los movimientos capturados.', { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, eliminar' });
      if (!ok) return;
      await api(`/api/checador/payroll/periods/${remove.dataset.chkPeriodDel}`, { method: 'DELETE' });
      toast('Periodo eliminado');
      await loadPeriods();
    }
  }));

  $c('#chkPayrollDetail')?.addEventListener('click', guard(async (event) => {
    const status = event.target.closest('[data-chk-period-status]');
    if (status) {
      await api(`/api/checador/payroll/periods/${OPEN_PERIOD.period.id}/status`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: status.dataset.chkPeriodStatus }),
      });
      toast('Estado actualizado');
      await openPeriod(OPEN_PERIOD.period.id);
      await loadPeriods();
      return;
    }
    const adjust = event.target.closest('[data-chk-adjust]');
    if (adjust) {
      $c('#chkAdjustPeriodId').value = OPEN_PERIOD.period.id;
      $c('#chkAdjustEmployeeId').value = adjust.dataset.chkAdjust;
      $c('#chkAdjustWho').textContent = `${adjust.dataset.name} · ${OPEN_PERIOD.period.name}`;
      $c('#chkAdjustConcept').value = '';
      $c('#chkAdjustAmount').value = '';
      $c('#chkAdjustNotes').value = '';
      openModal('chkAdjustModal');
      return;
    }
    const remove = event.target.closest('[data-chk-adjust-del]');
    if (remove) {
      await api(`/api/checador/payroll/adjustments/${remove.dataset.chkAdjustDel}`, { method: 'DELETE' });
      toast('Movimiento eliminado');
      await openPeriod(OPEN_PERIOD.period.id);
      await loadPeriods();
    }
  }));

  const receipts = (source, employeeId) => printReceipts(source, employeeId).catch((error) => toast(error.message || 'No se pudo generar el recibo', true));
  $c('#chkPayReceiptsBtn')?.addEventListener('click', () => receipts('preview'));
  $c('#chkPayrollTable')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-chk-receipt]');
    if (button) receipts('preview', button.dataset.chkReceipt);
  });
  $c('#chkPayrollReceipts')?.addEventListener('click', () => receipts('period'));
  $c('#chkPayrollDetail')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-chk-receipt]');
    if (button) receipts('period', button.dataset.chkReceipt);
  });
  $c('#chkPayrollDetailClose')?.addEventListener('click', () => closeModal('chkPayrollModal'));
  $c('#chkPayrollPrint')?.addEventListener('click', () => {
    if (!OPEN_PERIOD) return;
    const { period, items } = OPEN_PERIOD;
    printDocument(period.name, `<h1>${esc(period.name)}</h1>
      <p class="meta">${esc(ME?.tenant?.businessName || '')} · ${dayLabel(period.start_date)} al ${dayLabel(period.end_date)} · Neto ${currency(period.total_net)}</p>
      <table><thead><tr><th>Empleado</th><th class="num">Días</th><th class="num">Horas</th><th class="num">Extra</th><th class="num">Sueldo</th><th class="num">Percepciones</th><th class="num">Deducciones</th><th class="num">Neto</th></tr></thead>
      <tbody>${items.map((item) => `<tr>
        <td>${esc(item.employee_name)}</td>
        <td class="num">${item.worked_days}</td>
        <td class="num">${hours(item.worked_minutes)}</td>
        <td class="num">${hours(item.overtime_minutes)}</td>
        <td class="num">${currency(item.base_pay)}</td>
        <td class="num">${currency(item.overtime_pay + item.premium_pay + item.other_earnings)}</td>
        <td class="num">${currency(item.absence_deduction + item.late_deduction + item.other_deductions)}</td>
        <td class="num"><b>${currency(item.net_pay)}</b></td>
      </tr>`).join('')}</tbody></table>`);
  });

  $c('#chkAdjustCancel')?.addEventListener('click', () => closeModal('chkAdjustModal'));
  $c('#chkAdjustForm')?.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    await api(`/api/checador/payroll/periods/${$c('#chkAdjustPeriodId').value}/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: $c('#chkAdjustEmployeeId').value,
        kind: $c('#chkAdjustKind').value,
        concept: $c('#chkAdjustConcept').value,
        amount: $c('#chkAdjustAmount').value,
        notes: $c('#chkAdjustNotes').value,
      }),
    });
    closeModal('chkAdjustModal');
    toast('Movimiento agregado');
    await openPeriod(OPEN_PERIOD.period.id);
    await loadPeriods();
  }));

  /* — Dispositivos — */
  $c('#chkAddDeviceBtn')?.addEventListener('click', () => openDeviceModal());
  $c('#chkDeviceCancel')?.addEventListener('click', () => closeModal('chkDeviceModal'));
  $c('#chkDeviceGeo')?.addEventListener('change', (event) => {
    $c('#chkDeviceGeoFields').hidden = !event.target.checked;
  });
  $c('#chkDeviceGeoHere')?.addEventListener('click', () => {
    if (!navigator.geolocation) { toast('Tu navegador no comparte la ubicación', true); return; }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        $c('#chkDeviceLat').value = position.coords.latitude.toFixed(6);
        $c('#chkDeviceLng').value = position.coords.longitude.toFixed(6);
        toast('Ubicación capturada');
      },
      () => toast('No se pudo obtener tu ubicación', true),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });
  $c('#chkDeviceForm')?.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const methods = $$c('#chkDeviceModal .chk-method-picker input:checked').map((input) => input.value);
    if (!methods.length) { toast('Elige al menos un método de identificación', true); return; }
    const id = $c('#chkDeviceId').value;
    const payload = {
      name: $c('#chkDeviceName').value,
      branch_id: $c('#chkDeviceBranch').value,
      methods,
      require_photo: $c('#chkDevicePhoto').checked,
      require_geo: $c('#chkDeviceGeo').checked,
      geo_lat: $c('#chkDeviceLat').value,
      geo_lng: $c('#chkDeviceLng').value,
      geo_radius_m: $c('#chkDeviceRadius').value,
      lock_to_branch: $c('#chkDeviceLock').checked,
      active: $c('#chkDeviceActive').checked,
    };
    const result = id
      ? await api(`/api/checador/devices/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      : await api('/api/checador/devices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    closeModal('chkDeviceModal');
    await loadBase();
    renderDevices();
    toast(id ? 'Liga actualizada' : 'Liga del checador creada');
    if (!id) openLinkModal(BASE.devices.find((device) => Number(device.id) === Number(result.id)));
  }));

  $c('#chkDeviceGrid')?.addEventListener('click', guard(async (event) => {
    const link = event.target.closest('[data-chk-dev-link]');
    if (link) { openLinkModal(BASE.devices.find((device) => String(device.id) === link.dataset.chkDevLink)); return; }

    const edit = event.target.closest('[data-chk-dev-edit]');
    if (edit) { openDeviceModal(BASE.devices.find((device) => String(device.id) === edit.dataset.chkDevEdit)); return; }

    const remove = event.target.closest('[data-chk-dev-del]');
    if (remove) {
      const device = BASE.devices.find((item) => String(item.id) === remove.dataset.chkDevDel);
      const ok = await askConfirm('¿Eliminar la liga?', `El checador «${device.name}» dejará de funcionar de inmediato.`, { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, eliminar' });
      if (!ok) return;
      await api(`/api/checador/devices/${device.id}`, { method: 'DELETE' });
      toast('Liga eliminada');
      await loadBase();
      renderDevices();
    }
  }));

  $c('#chkLinkCopy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($c('#chkLinkUrl').value);
      toast('Liga copiada');
    } catch { toast('No se pudo copiar la liga', true); }
  });
  $c('#chkLinkClose')?.addEventListener('click', () => closeModal('chkLinkModal'));
  $c('#chkLinkRotate')?.addEventListener('click', guard(async () => {
    const ok = await askConfirm('¿Renovar la liga?', 'La dirección y la API key anteriores dejarán de funcionar.', { yesLabel: '<i class="ph-bold ph-arrows-clockwise"></i> Sí, renovar' });
    if (!ok) return;
    await api(`/api/checador/devices/${LINK_DEVICE.id}/rotate-token`, { method: 'POST' });
    await loadBase();
    renderDevices();
    openLinkModal(BASE.devices.find((device) => Number(device.id) === Number(LINK_DEVICE.id)));
    toast('Liga renovada');
  }));

  /* — Horarios — */
  $c('#chkAddScheduleBtn')?.addEventListener('click', () => openScheduleModal());
  $c('#chkScheduleCancel')?.addEventListener('click', () => closeModal('chkScheduleModal'));
  $c('#chkScheduleDays')?.addEventListener('change', (event) => {
    const input = event.target.closest('[data-field="work"]');
    if (!input) return;
    const row = input.closest('.chk-week-row');
    row.classList.toggle('is-rest', !input.checked);
    row.querySelectorAll('input[type="time"], input[type="number"]').forEach((field) => { field.disabled = !input.checked; });
  });
  $c('#chkScheduleForm')?.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    const id = $c('#chkScheduleId').value;
    const payload = {
      name: $c('#chkScheduleName').value,
      branch_id: $c('#chkScheduleBranch').value,
      notes: $c('#chkScheduleNotes').value,
      days: collectScheduleDraft(),
    };
    if (id) {
      await api(`/api/checador/schedules/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    } else {
      await api('/api/checador/schedules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    }
    closeModal('chkScheduleModal');
    toast(id ? 'Horario actualizado' : 'Horario creado');
    await loadBase();
    renderSchedules();
  }));
  $c('#chkScheduleList')?.addEventListener('click', guard(async (event) => {
    const edit = event.target.closest('[data-chk-sch-edit]');
    if (edit) { openScheduleModal(BASE.schedules.find((schedule) => String(schedule.id) === edit.dataset.chkSchEdit)); return; }
    const remove = event.target.closest('[data-chk-sch-del]');
    if (remove) {
      const schedule = BASE.schedules.find((item) => String(item.id) === remove.dataset.chkSchDel);
      const ok = await askConfirm('¿Eliminar el horario?', `Los empleados con «${schedule.name}» quedarán sin horario asignado.`, { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, eliminar' });
      if (!ok) return;
      await api(`/api/checador/schedules/${schedule.id}`, { method: 'DELETE' });
      toast('Horario eliminado');
      await loadBase();
      renderSchedules();
    }
  }));

  /* — Incidencias — */
  $c('#chkAddIncidenceBtn')?.addEventListener('click', () => {
    $c('#chkIncidenceEmployee').innerHTML = employeeOptions('', 'Todo el personal');
    openModal('chkIncidenceModal');
  });
  $c('#chkIncidenceCancel')?.addEventListener('click', () => closeModal('chkIncidenceModal'));
  $c('#chkIncidenceType')?.addEventListener('change', (event) => {
    const option = event.target.selectedOptions[0];
    $c('#chkIncidenceFactor').value = option?.dataset.factor ?? 0;
  });
  $c('#chkIncidenceForm')?.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    await api('/api/checador/incidences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: $c('#chkIncidenceEmployee').value || null,
        incidence_type: $c('#chkIncidenceType').value,
        date_from: $c('#chkIncidenceFrom').value,
        date_to: $c('#chkIncidenceTo').value,
        pay_factor: $c('#chkIncidenceFactor').value,
        notes: $c('#chkIncidenceNotes').value,
      }),
    });
    closeModal('chkIncidenceModal');
    toast('Incidencia registrada');
    await loadIncidences();
    ATTENDANCE = null;
  }));
  $c('#chkIncidenceTable')?.addEventListener('click', guard(async (event) => {
    const remove = event.target.closest('[data-chk-inc-del]');
    if (!remove) return;
    const ok = await askConfirm('¿Eliminar la incidencia?', 'La asistencia y la nómina se recalcularán sin ella.', { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, eliminar' });
    if (!ok) return;
    await api(`/api/checador/incidences/${remove.dataset.chkIncDel}`, { method: 'DELETE' });
    toast('Incidencia eliminada');
    await loadIncidences();
    ATTENDANCE = null;
  }));

  /* — Checadas manuales — */
  function populatePunchBranches() {
    const employee = EMPLOYEES.find((item) => String(item.id) === $c('#chkPunchEmployee').value);
    const ids = employee?.branch_ids || [Number(employee?.branch_id || 0)];
    const branches = (BASE?.branches || []).filter((branch) => ids.includes(Number(branch.id)));
    $c('#chkPunchBranch').innerHTML = '<option value="">Selecciona una sucursal</option>'
      + branches.map((branch) => `<option value="${Number(branch.id)}">${esc(branch.name)}</option>`).join('');
    $c('#chkPunchBranch').value = employee?.branch_id || '';
  }
  $c('#chkPunchEmployee')?.addEventListener('change', populatePunchBranches);
  $c('#chkAddPunchBtn')?.addEventListener('click', () => {
    $c('#chkPunchEmployee').innerHTML = employeeOptions('', 'Selecciona un empleado');
    populatePunchBranches();
    $c('#chkPunchDate').value = BASE?.today || '';
    $c('#chkPunchTime').value = '';
    $c('#chkPunchNotes').value = '';
    openModal('chkPunchModal');
  });
  $c('#chkPunchCancel')?.addEventListener('click', () => closeModal('chkPunchModal'));
  $c('#chkPunchForm')?.addEventListener('submit', guard(async (event) => {
    event.preventDefault();
    await api('/api/checador/punches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: $c('#chkPunchEmployee').value,
        branch_id: $c('#chkPunchBranch').value,
        type: $c('#chkPunchType').value,
        date: $c('#chkPunchDate').value,
        time: $c('#chkPunchTime').value,
        notes: $c('#chkPunchNotes').value,
      }),
    });
    closeModal('chkPunchModal');
    toast('Checada registrada');
    ATTENDANCE = null;
    await loadBoard();
  }));

  /* — Reglas — */
  function setTrackingTomorrow() {
    const date = new Date(`${BASE.today}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + 1);
    $c('#chkTrackingStartDate').value = date.toISOString().slice(0, 10);
  }
  $c('#chkTrackingEnabled')?.addEventListener('change', () => {
    if ($c('#chkTrackingEnabled').checked && !$c('#chkTrackingStartDate').value) setTrackingTomorrow();
    syncRuleVisibility();
  });
  $c('#chkTrackingTomorrow')?.addEventListener('click', setTrackingTomorrow);
  $c('#chkMeasurementPeriod')?.addEventListener('change', syncRuleVisibility);
  $c('#chkProrationBasis')?.addEventListener('change', syncRuleVisibility);
  $c('#chkOvertimeMode')?.addEventListener('change', syncRuleVisibility);
  $c('#chkLateMode')?.addEventListener('change', syncRuleVisibility);
  $c('#chkBlockEarlyIn')?.addEventListener('change', syncRuleVisibility);
  $c('#chkBlockEarlyOut')?.addEventListener('change', syncRuleVisibility);
  $c('#chkSaveRulesBtn')?.addEventListener('click', guard(saveRules));
  $c('#chkAdvPolicySave')?.addEventListener('click', guard(saveAdvancePolicy));
  ['#chkAdvEnabled', '#chkAdvAlertOn', '#chkAdvLimitOn'].forEach((selector) => $c(selector)?.addEventListener('change', syncAdvanceVisibility));
  $c('#chkAdvAuthOpenBtn')?.addEventListener('click', guard(openAdvAuthModal));
  $c('#chkAdvAuthBtn')?.addEventListener('click', guard(openAdvAuthModal));
  $c('#chkAdvAuthRefresh')?.addEventListener('click', guard(async () => { await loadAdvAuth(); renderAdvAuthModal(); }));
  $c('#chkAdvAuthClose')?.addEventListener('click', () => closeModal('chkAdvAuthModal'));
  $c('#chkAdvAuthOpen')?.addEventListener('click', guard(async (event) => {
    const approve = event.target.closest('[data-adv-approve]');
    const reject = event.target.closest('[data-adv-reject]');
    if (approve) await approveAdvAuth(Number(approve.dataset.advApprove));
    else if (reject) await rejectAdvAuth(Number(reject.dataset.advReject));
  }));
  $c('#chkRulesForm')?.addEventListener('submit', (event) => event.preventDefault());

  // Cerrar modales del módulo al tocar el fondo.
  [
    'chkDeviceModal', 'chkLinkModal', 'chkScheduleModal', 'chkEmployeeModal',
    'chkBadgeModal', 'chkPunchModal', 'chkIncidenceModal', 'chkPayrollModal', 'chkAdjustModal', 'chkAdvAuthModal',
  ].forEach((id) => {
    $c(`#${id}`)?.addEventListener('click', (event) => {
      if (event.target.id === id) closeModal(id);
    });
  });

  window.loadChecador = loadChecador;
})();
