const { onDataWrite } = require('../db');
const { money, preciseCost, recordCostLedgerEntry } = require('./costing');
const { loadResaleRecipeInfo, dropResaleExtras } = require('./recipeResale');

const ensuredSchemas = new Set();
onDataWrite((change) => {
  for (const schema of change.droppedSchemas || []) ensuredSchemas.delete(schema);
});

const STOCK_UNITS = Object.freeze([
  { value: 'pcs', label: 'Pieza (pcs)' },
  { value: 'kg', label: 'Kilogramo (kg)' },
  { value: 'g', label: 'Gramo (g)' },
  { value: 'L', label: 'Litro (L)' },
  { value: 'ml', label: 'Mililitro (ml)' },
  { value: 'porcion', label: 'Porción' },
  { value: 'caja', label: 'Caja' },
  { value: 'paquete', label: 'Paquete' },
  { value: 'bolsa', label: 'Bolsa' },
  { value: 'bulto', label: 'Bulto' },
]);

const STOCK_UNIT_SET = new Set(STOCK_UNITS.map((row) => row.value));

const SUPPLY_CATEGORIES = Object.freeze([
  'Congelados',
  'Abarrotes',
  'Carnes y Pollo',
  'Desechables y Empaques',
  'Verduras y Frutas',
  'Lácteos y Huevos',
  'Salsas y Condimentos',
  'Panadería y Tortillas',
  'Bebidas Base',
  'No terminados',
  'Limpieza y Operación',
  'Otros insumos',
]);

function n(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(4)) : 0;
}

// Un componente con "descontar completa" costea con su cantidad (puede ser 0.4) pero el
// inventario descuenta piezas enteras: 0.4 -> 1, 2 -> 2, 2.5 -> 3.
function deductQuantity(quantity, full) {
  const qty = n(quantity);
  if (!full || qty <= 0) return qty;
  return Math.max(1, Math.ceil(qty - 1e-9));
}

function normalizeStockUnit(raw, fallback = 'pcs') {
  const value = String(raw || '').trim();
  if (STOCK_UNIT_SET.has(value)) return value;
  const lower = value.toLowerCase();
  if (lower === 'l' || lower === 'liter' || lower === 'litro') return 'L';
  if (lower === 'piece' || lower === 'pieza' || lower === 'pza') return 'pcs';
  if (lower === 'gr' || lower === 'gramo') return 'g';
  if (lower === 'kilo' || lower === 'kilogramo') return 'kg';
  return fallback;
}

function normalizeSupplyCategory(raw) {
  const value = String(raw || '').trim().slice(0, 80);
  return value || 'Otros insumos';
}

function productDisplayUnit(product) {
  if (!product) return 'pcs';
  if (String(product.item_type || 'product') === 'supply') {
    return normalizeStockUnit(product.stock_unit, 'pcs');
  }
  if (product.stock_unit && product.stock_unit !== 'pcs') {
    return normalizeStockUnit(product.stock_unit, 'pcs');
  }
  if (product.grocery_unit === 'kg') return 'kg';
  if (product.grocery_unit === 'liter') return 'L';
  return 'pcs';
}

