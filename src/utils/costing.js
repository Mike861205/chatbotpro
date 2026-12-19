const { onDataWrite } = require('../db');
const ensuredSchemas = new Set();
onDataWrite((change) => {
  for (const schema of change.droppedSchemas || []) ensuredSchemas.delete(schema);
});

async function ensureCostingSchema(t) {
  if (!t?.schema || ensuredSchemas.has(t.schema)) return;
  await t.run(`
    ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12,4) DEFAULT 0;
    ALTER TABLE {s}.inventory_movements ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12,4);
    ALTER TABLE {s}.inventory_movements ADD COLUMN IF NOT EXISTS total_cost NUMERIC(14,4);
    ALTER TABLE {s}.orders ADD COLUMN IF NOT EXISTS cogs_total NUMERIC(14,4);
    CREATE TABLE IF NOT EXISTS {s}.business_expenses (
      id SERIAL PRIMARY KEY,
      branch_id INTEGER,
      branch_name TEXT DEFAULT '',
      expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
      concept TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      notes TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_business_expenses_date ON {s}.business_expenses(expense_date);
    CREATE INDEX IF NOT EXISTS idx_business_expenses_branch ON {s}.business_expenses(branch_id);
    CREATE TABLE IF NOT EXISTS {s}.expense_categories (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_expense_categories_name ON {s}.expense_categories (lower(name));
    ALTER TABLE {s}.business_expenses ADD COLUMN IF NOT EXISTS category_id INTEGER;
    ALTER TABLE {s}.business_expenses ADD COLUMN IF NOT EXISTS category_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.pos_cash_movements ADD COLUMN IF NOT EXISTS category_id INTEGER;
    ALTER TABLE {s}.pos_cash_movements ADD COLUMN IF NOT EXISTS category_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.business_expenses ADD COLUMN IF NOT EXISTS request_id TEXT;
    ALTER TABLE {s}.pos_cash_movements ADD COLUMN IF NOT EXISTS request_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_business_expenses_request_id ON {s}.business_expenses(request_id) WHERE request_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pos_cash_movements_request_id ON {s}.pos_cash_movements(request_id) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_business_expenses_created ON {s}.business_expenses(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pos_cash_movements_session ON {s}.pos_cash_movements(session_id, id DESC);
    CREATE TABLE IF NOT EXISTS {s}.deleted_expenses (
      id BIGSERIAL PRIMARY KEY,
      source TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      session_id INTEGER,
      expense_date DATE NOT NULL,
      concept TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      original_created_at TIMESTAMPTZ,
      deleted_by TEXT NOT NULL,
      deleted_role TEXT NOT NULL,
      authorized_by TEXT NOT NULL DEFAULT '',
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (source, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_expenses_date ON {s}.deleted_expenses(expense_date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_deleted_expenses_branch ON {s}.deleted_expenses(branch_id);
    ALTER TABLE {s}.deleted_expenses ADD COLUMN IF NOT EXISTS category_id INTEGER;
    ALTER TABLE {s}.deleted_expenses ADD COLUMN IF NOT EXISTS category_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.deleted_expenses ADD COLUMN IF NOT EXISTS movement_kind TEXT NOT NULL DEFAULT 'expense';
    CREATE TABLE IF NOT EXISTS {s}.deleted_pos_cash_movements (
      id BIGSERIAL PRIMARY KEY,
      movement_id INTEGER NOT NULL UNIQUE,
      session_id INTEGER NOT NULL,
      branch_id INTEGER,
      kind TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      original_created_at TIMESTAMPTZ,
      deleted_by TEXT NOT NULL,
      authorized_by TEXT NOT NULL DEFAULT '',
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE {s}.deleted_pos_cash_movements ADD COLUMN IF NOT EXISTS category_id INTEGER;
    ALTER TABLE {s}.deleted_pos_cash_movements ADD COLUMN IF NOT EXISTS category_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.deleted_pos_cash_movements ADD COLUMN IF NOT EXISTS deleted_role TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_deleted_pos_cash_movements_session ON {s}.deleted_pos_cash_movements(session_id, deleted_at DESC);
    CREATE TABLE IF NOT EXISTS {s}.product_cost_ledger (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      source_type TEXT NOT NULL,
      reference_id INTEGER,
      reference_label TEXT NOT NULL DEFAULT '',
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      previous_stock NUMERIC(14,4) NOT NULL DEFAULT 0,
      previous_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      entry_quantity NUMERIC(14,4) NOT NULL DEFAULT 0,
      entry_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      new_stock NUMERIC(14,4) NOT NULL DEFAULT 0,
      new_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT 'weighted_average',
      notes TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_product_cost_ledger_product ON {s}.product_cost_ledger(product_id, id DESC);
  `);
  ensuredSchemas.add(t.schema);
}

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(2)) : 0;
}

function preciseCost(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(4)) : 0;
}

function itemsCost(items) {
  const rows = Array.isArray(items) ? items : [];
  return money(rows.reduce((sum, item) => {
    const qty = Math.max(0, Number(item?.qty || item?.quantity || 0));
    return sum + preciseCost(item?.unitCost ?? item?.unit_cost) * qty;
  }, 0));
}

function qtyRound(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(4)) : 0;
}

/**
 * Costo Promedio Ponderado Móvil (NIF C-4 / IAS 2).
 * - Las salidas (ventas/mermas) salen al costo promedio vigente y no alteran el costo unitario del stock restante.
 * - Las entradas ponderan las existencias reales positivas previas contra la nueva entrada:
 *     CPP = (stockPrevio * costoPrevio + cantEntrada * costoEntrada) / (stockPrevio + cantEntrada)
 * - Si no había existencias positivas (stock <= 0) o el stock previo no tenía valuación (costoPrevio <= 0 y costoEntrada > 0),
 *   se adopta directamente el costo de la nueva entrada para evitar diluir artificialmente el costo con unidades en $0.
 */
