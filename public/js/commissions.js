/* ===== Conciliar plataformas y terminales (desde ChatbotPro) =====
   Lo vendido por ese medio menos lo que depositaron es la comisión: se guarda como gasto de cada
   sucursal y, si el dueño lo enciende, se suma al costo en Ventas por producto. */
(() => {
  const state = { kind: 'platform', mode: 'deposit', branches: [], checked: new Set(), warning: '', request: 0, onSaved: null, requestId: '' };

  const isoDay = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

  // La semana pasada (lunes a domingo): es lo que normalmente acaban de depositar.
  function lastWeek() {
    const today = new Date();
    const sunday = new Date(today);
    sunday.setDate(today.getDate() - (today.getDay() || 7));
    const monday = new Date(sunday);
    monday.setDate(sunday.getDate() - 6);
    return { from: isoDay(monday), to: isoDay(sunday) };
  }

  const selected = () => state.branches.filter((row) => state.checked.has(row.id));
  const grossCents = () => selected().reduce((sum, row) => sum + Math.round(row.gross * 100), 0);

  function commissionCents() {
    const gross = grossCents();
    const raw = $('#commValue').value.trim();
    if (!gross || raw === '') return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    return state.mode === 'percent' ? Math.round((gross * value) / 100) : gross - Math.round(value * 100);
  }

  function renderResult() {
    const gross = grossCents();
    const commission = commissionCents();
    const valid = commission !== null && commission > 0 && commission <= gross;
    const host = $('#commResult');
    let note = '';
    if (commission !== null && commission < 0) note = 'El depósito es mayor que lo vendido: revisa el periodo, probablemente faltan días.';
    else if (commission !== null && commission > gross) note = 'El porcentaje no puede pasar de 100.';
    else if (commission === 0) note = 'Sin diferencia: no hay comisión que registrar.';
    host.innerHTML = `
      <div><small>Vendido</small><b>${fmtMoney(gross / 100)}</b></div>
      <div><small>${state.mode === 'percent' ? 'Depósito esperado' : 'Depósito real'}</small><b>${valid ? fmtMoney((gross - commission) / 100) : '—'}</b></div>
      <div class="is-commission"><small>Comisión a registrar</small><b>${valid ? fmtMoney(commission / 100) : '—'}</b>${valid ? `<span>${((commission / gross) * 100).toFixed(2)}% de lo vendido</span>` : ''}</div>
      ${note ? `<p>${esc(note)}</p>` : ''}`;
    $('#commSave').disabled = !valid;
  }

  function renderBranches() {
    const host = $('#commBranches');
    if (!state.branches.length) {
      host.innerHTML = `<p class="comm-empty">No hay ventas cobradas ${state.kind === 'platform' ? 'por plataforma' : 'con terminal'} en ese periodo.</p>`;
    } else {
      host.innerHTML = state.branches.map((row) => `
        <label class="comm-branch ${row.reconciled ? 'is-done' : ''}">
          <input type="checkbox" data-comm-branch="${row.id}" ${state.checked.has(row.id) ? 'checked' : ''} ${row.reconciled ? 'disabled' : ''} />
          <span>${esc(row.name)}${row.reconciled ? '<small>Ya conciliada en ese periodo</small>' : ''}</span>
          <b>${fmtMoney(row.gross)}</b>
        </label>`).join('');
    }
    $('#commWarning').hidden = !state.warning;
    $('#commWarning').textContent = state.warning;
    renderResult();
  }

  async function loadPreview() {
    const from = $('#commFrom').value;
    const to = $('#commTo').value;
    const request = ++state.request;
    state.branches = [];
    state.warning = '';
    state.checked.clear();
    if (!from || !to || from > to) {
      renderBranches();
      $('#commBranches').innerHTML = '<p class="comm-empty">Elige un periodo válido.</p>';
      return;
    }
    $('#commBranches').innerHTML = '<div class="empty"><div class="spinner"></div></div>';
    $('#commSave').disabled = true;
    const query = new URLSearchParams({ kind: state.kind, flow: state.kind === 'platform' ? $('#commFlow').value : '', from, to });
    try {
      const data = await api(`/api/sales/commissions/preview?${query}`);
      if (request !== state.request) return;
      state.branches = data.branches || [];
      state.warning = data.warning || '';
      state.checked = new Set(state.branches.filter((row) => !row.reconciled).map((row) => row.id));
      renderBranches();
    } catch (error) {
      if (request !== state.request) return;
      renderBranches();
      $('#commBranches').innerHTML = `<p class="comm-empty">${esc(error.message || 'No se pudieron cargar las ventas')}</p>`;
    }
  }

  function syncControls() {
    document.querySelectorAll('#commKind [data-comm-kind]').forEach((button) => button.classList.toggle('on', button.dataset.commKind === state.kind));
    document.querySelectorAll('#commMode [data-comm-mode]').forEach((button) => button.classList.toggle('on', button.dataset.commMode === state.mode));
    $('#commFlowField').hidden = state.kind !== 'platform';
    $('#commValueLabel').textContent = state.mode === 'percent' ? 'Porcentaje que te descuentan (%)' : '¿Cuánto te depositaron?';
    $('#commValue').placeholder = state.mode === 'percent' ? 'Ej. 30' : 'Ej. 28021.11';
  }

  window.openCommissionModal = ({ from, to, onSaved } = {}) => {
    const fallback = lastWeek();
    state.kind = 'platform';
    state.mode = 'deposit';
    state.onSaved = onSaved || null;
    state.requestId = newRequestId();
    $('#commFlow').value = '';
    $('#commFrom').value = from || fallback.from;
    $('#commTo').value = to || fallback.to;
    $('#commTo').max = isoDay(new Date());
    $('#commValue').value = '';
    $('#commNote').value = '';
    syncControls();
    openModal('commissionModal');
    loadPreview();
  };

  $('#commKind')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-comm-kind]');
    if (!button || button.dataset.commKind === state.kind) return;
    state.kind = button.dataset.commKind;
    syncControls();
    loadPreview();
  });
  $('#commMode')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-comm-mode]');
    if (!button || button.dataset.commMode === state.mode) return;
    state.mode = button.dataset.commMode;
    $('#commValue').value = '';
    syncControls();
    renderResult();
  });
  ['#commFlow', '#commFrom', '#commTo'].forEach((id) => $(id)?.addEventListener('change', loadPreview));
  $('#commValue')?.addEventListener('input', renderResult);
  $('#commBranches')?.addEventListener('change', (event) => {
    const input = event.target.closest('[data-comm-branch]');
    if (!input) return;
    const id = Number(input.dataset.commBranch);
    if (input.checked) state.checked.add(id);
    else state.checked.delete(id);
    renderResult();
  });
  $('#commCancel')?.addEventListener('click', () => closeModal('commissionModal'));

  $('#commSave')?.addEventListener('click', async () => {
    const button = $('#commSave');
    const payload = {
      kind: state.kind,
      flow: state.kind === 'platform' ? $('#commFlow').value : '',
      from: $('#commFrom').value,
      to: $('#commTo').value,
      branches: selected().map((row) => row.id),
      mode: state.mode,
      [state.mode === 'percent' ? 'percent' : 'deposit']: Number($('#commValue').value),
      note: $('#commNote').value.trim(),
      requestId: state.requestId,
    };
    button.disabled = true;
    try {
      const result = await api('/api/sales/commissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      closeModal('commissionModal');
      toast(result.duplicate ? 'Esa conciliación ya estaba registrada' : `Comisión de ${fmtMoney(result.commission)} registrada (${result.rate}%)`);
      state.onSaved?.();
    } catch (error) {
      toast(error.message || 'No se pudo registrar la conciliación', true);
      renderResult();
    }
  });
})();