function parseItems(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function ensureSupplyRecipeSchema(t) {
  if (!t?.schema || ensuredSchemas.has(t.schema)) return;
  await t.run(`
    ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS item_type TEXT NOT NULL DEFAULT 'product';
    ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS supply_category TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS stock_unit TEXT NOT NULL DEFAULT 'pcs';
    ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS min_stock NUMERIC(14,4) NOT NULL DEFAULT 0;
    ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS supply_active INTEGER NOT NULL DEFAULT 1;
    CREATE INDEX IF NOT EXISTS idx_products_item_type ON {s}.products(item_type, supply_active);
    CREATE TABLE IF NOT EXISTS {s}.product_recipe_items (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      component_id INTEGER NOT NULL,
      quantity NUMERIC(14,4) NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (product_id, component_id)
    );
    CREATE INDEX IF NOT EXISTS idx_product_recipe_product ON {s}.product_recipe_items(product_id);
    CREATE INDEX IF NOT EXISTS idx_product_recipe_component ON {s}.product_recipe_items(component_id);
  `);
  // "Descontar completa": el decimal sólo costea y el inventario baja la receta entera.
  const hasDeductFull = await t.get(
    `SELECT 1 AS ok FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'product_recipe_items' AND column_name = 'deduct_full'`,
    [t.schema]
  );
  if (!hasDeductFull) {
    await t.run('ALTER TABLE {s}.product_recipe_items ADD COLUMN IF NOT EXISTS deduct_full SMALLINT NOT NULL DEFAULT 0');
  }
  // "No descontar al comer aquí": vajilla (platos, vasos) que se presta en el local y no se entrega
  // como insumo. Se agrega sola por negocio, sin migración previa.
  const hasDineInSkip = await t.get(
    `SELECT 1 AS ok FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'products' AND column_name = 'skip_stock_dine_in'`,
    [t.schema]
  );
  if (!hasDineInSkip) {
    await t.run('ALTER TABLE {s}.products ADD COLUMN IF NOT EXISTS skip_stock_dine_in SMALLINT NOT NULL DEFAULT 0');
  }
  ensuredSchemas.add(t.schema);
}

/** Ids de los insumos marcados "no descontar al comer aquí" (Set vacío si no hay ninguno). */
async function loadDineInSkipIds(t) {
  await ensureSupplyRecipeSchema(t);
  const rows = await t.all(
    `SELECT id FROM {s}.products
     WHERE COALESCE(item_type,'product') = 'supply' AND COALESCE(skip_stock_dine_in, 0) = 1`
  );
  return new Set(rows.map((row) => Number(row.id)));
}

/**
 * SQL condition for any inventory-tracked item:
 * active finished products (chatbot or POS) OR active supplies.
 */
function activeInventoryProductWhere(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return `((COALESCE(${prefix}item_type,'product')='product' AND (${prefix}active=1 OR ${prefix}pos_active=1)) OR (COALESCE(${prefix}item_type,'product')='supply' AND COALESCE(${prefix}supply_active,1)=1))`;
}

async function loadRecipeGraph(t) {
  await ensureSupplyRecipeSchema(t);
  const rows = await t.all(
    `SELECT product_id, component_id, quantity::float AS quantity, notes, deduct_full
     FROM {s}.product_recipe_items
     ORDER BY product_id, id`
  );
  const graph = new Map();
  for (const row of rows) {
    const productId = Number(row.product_id);
    const componentId = Number(row.component_id);
    const quantity = n(row.quantity);
    if (!productId || !componentId || quantity <= 0) continue;
    if (!graph.has(productId)) graph.set(productId, []);
    // La arista lleva lo que se DESCUENTA; el costo se calcula aparte con la cantidad real.
    graph.get(productId).push({
      componentId,
      quantity: deductQuantity(quantity, Number(row.deduct_full) === 1),
      notes: row.notes || '',
    });
  }
  // Reventa con receta: además de los extras, descuenta el propio artículo (1 por venta).
  // expandProductRecipe ya trata una referencia a sí mismo como descuento directo.
  if (graph.size) {
    const resale = await loadResaleRecipeInfo(t);
    for (const productId of resale.keys()) {
      const edges = graph.get(productId);
      if (edges?.length) edges.unshift({ componentId: productId, quantity: 1, notes: '', self: true });
    }
  }
  return graph;
}

function detectRecipeCycle(graph, productId, nextComponents) {
  const targetId = Number(productId);
  const nextList = Array.isArray(nextComponents) ? nextComponents : [];
  for (const item of nextList) {
    if (Number(item.componentId) === targetId) return true;
  }
  const visited = new Set();
  const stack = nextList.map((item) => Number(item.componentId)).filter(Boolean);
  while (stack.length) {
    const current = stack.pop();
    if (current === targetId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const children = graph.get(current) || [];
    for (const child of children) {
      if (Number(child.componentId) === targetId) return true;
      if (!visited.has(Number(child.componentId))) stack.push(Number(child.componentId));
    }
  }
  return false;
}

/**
 * Recursively expands a product's recipe into leaf stock deductions.
 * Returns null if the product has no recipe (meaning deduct the product itself).
 * `skipIds` (optional Set): componentes que NO se descuentan (ni su sub-receta), p. ej. la vajilla
 * al comer en el local. Con receta pero todo omitido devuelve [] (no null): no se descuenta nada.
 */
function expandProductRecipe(productId, graph, maxDepth = 8, skipIds = null) {
  const rootId = Number(productId);
  const rootEdges = graph?.get(rootId);
  if (!rootEdges || !rootEdges.length) return null;
  const skip = skipIds && skipIds.size ? skipIds : null;

  const totals = new Map();
  function walk(currentId, multiplier, depth, ancestors) {
    const edges = graph.get(currentId);
    if (!edges || !edges.length || depth >= maxDepth) {
      totals.set(currentId, n((totals.get(currentId) || 0) + multiplier));
      return;
    }
    for (const edge of edges) {
      const compId = Number(edge.componentId);
      const qty = n(edge.quantity);
      if (!compId || qty <= 0) continue;
      if (skip && skip.has(compId)) continue;
      const nextMultiplier = n(multiplier * qty);
      if (nextMultiplier <= 0) continue;
      if (ancestors.has(compId)) {
        // Safety net against any corrupted cycle: deduct directly instead of looping.
        totals.set(compId, n((totals.get(compId) || 0) + nextMultiplier));
        continue;
      }
      const childEdges = graph.get(compId);
      if (childEdges && childEdges.length && depth + 1 < maxDepth) {
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(compId);
        walk(compId, nextMultiplier, depth + 1, nextAncestors);
      } else {
        totals.set(compId, n((totals.get(compId) || 0) + nextMultiplier));
      }
    }
  }

  walk(rootId, 1, 0, new Set([rootId]));
  return [...totals.entries()]
    .filter(([, quantity]) => quantity > 0)
    .map(([id, quantity]) => ({ productId: id, quantity }));
}

/**
 * Expands a list of sold items into a Map<componentProductId, totalQuantityToDeduct>.
 * Respects immutable per-item `stockDeductions` snapshots when present; otherwise expands
 * using the live recipe graph (or falls back to the sold product itself if it has no recipe).
 */
function expandSaleItemsWithGraph(graph, items) {
  const totals = new Map();
  for (const item of parseItems(items)) {
    const soldQty = Math.max(0, n(item?.qty ?? item?.quantity ?? 0));
    if (soldQty <= 0) continue;

    // Una venta "comer aquí" cuyo renglón perdió todos sus componentes conserva su foto vacía:
    // sin esta excepción se re-expandiría la receta viva y se descontaría la vajilla al vender/cancelar.
    if (Array.isArray(item?.stockDeductions) && (item.stockDeductions.length || item.dineIn === true)) {
      for (const entry of item.stockDeductions) {
        const compId = Number(entry?.id ?? entry?.productId ?? entry?.componentId ?? 0);
        const perUnitQty = Math.max(0, n(entry?.qty ?? entry?.quantity ?? 0));
        if (!compId || perUnitQty <= 0) continue;
        totals.set(compId, n((totals.get(compId) || 0) + n(perUnitQty * soldQty)));
      }
      continue;
    }

    const productId = Number(item?.id ?? item?.product_id ?? 0);
    if (!productId) continue;
    const expanded = expandProductRecipe(productId, graph);
    if (expanded && expanded.length) {
      for (const entry of expanded) {
        totals.set(entry.productId, n((totals.get(entry.productId) || 0) + n(entry.quantity * soldQty)));
      }
    } else {
      totals.set(productId, n((totals.get(productId) || 0) + soldQty));
    }
  }
  return totals;
}

async function expandSaleItemsToStockDeltas(tOrGraph, items) {
  const graph = tOrGraph instanceof Map ? tOrGraph : await loadRecipeGraph(tOrGraph);
  return expandSaleItemsWithGraph(graph, items);
}

/**
 * Attaches immutable `stockDeductions` snapshots (per 1 sold unit) to order items
 * that have recipes, so future recipe edits do not corrupt cancellations or historical audits.
 * Con `dineIn` (venta para comer en el local) los insumos marcados "no descontar al comer aquí"
 * quedan fuera de la foto y cada renglón lleva `dineIn: true` (lo usan reportes y cancelaciones).
 */
async function attachStockDeductionsToItems(t, items, { dineIn = false } = {}) {
  const list = parseItems(items);
  if (!list.length) return list;
  const skipIds = dineIn ? await loadDineInSkipIds(t) : null;
  const flag = (item) => (dineIn ? { ...item, dineIn: true } : item);
  const graph = await loadRecipeGraph(t);
  if (!graph.size) return list.map(flag);
  return list.map((item) => {
    if (Array.isArray(item?.stockDeductions) && item.stockDeductions.length) return item;
    const productId = Number(item?.id ?? item?.product_id ?? 0);
    if (!productId) return flag(item);
    const expanded = expandProductRecipe(productId, graph, 8, skipIds);
    if (!expanded) return flag(item);
    if (!expanded.length && !(skipIds && skipIds.size)) return flag(item);
    return {
      ...flag(item),
      stockDeductions: expanded.map((entry) => ({ id: entry.productId, qty: entry.quantity })),
    };
  });
}

/**
 * Recalculates unit_cost for all products whose recipe depends (directly or transitively)
 * on any ID in `changedIds` (or for `explicitParentIds` directly).
 */
async function recalculateAffectedRecipeCosts(tx, changedIds = [], explicitParentIds = [], meta = {}) {
  await ensureSupplyRecipeSchema(tx);
  const seedChanged = new Set(changedIds.map(Number).filter((id) => id > 0));
  const explicitParents = new Set(explicitParentIds.map(Number).filter((id) => id > 0));
  if (!seedChanged.size && !explicitParents.size) return [];

  const [edges, products] = await Promise.all([
    tx.all('SELECT product_id, component_id, quantity::float AS quantity FROM {s}.product_recipe_items ORDER BY product_id, id'),
    tx.all('SELECT id, name, COALESCE(unit_cost, 0)::float AS unit_cost FROM {s}.products'),
  ]);

  const byParent = new Map();
  const parentsOfComponent = new Map();
  for (const edge of edges) {
    const parentId = Number(edge.product_id);
    const componentId = Number(edge.component_id);
    const quantity = n(edge.quantity);
    if (!parentId || !componentId || quantity <= 0) continue;
    if (!byParent.has(parentId)) byParent.set(parentId, []);
    byParent.get(parentId).push({ componentId, quantity });
    if (!parentsOfComponent.has(componentId)) parentsOfComponent.set(componentId, new Set());
    parentsOfComponent.get(componentId).add(parentId);
  }

  // BFS upward to find every parent product affected by changed components.
  const affected = new Set();
  const queue = [];
  for (const pid of explicitParents) {
    if (byParent.has(pid) && !affected.has(pid)) {
      affected.add(pid);
      queue.push(pid);
    }
  }
  for (const cid of seedChanged) {
    for (const parentId of parentsOfComponent.get(cid) || []) {
      if (!affected.has(parentId)) {
        affected.add(parentId);
        queue.push(parentId);
      }
    }
  }
  while (queue.length) {
    const current = queue.shift();
    for (const parentId of parentsOfComponent.get(current) || []) {
      if (!affected.has(parentId)) {
        affected.add(parentId);
        queue.push(parentId);
      }
    }
  }

  if (!affected.size) return [];

  // Topological order among affected parents (dependencies before dependents).
  const ordered = [];
  const state = new Map(); // 1 = visiting, 2 = visited
  function visit(nodeId) {
    const st = state.get(nodeId);
    if (st === 2 || st === 1) return;
    state.set(nodeId, 1);
    for (const edge of byParent.get(nodeId) || []) {
      if (affected.has(edge.componentId)) visit(edge.componentId);
    }
    state.set(nodeId, 2);
    ordered.push(nodeId);
  }
  for (const nodeId of affected) visit(nodeId);

  const productMap = new Map(products.map((row) => [Number(row.id), { name: row.name, unitCost: preciseCost(row.unit_cost) }]));
  // Reventa con receta: el costo es el de compra del artículo + sus extras.
  const resaleBase = await loadResaleRecipeInfo(tx);
  const updates = [];
  for (const parentId of ordered) {
    const recipe = byParent.get(parentId) || [];
    if (!recipe.length) continue;
    const rawCost = recipe.reduce((sum, edge) => {
      const compCost = productMap.get(edge.componentId)?.unitCost || 0;
      return sum + (edge.quantity * compCost);
    }, 0);
    const purchaseCost = resaleBase.has(parentId) ? resaleBase.get(parentId).baseCost : 0;
    const nextCost = preciseCost(rawCost + purchaseCost);
    const current = productMap.get(parentId);
    const previousCost = current ? current.unitCost : 0;
    if (current) current.unitCost = nextCost;
    await tx.run('UPDATE {s}.products SET unit_cost = $1 WHERE id = $2', [nextCost, parentId]);
    if (tx?.schema && Math.abs(nextCost - previousCost) > 0.00001) {
      await recordCostLedgerEntry(tx, {
        productId: parentId,
        sourceType: 'recipe_recalc',
        referenceId: meta.referenceId || null,
        referenceLabel: meta.referenceLabel || 'Recálculo automático de receta',
        branchId: meta.branchId || null,
        branchName: meta.branchName || '',
        previousStock: 0,
        previousCost,
        entryQuantity: 0,
        entryCost: nextCost,
        newStock: 0,
        newCost: nextCost,
        method: 'recipe_sum',
        notes: meta.notes || (resaleBase.has(parentId)
          ? `Costo de compra del artículo + ${recipe.length} insumo${recipe.length === 1 ? '' : 's'} extra`
          : `Costo recalculado por suma de ${recipe.length} componente${recipe.length === 1 ? '' : 's'} de receta`),
        actor: meta.actor || 'sistema',
      });
    }
    updates.push({
      productId: parentId,
      productName: current?.name || `Producto #${parentId}`,
      previousCost,
      unitCost: nextCost,
    });
  }
  return updates;
}

async function getProductRecipeDetails(t, productId) {
  await ensureSupplyRecipeSchema(t);
  const pid = Number(productId);
  const product = await t.get(
    `SELECT id, name, price::float AS price, COALESCE(unit_cost, 0)::float AS unit_cost, COALESCE(item_type,'product') AS item_type
     FROM {s}.products WHERE id = $1`,
    [pid]
  );
  if (!product) return null;

  const rows = await t.all(
    `SELECT r.id, r.component_id, r.quantity::float AS quantity, r.notes, r.deduct_full,
            p.name AS component_name, COALESCE(p.item_type,'product') AS item_type,
            p.supply_category, p.stock_unit, p.grocery_unit,
            COALESCE(p.unit_cost, 0)::float AS unit_cost,
            COALESCE(p.price, 0)::float AS component_price,
            COALESCE(c.name, 'Sin categoría') AS category_name,
            (SELECT COALESCE(SUM(bi.quantity), 0)::float FROM {s}.branch_inventory bi WHERE bi.product_id = p.id) AS global_stock
     FROM {s}.product_recipe_items r
     JOIN {s}.products p ON p.id = r.component_id
     LEFT JOIN {s}.categories c ON c.id = p.category_id
     WHERE r.product_id = $1
     ORDER BY r.id`,
    [pid]
  );

  const items = rows.map((row) => {
    const quantity = n(row.quantity);
    const unitCost = preciseCost(row.unit_cost);
    const lineCost = preciseCost(quantity * unitCost);
    return {
      id: Number(row.id),
      componentId: Number(row.component_id),
      componentName: row.component_name,
      itemType: row.item_type || 'product',
      categoryName: row.item_type === 'supply' ? (row.supply_category || 'Otros insumos') : row.category_name,
      unit: productDisplayUnit(row),
      quantity,
      deductFull: Number(row.deduct_full) === 1,
      unitCost,
      lineCost,
      globalStock: n(row.global_stock),
      notes: row.notes || '',
    };
  });

  const extrasCost = preciseCost(items.reduce((sum, item) => sum + item.lineCost, 0));
  const resaleInfo = items.length ? (await loadResaleRecipeInfo(t)).get(pid) : null;
  const purchaseCost = resaleInfo ? resaleInfo.baseCost : 0;
  const recipeCost = preciseCost(extrasCost + purchaseCost);
  const salePrice = money(product.price);
  const effectiveCost = items.length ? recipeCost : preciseCost(product.unit_cost);
  const margin = money(salePrice - effectiveCost);
  const marginPercent = salePrice > 0 ? Number(((margin / salePrice) * 100).toFixed(2)) : 0;

  return {
    productId: Number(product.id),
    productName: product.name,
    salePrice,
    unitCost: effectiveCost,
    recipeCost,
    hasRecipe: items.length > 0,
    // Reventa con receta: recipeCost ya incluye el costo de compra del artículo.
    resale: resaleInfo ? { baseCost: purchaseCost, extrasCost } : null,
    margin,
    marginPercent,
    items,
  };
}

async function listRecipeSummaries(t, productIds = null) {
  await ensureSupplyRecipeSchema(t);
  const filterByIds = Array.isArray(productIds) && productIds.length > 0;
  const rows = await t.all(
    `SELECT r.product_id, r.component_id, r.quantity::float AS quantity, r.notes, r.deduct_full,
            p.name AS component_name, COALESCE(p.item_type,'product') AS item_type,
            p.stock_unit, p.grocery_unit, COALESCE(p.unit_cost, 0)::float AS unit_cost
     FROM {s}.product_recipe_items r
     JOIN {s}.products p ON p.id = r.component_id
     ${filterByIds ? 'WHERE r.product_id = ANY($1::int[])' : ''}
     ORDER BY r.product_id, r.id`,
    filterByIds ? [productIds.map(Number)] : []
  );
  const map = new Map();
  for (const row of rows) {
    const pid = Number(row.product_id);
    if (!map.has(pid)) map.set(pid, { count: 0, recipeCost: 0, items: [], resale: null });
    const entry = map.get(pid);
    const quantity = n(row.quantity);
    const unitCost = preciseCost(row.unit_cost);
    const lineCost = preciseCost(quantity * unitCost);
    entry.count += 1;
    entry.recipeCost = preciseCost(entry.recipeCost + lineCost);
    entry.items.push({
      componentId: Number(row.component_id),
      componentName: row.component_name,
      itemType: row.item_type || 'product',
      unit: productDisplayUnit(row),
      quantity,
      deductFull: Number(row.deduct_full) === 1,
      unitCost,
      lineCost,
      notes: row.notes || '',
    });
  }
  // Reventa con receta: el costo de la receta incluye el costo de compra del artículo.
  if (map.size) {
    const resale = await loadResaleRecipeInfo(t);
    for (const [pid, entry] of map) {
      const info = resale.get(pid);
      if (!info) continue;
      entry.resale = { baseCost: info.baseCost, extrasCost: entry.recipeCost };
      entry.recipeCost = preciseCost(entry.recipeCost + info.baseCost);
    }
  }
  return map;
}

async function saveProductRecipe(tx, productId, inputItems = [], actor = '') {
  await ensureSupplyRecipeSchema(tx);
  const pid = Number(productId);
  const product = await tx.get(
    `SELECT id, name, COALESCE(item_type,'product') AS item_type FROM {s}.products WHERE id = $1 FOR UPDATE`,
    [pid]
  );
  if (!product) throw Object.assign(new Error('Producto no encontrado'), { statusCode: 404 });
  if (product.item_type === 'supply') {
    throw Object.assign(new Error('Las recetas se configuran en productos terminados, no en insumos'), { statusCode: 400 });
  }

  const rawList = Array.isArray(inputItems) ? inputItems : [];
  const grouped = new Map();
  for (const row of rawList) {
    const componentId = Number(row?.componentId ?? row?.component_id ?? row?.id ?? 0);
    const quantity = n(row?.quantity ?? row?.qty ?? 0);
    const notes = String(row?.notes || '').trim().slice(0, 160);
    // undefined = no se dijo nada: se conserva lo que ya tenía ese componente.
    const deductFull = row?.deductFull === undefined && row?.deduct_full === undefined
      ? undefined
      : (row.deductFull === true || row.deductFull === 1 || row.deductFull === '1' || row.deduct_full === 1);
    if (!componentId || !Number.isInteger(componentId)) {
      throw Object.assign(new Error('Selecciona un insumo o producto válido en la receta'), { statusCode: 400 });
    }
    if (componentId === pid) {
      throw Object.assign(new Error('Un producto no puede incluirse a sí mismo en su receta'), { statusCode: 400 });
    }
    if (quantity <= 0 || quantity > 999999) {
      throw Object.assign(new Error('La cantidad de cada componente debe ser mayor a cero'), { statusCode: 400 });
    }
    const existing = grouped.get(componentId);
    if (existing) {
      existing.quantity = n(existing.quantity + quantity);
      if (notes && !existing.notes) existing.notes = notes;
      if (deductFull !== undefined) existing.deductFull = Boolean(existing.deductFull) || deductFull;
    } else {
      grouped.set(componentId, { componentId, quantity, notes, deductFull });
    }
  }

  const normalized = [...grouped.values()];
  if (normalized.length) {
    const compIds = normalized.map((item) => item.componentId);
    const found = await tx.all('SELECT id, name FROM {s}.products WHERE id = ANY($1::int[])', [compIds]);
    if (found.length !== compIds.length) {
      throw Object.assign(new Error('Uno de los insumos o productos seleccionados ya no existe'), { statusCode: 404 });
    }
    const graph = await loadRecipeGraph(tx);
    if (detectRecipeCycle(graph, pid, normalized)) {
      throw Object.assign(new Error('No se puede guardar: se detectó una referencia circular entre recetas'), { statusCode: 400 });
    }
  }

  // "Descontar completa" sólo aplica a productos terminados (una pieza entera); en un
  // insumo medido (g, ml) un decimal es una cantidad real y no se redondea.
  const previousFlags = new Map((await tx.all(
    'SELECT component_id, deduct_full FROM {s}.product_recipe_items WHERE product_id = $1',
    [pid]
  )).map((row) => [Number(row.component_id), Number(row.deduct_full) === 1]));
  const componentTypes = new Map();
  if (normalized.length) {
    const typeRows = await tx.all(
      "SELECT id, COALESCE(item_type, 'product') AS item_type FROM {s}.products WHERE id = ANY($1::int[])",
      [normalized.map((item) => item.componentId)]
    );
    for (const row of typeRows) componentTypes.set(Number(row.id), row.item_type);
  }

  await tx.run('DELETE FROM {s}.product_recipe_items WHERE product_id = $1', [pid]);
  for (const item of normalized) {
    const wantsFull = item.deductFull === undefined ? Boolean(previousFlags.get(item.componentId)) : item.deductFull;
    const full = wantsFull && componentTypes.get(item.componentId) !== 'supply';
    await tx.run(
      `INSERT INTO {s}.product_recipe_items (product_id, component_id, quantity, notes, deduct_full, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [pid, item.componentId, item.quantity, item.notes, full ? 1 : 0]
    );
  }

  let affectedProducts = [];
  if (normalized.length) {
    affectedProducts = await recalculateAffectedRecipeCosts(tx, [], [pid], {
      referenceLabel: 'Actualización de receta',
      notes: `Receta guardada con ${normalized.length} componente${normalized.length === 1 ? '' : 's'}`,
      actor: actor || 'sistema',
    });
  } else {
    // Una reventa sin extras vuelve a su costo de compra antes de propagar a los combos.
    await dropResaleExtras(tx, pid, actor);
    // Recipe was cleared: still propagate upward in case parent combos include this product
    affectedProducts = await recalculateAffectedRecipeCosts(tx, [pid], [], {
      referenceLabel: 'Limpieza de receta',
      notes: 'Receta vaciada en producto base',
      actor: actor || 'sistema',
    });
  }
  const details = await getProductRecipeDetails(tx, pid);
  return { details, affectedProducts };
}

module.exports = {
  STOCK_UNITS,
  SUPPLY_CATEGORIES,
  normalizeStockUnit,
  normalizeSupplyCategory,
  productDisplayUnit,
  ensureSupplyRecipeSchema,
  loadDineInSkipIds,
  activeInventoryProductWhere,
  loadRecipeGraph,
  detectRecipeCycle,
  expandProductRecipe,
  deductQuantity,
  expandSaleItemsWithGraph,
  expandSaleItemsToStockDeltas,
  attachStockDeductionsToItems,
  recalculateAffectedRecipeCosts,
  getProductRecipeDetails,
  listRecipeSummaries,
  saveProductRecipe,
};
