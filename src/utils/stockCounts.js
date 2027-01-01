// Conteo físico que hacen las cajas. Cada conteo guardado hace tres cosas:
//  1. escribe en inventory_counts, igual que el conteo del administrador;
//  2. ajusta las existencias de la sucursal con la diferencia encontrada, como movimiento
//     auditado («branch_adjustment»), igual que un ajuste en Stock por sucursal;
//  3. deja un reporte (stock_count_reports) con quién, dónde, cuándo, qué había en sistema,
//     qué se contó y la diferencia.
//
// La diferencia es contra lo que el sistema tenía CUANDO SE CONTÓ (lo manda la pantalla en
// «seen»/«seenAt»), y se suma a lo que hay al guardar: así una venta hecha entre contar y
// guardar no se pierde. Si entretanto alguien ya ajustó ese artículo, esa referencia ya no
// vale y se compara contra lo actual (no se descuenta dos veces).
const { onDataWrite } = require('../db');
const { ensureCostingSchema } = require('./costing');
const { ensureBranchStockSchema, initializeBranchStock } = require('./branchStock');
const { activeInventoryProductWhere, loadRecipeGraph, productDisplayUnit, normalizeSupplyCategory } = require('./recipes');

const MAX_QTY = 99999999; // un código de barras escaneado en la casilla pasa de esto
const MAX_ITEMS = 3000;
const NO_CATEGORY = 'Sin categoría';
const SEEN_MAX_AGE_MS = 26 * 60 * 60 * 1000;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const round = (value, digits = 4) => {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(digits)) : 0;
};
// La hora la pone la base de datos: es la misma con la que se fechan los movimientos.
const databaseNow = async (t) => Number((await t.get('SELECT (EXTRACT(EPOCH FROM now())*1000)::float AS ms'))?.ms) || Date.now();

// La tabla se crea al primer uso (fuera de createTenantSchema) para no re-migrar a todos los negocios.
const ensured = new Set();
onDataWrite?.((change) => { for (const schema of change.droppedSchemas || []) ensured.delete(schema); });

