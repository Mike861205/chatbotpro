const express = require('express');
const bcrypt = require('bcryptjs');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { ensureCostingSchema, money, preciseCost, formatCostFormula, recordCostLedgerEntry } = require('../utils/costing');
const {
  ensureSupplyRecipeSchema,
  listRecipeSummaries,
  recalculateAffectedRecipeCosts,
  productDisplayUnit,
  normalizeSupplyCategory,
} = require('../utils/recipes');
const { getSetting } = require('../db');
const { PAST_EXPENSE_DELETE_KEY, PAST_EXPENSE_DELETE_MESSAGE, pastExpenseDeleteAllowed } = require('../utils/expenseDeletePolicy');
const { isPayrollCategoryName, listAdvanceEmployees, resolveAdvanceEmployee, advanceConcept, recordAdvance, releaseAdvance } = require('../utils/payrollAdvances');
const { ensureAdvanceAuthSchema, gateAdvance, markAuthorizationMovement } = require('../utils/advancePolicy');
const { createRateLimiter } = require('../middleware/security');
const { DUPLICATE_WINDOW_SECONDS, cleanRequestId, lockSubmission, duplicateMessage } = require('../utils/submissionGuard');

const router = express.Router();
const expenseDeleteLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 12, message: 'Demasiados intentos. Espera unos minutos.' });
router.use(requireAuth);
router.use(async (req, res, next) => {
  try {
    await ensureCostingSchema(req.tdb);
    await ensureSupplyRecipeSchema(req.tdb);
    next();
  } catch (error) {
    next(error);
  }
});

function safeText(value, max = 180) {
  return String(value || '').trim().slice(0, max);
}

function matchesExpenseSearch(row, query) {
  if (!query) return true;
  const text = [row.concept, row.notes, row.category_name, row.branch_name, row.created_by, row.deleted_by]
    .map((value) => String(value || ''))
    .join(' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return text.includes(query);
}

router.get('/expense-categories', requireModules('gastos'), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const rows = await req.tdb.all('SELECT id, name, active FROM {s}.expense_categories ORDER BY name');
    res.json({ categories: rows.map((row) => ({ id: Number(row.id), name: row.name, active: Boolean(row.active), payroll: isPayrollCategoryName(row.name) })) });
  } catch (error) { next(error); }
});

// Empleados del reloj checador que pueden recibir un adelanto de nómina como gasto manual.
router.get('/payroll-employees', requireModules('gastos'), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const branchId = req.user.role === 'owner' ? 0 : Number(req.user.branchId || 0);
    if (req.user.role !== 'owner' && !branchId) return res.json({ employees: [] });
    res.json({ employees: await listAdvanceEmployees(req.tdb, { branchId }) });
  } catch (error) { next(error); }
});

router.post('/expense-categories', requireModules('gastos'), requireOwner, async (req, res, next) => {
  try {
    const name = safeText(req.body?.name, 80);
    if (name.length < 2) return res.status(400).json({ error: 'Escribe un nombre de categoría de al menos dos caracteres' });
    const existing = await req.tdb.get('SELECT id FROM {s}.expense_categories WHERE lower(name)=lower($1)', [name]);
    if (existing) return res.status(409).json({ error: 'Ya existe una categoría con ese nombre' });
    const row = await req.tdb.get('INSERT INTO {s}.expense_categories (name) VALUES ($1) RETURNING id', [name]);
    res.json({ ok: true, id: Number(row.id) });
  } catch (error) { next(error); }
});

