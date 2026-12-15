const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { ensureCostingSchema, money, preciseCost, recordCostLedgerEntry } = require('../utils/costing');
const { ensurePurchasingSchema, writePurchaseAudit } = require('../utils/purchasing');
const { ensureBranchStockSchema, initializeBranchStock, n } = require('../utils/branchStock');
const { normalizeProductBarcode, isValidProductBarcode } = require('../utils/barcode');
const {
  STOCK_UNITS,
  SUPPLY_CATEGORIES,
  normalizeStockUnit,
  normalizeSupplyCategory,
  productDisplayUnit,
  ensureSupplyRecipeSchema,
  recalculateAffectedRecipeCosts,
} = require('../utils/recipes');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('insumos', 'productos', 'costos', 'inventarios', 'compras'));
router.use(requireOwner);
router.use(async (req, res, next) => {
  try {
    await ensureCostingSchema(req.tdb);
    await ensurePurchasingSchema(req.tdb);
    await ensureBranchStockSchema(req.tdb);
    await ensureSupplyRecipeSchema(req.tdb);
    await initializeBranchStock(req.tdb, req.user?.username || 'system');
    next();
  } catch (error) {
    next(error);
  }
});

function safeText(value, max = 200) {
  return String(value || '').trim().slice(0, max);
}

async function assertSupplyBarcodeAvailable(t, barcode, excludeId = null) {
  if (!barcode) return;
  const row = await t.get(
    `SELECT id, name FROM {s}.products WHERE barcode = $1 ${excludeId ? 'AND id <> $2' : ''} LIMIT 1`,
    excludeId ? [barcode, excludeId] : [barcode]
  );
  if (row) {
    throw Object.assign(new Error(`El código de barras ya está asignado a ${row.name}`), { statusCode: 409 });
  }
}

router.get('/', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const [supplies, branches, branchStocks, recipeUsages, recipeProductCountRow] = await Promise.all([
      req.tdb.all(
        `SELECT id, name, description, barcode,
                COALESCE(supply_category, '') AS supply_category,
                COALESCE(stock_unit, 'pcs') AS stock_unit,
                COALESCE(unit_cost, 0)::float AS unit_cost,
                COALESCE(min_stock, 0)::float AS min_stock,
                COALESCE(supply_active, 1) AS supply_active,
                created_at
         FROM {s}.products
         WHERE COALESCE(item_type, 'product') = 'supply'
         ORDER BY COALESCE(supply_active, 1) DESC, name ASC`
      ),
      req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name'),
      req.tdb.all(
        `SELECT bi.branch_id, bi.product_id, bi.quantity::float AS quantity
         FROM {s}.branch_inventory bi
         JOIN {s}.products p ON p.id = bi.product_id
         WHERE COALESCE(p.item_type, 'product') = 'supply'`
      ),
      req.tdb.all(
        `SELECT r.component_id, r.product_id, r.quantity::float AS quantity, p.name AS product_name
         FROM {s}.product_recipe_items r
         JOIN {s}.products p ON p.id = r.product_id
         ORDER BY p.name`
      ),
      req.tdb.get('SELECT COUNT(DISTINCT product_id)::int AS total FROM {s}.product_recipe_items'),
    ]);

    const stockBySupply = new Map();
    for (const row of branchStocks) {
      const pid = Number(row.product_id);
      if (!stockBySupply.has(pid)) stockBySupply.set(pid, new Map());
      stockBySupply.get(pid).set(Number(row.branch_id), n(row.quantity));
    }

    const usageBySupply = new Map();
    for (const row of recipeUsages) {
      const cid = Number(row.component_id);
      if (!usageBySupply.has(cid)) usageBySupply.set(cid, []);
      usageBySupply.get(cid).push({
        productId: Number(row.product_id),
        productName: row.product_name,
        quantity: n(row.quantity),
      });
    }

    const customCategories = new Set(SUPPLY_CATEGORIES);
    const rows = supplies.map((row) => {
      const id = Number(row.id);
      const supplyCategory = normalizeSupplyCategory(row.supply_category);
      customCategories.add(supplyCategory);
      const stockUnit = normalizeStockUnit(row.stock_unit, 'pcs');
      const unitCost = preciseCost(row.unit_cost);
      const minStock = n(row.min_stock);
      const active = Number(row.supply_active) === 1;
      const bMap = stockBySupply.get(id) || new Map();
      const locations = branches.map((branch) => ({
        branchId: Number(branch.id),
        branchName: branch.name,
        active: Number(branch.active),
        quantity: n(bMap.get(Number(branch.id)) || 0),
      }));
      const globalStock = n(locations.reduce((sum, loc) => sum + loc.quantity, 0));
      const usedIn = usageBySupply.get(id) || [];
      const stockValue = money(Math.max(0, globalStock) * unitCost);
      const isLowStock = active && (globalStock <= 0 || (minStock > 0 && globalStock <= minStock));
      return {
        id,
        name: row.name,
        description: row.description || '',
        barcode: row.barcode || '',
        supplyCategory,
        stockUnit,
        unitCost,
        minStock,
        active,
        globalStock,
        stockValue,
        isLowStock,
        locations,
        usedInCount: usedIn.length,
        usedInProducts: usedIn,
      };
    });

    const activeRows = rows.filter((row) => row.active);
    res.json({
      supplies: rows,
      categories: [...customCategories],
      units: STOCK_UNITS,
      branches: branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })),
      summary: {
        total: rows.length,
        active: activeRows.length,
        lowStock: activeRows.filter((row) => row.isLowStock).length,
        totalStockValue: money(activeRows.reduce((sum, row) => sum + row.stockValue, 0)),
        productsWithRecipe: Number(recipeProductCountRow?.total || 0),
      },
    });
  } catch (error) {
    next(error);
  }
});

