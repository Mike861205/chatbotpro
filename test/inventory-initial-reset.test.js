const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'inventory.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

// Solo el tramo por sucursal del endpoint (hasta la bitácora global).
const start = route.indexOf("router.post('/apply-real-to-initial'");
const branchPath = route.slice(start, route.indexOf('async function writeClosureLog', start));

test('actualizar inventario inicial por sucursal arranca un corte limpio con el conteo', () => {
  assert.ok(start > 0 && branchPath.includes('if (branchId)'));
  // existencia = inicial = conteo y el corte (baseline) empieza ahora
  assert.match(branchPath, /VALUES\(\$1,\$2,\$3,\$3,now\(\),now\(\)\)/);
  assert.match(branchPath, /initial_quantity=EXCLUDED\.initial_quantity/);
  assert.match(branchPath, /baseline_started_at=EXCLUDED\.baseline_started_at/);
});

test('la diferencia contra el sistema no se registra como entrada o merma del periodo nuevo', () => {
  assert.doesNotMatch(branchPath, /INSERT INTO \{s\}\.inventory_movements/);
  assert.doesNotMatch(branchPath, /branch_adjustment/);
});

test('el cierre por sucursal queda auditado con lo que había antes y las diferencias', () => {
  assert.match(branchPath, /'physical_count_applied'/);
  assert.match(branchPath, /previousInitial/);
  assert.match(branchPath, /baselineReset:true/);
  assert.match(branchPath, /'initial_inventory_closure'/);
  assert.match(branchPath, /differences/);
});

test('el panel explica el corte limpio y la auditoría en vez de hablar de ajustar existencia', () => {
  assert.match(app, /será el inventario inicial nuevo de \$\{invSelectedBranchLabel\(\)\}/);
  assert.match(app, /Entradas, compras, mermas, ventas y diferencias vuelven a 0/);
  assert.match(app, /res\.withDifference !== undefined/);
});
