const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const bcrypt = require('bcryptjs');
const posRouter = require('../src/routes/pos');
const { pastExpenseDeleteAllowed, PAST_EXPENSE_DELETE_KEY } = require('../src/utils/expenseDeletePolicy');

const pinHash = bcrypt.hashSync('1234', 4);
const cashier = { role: 'cashier', branchId: 7, username: 'caja7', permissions: [] };
const owner = { role: 'owner', username: 'dueno' };

// Router de Gastos con el interruptor en el valor que pida cada prueba.
function loadCosts(switchValue) {
  const routePath = path.join(__dirname, '..', 'src', 'routes', 'costs.js');
  const localRequire = createRequire(routePath);
  const routes = new Map();
  const register = (method) => (route, ...handlers) => routes.set(`${method} ${route}`, handlers.at(-1));
  const router = { use() {}, get: register('GET'), post: register('POST'), put: register('PUT'), delete: register('DELETE') };
  vm.runInNewContext(fs.readFileSync(routePath, 'utf8'), {
    require(name) {
      if (name === 'express') return { Router: () => router };
      if (name === '../utils/costing') return { ensureCostingSchema: async () => {}, money: (value) => Number(Number(value).toFixed(2)), preciseCost: Number };
      if (name === '../db') return { getSetting: async (_db, key) => (key === PAST_EXPENSE_DELETE_KEY ? switchValue : pinHash) };
      return localRequire(name);
    },
    module: { exports: {} }, exports: {}, console,
  }, { filename: routePath });
  return routes;
}

function response() {
  return { code: 200, body: null, set() { return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

async function deleteExpense({ switchValue, user, isToday }) {
  const writes = [];
  const res = response();
  await loadCosts(switchValue).get('DELETE /expenses/:id')({
    user, params: { id: '15' }, body: { pin: '1234' }, timezone: 'America/Mexico_City',
    tdb: { async tx(callback) { return callback({
      async get(sql) {
        if (sql.includes('FROM {s}.payroll_advances')) return undefined;
        assert.match(sql, /AS is_today/);
        return { id: 15, branch_id: 7, concept: 'Gas', amount: 90, movement_kind: 'expense', is_today: isToday };
      },
      async run(sql) { writes.push(sql); return { rowCount: 1 }; },
    }); } },
  }, res, (error) => { throw error; });
  return { res, writes };
}

test('sin configurar nada las cajas siguen borrando como antes', () => {
  assert.equal(pastExpenseDeleteAllowed(undefined), true);
  assert.equal(pastExpenseDeleteAllowed(''), true);
  assert.equal(pastExpenseDeleteAllowed('1'), true);
  assert.equal(pastExpenseDeleteAllowed('0'), false);
});

test('Gastos: con el interruptor apagado la caja no borra un gasto de otro día y nada se escribe', async () => {
  const { res, writes } = await deleteExpense({ switchValue: '0', user: cashier, isToday: false });
  assert.equal(res.code, 403);
  assert.match(res.body.error, /sólo pueden borrar gastos y retiros de hoy/);
  assert.equal(writes.length, 0);
});

test('Gastos: el gasto de hoy sí se borra y queda en el historial', async () => {
  const { res, writes } = await deleteExpense({ switchValue: '0', user: cashier, isToday: true });
  assert.equal(res.code, 200);
  assert.match(writes[0], /INSERT INTO \{s\}\.deleted_expenses/);
});

test('Gastos: encendido, o siendo el dueño, se borra un gasto de cualquier día', async () => {
  assert.equal((await deleteExpense({ switchValue: '1', user: cashier, isToday: false })).res.code, 200);
  assert.equal((await deleteExpense({ switchValue: '0', user: owner, isToday: false })).res.code, 200);
});

test('Gastos: el listado de la caja marca con candado los de otros días', async () => {
  const list = async (switchValue, user) => {
    const res = response();
    await loadCosts(switchValue).get('GET /expenses')({
      user, timezone: 'America/Mexico_City', query: { period: 'all' },
      tdb: { async all(sql) {
        if (sql.includes('SELECT id, name, active')) return [{ id: 7, name: 'Auroras', active: 1 }];
        if (sql.includes('FROM {s}.deleted_expenses')) return [];
        return [{ id: 1, branch_id: 7, amount: 10, is_today: true }, { id: 2, branch_id: 7, amount: 20, is_today: false }];
      } },
    }, res, (error) => { throw error; });
    return Array.from(res.body.expenses, (row) => Boolean(row.locked));
  };
  assert.deepEqual(await list('0', cashier), [false, true]);
  assert.deepEqual(await list('1', cashier), [false, false]);
  assert.deepEqual(await list('0', owner), [false, false]);
});

// Borrado desde el Punto de venta (ruta real del router de POS).
const deleteMovement = posRouter.stack.find((layer) => layer.route?.path === '/movements/:id' && layer.route.methods.delete).route.stack.at(-1).handle;

async function deleteCash({ switchValue, kind, isToday, pin }) {
  const writes = [];
  const settings = [{ key: 'pos_authorization_pin_hash', value: pinHash }, { key: PAST_EXPENSE_DELETE_KEY, value: switchValue }];
  const tx = {
    async all(sql) { return sql.includes('{s}.settings') ? settings : []; },
    async get(sql) {
      if (sql.includes('FOR UPDATE') && sql.includes('pos_cash_movements')) return { id: 15, session_id: 3, kind, amount: 90, is_today: isToday };
      if (sql.includes('pos_sessions')) return { id: 3, branch_id: 7, opening_amount: 0 };
      return undefined;
    },
    async run(sql) { writes.push(sql); return { rowCount: 1 }; },
  };
  const res = response();
  await deleteMovement({
    user: cashier, params: { id: '15' }, body: { pin }, query: {},
    tdb: { ...tx, async tx(callback) { return callback(tx); } },
  }, res, () => {});
  return { res, writes };
}

test('POS: apagado, un gasto o retiro de otro día no se borra ni con el NIP correcto', async () => {
  for (const kind of ['expense', 'withdrawal']) {
    const { res, writes } = await deleteCash({ switchValue: '0', kind, isToday: false, pin: '1234' });
    assert.equal(res.code, 403);
    assert.match(res.body.error, /de hoy/);
    assert.equal(writes.length, 0);
  }
});

test('POS: apagado, el gasto de hoy exige NIP aunque no se pida para otros borrados', async () => {
  const { res, writes } = await deleteCash({ switchValue: '0', kind: 'expense', isToday: true, pin: '' });
  assert.equal(res.code, 403);
  assert.match(res.body.error, /NIP/);
  assert.equal(writes.length, 0);
});

test('POS: con NIP correcto el gasto de hoy se borra y queda registrado', async () => {
  const { writes } = await deleteCash({ switchValue: '0', kind: 'expense', isToday: true, pin: '1234' });
  assert.match(writes[0], /INSERT INTO \{s\}\.deleted_pos_cash_movements/);
});

test('el interruptor está en Seguridad, encendido por defecto y sólo lo guarda el dueño', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  assert.match(read('public/app.html'), /id="cfgCashierDeletePast" checked/);
  assert.match(read('public/js/app.js'), /pos_cashier_delete_past_expenses !== '0'/);
  const settings = read('src/routes/settings.js');
  assert.match(settings, /body\.pos_cashier_delete_past_expenses !== undefined\) \{\s+if \(req\.user\.role !== 'owner'\)/);
});