router.get('/components', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const excludeId = Number(req.query.excludeProductId || 0);
    const [items, stocks] = await Promise.all([
      req.tdb.all(
        `SELECT p.id, p.name, COALESCE(p.item_type, 'product') AS item_type,
                COALESCE(p.supply_category, '') AS supply_category,
                COALESCE(p.stock_unit, 'pcs') AS stock_unit,
                p.grocery_unit,
                COALESCE(p.unit_cost, 0)::float AS unit_cost,
                COALESCE(p.price, 0)::float AS price,
                COALESCE(c.name, 'Sin categoría') AS category_name
         FROM {s}.products p
         LEFT JOIN {s}.categories c ON c.id = p.category_id
         WHERE ((COALESCE(p.item_type, 'product') = 'supply' AND COALESCE(p.supply_active, 1) = 1)
             OR (COALESCE(p.item_type, 'product') = 'product' AND (p.active = 1 OR p.pos_active = 1)))
           ${excludeId > 0 ? 'AND p.id <> $1' : ''}
         ORDER BY CASE WHEN COALESCE(p.item_type, 'product') = 'supply' THEN 0 ELSE 1 END, p.name ASC`,
        excludeId > 0 ? [excludeId] : []
      ),
      req.tdb.all('SELECT product_id, COALESCE(SUM(quantity), 0)::float AS quantity FROM {s}.branch_inventory GROUP BY product_id'),
    ]);

    const stockMap = new Map(stocks.map((row) => [Number(row.product_id), n(row.quantity)]));
    res.json({
      components: items.map((row) => {
        const id = Number(row.id);
        const itemType = row.item_type === 'supply' ? 'supply' : 'product';
        return {
          id,
          name: row.name,
          itemType,
          categoryName: itemType === 'supply' ? normalizeSupplyCategory(row.supply_category) : row.category_name,
          unit: productDisplayUnit(row),
          unitCost: preciseCost(row.unit_cost),
          salePrice: money(row.price),
          globalStock: n(stockMap.get(id) || 0),
        };
      }),
    });
  } catch (error) {
    next(error);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const name = safeText(req.body?.name, 140);
    if (name.length < 2) return res.status(400).json({ error: 'Escribe el nombre del insumo (mínimo 2 caracteres)' });
    const description = safeText(req.body?.description, 300);
    const supplyCategory = normalizeSupplyCategory(req.body?.supplyCategory ?? req.body?.supply_category);
    const stockUnit = normalizeStockUnit(req.body?.stockUnit ?? req.body?.stock_unit, 'pcs');
    const unitCost = Number(req.body?.unitCost ?? req.body?.unit_cost ?? 0);
    const minStock = Number(req.body?.minStock ?? req.body?.min_stock ?? 0);
    const initialStock = Number(req.body?.initialStock ?? req.body?.initial_stock ?? 0);
    const branchIdInput = Number(req.body?.branchId ?? req.body?.branch_id ?? 0);
    const rawInitialStocks = Array.isArray(req.body?.initialStocks) ? req.body.initialStocks : null;
    const active = req.body?.active === false || req.body?.active === 0 || req.body?.active === '0' ? 0 : 1;
    const barcode = normalizeProductBarcode(req.body?.barcode);

    if (!Number.isFinite(unitCost) || unitCost < 0) return res.status(400).json({ error: 'El costo unitario no puede ser negativo' });
    if (!Number.isFinite(minStock) || minStock < 0) return res.status(400).json({ error: 'El stock mínimo no puede ser negativo' });
    if (!Number.isFinite(initialStock) || initialStock < 0) return res.status(400).json({ error: 'El stock inicial no puede ser negativo' });
    if (!isValidProductBarcode(barcode)) return res.status(400).json({ error: 'El código de barras debe tener de 3 a 64 caracteres válidos' });

    const requestedByBranch = new Map();
    if (rawInitialStocks) {
      for (const entry of rawInitialStocks) {
        const bId = Number(entry?.branchId ?? entry?.branch_id ?? 0);
        const qtyRaw = Number(entry?.quantity ?? entry?.qty ?? 0);
        if (!Number.isFinite(qtyRaw) || qtyRaw < 0) {
          return res.status(400).json({ error: 'La existencia inicial por sucursal no puede ser negativa' });
        }
        const qty = n(qtyRaw);
        if (qty <= 0) continue;
        if (!Number.isInteger(bId) || bId <= 0) {
          return res.status(400).json({ error: 'Sucursal inválida en la existencia inicial' });
        }
        requestedByBranch.set(bId, n((requestedByBranch.get(bId) || 0) + qty));
      }
    } else if (n(initialStock) > 0) {
      requestedByBranch.set(branchIdInput || 0, n(initialStock));
    }

    const result = await req.tdb.tx(async (tx) => {
      await assertSupplyBarcodeAvailable(tx, barcode);
      const inserted = await tx.get(
        `INSERT INTO {s}.products
         (name, description, price, unit_cost, active, pos_active, item_type, supply_category, stock_unit, min_stock, supply_active, barcode)
         VALUES ($1, $2, 0, $3, 0, 0, 'supply', $4, $5, $6, $7, $8)
         RETURNING id`,
        [name, description, preciseCost(unitCost), supplyCategory, stockUnit, n(minStock), active, barcode]
      );
      const supplyId = Number(inserted.id);

      let totalInitialStock = 0;
      let branchesAssigned = 0;

      if (requestedByBranch.size) {
        const defaultBranch = await tx.get('SELECT id, name FROM {s}.branches WHERE active = 1 ORDER BY id LIMIT 1');
        const normalizedAllocations = new Map();
        for (const [rawBranchId, qty] of requestedByBranch.entries()) {
          const resolvedBranchId = rawBranchId > 0 ? rawBranchId : Number(defaultBranch?.id || 0);
          if (!resolvedBranchId) throw Object.assign(new Error('Configura una sucursal antes de asignar existencias iniciales'), { statusCode: 400 });
          normalizedAllocations.set(resolvedBranchId, n((normalizedAllocations.get(resolvedBranchId) || 0) + qty));
        }

        const targetBranchIds = [...normalizedAllocations.keys()];
        const branches = await tx.all(
          'SELECT id, name FROM {s}.branches WHERE id = ANY($1::int[]) AND active = 1',
          [targetBranchIds]
        );
        const branchMap = new Map(branches.map((row) => [Number(row.id), row]));
        if (branchMap.size !== targetBranchIds.length) {
          throw Object.assign(new Error('Una de las sucursales seleccionadas no está disponible'), { statusCode: 400 });
        }

        for (const [bId, qty] of normalizedAllocations.entries()) {
          const branch = branchMap.get(bId);
          await tx.run(
            `INSERT INTO {s}.branch_inventory (branch_id, product_id, quantity, initial_quantity, baseline_started_at, updated_at)
             VALUES ($1, $2, $3, $3, now(), now())
             ON CONFLICT (branch_id, product_id) DO UPDATE
             SET quantity = EXCLUDED.quantity, initial_quantity = EXCLUDED.initial_quantity, baseline_started_at = now(), updated_at = now()`,
            [branch.id, supplyId, qty]
          );
          await writePurchaseAudit(tx, 'branch_stock', branch.id, 'supply_initial_stock', {
            branch: branch.name,
            productId: supplyId,
            product: name,
            initialStock: qty,
            unit: stockUnit,
            unitCost: preciseCost(unitCost),
          }, req.user.username);
          totalInitialStock = n(totalInitialStock + qty);
          branchesAssigned += 1;
        }
      }

      await tx.run(
        `INSERT INTO {s}.inventory_items (product_id, initial_stock, unit, notes, baseline_started_at, updated_at)
         VALUES ($1, $2, $3, $4, now(), now())
         ON CONFLICT (product_id) DO UPDATE
         SET initial_stock = EXCLUDED.initial_stock, unit = EXCLUDED.unit, updated_at = now()`,
        [supplyId, totalInitialStock, stockUnit, totalInitialStock > 0 ? 'Stock inicial de insumo' : '']
      );

      if (preciseCost(unitCost) > 0) {
        await recordCostLedgerEntry(tx, {
          productId: supplyId,
          sourceType: 'initial',
          referenceLabel: 'Alta de insumo',
          previousStock: 0,
          previousCost: 0,
          entryQuantity: totalInitialStock,
          entryCost: preciseCost(unitCost),
          newStock: totalInitialStock,
          newCost: preciseCost(unitCost),
          method: 'manual',
          notes: totalInitialStock > 0
            ? `Costo inicial registrado con ${totalInitialStock} ${stockUnit} en ${branchesAssigned} sucursal${branchesAssigned === 1 ? '' : 'es'}`
            : 'Costo inicial registrado al dar de alta el insumo',
          actor: req.user.username,
        });
      }

      return { id: supplyId, totalInitialStock, branchesAssigned };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Insumo inválido' });

    const result = await req.tdb.tx(async (tx) => {
      const existing = await tx.get(
        `SELECT * FROM {s}.products WHERE id = $1 AND COALESCE(item_type, 'product') = 'supply' FOR UPDATE`,
        [id]
      );
      if (!existing) throw Object.assign(new Error('Insumo no encontrado'), { statusCode: 404 });

      const name = Object.prototype.hasOwnProperty.call(req.body || {}, 'name')
        ? safeText(req.body.name, 140)
        : existing.name;
      if (name.length < 2) throw Object.assign(new Error('Escribe el nombre del insumo (mínimo 2 caracteres)'), { statusCode: 400 });

      const description = Object.prototype.hasOwnProperty.call(req.body || {}, 'description')
        ? safeText(req.body.description, 300)
        : (existing.description || '');
      const supplyCategory = Object.prototype.hasOwnProperty.call(req.body || {}, 'supplyCategory') || Object.prototype.hasOwnProperty.call(req.body || {}, 'supply_category')
        ? normalizeSupplyCategory(req.body.supplyCategory ?? req.body.supply_category)
        : normalizeSupplyCategory(existing.supply_category);
      const stockUnit = Object.prototype.hasOwnProperty.call(req.body || {}, 'stockUnit') || Object.prototype.hasOwnProperty.call(req.body || {}, 'stock_unit')
        ? normalizeStockUnit(req.body.stockUnit ?? req.body.stock_unit, existing.stock_unit || 'pcs')
        : normalizeStockUnit(existing.stock_unit, 'pcs');
      const unitCostRaw = req.body?.unitCost ?? req.body?.unit_cost;
      const unitCost = unitCostRaw === undefined ? preciseCost(existing.unit_cost) : Number(unitCostRaw);
      const minStockRaw = req.body?.minStock ?? req.body?.min_stock;
      const minStock = minStockRaw === undefined ? n(existing.min_stock) : Number(minStockRaw);
      const active = req.body?.active === undefined
        ? Number(existing.supply_active ?? 1)
        : (req.body.active === false || req.body.active === 0 || req.body.active === '0' ? 0 : 1);
      const barcode = Object.prototype.hasOwnProperty.call(req.body || {}, 'barcode')
        ? normalizeProductBarcode(req.body.barcode)
        : normalizeProductBarcode(existing.barcode);

      if (!Number.isFinite(unitCost) || unitCost < 0) throw Object.assign(new Error('El costo unitario no puede ser negativo'), { statusCode: 400 });
      if (!Number.isFinite(minStock) || minStock < 0) throw Object.assign(new Error('El stock mínimo no puede ser negativo'), { statusCode: 400 });
      if (!isValidProductBarcode(barcode)) throw Object.assign(new Error('El código de barras debe tener de 3 a 64 caracteres válidos'), { statusCode: 400 });
      await assertSupplyBarcodeAvailable(tx, barcode, id);

      const previousCost = preciseCost(existing.unit_cost);
      const nextCost = preciseCost(unitCost);
      await tx.run(
        `UPDATE {s}.products
         SET name = $1, description = $2, supply_category = $3, stock_unit = $4,
             unit_cost = $5, min_stock = $6, supply_active = $7, barcode = $8,
             active = 0, pos_active = 0, price = 0
         WHERE id = $9`,
        [name, description, supplyCategory, stockUnit, nextCost, n(minStock), active, barcode, id]
      );
      await tx.run(
        `UPDATE {s}.inventory_items SET unit = $1, updated_at = now() WHERE product_id = $2`,
        [stockUnit, id]
      );

      let affectedProducts = [];
      if (Math.abs(nextCost - previousCost) > 0.00001) {
        const stockRow = await tx.get(
          'SELECT COALESCE(SUM(GREATEST(quantity, 0)), 0)::float AS qty FROM {s}.branch_inventory WHERE product_id = $1',
          [id]
        );
        const currentQty = n(stockRow?.qty || 0);
        await recordCostLedgerEntry(tx, {
          productId: id,
          sourceType: 'supply_edit',
          referenceLabel: 'Edición de insumo',
          previousStock: currentQty,
          previousCost,
          entryQuantity: 0,
          entryCost: nextCost,
          newStock: currentQty,
          newCost: nextCost,
          method: 'manual',
          notes: `Ajuste manual de costo del insumo ${name}`,
          actor: req.user.username,
        });
        affectedProducts = await recalculateAffectedRecipeCosts(tx, [id], [], {
          referenceId: id,
          referenceLabel: `Costo insumo: ${name}`,
          notes: `Recalculado por ajuste de costo en ${name}`,
          actor: req.user.username,
        });
      }
      return { id, unitCost: nextCost, affectedProducts };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Insumo inválido' });

    await req.tdb.tx(async (tx) => {
      const existing = await tx.get(
        `SELECT id, name FROM {s}.products WHERE id = $1 AND COALESCE(item_type, 'product') = 'supply' FOR UPDATE`,
        [id]
      );
      if (!existing) throw Object.assign(new Error('Insumo no encontrado'), { statusCode: 404 });

      const refs = await tx.all(
        `SELECT p.name FROM {s}.product_recipe_items r JOIN {s}.products p ON p.id = r.product_id WHERE r.component_id = $1 ORDER BY p.name LIMIT 5`,
        [id]
      );
      if (refs.length) {
        const names = refs.map((row) => row.name).join(', ');
        throw Object.assign(
          new Error(`Este insumo forma parte de la receta de: ${names}. Quítalo de esas recetas o desactívalo en lugar de eliminarlo.`),
          { statusCode: 409 }
        );
      }

      await tx.run('DELETE FROM {s}.branch_inventory WHERE product_id = $1', [id]);
      await tx.run('DELETE FROM {s}.inventory_items WHERE product_id = $1', [id]);
      await tx.run('DELETE FROM {s}.products WHERE id = $1', [id]);
    });

    res.json({ ok: true });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

module.exports = router;