async function ensureStockCountSchema(t) {
  if (t?.schema && ensured.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.stock_count_reports (
      id SERIAL PRIMARY KEY,
      request_id TEXT UNIQUE,
      branch_id INTEGER NOT NULL,
      branch_name TEXT NOT NULL DEFAULT '',
      counted_by TEXT NOT NULL DEFAULT '',
      counted_by_name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      items_total INTEGER NOT NULL DEFAULT 0,
      items_counted INTEGER NOT NULL DEFAULT 0,
      items_missing INTEGER NOT NULL DEFAULT 0,
      items_surplus INTEGER NOT NULL DEFAULT 0,
      shortage_value NUMERIC(14,2) NOT NULL DEFAULT 0,
      surplus_value NUMERIC(14,2) NOT NULL DEFAULT 0,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ,
      reviewed_by TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_stock_count_reports_branch ON {s}.stock_count_reports(branch_id, created_at DESC);
  `);
  // Dentro de una transacción todavía puede deshacerse: no se recuerda.
  if (t?.schema && !t.inTransaction) ensured.add(t.schema);
}

async function prepareStockCounts(t, actor = 'system') {
  await ensureCostingSchema(t);
  await ensureBranchStockSchema(t);
  await initializeBranchStock(t, actor);
  await ensureStockCountSchema(t);
}

// Lo que tiene receta se descuenta de sus componentes al venderse: no guarda existencia propia y
// contarlo no tiene sentido. La reventa con receta (arista «self») sí se descuenta a sí misma.
function holdsOwnStock(recipeGraph, productId) {
  const edges = recipeGraph.get(Number(productId));
  return !edges?.length || edges.some((edge) => edge.self);
}

function itemName(row) {
  const name = String(row.name || '');
  const presentation = String(row.grocery_presentation || '');
  return presentation && !name.toLocaleLowerCase('es').includes(presentation.toLocaleLowerCase('es'))
    ? `${name} · ${presentation}` : name;
}

/** La hoja de conteo de una sucursal: lo que se puede contar y lo que el sistema cree que hay. */
async function loadSheet(t, branchId) {
  const id = Number(branchId);
  const branch = id > 0 ? await t.get('SELECT id, name FROM {s}.branches WHERE id=$1 AND active=1', [id]) : null;
  if (!branch) throw fail('Tu caja no tiene una sucursal activa. Avisa al administrador.', 409);
  const readAt = await databaseNow(t);
  const [products, units, stocks, recipeGraph] = await Promise.all([
    t.all(
      `SELECT p.id, p.name, COALESCE(p.item_type,'product') AS item_type, COALESCE(p.supply_category,'') AS supply_category,
              COALESCE(p.stock_unit,'pcs') AS stock_unit, p.grocery_presentation, p.grocery_unit,
              COALESCE(p.unit_cost,0)::float AS unit_cost, c.name AS category_name, COALESCE(c.sort,0) AS category_sort
       FROM {s}.products p LEFT JOIN {s}.categories c ON c.id = p.category_id
       WHERE ${activeInventoryProductWhere('p')}
       ORDER BY p.name`
    ),
    t.all('SELECT product_id, unit FROM {s}.inventory_items'),
    t.all('SELECT product_id, quantity::float AS quantity FROM {s}.branch_inventory WHERE branch_id=$1', [id]),
    loadRecipeGraph(t),
  ]);
  const unitMap = new Map(units.map((row) => [Number(row.product_id), row.unit]));
  const stockMap = new Map(stocks.map((row) => [Number(row.product_id), round(row.quantity)]));
  const items = products.filter((row) => holdsOwnStock(recipeGraph, row.id)).map((row) => {
    const supply = row.item_type === 'supply';
    return {
      productId: Number(row.id),
      name: itemName(row),
      type: supply ? 'supply' : 'product',
      category: supply ? normalizeSupplyCategory(row.supply_category) : (row.category_name || NO_CATEGORY),
      categorySort: supply ? 0 : Number(row.category_sort) || 0,
      unit: supply ? productDisplayUnit(row) : (unitMap.get(Number(row.id)) || productDisplayUnit(row)),
      system: stockMap.get(Number(row.id)) || 0,
      unitCost: Number(row.unit_cost) || 0,
    };
  });
  items.sort((a, b) => a.categorySort - b.categorySort
    || a.category.localeCompare(b.category, 'es') || a.name.localeCompare(b.name, 'es'));
  return { branch: { id, name: branch.name }, items, readAt };
}

function parseCounted(raw) {
  if (!Array.isArray(raw) || !raw.length) throw fail('Escribe al menos una cantidad contada');
  if (raw.length > MAX_ITEMS) throw fail('Son demasiados artículos en un solo conteo');
  const counted = new Map();
  for (const entry of raw) {
    const productId = Number(entry?.productId);
    const value = entry?.qty;
    const qty = value === '' || value === null || value === undefined ? NaN : Number(value);
    if (!Number.isInteger(productId) || productId <= 0) throw fail('Un artículo del conteo no es válido');
    if (!Number.isFinite(qty) || qty < 0 || qty > MAX_QTY) throw fail('Revisa las cantidades: hay una que no es válida');
    counted.set(productId, round(qty, 2));
  }
  return counted;
}

/** Lo que la pantalla mostraba al capturar cada cantidad: { productId -> { seen, at } }. */
function parseSeen(raw, now = Date.now()) {
  const map = new Map();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const seen = entry?.seen === null || entry?.seen === '' ? NaN : Number(entry?.seen);
    const at = Number(entry?.seenAt);
    if (!Number.isFinite(seen) || Math.abs(seen) > MAX_QTY * 10) continue;
    if (!Number.isFinite(at) || at > now + 60000 || now - at > SEEN_MAX_AGE_MS) continue;
    map.set(Number(entry.productId), { seen: round(seen), at });
  }
  return map;
}

/**
 * Puro: compara lo contado y arma renglones y totales. `seen` trae lo que había en sistema al
 * contar; sin él se compara contra lo actual.
 */
function buildReportLines(sheetItems, counted, systemNow = null, seen = null) {
  const lines = [];
  const totals = { missing: 0, surplus: 0, shortageValue: 0, surplusValue: 0 };
  for (const item of sheetItems) {
    if (!counted.has(item.productId)) continue;
    const current = systemNow ? round(systemNow.get(item.productId) || 0) : item.system;
    const system = seen?.has(item.productId) ? seen.get(item.productId).seen : current;
    const physical = counted.get(item.productId);
    const raw = round(physical - system);
    const diff = Math.abs(raw) < 0.005 ? 0 : raw;
    if (diff < 0) { totals.missing += 1; totals.shortageValue += -diff * item.unitCost; }
    if (diff > 0) { totals.surplus += 1; totals.surplusValue += diff * item.unitCost; }
    lines.push({
      productId: item.productId, name: item.name, type: item.type, category: item.category, unit: item.unit,
      system, physical, diff, unitCost: item.unitCost,
      // Con cuánto se quedó el sistema: lo actual más lo que faltó o sobró al contar.
      current, after: round(current + (diff ? raw : 0)),
    });
  }
  totals.shortageValue = round(totals.shortageValue, 2);
  totals.surplusValue = round(totals.surplusValue, 2);
  return { lines, totals };
}

const SUMMARY_COLUMNS = `id, branch_id, branch_name, counted_by, counted_by_name, note, items_total, items_counted,
  items_missing, items_surplus, shortage_value::float AS shortage_value, surplus_value::float AS surplus_value,
  created_at, reviewed_at, reviewed_by`;

// La caja ve cantidades y diferencias, nunca costos ni dinero.
function presentReport(row, { withMoney = false } = {}) {
  if (!row) return null;
  const report = {
    id: Number(row.id),
    branchId: Number(row.branch_id),
    branchName: row.branch_name,
    countedBy: row.counted_by,
    countedByName: row.counted_by_name || row.counted_by,
    note: row.note,
    itemsTotal: Number(row.items_total),
    itemsCounted: Number(row.items_counted),
    itemsMissing: Number(row.items_missing),
    itemsSurplus: Number(row.items_surplus),
    createdAt: new Date(row.created_at).toISOString(),
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    reviewedBy: row.reviewed_by || '',
  };
  if (withMoney) Object.assign(report, { shortageValue: Number(row.shortage_value), surplusValue: Number(row.surplus_value) });
  if (row.items !== undefined) {
    const items = Array.isArray(row.items) ? row.items : JSON.parse(row.items || '[]');
    report.items = withMoney ? items : items.map(({ unitCost, ...item }) => item);
  }
  return report;
}

async function getReport(t, id, { branchId = 0, withMoney = false } = {}) {
  const params = [Number(id) || 0];
  let branchClause = '';
  if (branchId) { params.push(Number(branchId)); branchClause = ' AND branch_id=$2'; }
  const row = await t.get(`SELECT ${SUMMARY_COLUMNS}, items FROM {s}.stock_count_reports WHERE id=$1${branchClause}`, params);
  if (!row) throw fail('Conteo no encontrado', 404);
  return presentReport(row, { withMoney });
}

async function listReports(t, { branchId = 0, limit = 50, withMoney = false } = {}) {
  const params = [Math.min(Math.max(Number(limit) || 50, 1), 200)];
  let where = '';
  if (branchId) { params.push(Number(branchId)); where = 'WHERE branch_id=$2'; }
  const rows = await t.all(
    `SELECT ${SUMMARY_COLUMNS} FROM {s}.stock_count_reports ${where} ORDER BY created_at DESC, id DESC LIMIT $1`,
    params
  );
  return rows.map((row) => presentReport(row, { withMoney }));
}

// Artículos que alguien ajustó después de que la pantalla los leyó: su referencia ya no vale.
async function adjustedSince(tx, branchId, seen) {
  if (!seen.size) return [];
  const ids = [...seen.keys()];
  const rows = await tx.all(
    `SELECT x.product_id
     FROM unnest($2::int[], $3::float8[]) AS x(product_id, at_ms)
     WHERE EXISTS (SELECT 1 FROM {s}.inventory_movements m
                   WHERE m.branch_id=$1 AND m.product_id=x.product_id AND m.source_type='branch_adjustment'
                     AND m.created_at > to_timestamp(x.at_ms / 1000.0))
        OR EXISTS (SELECT 1 FROM {s}.branch_inventory b
                   WHERE b.branch_id=$1 AND b.product_id=x.product_id
                     AND b.baseline_started_at > to_timestamp(x.at_ms / 1000.0))`,
    [branchId, ids, ids.map((id) => seen.get(id).at)]
  );
  return rows.map((row) => Number(row.product_id));
}

// Deja las existencias como salieron del conteo, con rastro en Movimientos y en la auditoría.
async function applyAdjustments(tx, { branch, lines, username, reason }) {
  const changed = lines.filter((line) => line.diff !== 0);
  if (!changed.length) return;
  const ids = changed.map((line) => line.productId);
  const deltas = changed.map((line) => round(line.after - line.current));
  await tx.run(
    `INSERT INTO {s}.branch_inventory(branch_id,product_id,quantity,initial_quantity,baseline_started_at,updated_at)
     SELECT $1, x.product_id, x.delta, 0, now(), now() FROM unnest($2::int[], $3::numeric[]) AS x(product_id, delta)
     ON CONFLICT(branch_id,product_id) DO UPDATE
     SET quantity={s}.branch_inventory.quantity+EXCLUDED.quantity, updated_at=now()`,
    [branch.id, ids, deltas]
  );
  // Sin costo: un sobrante no es una compra y no debe entrar al historial de costos.
  await tx.run(
    `INSERT INTO {s}.inventory_movements(product_id,type,quantity,notes,created_by,branch_id,source_type)
     SELECT x.product_id, CASE WHEN x.delta > 0 THEN 'entrada' ELSE 'merma' END, abs(x.delta), $3, $4, $5, 'branch_adjustment'
     FROM unnest($1::int[], $2::numeric[]) AS x(product_id, delta)`,
    [ids, deltas, reason, username, branch.id]
  );
  await tx.run(
    `INSERT INTO {s}.purchase_audit_log(entity_type,entity_id,action,payload,actor)
     SELECT 'branch_stock', $1, 'stock_adjusted', x.payload, $3 FROM unnest($2::text[]) AS x(payload)`,
    [branch.id, changed.map((line) => JSON.stringify({
      branch: branch.name, productId: line.productId, product: line.name,
      previous: line.current, physicalQuantity: line.after, delta: round(line.after - line.current), reason,
    })), username]
  );
}

/** Guarda un conteo de caja. La sucursal y quién cuenta salen de la sesión, no de la pantalla. */
async function saveCount(t, { branchId, username, displayName, items, note, requestId }) {
  const counted = parseCounted(items);
  const seen = parseSeen(items, await databaseNow(t));
  const key = String(requestId || '').trim().slice(0, 80) || null;
  const sheet = await loadSheet(t, branchId);
  const known = new Set(sheet.items.map((item) => item.productId));
  if ([...counted.keys()].some((id) => !known.has(id))) {
    throw fail('La lista de inventario cambió. Actualiza la pantalla y vuelve a guardar; tus cantidades se conservan.', 409);
  }
  const cleanNote = String(note || '').trim().slice(0, 200);
  const ids = [...counted.keys()];

  return t.tx(async (tx) => {
    const stocks = await tx.all(
      `SELECT product_id, quantity::float AS quantity FROM {s}.branch_inventory
       WHERE branch_id=$1 AND product_id = ANY($2::int[]) ORDER BY product_id FOR UPDATE`,
      [sheet.branch.id, ids]
    );
    for (const productId of await adjustedSince(tx, sheet.branch.id, seen)) seen.delete(productId);
    const { lines, totals } = buildReportLines(sheet.items, counted, new Map(stocks.map((row) => [Number(row.product_id), row.quantity])), seen);
    // El mismo envío repetido (doble toque, red lenta) no se registra dos veces.
    const inserted = await tx.get(
      `INSERT INTO {s}.stock_count_reports
         (request_id, branch_id, branch_name, counted_by, counted_by_name, note, items_total, items_counted,
          items_missing, items_surplus, shortage_value, surplus_value, items)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
       ON CONFLICT (request_id) DO NOTHING
       RETURNING id`,
      [key, sheet.branch.id, sheet.branch.name, username || '', displayName || username || '', cleanNote,
        sheet.items.length, lines.length, totals.missing, totals.surplus, totals.shortageValue, totals.surplusValue,
        JSON.stringify(lines)]
    );
    if (!inserted) {
      const previous = await tx.get('SELECT id FROM {s}.stock_count_reports WHERE request_id=$1 AND branch_id=$2', [key, sheet.branch.id]);
      if (!previous) throw fail('No se pudo guardar el conteo. Inténtalo de nuevo.', 409);
      return { id: Number(previous.id), duplicate: true };
    }
    await tx.run(
      `INSERT INTO {s}.inventory_counts (product_id, physical_qty, notes, counted_by, branch_id)
       SELECT x.product_id, x.qty, $3, $4, $5 FROM unnest($1::int[], $2::numeric[]) AS x(product_id, qty)`,
      [lines.map((line) => line.productId), lines.map((line) => line.physical), cleanNote, username || '', sheet.branch.id]
    );
    await applyAdjustments(tx, {
      branch: sheet.branch, lines, username: username || '',
      reason: `Conteo físico de caja #${inserted.id} · ${displayName || username || ''}`.slice(0, 240),
    });
    return { id: Number(inserted.id), duplicate: false };
  });
}

