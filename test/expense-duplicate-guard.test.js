const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const appJs = read('public/js/app.js');
const appHtml = read('public/app.html');
const costsRoute = read('src/routes/costs.js');
const posRoute = read('src/routes/pos.js');
const costingUtil = read('src/utils/costing.js');
const guard = require('../src/utils/submissionGuard');

/* ───────────── Servidor: clave de idempotencia y ventana anti-duplicado ───────────── */

test('la clave de idempotencia solo acepta formatos seguros', () => {
  assert.equal(guard.cleanRequestId('0f8fad5b-d9cb-469f-a165-70867728950e'), '0f8fad5b-d9cb-469f-a165-70867728950e');
  assert.equal(guard.cleanRequestId('  e2e-key-0000000000000001 '), 'e2e-key-0000000000000001');
  for (const bad of [undefined, null, '', 'corta', 'x'.repeat(81), "robar'; DROP TABLE--0000", 'con espacios dentro 1234567', 'acentó-0000000000000000']) {
    assert.equal(guard.cleanRequestId(bad), null, String(bad));
  }
});

test('el mensaje de duplicado explica qué pasó y qué hacer', () => {
  const message = guard.duplicateMessage('este gasto', 4.2);
  assert.match(message, /Ya registraste este gasto idéntico hace 4 segundos/);
  assert.match(message, /no se guardó otra vez/);
  assert.match(message, /espera unos segundos/);
  assert.match(guard.duplicateMessage('este retiro', 0.2), /hace un momento/);
  assert.ok(guard.DUPLICATE_WINDOW_SECONDS >= 15 && guard.DUPLICATE_WINDOW_SECONDS <= 60);
});

test('lockSubmission serializa por huella dentro de la transacción (candado de asesoría)', async () => {
  const calls = [];
  await guard.lockSubmission({ run: async (sql, params) => calls.push({ sql, params }) }, ['expense', 't_x', 'ana', 0, '2026-12-18', 3, 229.99, 'verduras']);
  assert.match(calls[0].sql, /pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)/);
  assert.equal(calls[0].params[0], 'expense|t_x|ana|0|2026-12-18|3|229.99|verduras');
});