function computeWeightedAverageCost({ previousStock = 0, previousCost = 0, entryQuantity = 0, entryCost = 0 } = {}) {
  const prevStock = Math.max(0, qtyRound(previousStock));
  const prevCost = Math.max(0, preciseCost(previousCost));
  const qty = Math.max(0, qtyRound(entryQuantity));
  const inCost = Math.max(0, preciseCost(entryCost));
  const prevValue = preciseCost(prevStock * prevCost);
  const entryValue = preciseCost(qty * inCost);
  const newStock = qtyRound(prevStock + qty);

  if (qty <= 0) {
    return {
      previousStock: prevStock,
      previousCost: prevCost,
      previousValue: prevValue,
      entryQuantity: 0,
      entryCost: inCost,
      entryValue: 0,
      newStock: prevStock,
      newCost: prevCost,
      newValue: prevValue,
      method: 'unchanged',
    };
  }
  if (prevStock <= 0) {
    return {
      previousStock: 0,
      previousCost: prevCost,
      previousValue: 0,
      entryQuantity: qty,
      entryCost: inCost,
      entryValue,
      newStock: qty,
      newCost: inCost,
      newValue: entryValue,
      method: 'new_lot_from_zero_stock',
    };
  }
  if (prevCost <= 0 && inCost > 0) {
    return {
      previousStock: prevStock,
      previousCost: 0,
      previousValue: 0,
      entryQuantity: qty,
      entryCost: inCost,
      entryValue,
      newStock,
      newCost: inCost,
      newValue: preciseCost(newStock * inCost),
      method: 'initial_valuation',
    };
  }
  const totalValue = prevValue + entryValue;
  const newCost = preciseCost(totalValue / newStock);
  return {
    previousStock: prevStock,
    previousCost: prevCost,
    previousValue: prevValue,
    entryQuantity: qty,
    entryCost: inCost,
    entryValue,
    newStock,
    newCost,
    newValue: preciseCost(totalValue),
    method: 'weighted_average',
  };
}

function formatCostFormula(entry) {
  if (!entry) return '';
  const prevStock = qtyRound(entry.previousStock ?? entry.previous_stock ?? 0);
  const prevCost = preciseCost(entry.previousCost ?? entry.previous_cost ?? 0);
  const qty = qtyRound(entry.entryQuantity ?? entry.entry_quantity ?? 0);
  const inCost = preciseCost(entry.entryCost ?? entry.entry_cost ?? 0);
  const newStock = qtyRound(entry.newStock ?? entry.new_stock ?? (prevStock + qty));
  const newCost = preciseCost(entry.newCost ?? entry.new_cost ?? 0);
  const method = String(entry.method || 'weighted_average');
  const fmt = (v) => `$${Number(v || 0).toFixed(2)}`;
  const fmt4 = (v) => {
    const n = Number(v || 0);
    return `$${Math.abs(n - Math.round(n * 100) / 100) > 0.00005 ? n.toFixed(4) : n.toFixed(2)}`;
  };
  if (method === 'weighted_average' && prevStock > 0 && qty > 0 && newStock > 0) {
    return `(${prevStock} × ${fmt4(prevCost)} + ${qty} × ${fmt4(inCost)}) ÷ ${newStock} = ${fmt4(newCost)}`;
  }
  if (method === 'new_lot_from_zero_stock' && qty > 0) {
    return `Stock previo en 0 · Nuevo lote: ${qty} × ${fmt4(inCost)} → ${fmt4(newCost)}`;
  }
  if (method === 'initial_valuation' && qty > 0) {
    return `Sin costo previo valuado · Adopta costo de entrada: ${fmt4(inCost)}`;
  }
  if (method === 'recipe_sum') {
    return `Suma automática de insumos/componentes de receta = ${fmt4(newCost)}`;
  }
  if (method === 'manual') {
    return `Captura manual: ${fmt(prevCost)} → ${fmt4(newCost)}`;
  }
  return `Costo vigente: ${fmt4(newCost)}`;
}

async function recordCostLedgerEntry(tx, {
  productId,
  sourceType,
  referenceId = null,
  referenceLabel = '',
  branchId = null,
  branchName = '',
  previousStock = 0,
  previousCost = 0,
  entryQuantity = 0,
  entryCost = 0,
  newStock = 0,
  newCost = 0,
  method = 'weighted_average',
  notes = '',
  actor = '',
} = {}) {
  const pid = Number(productId || 0);
  if (!pid || !tx || typeof tx.run !== 'function') return;
  await ensureCostingSchema(tx);
  await tx.run(
    `INSERT INTO {s}.product_cost_ledger
      (product_id, source_type, reference_id, reference_label, branch_id, branch_name,
       previous_stock, previous_cost, entry_quantity, entry_cost, new_stock, new_cost,
       method, notes, actor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      pid,
      String(sourceType || 'manual').slice(0, 40),
      referenceId ? Number(referenceId) : null,
      String(referenceLabel || '').slice(0, 120),
      branchId ? Number(branchId) : null,
      String(branchName || '').slice(0, 120),
      qtyRound(previousStock),
      preciseCost(previousCost),
      qtyRound(entryQuantity),
      preciseCost(entryCost),
      qtyRound(newStock),
      preciseCost(newCost),
      String(method || 'weighted_average').slice(0, 40),
      String(notes || '').slice(0, 260),
      String(actor || '').slice(0, 80),
    ]
  );
}

module.exports = {
  ensureCostingSchema,
  money,
  preciseCost,
  itemsCost,
  computeWeightedAverageCost,
  formatCostFormula,
  recordCostLedgerEntry,
};
