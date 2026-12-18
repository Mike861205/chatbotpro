// La sucursal principal permanece en employees.branch_id. Esta relación guarda
// las sucursales adicionales; los empleados existentes conservan su asignación.
function employeeBranchCondition(parameter) {
  return `(e.branch_id = ${parameter} OR EXISTS (
    SELECT 1 FROM {s}.employee_branches eb
    WHERE eb.employee_id = e.id AND eb.branch_id = ${parameter}
  ))`;
}

const employeeBranchesSelect = `ARRAY(
  SELECT b.id FROM {s}.branches b
  WHERE ${employeeBranchCondition('b.id')}
  ORDER BY (b.id = e.branch_id) DESC, b.name, b.id
) AS branch_ids,
ARRAY(
  SELECT b.name FROM {s}.branches b
  WHERE ${employeeBranchCondition('b.id')}
  ORDER BY (b.id = e.branch_id) DESC, b.name, b.id
) AS branch_names`;

const invalid = (message) => Object.assign(new Error(message), { status: 400 });
const branchId = (value) => ['string', 'number'].includes(typeof value)
  && /^(?:[1-9]\d*)$/.test(String(value)) && Number.isSafeInteger(Number(value))
  && Number(value) <= 2147483647 ? Number(value) : 0;

async function employeeBranchValues(db, body = {}, employeeId = 0) {
  const explicit = body.branch_ids !== undefined;
  if (explicit && (!Array.isArray(body.branch_ids) || !body.branch_ids.length)) {
    throw invalid('Selecciona al menos una sucursal para el empleado');
  }
  const ids = explicit ? [...new Set(body.branch_ids.map(branchId))] : [];
  const primary = branchId(body.branch_id ?? ids[0]);
  if (!primary || ids.includes(0)) throw invalid('Selecciona sucursales válidas para el empleado');
  if (explicit && !ids.includes(primary)) throw invalid('La sucursal principal debe estar entre las sucursales asignadas');
  if (!explicit) {
    ids.push(primary);
    // Un cliente anterior que sólo envía branch_id no borra la rotación asignada.
    if (employeeId) {
      const additional = await db.all('SELECT branch_id FROM {s}.employee_branches WHERE employee_id=$1', [employeeId]);
      ids.push(...additional.map((row) => Number(row.branch_id)));
    }
  }
  const unique = [...new Set(ids)];
  const available = await db.all('SELECT id FROM {s}.branches WHERE id = ANY($1::int[]) AND active=1', [unique]);
  const active = new Set(available.map((row) => Number(row.id)));
  if (unique.some((id) => !active.has(id))) throw invalid('Una de las sucursales seleccionadas no está disponible');
  return { branchId: primary, branchIds: unique };
}

async function saveEmployeeBranches(db, employeeId, { branchId: primary, branchIds }) {
  await db.run('DELETE FROM {s}.employee_branches WHERE employee_id=$1', [employeeId]);
  const additional = branchIds.filter((id) => id !== primary);
  if (additional.length) {
    await db.run(`INSERT INTO {s}.employee_branches (employee_id, branch_id)
      SELECT $1, branch_id FROM unnest($2::int[]) AS branch_id`, [employeeId, additional]);
  }
}

module.exports = { employeeBranchCondition, employeeBranchesSelect, employeeBranchValues, saveEmployeeBranches };