test('el alta de gastos del módulo Gastos es atómica, idempotente y anti-duplicado', () => {
  const start = costsRoute.indexOf("router.post('/expenses'");
  const body = costsRoute.slice(start, costsRoute.indexOf("router.delete('/expenses/:id'"));
  assert.match(body, /cleanRequestId\(req\.body\?\.requestId\)/);
  assert.match(body, /req\.tdb\.tx\(async \(tx\) => \{\s*await lockSubmission\(tx,/);
  assert.match(body, /SELECT id FROM \{s\}\.business_expenses WHERE request_id=\$1/);
  assert.match(body, /created_at > now\(\) - \(\$7 \* interval '1 second'\)/);
  assert.match(body, /res\.status\(409\)\.json\(\{ error: duplicateMessage\('este gasto'/);
  assert.match(body, /request_id\)\s+VALUES \(\$1, \$2, \$3::date, \$4, \$5, \$6, \$7, \$8, \$9, \$10\)/);
  // La consulta del duplicado y el INSERT corren en la MISMA transacción que el candado.
  assert.ok(body.indexOf('lockSubmission') < body.indexOf('request_id=$1') && body.indexOf('request_id=$1') < body.indexOf('insertExpense(tx)'));
});

test('las operaciones de caja del POS (gasto, retiro, ingreso) tienen la misma protección', () => {
  const start = posRoute.indexOf("router.post('/movements'");
  const body = posRoute.slice(start, posRoute.indexOf("router.delete('/movements/:id'"));
  assert.match(body, /cleanRequestId\(req\.body\?\.requestId\)/);
  assert.match(body, /await lockSubmission\(tx, \['movement', tx\.schema, session\.id, req\.user\.username, kind,/);
  assert.match(body, /SELECT id FROM \{s\}\.pos_cash_movements WHERE request_id=\$1/);
  assert.match(body, /res\.status\(409\)\.json\(\{ error: duplicateMessage\(label/);
  assert.match(body, /category_name, request_id\) VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8\)/);
  assert.ok(body.indexOf('lockSubmission') < body.indexOf('request_id=$1') && body.indexOf('request_id=$1') < body.indexOf('INSERT INTO {s}.pos_cash_movements'));
});

test('la columna request_id y sus índices únicos se crean de forma perezosa (sin tocar el alta de tenants)', () => {
  for (const table of ['business_expenses', 'pos_cash_movements']) {
    assert.match(costingUtil, new RegExp(`ALTER TABLE \\{s\\}\\.${table} ADD COLUMN IF NOT EXISTS request_id TEXT`));
    assert.match(costingUtil, new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_request_id ON \\{s\\}\\.${table}\\(request_id\\) WHERE request_id IS NOT NULL`));
  }
  const dbSource = read('src/db/index.js');
  assert.doesNotMatch(dbSource, /request_id/, 'no debe tocar createTenantSchema: obligaría a pre-migrar en el deploy');
});

/* ───────────── Panel: candado de envío, modal "Procesando…" y clave por intento ───────────── */

const helperStart = appJs.indexOf('const MONEY_SUBMIT_LOCKS');
const helperSource = appJs.slice(helperStart, appJs.indexOf('/* ===== Confirmación elegante', helperStart));

function harness({ timeoutMs = null, slowMs = null } = {}) {
  const nodes = new Map();
  const node = (selector) => {
    if (!nodes.has(selector)) {
      const classes = new Set();
      nodes.set(selector, { textContent: '', hidden: false, lastChild: { textContent: '' },
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) } });
    }
    return nodes.get(selector);
  };
  let counter = 0;
  const blurred = [];
  const context = vm.createContext({
    $: node, setTimeout, clearTimeout, AbortController,
    crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}` },
    document: { body: {}, activeElement: { blur: () => blurred.push(true) } },
  });
  let source = helperSource;
  if (timeoutMs) source = source.replace('MONEY_SUBMIT_TIMEOUT_MS = 60000;', `MONEY_SUBMIT_TIMEOUT_MS = ${timeoutMs};`);
  if (slowMs) source = source.replace('MONEY_SUBMIT_SLOW_MS = 6000;', `MONEY_SUBMIT_SLOW_MS = ${slowMs};`);
  vm.runInContext(source, context);
  const modalOpen = () => node('#processingModal').classList.contains('show');
  return { context, node, modalOpen, blurred };
}

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

test('mientras un gasto se guarda, otro envío igual se ignora y la clave es la misma', async () => {
  const { context } = harness();
  const pending = deferred();
  const seen = [];
  const run = () => context.submitMoneyOnce({ slot: 'gasto', payload: { amount: 229.99 }, title: 'Procesando gasto…', text: 'x',
    send: async ({ requestId }) => { seen.push(requestId); return pending.promise; } });
  const first = run();
  const second = await run();   // doble clic: se ignora
  const third = await run();    // y otro más
  assert.equal(second, null);
  assert.equal(third, null);
  assert.equal(seen.length, 1, 'solo una petición llegó al servidor');
  pending.resolve({ ok: true, id: 7 });
  assert.deepEqual(await first, { ok: true, id: 7 });
  // Terminado el envío, el candado se libera: un gasto nuevo sí se puede registrar.
  const next = await context.submitMoneyOnce({ slot: 'gasto', payload: { amount: 50 }, title: 't', text: 'x', send: async ({ requestId }) => { seen.push(requestId); return { ok: true }; } });
  assert.deepEqual(next, { ok: true });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1], 'cada gasto nuevo usa su propia clave');
});

test('el modal Procesando bloquea la pantalla durante el envío y se quita siempre al terminar', async () => {
  const { context, node, modalOpen, blurred } = harness();
  const button = { disabled: false };
  const pending = deferred();
  const done = context.submitMoneyOnce({ slot: 'gasto', payload: {}, title: 'Procesando gasto…', text: 'Estamos guardando tu gasto.', slowText: 'Tarda más de lo normal',
    buttons: [button, undefined, null], send: () => pending.promise });
  assert.equal(modalOpen(), true);
  assert.equal(button.disabled, true);
  assert.equal(node('#processingTitle').textContent, 'Procesando gasto…');
  assert.equal(node('#processingText').textContent, 'Estamos guardando tu gasto.');
  assert.equal(node('#processingSlow').hidden, true, 'el aviso de lentitud aparece solo si tarda');
  assert.equal(blurred.length, 1, 'quita el foco del botón para que Enter no lo reactive');
  pending.resolve({ ok: true });
  await done;
  assert.equal(modalOpen(), false);
  assert.equal(button.disabled, false);

  // También si falla.
  const failing = context.submitMoneyOnce({ slot: 'gasto', payload: {}, title: 't', text: 'x', buttons: [button], send: async () => { throw httpError(400, 'Monto inválido'); } });
  await assert.rejects(failing, /Monto inválido/);
  assert.equal(modalOpen(), false);
  assert.equal(button.disabled, false);
});

test('el aviso "está tardando" aparece cuando la red es lenta', async () => {
  const { context, node } = harness({ slowMs: 15 });
  const pending = deferred();
  const done = context.submitMoneyOnce({ slot: 'lento', payload: {}, title: 't', text: 'x', slowText: 'Tarda más de lo normal', send: () => pending.promise });
  assert.equal(node('#processingSlow').hidden, true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(node('#processingSlow').hidden, false);
  assert.match(node('#processingSlow').lastChild.textContent, /Tarda más de lo normal/);
  pending.resolve({ ok: true });
  await done;
});

test('si falla la red, el reintento con lo mismo reutiliza la clave y no duplica', async () => {
  const { context } = harness();
  const keys = [];
  const send = (outcome) => async ({ requestId }) => { keys.push(requestId); if (outcome) throw outcome; return { ok: true }; };
  const call = (payload, outcome) => context.submitMoneyOnce({ slot: 'gasto', payload, title: 't', text: 'x', send: send(outcome) });

  await assert.rejects(call({ amount: 229.99 }, new TypeError('Failed to fetch')));
  await assert.rejects(call({ amount: 229.99 }, httpError(504, 'Gateway timeout')));
  await call({ amount: 229.99 });
  assert.equal(new Set(keys).size, 1, 'red caída y 5xx conservan la clave: el servidor reconoce el reintento');

  // Éxito → el siguiente gasto idéntico (otro movimiento real) usa otra clave.
  await call({ amount: 229.99 });
  assert.notEqual(keys[2], keys[3]);
});

test('un rechazo definitivo (4xx) o un cambio en el contenido genera una clave nueva', async () => {
  const { context } = harness();
  const keys = [];
  const call = (payload, outcome) => context.submitMoneyOnce({ slot: 'gasto', payload, title: 't', text: 'x',
    send: async ({ requestId }) => { keys.push(requestId); if (outcome) throw outcome; return { ok: true }; } });
  await assert.rejects(call({ amount: 10 }, httpError(409, 'Ya registraste este gasto')));
  await assert.rejects(call({ amount: 10 }, new TypeError('Failed to fetch')));
  assert.notEqual(keys[0], keys[1], 'tras un 4xx nada se guardó: el siguiente intento es nuevo');
  await assert.rejects(call({ amount: 10 }, new TypeError('Failed to fetch')));
  assert.equal(keys[1], keys[2]);
  await call({ amount: 11 });   // el cajero corrigió el monto
  assert.notEqual(keys[2], keys[3], 'si cambió el contenido ya no es el mismo intento');
});

test('un envío que nunca responde se aborta, libera la pantalla y avisa sin prometer que se guardó', async () => {
  const { context, modalOpen } = harness({ timeoutMs: 25 });
  const hung = context.submitMoneyOnce({ slot: 'gasto', payload: {}, title: 't', text: 'x',
    send: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  await assert.rejects(hung, (error) => {
    assert.equal(error.name, 'AbortError');
    assert.match(context.moneySubmitErrorMessage(error, 'fallo', 'el gasto'), /No pudimos confirmar si el gasto se guardó.*no se duplicará/);
    return true;
  });
  assert.equal(modalOpen(), false);
  // El candado quedó libre para reintentar.
  assert.deepEqual(await context.submitMoneyOnce({ slot: 'gasto', payload: {}, title: 't', text: 'x', send: async () => ({ ok: true }) }), { ok: true });
});

test('los mensajes de error distinguen rechazo del servidor, sin conexión y timeout', () => {
  const { context } = harness();
  assert.equal(context.moneySubmitErrorMessage(httpError(409, 'Ya registraste este gasto'), 'x'), 'Ya registraste este gasto');
  // El TypeError se crea dentro del mismo contexto que el código (como en el navegador, un solo ámbito).
  const networkError = vm.runInContext("new TypeError('Failed to fetch')", context);
  assert.match(context.moneySubmitErrorMessage(networkError, 'x', 'el retiro'), /Sin conexión.*el retiro ya se había registrado, no se duplicará/);
  assert.equal(context.moneySubmitErrorMessage(new Error(''), 'No se pudo registrar el gasto'), 'No se pudo registrar el gasto');
});

/* ───────────── Formularios reales conectados al candado ───────────── */

function formHandler(startMarker, endMarker) {
  const start = appJs.indexOf(startMarker);
  assert.ok(start >= 0, startMarker);
  return appJs.slice(start, appJs.indexOf(endMarker, start));
}

function wiredHarness(handlerSource, { api }) {
  const base = harness();
  const handlers = {};
  const toasts = [];
  const submitButton = { disabled: false };
  const values = {};
  const wrap = (selector) => {
    const n = base.node(selector);
    if (!n.addEventListener) {
      n.value = values[selector] ?? '';
      n.addEventListener = (type, callback) => { handlers[`${selector}:${type}`] = callback; };
      n.classList.toggle = () => {};
    }
    return n;
  };
  Object.assign(values, {
    '#costingExpenseBranch': '3', '#costingExpenseDate': '2026-12-18', '#costingExpenseCategory': '5', '#costingExpenseEmployee': '',
    '#costingExpenseConcept': 'verduras y pan', '#costingExpenseAmount': '229.99', '#costingExpenseNotes': '',
    '#posMovementKindModal': 'expense', '#posMovementAmountModal': '229.99', '#posMovementNoteModal': 'verduras', '#posMovementCategoryModal': '5',
    '#posMovementEmployeeModal': '',
  });
  const calls = [];
  let refreshes = 0;
  const context = base.context;
  Object.assign(context, {
    $: wrap, toasts, calls,
    toast: (message, isError = false) => toasts.push({ message, isError }),
    api: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return api(); },
    syncCostingExpenseEmployee() {}, SALES_REPORT_DATA: null, refreshSalesReportSafely() {},
    loadCostingExpenses: async () => { refreshes += 1; }, loadPos: async () => { refreshes += 1; },
  });
  wrap('#costingExpenseEmployeeWrap').hidden = true;
  wrap('#posMovementEmployeeWrap').hidden = true;
  vm.runInContext(handlerSource, context);
  const event = (type) => ({ preventDefault() {}, submitter: submitButton, currentTarget: { querySelector: () => submitButton } });
  return { context, handlers, toasts, calls, submitButton, node: wrap, event, refreshes: () => refreshes, modalOpen: base.modalOpen, values };
}

test('Gastos: tocar "Agregar gasto" varias veces seguidas guarda uno solo y avisa que procesa', async () => {
  const pending = deferred();
  const source = formHandler("$('#costingExpenseForm')?.addEventListener('submit'", "$('#costingExpenseMonth')?.addEventListener('change'");
  const form = wiredHarness(source, { api: () => pending.promise });
  const submit = form.handlers['#costingExpenseForm:submit'];
  const first = submit(form.event());
  const clicks = [submit(form.event()), submit(form.event()), submit(form.event()), submit(form.event()), submit(form.event())];
  assert.equal(form.modalOpen(), true, 'modal Procesando visible mientras guarda');
  assert.equal(form.node('#processingTitle').textContent, 'Procesando gasto…');
  assert.equal(form.submitButton.disabled, true);
  await Promise.all(clicks);
  assert.equal(form.calls.length, 1, 'seis clics, una sola petición');
  assert.match(form.calls[0].body.requestId, /^[A-Za-z0-9_-]{16,80}$/);
  assert.equal(form.calls[0].body.amount, 229.99);
  pending.resolve({ ok: true, id: 1 });
  await first;
  assert.equal(form.modalOpen(), false);
  assert.equal(form.submitButton.disabled, false);
  assert.deepEqual(form.toasts.map((t) => t.message), ['Gasto registrado']);
  assert.equal(form.node('#costingExpenseAmount').value, '', 'el formulario queda limpio: no se reenvía lo mismo por error');
  assert.equal(form.refreshes(), 1);
});

test('Gastos: si falla el refresco de la lista no se muestra como error de registro', async () => {
  const source = formHandler("$('#costingExpenseForm')?.addEventListener('submit'", "$('#costingExpenseMonth')?.addEventListener('change'");
  const form = wiredHarness(source, { api: async () => ({ ok: true, id: 2 }) });
  form.context.loadCostingExpenses = async () => { throw new Error('boom'); };
  await form.handlers['#costingExpenseForm:submit'](form.event());
  assert.deepEqual(form.toasts.map((t) => [t.message, t.isError]), [
    ['Gasto registrado', false],
    ['Gasto guardado, pero no se pudo actualizar la lista. Recarga la página para verlo.', true],
  ]);
});

test('Gastos: un duplicado detectado por el servidor se explica al cajero', async () => {
  const source = formHandler("$('#costingExpenseForm')?.addEventListener('submit'", "$('#costingExpenseMonth')?.addEventListener('change'");
  const form = wiredHarness(source, { api: async () => { throw httpError(409, 'Ya registraste este gasto idéntico hace 3 segundos, por eso no se guardó otra vez.'); } });
  await form.handlers['#costingExpenseForm:submit'](form.event());
  assert.equal(form.toasts.length, 1);
  assert.equal(form.toasts[0].isError, true);
  assert.match(form.toasts[0].message, /Ya registraste este gasto idéntico/);
  assert.equal(form.node('#costingExpenseAmount').value, '229.99', 'si no se guardó, el formulario conserva lo capturado');
  assert.equal(form.modalOpen(), false);
});

test('Gastos: si el servidor responde que ya existía, lo dice en vez de "registrado"', async () => {
  const source = formHandler("$('#costingExpenseForm')?.addEventListener('submit'", "$('#costingExpenseMonth')?.addEventListener('change'");
  const form = wiredHarness(source, { api: async () => ({ ok: true, id: 9, duplicate: true }) });
  await form.handlers['#costingExpenseForm:submit'](form.event());
  assert.equal(form.toasts[0].message, 'Este gasto ya estaba registrado; no se duplicó');
});

test('Caja POS: gasto, retiro e ingreso usan el mismo candado con su propio texto', async () => {
  const source = formHandler('const POS_MOVEMENT_PROCESSING', '/* Cierre de caja en dos pasos');
  for (const [kind, title, done] of [['expense', 'Procesando gasto…', 'Gasto registrado'], ['withdrawal', 'Procesando retiro…', 'Retiro registrado'], ['income', 'Procesando ingreso…', 'Ingreso registrado']]) {
    const pending = deferred();
    const form = wiredHarness(source, { api: () => pending.promise });
    form.values['#posMovementKindModal'] = kind;
    form.node('#posMovementKindModal').value = kind;
    const submit = form.handlers['#posMovementFormModal:submit'];
    const first = submit(form.event());
    await Promise.all([submit(form.event()), submit(form.event()), submit(form.event())]);
    assert.equal(form.calls.length, 1, `${kind}: una sola petición`);
    assert.equal(form.calls[0].body.kind, kind);
    assert.match(form.calls[0].body.requestId, /^[A-Za-z0-9_-]{16,80}$/);
    assert.equal(form.node('#processingTitle').textContent, title);
    assert.equal(form.modalOpen(), true);
    pending.resolve({ ok: true });
    await first;
    assert.equal(form.modalOpen(), false);
    assert.deepEqual(form.toasts.map((t) => t.message), [done]);
    assert.equal(form.node('#posMovementModal').classList.contains('show'), false, 'el modal de operaciones se cierra al guardar');
    assert.equal(form.refreshes(), 1);
  }
});

test('Caja POS: el rechazo por duplicado conserva el formulario abierto y explica el motivo', async () => {
  const source = formHandler('const POS_MOVEMENT_PROCESSING', '/* Cierre de caja en dos pasos');
  const form = wiredHarness(source, { api: async () => { throw httpError(409, 'Ya registraste este gasto idéntico hace un momento, por eso no se guardó otra vez.'); } });
  form.node('#posMovementModal').classList.add('show');
  await form.handlers['#posMovementFormModal:submit'](form.event());
  assert.equal(form.toasts[0].isError, true);
  assert.match(form.toasts[0].message, /por eso no se guardó otra vez/);
  assert.equal(form.node('#posMovementModal').classList.contains('show'), true);
});

/* ───────────── Marcado y cobertura ───────────── */

test('el modal Procesando existe, se anuncia a lectores de pantalla y queda sobre cualquier otro modal', () => {
  assert.match(appHtml, /id="processingModal"[^>]*role="alertdialog"[^>]*aria-modal="true"/);
  for (const id of ['processingTitle', 'processingText', 'processingSlow']) assert.match(appHtml, new RegExp(`id="${id}"`));
  const css = read('public/css/styles.css');
  const z = Number(css.match(/\.processing-bg \{ z-index: (\d+)/)?.[1]);
  const highestModal = Math.max(...[...css.matchAll(/\.[\w-]*(?:modal|bg)[\w-]* \{[^}]*z-index: (\d+)/g)].filter((m) => !m[0].startsWith('.processing')).map((m) => Number(m[1])));
  assert.ok(z > highestModal, `z-index ${z} debe superar al resto de modales (${highestModal})`);
  assert.ok(z < 2500, 'el aviso (toast) debe seguir visible por encima');
});

test('ningún formulario de gastos llama al API directo: todos pasan por submitMoneyOnce', () => {
  const direct = [...appJs.matchAll(/api\('\/api\/(?:costs\/expenses|pos\/movements)'/g)];
  assert.equal(direct.length, 2, 'una llamada por formulario, ambas dentro de submitMoneyOnce');
  for (const match of direct) {
    const before = appJs.slice(Math.max(0, match.index - 700), match.index);
    assert.match(before, /submitMoneyOnce\(/);
  }
  assert.equal([...appJs.matchAll(/requestId/g)].length >= 6, true);
});
