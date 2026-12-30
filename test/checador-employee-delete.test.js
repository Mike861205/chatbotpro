const test = require('node:test');
const assert = require('node:assert/strict');
const router = require('../src/routes/checador');

async function remove({ exists = true, drafts = [] } = {}) {
  const calls = [];
  const db = {
    schema: 't_delete_test',
    async get(sql) {
      if (sql.includes('FOR UPDATE')) return exists ? { id: 7, photo_url: '' } : null;
      return { earnings: 0, deductions: 0 };
    },
    async all(sql) { return sql.includes('payroll_periods') ? drafts : []; },
    async run(sql, params) { calls.push({ sql, params }); return { rowCount: 1 }; },
    async tx(callback) { return callback(db); },
  };
  const route = router.stack.find((layer) => layer.route?.path === '/employees/:id/permanent').route;
  const result = { status: 200, calls };
  const res = { status(code) { result.status = code; return this; }, json(value) { result.body = value; return this; } };
  await route.stack.at(-1).handle({ tdb: db, params: { id: 7 }, body: {} }, res,
    (error) => { result.status = 500; result.body = { error: error.message }; });
  return result;
}

const deletes = (result) => result.calls.map((call) => call.sql).filter((sql) => sql.startsWith('DELETE'));

test('eliminar borra la ficha y conserva las nóminas cerradas', async () => {
  const result = await remove();
  assert.equal(result.status, 200);
  const sql = deletes(result);
  assert.match(sql.at(-1), /\{s\}\.employees WHERE id=\$1/);
  assert.ok(sql.some((item) => item.includes('time_clock_punches')));
  // Sin borradores no se toca ningún recibo, y sólo se sueltan los adelantos sin descontar.
  assert.ok(!sql.some((item) => item.includes('payroll_items') || item.includes('payroll_adjustments')));
  assert.ok(sql.filter((item) => item.includes('{s}.payroll_advances ')).every((item) => item.includes('period_id IS NULL')));
});

test('eliminar quita al empleado de las nóminas en borrador y recalcula', async () => {
  const result = await remove({ drafts: [{ id: 3 }] });
  assert.equal(result.status, 200);
  assert.ok(deletes(result).some((sql) => sql.includes('payroll_items')));
  assert.ok(result.calls.some((call) => call.sql.includes('SET total_gross')));
});

test('eliminar un empleado inexistente responde 404 sin borrar nada', async () => {
  const result = await remove({ exists: false });
  assert.equal(result.status, 404);
  assert.equal(deletes(result).length, 0);
});
