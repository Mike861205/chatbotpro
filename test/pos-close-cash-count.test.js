const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8').replace(/\r\n/g, '\n');
function functionSource(name) {
  let start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  if (source.slice(start - 6, start) === 'async ') start -= 6;
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start);
  return source.slice(start, end + 3);
}

function closeForm({ amount = '', notes = '', approval = null, requireApproval = false, valid = true, expected = 1237 } = {}) {
  const nodes = new Map();
  const handlers = {};
  const calls = [];
  const messages = [];
  const node = selector => {
    if (!nodes.has(selector)) {
      const classes = new Set();
      nodes.set(selector, { value: '', hidden: false, disabled: false, focus() {}, select() {},
        classList: { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)), contains: name => classes.has(name) },
        reportValidity: () => valid, addEventListener(type, callback) { handlers[`${selector}:${type}`] = callback; } });
    }
    return nodes.get(selector);
  };
  node('#posClosingAmountModal').value = amount;
  node('#posClosingNoteModal').value = notes;
  const context = vm.createContext({ $: node, ME: { role: 'cashier' },
    POS_OVERVIEW: { activeSession: { expectedCash: expected }, policy: { closeRequireApproval: requireApproval } },
    POS_CLOSE_APPROVAL: approval, toast: message => messages.push(message), document: { addEventListener() {} }, setTimeout,
    api: async (url, request) => { calls.push({ url, body: JSON.parse(request.body) }); return { differenceAmount: 0 }; },
    moneyNum: value => Number(Number(value).toFixed(2)), fmtMoney: value => `$${value}`, clearPosCart() {}, setManagedPosBranchId() {},
    exportPosClosePdf() {}, printPosCloseReport() {}, loadPos: async () => {}, syncPosCloseApprovalUi() {} });
  for (const name of ['posCloseApprovalMatchesDraft', 'updatePosCloseDifference']) vm.runInContext(functionSource(name), context);
  // Umbrales + banderas reales del cierre en dos pasos, y sus listeners.
  const constants = source.indexOf('let POS_CLOSE_SUBMITTING');
  vm.runInContext(source.slice(constants, source.indexOf('\n\nfunction posCloseApprovalBlocked', constants)), context);
  for (const name of ['posCloseApprovalBlocked', 'openPosCloseConfirm', 'reviewPosClose', 'submitPosClose']) vm.runInContext(functionSource(name), context);
  const start = source.indexOf("$('#posCloseFormModal')?.addEventListener('submit'");
  vm.runInContext(source.slice(start, source.indexOf('/* ===== Promociones ===== */', start)), context);
  const submit = () => handlers['#posCloseFormModal:submit']({ preventDefault() {} });
  const accept = () => handlers['#posCloseConfirmAccept:click']();
  const review = () => handlers['#posCloseConfirmReview:click']();
  return { context, calls, messages, node, submit, accept, review,
    confirmOpen: () => node('#posCloseConfirmModal').classList.contains('show'),
    confirmState: () => ['exact', 'surplus', 'surplus-high', 'shortage'].find(key => node('#posCloseConfirmBox').classList.contains(`status-${key}`)) };
}

test('un efectivo vacío no muestra un faltante ficticio ni permite cerrar la caja', async () => {
  const form = closeForm();
  form.context.updatePosCloseDifference();
  assert.equal(form.node('#posCloseDiffCard').hidden, true);
  await form.submit();
  assert.equal(form.calls.length, 0);
  assert.equal(form.confirmOpen(), false);
  assert.match(form.messages[0], /Escribe el efectivo/);
});

test('cero capturado manualmente es válido y conserva el monto real enviado al cierre', async () => {
  const form = closeForm({ amount: '0' });
  form.context.updatePosCloseDifference();
  assert.equal(form.node('#posCloseDiffCard').hidden, false);
  await form.submit();
  await form.accept();
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].body.closingAmount, 0);
});

test('una aprobación anterior no permite cerrar con un monto o notas distintos', async () => {
  const approval = { id: 1, status: 'approved', closingAmount: 100, notes: 'Cambio' };
  for (const [amount, notes] of [['120', 'Cambio'], ['100', 'Otro cierre']]) {
    const form = closeForm({ amount, notes, approval, requireApproval: true });
    await form.submit();
    assert.equal(form.confirmOpen(), false);
    assert.equal(form.calls.length, 0);
    assert.match(form.messages[0], /autorización/);
  }
});

test('el efectivo manual que coincide con su aprobación permite cerrar', async () => {
  const form = closeForm({ amount: '100.00', notes: 'Cambio', requireApproval: true,
    approval: { id: 1, status: 'approved', closingAmount: 100, notes: 'Cambio' } });
  await form.submit();
  await form.accept();
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].body.closingAmount, 100);
  assert.equal(form.calls[0].body.notes, 'Cambio');
});

test('confirmar el cierre abre un aviso y la caja solo se cierra al aceptar', async () => {
  const form = closeForm({ amount: '1237' });
  await form.submit();
  assert.equal(form.confirmOpen(), true);
  assert.equal(form.calls.length, 0);
  assert.equal(form.node('#posCloseConfirmExpected').textContent, '$1237');
  assert.equal(form.node('#posCloseConfirmCounted').textContent, '$1237');
  await form.accept();
  assert.equal(form.calls.length, 1);
  assert.equal(form.confirmOpen(), false);
});

test('Revisar regresa al cierre sin cerrar la caja', async () => {
  const form = closeForm({ amount: '1300' });
  await form.submit();
  form.review();
  assert.equal(form.confirmOpen(), false);
  assert.equal(form.calls.length, 0);
});

test('el aviso muestra esperado, ingresado y diferencia con la leyenda de cada rubro', async () => {
  const cases = [
    { amount: '1237', state: 'exact', label: 'Diferencia', diff: '$0', alert: /repórtalo antes de cerrar/ },
    { amount: '1237.8', state: 'exact', label: 'Sobrante', diff: '+$0.8', alert: /repórtalo antes de cerrar/ },
    { amount: '1243', state: 'surplus', label: 'Sobrante', diff: '+$6', alert: /repórtalo antes de cerrar/ },
    { amount: '1250', state: 'surplus-high', label: 'Sobrante', diff: '+$13', alert: /ajustar el inventario/ },
    { amount: '1200', state: 'shortage', label: 'Faltante', diff: '-$37', alert: /gastos y tus ventas[\s\S]*descuento de nómina/ },
  ];
  for (const item of cases) {
    const form = closeForm({ amount: item.amount });
    await form.submit();
    assert.equal(form.confirmState(), item.state, item.amount);
    assert.equal(form.node('#posCloseConfirmDiffLabel').textContent, item.label, item.amount);
    assert.equal(form.node('#posCloseConfirmDiff').textContent, item.diff, item.amount);
    assert.match(form.node('#posCloseConfirmAlert').innerHTML, item.alert, item.amount);
  }
});

test('un segundo clic en Aceptar mientras se procesa no envía el cierre dos veces', async () => {
  const form = closeForm({ amount: '1237' });
  await form.submit();
  const first = form.accept();
  const second = form.accept();
  await Promise.all([first, second]);
  assert.equal(form.calls.length, 1);
});
