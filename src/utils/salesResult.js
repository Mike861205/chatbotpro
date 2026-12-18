/**
 * Medición del reporte de ventas.
 *
 *   Utilidad neta = Ventas − Costo de ventas − Gastos − Nómina y renta
 *
 * - Las compras recibidas NO se restan: son entrada a inventario y su costo ya está en el
 *   costo de ventas cuando el producto se vende. Restarlas también lo contaría dos veces.
 * - Nómina y renta se miden aparte de los gastos operativos porque son costos fijos
 *   (estructura), no consumo del día a día. Se reconocen por el nombre de la categoría
 *   del gasto, igual que ya se hace con los adelantos de nómina.
 */
const { money } = require('./costing');
const { isPayrollCategoryName } = require('./payrollAdvances');

function normalizeText(value) {
  return String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function isRentCategoryName(name) {
  return /\b(rentas?|alquileres|alquiler|arrendamientos?)\b/.test(normalizeText(name));
}

/**
 * 'payroll' | 'rent' | 'operating'. Usa la categoría; sólo si el gasto no tiene
 * categoría (registros anteriores) se apoya en el concepto.
 */
function expenseKind({ categoryName = '', concept = '' } = {}) {
  const label = String(categoryName || '').trim() || String(concept || '');
  if (isPayrollCategoryName(label)) return 'payroll';
  if (isRentCategoryName(label)) return 'rent';
  return 'operating';
}

function emptyCosts() {
  return { expenses: 0, payroll: 0, rent: 0 };
}

function addCost(bucket, kind, amount) {
  const key = kind === 'payroll' ? 'payroll' : kind === 'rent' ? 'rent' : 'expenses';
  bucket[key] += Number(amount || 0);
  return bucket;
}

function bucketFor(map, key) {
  if (!map.has(key)) map.set(key, emptyCosts());
  return map.get(key);
}

/**
 * Reparte los gastos de un año (filas ya agrupadas por día, sucursal, categoría y concepto)
 * por día y por mes, y por sucursal sólo para el mes consultado.
 * Cada fila: { date: 'YYYY-MM-DD', branch_key, branch_name, category_name, concept, amount }.
 */
function groupExpenseRows(rows, month) {
  const daily = new Map();
  const monthly = new Map();
  const branches = new Map();
  for (const row of rows || []) {
    const date = String(row.date || '').slice(0, 10);
    const rowMonth = Number(date.slice(5, 7));
    if (!rowMonth) continue;
    const kind = expenseKind({ categoryName: row.category_name, concept: row.concept });
    const amount = Number(row.amount || 0);
    addCost(bucketFor(monthly, rowMonth), kind, amount);
    if (rowMonth !== Number(month)) continue;
    addCost(bucketFor(daily, date), kind, amount);
    const key = String(row.branch_key || 'general');
    if (!branches.has(key)) branches.set(key, { name: row.branch_name || 'Sin sucursal', costs: emptyCosts() });
    addCost(branches.get(key).costs, kind, amount);
  }
  return { daily, monthly, branches };
}

/** Cascada de resultados de un periodo (día, mes, año o sucursal). */
function salesResult({ sales = 0, cogs = 0, expenses = 0, payroll = 0, rent = 0 } = {}) {
  const fixedCosts = money(Number(payroll) + Number(rent));
  const grossProfit = money(sales - cogs);
  const netProfit = money(grossProfit - expenses - fixedCosts);
  return {
    expenses: money(expenses),
    payroll: money(payroll),
    rent: money(rent),
    fixedCosts,
    grossProfit,
    netProfit,
    marginPercent: sales ? Number(((netProfit / sales) * 100).toFixed(2)) : 0,
  };
}

module.exports = {
  isRentCategoryName, expenseKind, emptyCosts, addCost, groupExpenseRows, salesResult,
};