/** El aviso al dueño (panel abierto y Pedidos en vivo). */
function countActivity(report) {
  const parts = [`${report.countedByName} contó ${report.itemsCounted} de ${report.itemsTotal} artículos`];
  if (report.itemsMissing) parts.push(`${report.itemsMissing} con faltante`);
  if (report.itemsSurplus) parts.push(`${report.itemsSurplus} con sobrante`);
  if (!report.itemsMissing && !report.itemsSurplus) parts.push('todo cuadra');
  return {
    kind: 'stock_count',
    key: `count:${report.id}`,
    reportId: report.id,
    branchId: report.branchId,
    branchName: report.branchName,
    user: report.countedByName,
    itemsCounted: report.itemsCounted,
    itemsTotal: report.itemsTotal,
    itemsMissing: report.itemsMissing,
    itemsSurplus: report.itemsSurplus,
    ts: report.createdAt,
    title: `📋 Conteo de inventario · ${report.branchName}`,
    body: parts.join(' · '),
  };
}

module.exports = {
  MAX_QTY,
  ensureStockCountSchema,
  prepareStockCounts,
  holdsOwnStock,
  loadSheet,
  parseCounted,
  parseSeen,
  buildReportLines,
  presentReport,
  getReport,
  listReports,
  saveCount,
  countActivity,
};