router.put('/expense-categories/:id', requireModules('gastos'), requireOwner, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const name = safeText(req.body?.name, 80);
    if (!Number.isSafeInteger(id) || id <= 0 || name.length < 2 || typeof req.body?.active !== 'boolean') {
      return res.status(400).json({ error: 'Datos de categoría inválidos' });
    }
    const existing = await req.tdb.get('SELECT id FROM {s}.expense_categories WHERE lower(name)=lower($1) AND id<>$2', [name, id]);
    if (existing) return res.status(409).json({ error: 'Ya existe una categoría con ese nombre' });
    const result = await req.tdb.run('UPDATE {s}.expense_categories SET name=$1, active=$2 WHERE id=$3', [name, req.body.active, id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Categoría no encontrada' });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

function validDate(value) {
  const date = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : '';
}

router.get('/products', requireModules('costos'), requireOwner, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const sort = String(req.query.sort || 'alphabetical') === 'category' ? 'category' : 'alphabetical';
    const order = sort === 'category'
      ? `COALESCE(CASE WHEN COALESCE(p.item_type,'product')='supply' THEN NULLIF(p.supply_category,'') ELSE c.name END, 'Sin categoría') ASC, p.name ASC`
      : 'p.name ASC';
    const [products, categories, branches, recipeMap, stockRows, usageRows] = await Promise.all([
      req.tdb.all(
        `SELECT p.id, p.name, p.category_id, COALESCE(p.item_type, 'product') AS item_type,
                COALESCE(p.supply_category, '') AS supply_category,
                COALESCE(p.stock_unit, 'pcs') AS stock_unit, p.grocery_unit,
                COALESCE(c.name, 'Sin categoría') AS category_name,
                COALESCE(p.price, 0)::float AS sale_price, COALESCE(p.unit_cost, 0)::float AS unit_cost,
                p.active, COALESCE(p.supply_active, 1) AS supply_active
         FROM {s}.products p
         LEFT JOIN {s}.categories c ON c.id = p.category_id
         ORDER BY ${order}`
      ),
      req.tdb.all('SELECT id, name FROM {s}.categories ORDER BY sort, name'),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name'),
      listRecipeSummaries(req.tdb),
      req.tdb.all(
        `SELECT product_id,
                COALESCE(SUM(quantity), 0)::float AS global_stock,
                COALESCE(SUM(GREATEST(quantity, 0)), 0)::float AS positive_stock
         FROM {s}.branch_inventory
         GROUP BY product_id`
      ),
      req.tdb.all(
        `SELECT component_id, COUNT(DISTINCT product_id)::int AS used_in_count
         FROM {s}.product_recipe_items
         GROUP BY component_id`
      ),
    ]);
    const stockMap = new Map(stockRows.map((row) => [Number(row.product_id), {
      globalStock: Number(Number(row.global_stock || 0).toFixed(4)),
      positiveStock: Number(Number(row.positive_stock || 0).toFixed(4)),
    }]));
    const usageMap = new Map(usageRows.map((row) => [Number(row.component_id), Number(row.used_in_count || 0)]));
    const supplyCategoriesSet = new Set();

    const mapped = products.map((product) => {
      const id = Number(product.id);
      const itemType = product.item_type === 'supply' ? 'supply' : 'product';
      const isSupply = itemType === 'supply';
      const recipe = isSupply ? null : (recipeMap.get(id) || null);
      const unit = productDisplayUnit(product);
      const supplyCategory = isSupply ? normalizeSupplyCategory(product.supply_category) : '';
      if (isSupply) supplyCategoriesSet.add(supplyCategory);
      const salePrice = isSupply ? 0 : money(product.sale_price);
      const unitCost = recipe ? recipe.recipeCost : preciseCost(product.unit_cost);
      const margin = isSupply ? 0 : money(salePrice - unitCost);
      const marginPercent = !isSupply && salePrice ? Number(((margin / salePrice) * 100).toFixed(2)) : 0;
      const stock = stockMap.get(id) || { globalStock: 0, positiveStock: 0 };
      const inventoryCostValue = money(stock.positiveStock * unitCost);
      const usedInCount = usageMap.get(id) || 0;
      return {
        id,
        name: product.name,
        itemType,
        unit,
        categoryId: isSupply ? `supply:${supplyCategory}` : (product.category_id ? Number(product.category_id) : null),
        categoryName: isSupply ? supplyCategory : product.category_name,
        salePrice,
        unitCost,
        margin,
        marginPercent,
        active: isSupply ? Number(product.supply_active ?? 1) : Number(product.active),
        globalStock: stock.globalStock,
        positiveStock: stock.positiveStock,
        inventoryCostValue,
        usedInCount,
        hasRecipe: Boolean(recipe && recipe.count > 0),
        recipeCount: recipe ? recipe.count : 0,
        recipeCost: recipe ? recipe.recipeCost : 0,
        recipeItems: recipe ? recipe.items : [],
      };
    });

    const supplyCategories = [...supplyCategoriesSet]
      .sort((a, b) => a.localeCompare(b, 'es-MX'))
      .map((name) => ({ id: `supply:${name}`, name, itemType: 'supply' }));

    res.json({
      products: mapped,
      categories: categories.map((row) => ({ id: Number(row.id), name: row.name, itemType: 'product' })),
      supplyCategories,
      branches: branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
    });
  } catch (error) {
    next(error);
  }
});

router.put('/products', requireModules('costos'), requireOwner, async (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'No hay costos para guardar' });
    if (items.length > 500) return res.status(400).json({ error: 'Solo puedes guardar 500 productos por operación' });

    let affectedRecipeProducts = [];
    await req.tdb.tx(async (tx) => {
      const updatedIds = [];
      for (const item of items) {
        const id = Number(item.id);
        const unitCost = Number(item.unitCost);
        const salePrice = Number(item.salePrice);
        if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error('Producto inválido'), { statusCode: 400 });
        if (!Number.isFinite(unitCost) || unitCost < 0) throw Object.assign(new Error('El costo no puede ser negativo'), { statusCode: 400 });
        if (!Number.isFinite(salePrice) || salePrice < 0) throw Object.assign(new Error('El precio de venta no puede ser negativo'), { statusCode: 400 });
        const existingProd = await tx.get(
          `SELECT id, name, COALESCE(item_type, 'product') AS item_type, COALESCE(unit_cost, 0)::float AS unit_cost
           FROM {s}.products WHERE id = $1 FOR UPDATE`,
          [id]
        );
        if (!existingProd) throw Object.assign(new Error('Uno de los productos ya no existe'), { statusCode: 404 });
        const isSupply = existingProd.item_type === 'supply';
        const hasRecipe = isSupply ? false : Boolean(await tx.get('SELECT 1 FROM {s}.product_recipe_items WHERE product_id = $1 LIMIT 1', [id]));
        if (hasRecipe) {
          await tx.run('UPDATE {s}.products SET price = $1 WHERE id = $2', [money(salePrice), id]);
        } else {
          const prevCost = preciseCost(existingProd.unit_cost);
          const nextCost = preciseCost(unitCost);
          if (isSupply) {
            await tx.run('UPDATE {s}.products SET unit_cost = $1, price = 0 WHERE id = $2', [nextCost, id]);
          } else {
            await tx.run('UPDATE {s}.products SET unit_cost = $1, price = $2 WHERE id = $3', [nextCost, money(salePrice), id]);
          }
          if (Math.abs(nextCost - prevCost) > 0.00001) {
            const stockRow = await tx.get(
              'SELECT COALESCE(SUM(GREATEST(quantity, 0)), 0)::float AS qty FROM {s}.branch_inventory WHERE product_id = $1',
              [id]
            );
            const currentQty = Number(Number(stockRow?.qty || 0).toFixed(4));
            await recordCostLedgerEntry(tx, {
              productId: id,
              sourceType: isSupply ? 'supply_edit' : 'manual_edit',
              referenceLabel: 'Edición en Costo de ventas',
              previousStock: currentQty,
              previousCost: prevCost,
              entryQuantity: 0,
              entryCost: nextCost,
              newStock: currentQty,
              newCost: nextCost,
              method: 'manual',
              notes: `Ajuste manual en módulo Costo de ventas (${existingProd.name})`,
              actor: req.user?.username || '',
            });
          }
          updatedIds.push(id);
        }
      }
      if (updatedIds.length) {
        affectedRecipeProducts = await recalculateAffectedRecipeCosts(tx, updatedIds, [], {
          referenceLabel: 'Actualización en Costo de ventas',
          notes: 'Recalculado por cambio de costo en componente',
          actor: req.user?.username || '',
        });
      }
    });
    const ids = items.map((item) => Number(item.id));
    const savedRows = await req.tdb.all(
      `SELECT id, COALESCE(unit_cost, 0)::float AS unit_cost, price::float AS sale_price
       FROM {s}.products WHERE id = ANY($1::int[]) ORDER BY id`,
      [ids]
    );
    res.json({
      ok: true,
      updated: items.length,
      affectedRecipeProducts,
      saved: savedRows.map((row) => ({ id: Number(row.id), unitCost: preciseCost(row.unit_cost), salePrice: money(row.sale_price) })),
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

/* ─── GET /products/:id/breakdown — Ficha contable y Kardex de Costo Promedio (CPP) ─── */
router.get('/products/:id/breakdown', requireModules('costos', 'insumos', 'productos', 'inventarios', 'compras'), requireOwner, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Artículo inválido' });

    const product = await req.tdb.get(
      `SELECT p.id, p.name, COALESCE(p.item_type, 'product') AS item_type,
              COALESCE(p.supply_category, '') AS supply_category,
              COALESCE(p.stock_unit, 'pcs') AS stock_unit, p.grocery_unit,
              COALESCE(p.price, 0)::float AS sale_price,
              COALESCE(p.unit_cost, 0)::float AS unit_cost,
              COALESCE(c.name, 'Sin categoría') AS category_name
       FROM {s}.products p
       LEFT JOIN {s}.categories c ON c.id = p.category_id
       WHERE p.id = $1`,
      [id]
    );
    if (!product) return res.status(404).json({ error: 'Producto o insumo no encontrado' });

    const [stockRow, recipeRows, ledgerRows, movementEntries] = await Promise.all([
      req.tdb.get(
        `SELECT COALESCE(SUM(quantity), 0)::float AS global_stock,
                COALESCE(SUM(GREATEST(quantity, 0)), 0)::float AS positive_stock
         FROM {s}.branch_inventory WHERE product_id = $1`,
        [id]
      ),
      req.tdb.all(
        `SELECT r.component_id, r.quantity::float AS quantity, r.notes,
                p.name AS component_name, COALESCE(p.item_type, 'product') AS item_type,
                COALESCE(p.supply_category, '') AS supply_category,
                COALESCE(p.stock_unit, 'pcs') AS stock_unit, p.grocery_unit,
                COALESCE(p.unit_cost, 0)::float AS unit_cost,
                COALESCE(c.name, 'Sin categoría') AS category_name,
                (SELECT COALESCE(SUM(bi.quantity), 0)::float FROM {s}.branch_inventory bi WHERE bi.product_id = p.id) AS global_stock,
                EXISTS (SELECT 1 FROM {s}.product_recipe_items r2 WHERE r2.product_id = p.id) AS has_sub_recipe
         FROM {s}.product_recipe_items r
         JOIN {s}.products p ON p.id = r.component_id
         LEFT JOIN {s}.categories c ON c.id = p.category_id
         WHERE r.product_id = $1
         ORDER BY r.id`,
        [id]
      ),
      req.tdb.all(
        `SELECT id, source_type, reference_id, reference_label, branch_id, branch_name,
                previous_stock::float AS previous_stock, previous_cost::float AS previous_cost,
                entry_quantity::float AS entry_quantity, entry_cost::float AS entry_cost,
                new_stock::float AS new_stock, new_cost::float AS new_cost,
                method, notes, actor,
                to_char(created_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI') AS created_at,
                created_at AS created_at_iso
         FROM {s}.product_cost_ledger
         WHERE product_id = $1
         ORDER BY id DESC
         LIMIT 50`,
        [id]
      ),
      req.tdb.all(
        `SELECT m.id, m.quantity::float AS quantity, m.unit_cost::float AS unit_cost, m.total_cost::float AS total_cost,
                m.notes, m.created_by, COALESCE(m.source_type, 'manual') AS source_type,
                m.purchase_order_id, m.branch_id, COALESCE(b.name, '') AS branch_name,
                COALESCE(po.order_number, '') AS order_number, COALESCE(po.supplier_name, '') AS supplier_name,
                to_char(m.created_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI') AS created_at,
                m.created_at AS created_at_iso
         FROM {s}.inventory_movements m
         LEFT JOIN {s}.branches b ON b.id = m.branch_id
         LEFT JOIN {s}.purchase_orders po ON po.id = m.purchase_order_id
         WHERE m.product_id = $1 AND m.type = 'entrada' AND m.unit_cost IS NOT NULL
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 50`,
        [id]
      ),
    ]);

    // Fetch latest purchase/entry per recipe component so user sees recent price of each ingredient.
    const compIds = recipeRows.map((row) => Number(row.component_id)).filter(Boolean);
    const compLatestRows = compIds.length
      ? await req.tdb.all(
        `SELECT DISTINCT ON (m.product_id) m.product_id, m.unit_cost::float AS unit_cost,
                COALESCE(po.order_number, '') AS order_number, COALESCE(po.supplier_name, '') AS supplier_name,
                to_char(m.created_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY') AS entry_date
         FROM {s}.inventory_movements m
         LEFT JOIN {s}.purchase_orders po ON po.id = m.purchase_order_id
         WHERE m.product_id = ANY($1::int[]) AND m.type = 'entrada' AND m.unit_cost IS NOT NULL
         ORDER BY m.product_id, m.created_at DESC, m.id DESC`,
        [compIds]
      )
      : [];
    const compLatestMap = new Map(compLatestRows.map((row) => [Number(row.product_id), row]));

    const recipeTotalCost = preciseCost(recipeRows.reduce((sum, row) => sum + (Number(row.quantity || 0) * preciseCost(row.unit_cost)), 0));
    const recipeBreakdown = recipeRows.map((row) => {
      const compId = Number(row.component_id);
      const quantity = Number(Number(row.quantity || 0).toFixed(4));
      const unitCost = preciseCost(row.unit_cost);
      const lineCost = preciseCost(quantity * unitCost);
      const latest = compLatestMap.get(compId);
      return {
        componentId: compId,
        componentName: row.component_name,
        itemType: row.item_type === 'supply' ? 'supply' : 'product',
        categoryName: row.item_type === 'supply' ? normalizeSupplyCategory(row.supply_category) : row.category_name,
        unit: productDisplayUnit(row),
        quantity,
        unitCost,
        lineCost,
        costSharePercent: recipeTotalCost > 0 ? Number(((lineCost / recipeTotalCost) * 100).toFixed(1)) : 0,
        globalStock: Number(Number(row.global_stock || 0).toFixed(4)),
        hasSubRecipe: Boolean(row.has_sub_recipe),
        lastEntryCost: latest ? preciseCost(latest.unit_cost) : null,
        lastEntryDate: latest?.entry_date || '',
        lastEntryRef: latest?.order_number ? `${latest.order_number}${latest.supplier_name ? ` · ${latest.supplier_name}` : ''}` : '',
      };
    });

    // Combine explicit cost ledger rows + historical inventory entry movements not yet in ledger
    const ledgerRefKeys = new Set(
      ledgerRows
        .filter((row) => row.reference_id && ['purchase', 'inventory_entry'].includes(row.source_type))
        .map((row) => `${row.source_type}:${row.reference_id}`)
    );
    const mergedLedger = [
      ...ledgerRows.map((row) => ({
        id: Number(row.id),
        sourceType: row.source_type,
        referenceLabel: row.reference_label || row.source_type,
        branchName: row.branch_name || '',
        previousStock: Number(row.previous_stock || 0),
        previousCost: preciseCost(row.previous_cost),
        entryQuantity: Number(row.entry_quantity || 0),
        entryCost: preciseCost(row.entry_cost),
        newStock: Number(row.new_stock || 0),
        newCost: preciseCost(row.new_cost),
        deltaCost: preciseCost(Number(row.new_cost || 0) - Number(row.previous_cost || 0)),
        method: row.method || 'weighted_average',
        formula: formatCostFormula(row),
        notes: row.notes || '',
        actor: row.actor || '',
        createdAt: row.created_at,
        sortTs: new Date(row.created_at_iso).getTime(),
      })),
      ...movementEntries
        .filter((m) => {
          const src = m.source_type === 'purchase' && m.purchase_order_id ? `purchase:${m.purchase_order_id}` : `inventory_entry:${m.id}`;
          return !ledgerRefKeys.has(src);
        })
        .map((m) => ({
          id: -Number(m.id),
          sourceType: m.source_type === 'purchase' ? 'purchase' : 'inventory_entry',
          referenceLabel: m.order_number ? `${m.order_number}${m.supplier_name ? ` · ${m.supplier_name}` : ''}` : `Entrada #${m.id}`,
          branchName: m.branch_name || '',
          previousStock: null,
          previousCost: null,
          entryQuantity: Number(m.quantity || 0),
          entryCost: preciseCost(m.unit_cost),
          newStock: null,
          newCost: preciseCost(m.unit_cost),
          deltaCost: null,
          method: 'historical_entry',
          formula: `Entrada histórica: ${Number(m.quantity || 0)} × $${preciseCost(m.unit_cost).toFixed(2)} (Total $${money(m.total_cost || (Number(m.quantity || 0) * preciseCost(m.unit_cost))).toFixed(2)})`,
          notes: m.notes || '',
          actor: m.created_by || '',
          createdAt: m.created_at,
          sortTs: new Date(m.created_at_iso).getTime(),
        })),
    ].sort((a, b) => b.sortTs - a.sortTs).slice(0, 50);

    const entryCosts = movementEntries.map((m) => preciseCost(m.unit_cost)).filter((v) => v > 0);
    const latestMovement = movementEntries[0] || null;
    const itemType = product.item_type === 'supply' ? 'supply' : 'product';
    const hasRecipe = recipeBreakdown.length > 0;
    const effectiveCost = hasRecipe ? recipeTotalCost : preciseCost(product.unit_cost);
    const salePrice = itemType === 'supply' ? 0 : money(product.sale_price);
    const margin = itemType === 'supply' ? 0 : money(salePrice - effectiveCost);
    const marginPercent = salePrice > 0 ? Number(((margin / salePrice) * 100).toFixed(2)) : 0;
    const globalStock = Number(Number(stockRow?.global_stock || 0).toFixed(4));
    const positiveStock = Number(Number(stockRow?.positive_stock || 0).toFixed(4));

    res.json({
      product: {
        id: Number(product.id),
        name: product.name,
        itemType,
        categoryName: itemType === 'supply' ? normalizeSupplyCategory(product.supply_category) : product.category_name,
        unit: productDisplayUnit(product),
        salePrice,
        unitCost: effectiveCost,
        margin,
        marginPercent,
        globalStock,
        inventoryCostValue: money(positiveStock * effectiveCost),
        hasRecipe,
      },
      accountingMethod: {
        code: 'CPP',
        name: 'Costo Promedio Ponderado Móvil (NIF C-4)',
        explanation: hasRecipe
          ? 'Este producto se costea automáticamente sumando el Costo Promedio Ponderado (CPP) vigente de cada insumo o subproducto de su receta. Cuando cambia el precio de compra de un insumo, este costo se actualiza solo.'
          : 'Cada entrada (compra recibida o entrada de almacén) pondera el valor del stock actual con el valor del nuevo lote: (Stock actual × Costo actual + Cant. entrada × Costo entrada) ÷ Stock total. Las ventas y mermas salen al costo promedio vigente sin alterar el costo unitario del stock restante.',
      },
      costOriginSummary: {
        lastFormula: mergedLedger[0]?.formula || (hasRecipe ? `Suma de ${recipeBreakdown.length} componentes = $${effectiveCost.toFixed(2)}` : `Costo actual: $${effectiveCost.toFixed(2)}`),
        totalEntriesCount: movementEntries.length,
        minEntryCost: entryCosts.length ? Math.min(...entryCosts) : null,
        maxEntryCost: entryCosts.length ? Math.max(...entryCosts) : null,
        avgEntryCost: entryCosts.length ? preciseCost(entryCosts.reduce((s, v) => s + v, 0) / entryCosts.length) : null,
        lastPurchase: latestMovement ? {
          cost: preciseCost(latestMovement.unit_cost),
          quantity: Number(latestMovement.quantity || 0),
          reference: latestMovement.order_number ? `${latestMovement.order_number}${latestMovement.supplier_name ? ` · ${latestMovement.supplier_name}` : ''}` : `Entrada #${latestMovement.id}`,
          date: latestMovement.created_at,
        } : null,
      },
      recipeBreakdown,
      ledger: mergedLedger.map(({ sortTs, ...row }) => row),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/expenses', requireModules('gastos'), async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const branchRestricted = req.user.role !== 'owner';
    const userBranchId = Number(req.user.branchId || 0);
    if (branchRestricted && !userBranchId) return res.status(403).json({ error: 'El usuario no tiene una sucursal asignada' });
    const search = safeText(req.query.q, 120);
    const normalizedSearch = search.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const now = new Date();
    const year = Math.max(2000, Math.min(2100, Number(req.query.year) || now.getFullYear()));
    const month = Math.max(1, Math.min(12, Number(req.query.month) || now.getMonth() + 1));
    const allDates = req.query.period === 'all';
    const customRange = req.query.from !== undefined || req.query.to !== undefined;
    let from = '';
    let to = '';
    if (!allDates && customRange) {
      from = validDate(req.query.from);
      to = validDate(req.query.to);
      if (!from || !to || from > to) return res.status(400).json({ error: 'Selecciona un rango de fechas válido' });
    } else if (!allDates) {
      from = `${year}-${String(month).padStart(2, '0')}-01`;
      to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    }
    const branch = branchRestricted ? String(userBranchId) : String(req.query.branch || 'all').trim().toLowerCase();
    const category = String(req.query.category || 'all').trim().toLowerCase();
    const params = allDates ? [] : [from, to];
    const manualDates = allDates ? '' : 'AND e.expense_date BETWEEN $1::date AND $2::date';
    const posDates = allDates ? '' : `AND (m.created_at AT TIME ZONE '${req.timezone}')::date BETWEEN $1::date AND $2::date`;
    const deletedDates = allDates ? '' : `AND (d.deleted_at AT TIME ZONE '${req.timezone}')::date BETWEEN $1::date AND $2::date`;
    const deletedPosDates = allDates ? '' : `AND (x.deleted_at AT TIME ZONE '${req.timezone}')::date BETWEEN $1::date AND $2::date`;
    let manualBranch = '';
    let posBranch = '';
    let deletedBranch = '';
    let deletedPosBranch = '';
    if (branchRestricted) {
      params.push(userBranchId);
      manualBranch = `AND e.branch_id = $${params.length}`;
      posBranch = `AND ps.branch_id = $${params.length}`;
      deletedBranch = `AND d.branch_id = $${params.length}`;
      deletedPosBranch = `AND x.branch_id = $${params.length}`;
    }

    const [rows, branches, deletedRows] = await Promise.all([req.tdb.all(
      `SELECT * FROM (
         SELECT e.id, 'manual'::text AS source, 'expense'::text AS movement_kind, e.expense_date,
                e.branch_id, COALESCE(NULLIF(e.branch_name, ''), b.name, 'Sin sucursal') AS branch_name,
                e.concept, e.amount::float AS amount, e.notes, e.created_by, e.category_id, e.category_name,
                to_char(e.created_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI') AS created_at,
                e.created_at AS created_at_iso,
                (e.expense_date = (now() AT TIME ZONE '${req.timezone}')::date) AS is_today
         FROM {s}.business_expenses e
         LEFT JOIN {s}.branches b ON b.id = e.branch_id
         WHERE TRUE
           ${manualDates}
           ${manualBranch}
         UNION ALL
         SELECT -m.id AS id, 'pos'::text AS source, m.kind AS movement_kind,
                (m.created_at AT TIME ZONE '${req.timezone}')::date AS expense_date,
                ps.branch_id, COALESCE(NULLIF(ps.branch_name, ''), b.name, 'Sin sucursal') AS branch_name,
                COALESCE(NULLIF(m.note, ''), CASE WHEN m.kind='withdrawal' THEN 'Retiro de caja' ELSE 'Gasto de caja' END) AS concept,
                m.amount::float AS amount, ''::text AS notes, m.created_by, m.category_id, m.category_name,
                to_char(m.created_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI') AS created_at,
                m.created_at AS created_at_iso,
                ((m.created_at AT TIME ZONE '${req.timezone}')::date = (now() AT TIME ZONE '${req.timezone}')::date) AS is_today
         FROM {s}.pos_cash_movements m
         JOIN {s}.pos_sessions ps ON ps.id = m.session_id
         LEFT JOIN {s}.branches b ON b.id = ps.branch_id
         WHERE m.kind IN ('expense', 'withdrawal')
           ${posDates}
           ${posBranch}
       ) expenses
       ORDER BY expense_date DESC, created_at_iso DESC, id DESC`,
      params
    ), req.tdb.all(
      branchRestricted
        ? 'SELECT id, name, active FROM {s}.branches WHERE id = $1 ORDER BY name'
        : 'SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name',
      branchRestricted ? [userBranchId] : []
    ), req.tdb.all(
      `SELECT * FROM (
       SELECT d.id, d.source, d.source_id, d.branch_id, d.branch_name, d.session_id, d.movement_kind,
              d.expense_date, d.concept, d.amount::float AS amount, d.notes, d.created_by, d.category_id, d.category_name,
              d.deleted_by, d.deleted_role, d.authorized_by,
              to_char(d.deleted_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI') AS deleted_at,
              d.deleted_at AS deleted_at_sort
       FROM {s}.deleted_expenses d
       WHERE TRUE ${deletedDates} ${deletedBranch}
       UNION ALL
       SELECT -x.id AS id, 'pos'::text AS source, x.movement_id AS source_id,
              x.branch_id, COALESCE(NULLIF(ps.branch_name, ''), b.name, 'Sin sucursal') AS branch_name,
              x.session_id, x.kind AS movement_kind,
              (COALESCE(x.original_created_at, x.deleted_at) AT TIME ZONE '${req.timezone}')::date AS expense_date,
              COALESCE(NULLIF(x.note, ''), CASE WHEN x.kind='withdrawal' THEN 'Retiro de caja' ELSE 'Gasto de caja' END) AS concept,
              x.amount::float AS amount, ''::text AS notes, x.created_by, x.category_id, x.category_name,
              x.deleted_by, x.deleted_role, x.authorized_by,
              to_char(x.deleted_at AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI') AS deleted_at,
              x.deleted_at AS deleted_at_sort
       FROM {s}.deleted_pos_cash_movements x
       JOIN {s}.pos_sessions ps ON ps.id=x.session_id
       LEFT JOIN {s}.branches b ON b.id=x.branch_id
       WHERE x.kind IN ('expense','withdrawal') ${deletedPosDates} ${deletedPosBranch}
         AND NOT EXISTS (SELECT 1 FROM {s}.deleted_expenses d2 WHERE d2.source='pos' AND d2.source_id=x.movement_id)
      ) deleted_rows ORDER BY deleted_at_sort DESC, id DESC`,
      params
    )]);
    const scopedRows = (branchRestricted ? rows.filter((row) => Number(row.branch_id) === userBranchId) : rows)
      .filter((row) => matchesExpenseSearch(row, normalizedSearch));
    const scopedDeletedRows = (branchRestricted ? deletedRows.filter((row) => Number(row.branch_id) === userBranchId) : deletedRows)
      .filter((row) => matchesExpenseSearch(row, normalizedSearch));
    const categoryRows = category === 'all' ? scopedRows : scopedRows.filter((row) =>
      category === 'withdrawals' ? row.movement_kind === 'withdrawal'
        : category === 'legacy' ? row.movement_kind !== 'withdrawal' && !row.category_id
          : /^\d+$/.test(category) && Number(row.category_id) === Number(category));
    const visibleRows = branchRestricted || branch === 'all' ? categoryRows : categoryRows.filter((row) =>
      branch === 'general' ? !row.branch_id : /^\d+$/.test(branch) && Number(row.branch_id) === Number(branch)
    );
    const categoryDeletedRows = category === 'all' ? scopedDeletedRows : scopedDeletedRows.filter((row) =>
      category === 'withdrawals' ? row.movement_kind === 'withdrawal'
        : category === 'legacy' ? row.movement_kind !== 'withdrawal' && !row.category_id
          : /^\d+$/.test(category) && Number(row.category_id) === Number(category));
    const visibleDeletedRows = branchRestricted || branch === 'all' ? categoryDeletedRows : categoryDeletedRows.filter((row) =>
      branch === 'general' ? !row.branch_id : /^\d+$/.test(branch) && Number(row.branch_id) === Number(branch)
    );
    const branchTotals = branches.map((row) => {
      const expenseRows = categoryRows.filter((expense) => Number(expense.branch_id) === Number(row.id));
      return { id: Number(row.id), name: row.name, active: Number(row.active), total: money(expenseRows.reduce((sum, expense) => sum + Number(expense.amount || 0), 0)), count: expenseRows.length };
    });
    const generalRows = branchRestricted ? [] : categoryRows.filter((row) => !row.branch_id);
    const todayOnly = req.user.role === 'cashier' && !pastExpenseDeleteAllowed(await getSetting(req.tdb, PAST_EXPENSE_DELETE_KEY, '1'));
    res.json({
      year,
      month,
      from,
      to,
      allDates,
      branch,
      category,
      branchRestricted,
      cashierTodayOnly: todayOnly,
      search,
      branches: branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
      globalTotal: money(categoryRows.reduce((sum, row) => sum + Number(row.amount || 0), 0)),
      globalCount: categoryRows.length,
      branchTotals,
      generalTotal: money(generalRows.reduce((sum, row) => sum + Number(row.amount || 0), 0)),
      generalCount: generalRows.length,
      total: money(visibleRows.reduce((sum, row) => sum + Number(row.amount || 0), 0)),
      deletedTotal: money(visibleDeletedRows.reduce((sum, row) => sum + Number(row.amount || 0), 0)),
      deletedCount: visibleDeletedRows.length,
      categoryTotals: [...visibleRows.reduce((map, row) => {
        const key = row.movement_kind === 'withdrawal' ? 'withdrawals' : row.category_id ? String(row.category_id) : 'legacy';
        const item = map.get(key) || { id: row.category_id ? Number(row.category_id) : null, name: row.movement_kind === 'withdrawal' ? 'Retiros de caja' : row.category_name || 'Sin categoría (histórico)', total: 0, count: 0 };
        item.total = money(item.total + Number(row.amount || 0)); item.count += 1; map.set(key, item); return map;
      }, new Map()).values()].sort((a, b) => b.total - a.total),
      expenses: visibleRows.map((row) => ({ ...row, id: Number(row.id), amount: money(row.amount), branch_id: row.branch_id ? Number(row.branch_id) : null, ...(todayOnly && row.is_today !== true ? { locked: true } : {}) })),
      deletedExpenses: visibleDeletedRows.map(({ deleted_at_sort, ...row }) => ({ ...row, amount: money(row.amount) })),
    });
  } catch (error) {
    next(error);
  }
});

router.post('/expenses', requireModules('gastos'), async (req, res, next) => {
  try {
    // Las cajas registran sus gastos como movimiento de caja en el Punto de venta, no desde Gastos.
    if (req.user.role === 'cashier') return res.status(403).json({ error: 'Registra tus gastos desde el Punto de venta' });
    const branchId = Number(req.body?.branchId || 0) || null;
    if (req.user.role !== 'owner' && (!req.user.branchId || branchId !== Number(req.user.branchId))) {
      return res.status(403).json({ error: 'Solo puedes registrar gastos de tu sucursal' });
    }
    const expenseDate = validDate(req.body?.expenseDate);
    const concept = safeText(req.body?.concept, 120);
    const amount = Number(req.body?.amount);
    const notes = safeText(req.body?.notes, 240);
    const categoryId = Number(req.body?.categoryId);
    if (!expenseDate) return res.status(400).json({ error: 'Selecciona una fecha válida' });
    if (concept.length < 2) return res.status(400).json({ error: 'Escribe el concepto del gasto' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'El gasto debe ser mayor a cero' });
    if (!Number.isSafeInteger(categoryId) || categoryId <= 0) return res.status(400).json({ error: 'Selecciona una categoría de gasto' });
    const categoryRow = await req.tdb.get('SELECT id, name FROM {s}.expense_categories WHERE id=$1 AND active=TRUE', [categoryId]);
    if (!categoryRow) return res.status(400).json({ error: 'La categoría de gasto no está habilitada' });
    let branchName = '';
    if (branchId) {
      const branch = await req.tdb.get('SELECT id, name FROM {s}.branches WHERE id = $1', [branchId]);
      if (!branch) return res.status(400).json({ error: 'La sucursal no es válida' });
      branchName = branch.name;
    }
    let employee = null;
    if (isPayrollCategoryName(categoryRow.name)) {
      const resolved = await resolveAdvanceEmployee(req.tdb, req.body?.employeeId, { branchId: req.user.role === 'owner' ? 0 : Number(req.user.branchId) });
      if (resolved.error) return res.status(400).json({ error: resolved.error });
      employee = resolved.employee;
    }
    const expenseConcept = employee ? advanceConcept(employee, concept, 120) : concept;
    const requestId = cleanRequestId(req.body?.requestId);
    if (employee && req.body?.advanceAuthId) await ensureAdvanceAuthSchema(req.tdb);
    const insertExpense = (t) => t.get(
      `INSERT INTO {s}.business_expenses
       (branch_id, branch_name, expense_date, concept, amount, notes, created_by, category_id, category_name, request_id)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [branchId, branchName, expenseDate, expenseConcept, money(amount), notes, req.user.username, categoryId, categoryRow.name, requestId]
    );
    // Todo el alta ocurre en una transacción con candado por huella: dos envíos idénticos
    // simultáneos (doble clic, red lenta) se serializan y el segundo no inserta.
    // Con empleado, el gasto y su adelanto de nómina se guardan juntos.
    const outcome = await req.tdb.tx(async (tx) => {
      await lockSubmission(tx, ['expense', tx.schema, req.user.username, branchId || 0, expenseDate, categoryId, money(amount), expenseConcept.toLowerCase()]);
      if (requestId) {
        const same = await tx.get('SELECT id FROM {s}.business_expenses WHERE request_id=$1', [requestId]);
        if (same) return { id: Number(same.id), duplicate: true };
      }
      const recent = await tx.get(
        `SELECT id, EXTRACT(EPOCH FROM (now() - created_at)) AS age
           FROM {s}.business_expenses
          WHERE created_by=$1 AND COALESCE(branch_id,0)=$2 AND expense_date=$3::date AND category_id=$4
            AND amount=$5 AND lower(concept)=lower($6)
            AND created_at > now() - ($7 * interval '1 second')
          ORDER BY id DESC LIMIT 1`,
        [req.user.username, branchId || 0, expenseDate, categoryId, money(amount), expenseConcept, DUPLICATE_WINDOW_SECONDS]
      );
      if (recent) return { blocked: true, age: Number(recent.age) };
      // Mismos candados de adelantos que en la caja (reloj checador → Configurar): el dueño no pasa por ellos.
      const gate = employee
        ? await gateAdvance(tx, {
          user: req.user, employee, amount, timezone: req.timezone, branchId, date: expenseDate,
          ack: req.body?.advanceAck === true, authId: req.body?.advanceAuthId, authCode: req.body?.advanceAuthCode,
        })
        : { pass: true };
      if (gate.stop) return { advanceStop: gate.stop };
      const created = await insertExpense(tx);
      if (gate.authorizationId) await markAuthorizationMovement(tx, gate.authorizationId, Number(created.id), 'expense');
      if (employee) {
        await recordAdvance(tx, {
          employee, amount, date: expenseDate, timezone: req.timezone, branchId, branchName,
          source: 'manual', sourceId: Number(created.id), note: notes, createdBy: req.user.username,
        });
      }
      return { id: Number(created.id), duplicate: false };
    });
    if (outcome.advanceStop) return res.status(outcome.advanceStop.status).json(outcome.advanceStop.body);
    if (outcome.blocked) return res.status(409).json({ error: duplicateMessage('este gasto', outcome.age), duplicate: true });
    res.json({ ok: true, id: outcome.id, duplicate: outcome.duplicate });
  } catch (error) {
    next(error);
  }
});

router.delete('/expenses/:id', requireModules('gastos'), expenseDeleteLimiter, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id === 0) return res.status(400).json({ error: 'Gasto inválido' });
    const cashier = req.user.role === 'cashier';
    if (!cashier && req.user.role !== 'owner') return res.status(403).json({ error: 'Solo el dueño o un cajero autorizado puede borrar gastos' });
    if (cashier && !req.user.branchId) return res.status(403).json({ error: 'El cajero no tiene una sucursal asignada' });
    let authorizedBy = 'Dueño';
    if (cashier) {
      const pinHash = await getSetting(req.tdb, 'pos_authorization_pin_hash', '');
      if (!pinHash) return res.status(409).json({ error: 'Configura primero el NIP de autorización en Mi negocio' });
      if (!(await bcrypt.compare(String(req.body?.pin || ''), pinHash))) return res.status(403).json({ error: 'NIP de autorización incorrecto' });
      authorizedBy = 'NIP del negocio';
    }
    const source = id < 0 ? 'pos' : 'manual';
    const sourceId = Math.abs(id);
    const todayOnly = cashier && !pastExpenseDeleteAllowed(await getSetting(req.tdb, PAST_EXPENSE_DELETE_KEY, '1'));
    await req.tdb.tx(async (tx) => {
      let expense;
      if (source === 'manual') {
        expense = await tx.get(
          `SELECT e.id, e.branch_id, e.branch_name, NULL::int AS session_id,
                  e.expense_date, e.concept, e.amount, e.notes, e.created_by, e.created_at, e.category_id, e.category_name, 'expense'::text AS movement_kind,
                  (e.expense_date = (now() AT TIME ZONE '${req.timezone}')::date) AS is_today
           FROM {s}.business_expenses e WHERE e.id=$1 ${cashier ? 'AND e.branch_id=$2' : ''} FOR UPDATE`,
          cashier ? [sourceId, req.user.branchId] : [sourceId]
        );
      } else {
        expense = await tx.get(
          `SELECT m.id, ps.branch_id, ps.branch_name, ps.id AS session_id,
                  (m.created_at AT TIME ZONE $2)::date AS expense_date,
                  COALESCE(NULLIF(m.note, ''), CASE WHEN m.kind='withdrawal' THEN 'Retiro de caja' ELSE 'Gasto de caja' END) AS concept,
                  m.amount, ''::text AS notes, m.created_by, m.created_at, m.category_id, m.category_name, m.kind AS movement_kind,
                  ((m.created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date) AS is_today
           FROM {s}.pos_cash_movements m
           JOIN {s}.pos_sessions ps ON ps.id=m.session_id
           WHERE m.id=$1 AND m.kind IN ('expense','withdrawal') ${cashier ? 'AND ps.branch_id=$3' : ''}
           FOR UPDATE OF m`,
          cashier ? [sourceId, req.timezone, req.user.branchId] : [sourceId, req.timezone]
        );
      }
      if (!expense) throw Object.assign(new Error('Gasto no encontrado en la sucursal autorizada'), { statusCode: 404 });
      if (todayOnly && expense.is_today !== true) throw Object.assign(new Error(PAST_EXPENSE_DELETE_MESSAGE), { statusCode: 403 });
      if (source === 'pos') await tx.get('SELECT id FROM {s}.pos_sessions WHERE id=$1 FOR UPDATE', [expense.session_id]);
      await tx.run(
        `INSERT INTO {s}.deleted_expenses
         (source, source_id, branch_id, branch_name, session_id, expense_date, concept,
          amount, notes, created_by, original_created_at, deleted_by, deleted_role, authorized_by, category_id, category_name, movement_kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [source, sourceId, expense.branch_id, expense.branch_name || '', expense.session_id,
          expense.expense_date, expense.concept, expense.amount, expense.notes || '',
          expense.created_by || '', expense.created_at, req.user.username, req.user.role, authorizedBy,
          expense.category_id || null, expense.category_name || '', expense.movement_kind]
      );
      await releaseAdvance(tx, source, sourceId);
      if (source === 'manual') {
        await tx.run('DELETE FROM {s}.business_expenses WHERE id=$1', [sourceId]);
      } else {
        await tx.run(
          `INSERT INTO {s}.deleted_pos_cash_movements
           (movement_id, session_id, branch_id, kind, amount, note, created_by, original_created_at, deleted_by, authorized_by, category_id, category_name, deleted_role)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [sourceId, expense.session_id, expense.branch_id, expense.movement_kind, expense.amount,
            expense.concept, expense.created_by || '', expense.created_at, req.user.username, authorizedBy,
            expense.category_id || null, expense.category_name || '', req.user.role]
        );
        await tx.run("DELETE FROM {s}.pos_cash_movements WHERE id=$1 AND kind IN ('expense','withdrawal')", [sourceId]);
        await tx.run("UPDATE {s}.pos_close_approvals SET status='stale' WHERE session_id=$1 AND status='approved'", [expense.session_id]);
        await tx.run(
          `UPDATE {s}.pos_sessions
           SET expected_amount = expected_amount + $2,
               difference_amount = closing_amount - (expected_amount + $2)
           WHERE id=$1 AND status='closed'`,
          [expense.session_id, expense.amount]
        );
      }
    });
    res.json({ ok: true });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

module.exports = router;
