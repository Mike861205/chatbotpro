const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8').replace(/\r\n/g, '\n');
function functionSource(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start);
  return source.slice(start, end + 3);
}

function closeForm({ amount = '', notes = '', approval = null, requireApproval = false, valid = true } = {}) {
  const nodes = new Map();
  let submit;
  const calls = [];
  const messages = [];
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: '', hidden: false, classList: { add() {}, remove() {} },
      reportValidity: () => valid, addEventListener(type, callback) { if (type === 'submit') submit = callback; } });
    return nodes.get(selector);
  };
  node('#posClosingAmountModal').value = amount;
  node('#posClosingNoteModal').value = notes;
  const context = vm.createContext({ $: node, ME: { role: 'cashier' },
    POS_OVERVIEW: { activeSession: { expectedCash: 1237 }, policy: { closeRequireApproval: requireApproval } },
    POS_CLOSE_APPROVAL: approval, toast: message => messages.push(message),
    api: async (url, request) => { calls.push({ url, body: JSON.parse(request.body) }); return { differenceAmount: 0 }; },
    moneyNum: Number, fmtMoney: value => `$${value}`, clearPosCart() {}, setManagedPosBranchId() {},
    exportPosClosePdf() {}, printPosCloseReport() {}, loadPos: async () => {}, syncPosCloseApprovalUi() {} });
  for (const name of ['posCloseApprovalMatchesDraft', 'updatePosCloseDifference']) vm.runInContext(functionSource(name), context);
  const start = source.indexOf("$('#posCloseFormModal')?.addEventListener('submit'");
  vm.runInContext(source.slice(start, source.indexOf('\n});', start) + 4), context);
  return { context, calls, messages, node, submit: () => submit({ preventDefault() {} }) };
}

test('un efectivo vacío no muestra un faltante ficticio ni permite cerrar la caja', async () => {
  const form = closeForm();
  form.context.updatePosCloseDifference();
  assert.equal(form.node('#posCloseDiffCard').hidden, true);
  await form.submit();
  assert.equal(form.calls.length, 0);
  assert.match(form.messages[0], /Escribe el efectivo/);
});

test('cero capturado manualmente es válido y conserva el monto real enviado al cierre', async () => {
  const form = closeForm({ amount: '0' });
  form.context.updatePosCloseDifference();
  assert.equal(form.node('#posCloseDiffCard').hidden, false);
  await form.submit();
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].body.closingAmount, 0);
});

test('una aprobación anterior no permite cerrar con un monto o notas distintos', async () => {
  const approval = { id: 1, status: 'approved', closingAmount: 100, notes: 'Cambio' };
  for (const [amount, notes] of [['120', 'Cambio'], ['100', 'Otro cierre']]) {
    const form = closeForm({ amount, notes, approval, requireApproval: true });
    await form.submit();
    assert.equal(form.calls.length, 0);
    assert.match(form.messages[0], /autorización/);
  }
});

test('el efectivo manual que coincide con su aprobación permite cerrar', async () => {
  const form = closeForm({ amount: '100.00', notes: 'Cambio', requireApproval: true,
    approval: { id: 1, status: 'approved', closingAmount: 100, notes: 'Cambio' } });
  await form.submit();
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].body.closingAmount, 100);
  assert.equal(form.calls[0].body.notes, 'Cambio');
});
