const express = require('express');
const OpenAI = require('openai');
const config = require('../config');
const { getSuperAdminSetting } = require('../db');
const { decrypt } = require('../utils/crypto');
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
  loadRecipeGraph,
  listRecipeSummaries,
  saveProductRecipe,
  recalculateAffectedRecipeCosts,
} = require('../utils/recipes');
const {
  evaluateRecipeGuardrails,
  suggestRecipesForCatalog,
  selectAiComponents,
  applyAiRows,
  evaluateResaleCost,
} = require('../utils/recipeAutoLink');
const { loadResaleStates, setResale, clearResale, ensureResaleSchema, prepareResaleRecipe } = require('../utils/recipeResale');

// Tope de productos por consulta a la IA; la pantalla parte las selecciones grandes.
const AI_BATCH_MAX = 25;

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

// Casilla del formulario (true/1/'1'/'true') -> 1 o 0 para la columna SMALLINT.
function flagValue(raw) {
  return raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0;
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
                COALESCE(skip_stock_dine_in, 0) AS skip_stock_dine_in,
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
        skipStockDineIn: Number(row.skip_stock_dine_in) === 1,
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

async function loadRecipeWorkbenchContext(t) {
  const resaleStates = await loadResaleStates(t);
  const [finishedRows, componentRows, categories, stocks, recipeGraph, recipeSummaries, purchasedRows] = await Promise.all([
    t.all(
      `SELECT p.id, p.name, COALESCE(p.description, '') AS description, p.category_id, COALESCE(p.barcode, '') AS barcode,
              COALESCE(c.name, 'Sin categoría') AS category_name,
              COALESCE(p.price, 0)::float AS price,
              COALESCE(p.unit_cost, 0)::float AS unit_cost,
              p.active, p.pos_active, COALESCE(p.stock_unit, 'pcs') AS stock_unit, p.grocery_unit
       FROM {s}.products p
       LEFT JOIN {s}.categories c ON c.id = p.category_id
       WHERE COALESCE(p.item_type, 'product') = 'product'
         AND (p.active = 1 OR p.pos_active = 1)
       ORDER BY COALESCE(c.name, 'Sin categoría') ASC, p.name ASC`
    ),
    t.all(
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
       ORDER BY CASE WHEN COALESCE(p.item_type, 'product') = 'supply' THEN 0 ELSE 1 END, p.name ASC`
    ),
    t.all('SELECT id, name FROM {s}.categories ORDER BY sort ASC, name ASC'),
    t.all('SELECT product_id, COALESCE(SUM(quantity), 0)::float AS quantity FROM {s}.branch_inventory GROUP BY product_id'),
    loadRecipeGraph(t),
    listRecipeSummaries(t),
    // Un producto que aparece en compras se compra directo: es un artículo de reventa.
    t.all(
      `SELECT DISTINCT i.product_id
       FROM {s}.purchase_order_items i
       JOIN {s}.purchase_orders o ON o.id = i.purchase_order_id
       WHERE o.status <> 'cancelled'`
    ),
  ]);
  const purchasedIds = new Set(purchasedRows.map((row) => Number(row.product_id)));

  const stockMap = new Map(stocks.map((row) => [Number(row.product_id), n(row.quantity)]));
  const components = componentRows.map((row) => {
    const id = Number(row.id);
    const itemType = row.item_type === 'supply' ? 'supply' : 'product';
    return {
      id,
      name: row.name,
      itemType,
      supplyCategory: row.supply_category || '',
      categoryName: itemType === 'supply' ? normalizeSupplyCategory(row.supply_category) : row.category_name,
      unit: productDisplayUnit(row),
      unitCost: preciseCost(row.unit_cost),
      salePrice: money(row.price),
      globalStock: n(stockMap.get(id) || 0),
      hasRecipe: recipeSummaries.has(id) && recipeSummaries.get(id).count > 0,
    };
  });
  const componentMap = new Map(components.map((c) => [c.id, c]));

  const products = finishedRows.map((row) => {
    const id = Number(row.id);
    const summary = recipeSummaries.get(id) || { count: 0, recipeCost: 0, items: [] };
    const hasRecipe = summary.count > 0;
    // Reventa con receta: marcada, con extras guardados y con el costo de compra aparte.
    const resaleState = resaleStates.get(id);
    const resaleWithRecipe = Boolean(resaleState?.withRecipe && hasRecipe);
    const guardrails = evaluateRecipeGuardrails({
      product: { id, name: row.name, price: row.price },
      draftItems: summary.items,
      componentMap,
      recipeGraph,
      resaleBaseCost: resaleWithRecipe ? (resaleState.baseCost ?? 0) : null,
    });
    return {
      id,
      name: row.name,
      description: row.description || '',
      barcode: row.barcode || '',
      hasPurchases: purchasedIds.has(id),
      isResale: resaleStates.has(id) && !hasRecipe,
      resaleWithRecipe,
      resaleBaseCost: resaleWithRecipe ? (resaleState.baseCost ?? 0) : null,
      categoryId: row.category_id ? Number(row.category_id) : null,
      categoryName: row.category_name || 'Sin categoría',
      price: money(row.price),
      unitCost: preciseCost(row.unit_cost),
      recipeCost: hasRecipe ? summary.recipeCost : 0,
      hasRecipe,
      recipeCount: summary.count,
      recipeItems: summary.items,
      expandedDeductions: guardrails.expandedDeductions,
      alerts: guardrails.alerts,
      margin: guardrails.margin,
      marginPercent: guardrails.marginPercent,
      globalStock: n(stockMap.get(id) || 0),
    };
  });

  return {
    products,
    components,
    componentMap,
    categories: categories.map((c) => ({ id: Number(c.id), name: c.name })),
    recipeGraph,
  };
}

async function getRecipeAiClient() {
  const [modelRaw, baseUrlRaw, keyEnc] = await Promise.all([
    getSuperAdminSetting('openai_model', 'gpt-4o-mini'),
    getSuperAdminSetting('openai_base_url', ''),
    getSuperAdminSetting('openai_api_key_enc', ''),
  ]);
  const key = (keyEnc ? decrypt(keyEnc) : '') || config.OPENAI_API_KEY || '';
  if (!key) return null;
  const model = String(modelRaw || 'gpt-4o-mini').trim() || 'gpt-4o-mini';
  const baseUrl = String(baseUrlRaw || '').trim();
  const client = new OpenAI(baseUrl ? { apiKey: key, baseURL: baseUrl } : { apiKey: key });
  return { client, model };
}

async function enrichSuggestionsWithAi(suggestions, productsById, components, componentMap, recipeGraph) {
  if (!suggestions.length) return { usedAi: false, aiNote: 'No hay productos en el filtro actual para analizar.' };

  const runtime = await getRecipeAiClient();
  if (!runtime) {
    return { usedAi: false, aiNote: 'Motor inteligente de reglas aplicado (configura OpenAI en SuperAdmin para activar enriquecimiento por IA).' };
  }

  const catalogComponents = selectAiComponents(suggestions.map((s) => s.productName), components).map((c) => ({
    id: c.id,
    name: c.name,
    type: c.itemType,
    unit: c.unit,
    hasRecipe: c.hasRecipe,
  }));
  const targetPayload = suggestions.map((t) => {
    const prod = productsById.get(t.productId);
    return {
      productId: t.productId,
      name: t.productName,
      description: String(prod?.description || '').slice(0, 200),
      category: t.categoryName,
      price: t.salePrice,
      ruleDraft: (t.items || []).map((i) => ({ componentId: i.componentId, name: i.componentName, quantity: i.quantity, unit: i.unit })),
    };
  });

  try {
    const response = await runtime.client.chat.completions.create({
      model: runtime.model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            'Eres un experto en costeo e inventarios de restaurantes y comercios.',
            'Arma la receta de cada producto con los componentes REALES provistos en `components`.',
            'REGLAS ESTRICTAS:',
            '1) Primero los insumos (type=supply): ingrediente principal, guarnición, salsa y empaque que correspondan al producto.',
            '2) Usa un producto (type=product) sólo cuando no exista insumo para esa parte: un producto base con hasRecipe=true o una bebida o artículo de reventa idéntico.',
            '3) Respeta piezas, tamaño, volumen y sabor del nombre: "12 pza" son 12 piezas. Nunca uses un componente de otra cantidad de piezas, tamaño o sabor.',
            '4) SOLO usa `componentId` existentes en `components`. Nunca inventes IDs ni incluyas el mismo `productId`.',
            '5) Todo ingrediente que el producto necesite y no exista en `components` va en `missing` con name (sin cantidades), quantity y unit (pcs, g, kg, ml o L). Ningún producto puede quedar sin items y sin missing.',
            '6) En promociones AxB (ej. 3x2, 2x1), la cantidad es el PRIMER número.',
            '7) Para insumos por peso o volumen marca `needsQtyReview: true` y sugiere una porción realista en esa unidad.',
            'Responde SOLO JSON válido: {"suggestions":[{"productId":1,"items":[{"componentId":2,"quantity":2,"reason":"...","needsQtyReview":false}],"missing":[{"name":"Salsa BBQ","quantity":30,"unit":"ml"}]}]}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: JSON.stringify({ components: catalogComponents, products: targetPayload }),
        },
      ],
    });
    const parsed = JSON.parse(response?.choices?.[0]?.message?.content || '{}');
    const enrichedCount = applyAiRows({
      suggestions,
      aiRows: Array.isArray(parsed?.suggestions) ? parsed.suggestions : [],
      componentMap,
      recipeGraph,
      productsById,
    });
    return { usedAi: true, aiNote: `IA + reglas completado (${enrichedCount} producto${enrichedCount === 1 ? '' : 's'} con ${runtime.model}).` };
  } catch (err) {
    return { usedAi: false, aiNote: `Reglas aplicadas (IA no disponible en este momento: ${err.message || 'error de conexión'}).` };
  }
}

router.get('/recipes/overview', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const ctx = await loadRecipeWorkbenchContext(req.tdb);
    const totalProducts = ctx.products.length;
    const resaleWithRecipe = ctx.products.filter((p) => p.resaleWithRecipe).length;
    const withRecipe = ctx.products.filter((p) => p.hasRecipe && !p.resaleWithRecipe).length;
    const resale = ctx.products.filter((p) => p.isResale).length + resaleWithRecipe;
    const withoutRecipe = totalProducts - withRecipe - resale;
    const alertsCount = ctx.products.filter((p) => p.alerts.some((a) => a.severity === 'error')).length;
    res.json({
      coverage: {
        totalProducts,
        withRecipe,
        resale,
        resaleWithRecipe,
        withoutRecipe,
        coveragePercent: totalProducts > 0 ? Number((((withRecipe + resale) / totalProducts) * 100).toFixed(1)) : 0,
        alertsCount,
      },
      categories: ctx.categories,
      components: ctx.components,
      products: ctx.products,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/recipes/auto-suggest', async (req, res, next) => {
  try {
    const onlyWithoutRecipe = req.body?.onlyWithoutRecipe !== false;
    const categoryId = req.body?.categoryId ? Number(req.body.categoryId) : 0;
    const requestedIds = Array.isArray(req.body?.productIds)
      ? new Set(req.body.productIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))
      : null;
    const useAi = Boolean(req.body?.useAi);
    const reanalyzeExisting = Boolean(req.body?.reanalyzeExisting);

    // La IA sólo corre sobre productos nombrados, nunca sobre "todo lo que haya".
    if (useAi && !(requestedIds?.size && requestedIds.size <= AI_BATCH_MAX)) {
      return res.status(400).json({ error: `Elige qué productos analizar con IA (máximo ${AI_BATCH_MAX} por consulta). Recarga la página si el botón no indica cuántos.` });
    }

    const ctx = await loadRecipeWorkbenchContext(req.tdb);
    let targetProducts = ctx.products;
    if (requestedIds && requestedIds.size) {
      targetProducts = targetProducts.filter((p) => requestedIds.has(p.id));
    } else {
      if (onlyWithoutRecipe) targetProducts = targetProducts.filter((p) => !p.hasRecipe && !p.isResale);
      if (categoryId > 0) targetProducts = targetProducts.filter((p) => p.categoryId === categoryId);
    }

    const existingSaved = [];
    const needsAutoSuggest = [];
    const savedResale = [];
    const savedResaleRecipe = [];
    for (const p of targetProducts) {
      if (p.isResale) {
        savedResale.push(p);
      } else if (p.resaleWithRecipe) {
        // Reventa con receta confirmada: no se vuelve a adivinar ni a sustituir con reglas o IA.
        savedResaleRecipe.push(p);
      } else if (!reanalyzeExisting && p.hasRecipe && Array.isArray(p.recipeItems) && p.recipeItems.length > 0) {
        existingSaved.push(p);
      } else {
        needsAutoSuggest.push(p);
      }
    }

    const generated = suggestRecipesForCatalog(needsAutoSuggest, ctx.components, ctx.recipeGraph);
    let aiMeta = { usedAi: false, aiNote: reanalyzeExisting ? 'Motor inteligente de reglas aplicado (listo para guardar o sustituir).' : 'Recetas actuales cargadas.' };
    // Los artículos de reventa no necesitan IA: no se mandan ni se pagan.
    const aiTargets = generated.filter((row) => !row.resale);
    if (useAi && aiTargets.length) {
      const productsById = new Map(ctx.products.map((p) => [p.id, p]));
      aiMeta = await enrichSuggestionsWithAi(aiTargets, productsById, ctx.components, ctx.componentMap, ctx.recipeGraph);
    } else if (!reanalyzeExisting && !existingSaved.length) {
      aiMeta = { usedAi: false, aiNote: 'Motor inteligente de reglas aplicado.' };
    }

    // Annotate re-analyzed products that already had an existing recipe so UI shows they will replace the previous recipe
    const prodMapAll = new Map(ctx.products.map((p) => [p.id, p]));
    for (const row of generated) {
      const orig = prodMapAll.get(row.productId);
      if (orig?.hasRecipe) {
        row.hasExistingRecipe = true;
        row.replacesExisting = true;
        row.previousCount = orig.recipeCount || orig.recipeItems?.length || 0;
      }
    }

    const savedRows = existingSaved.map((p) => {
      const items = p.recipeItems.map((it) => {
        const comp = ctx.componentMap.get(Number(it.componentId));
        return {
          componentId: Number(it.componentId),
          componentName: it.componentName || comp?.name || `#${it.componentId}`,
          itemType: it.itemType || comp?.itemType || 'product',
          unit: it.unit || comp?.unit || 'pcs',
          unitCost: comp ? comp.unitCost : it.unitCost,
          quantity: n(it.quantity),
          deductFull: Boolean(it.deductFull),
          reason: it.notes || 'Guardado en receta',
          needsQtyReview: false,
          saved: true,
        };
      });
      const guardrails = evaluateRecipeGuardrails({
        product: p,
        draftItems: items,
        componentMap: ctx.componentMap,
        recipeGraph: ctx.recipeGraph,
      });
      return {
        productId: p.id,
        productName: p.name,
        categoryId: p.categoryId,
        categoryName: p.categoryName,
        missingDetails: [],
        hasExistingRecipe: true,
        confidence: guardrails.alerts.some((a) => a.severity === 'error') ? 'review' : 'saved',
        items,
        missingComponents: [],
        source: 'saved',
        ...guardrails,
      };
    });

    const resaleRecipeRows = savedResaleRecipe.map((p) => {
      const items = p.recipeItems.map((it) => {
        const comp = ctx.componentMap.get(Number(it.componentId));
        return {
          componentId: Number(it.componentId),
          componentName: it.componentName || comp?.name || `#${it.componentId}`,
          itemType: it.itemType || comp?.itemType || 'product',
          unit: it.unit || comp?.unit || 'pcs',
          unitCost: comp ? comp.unitCost : it.unitCost,
          quantity: n(it.quantity),
          deductFull: Boolean(it.deductFull),
          reason: it.notes || 'Insumo extra guardado',
          needsQtyReview: false,
          saved: true,
        };
      });
      const guardrails = evaluateRecipeGuardrails({
        product: p,
        draftItems: items,
        componentMap: ctx.componentMap,
        recipeGraph: ctx.recipeGraph,
        resaleBaseCost: p.resaleBaseCost ?? 0,
      });
      return {
        productId: p.id,
        productName: p.name,
        categoryId: p.categoryId,
        categoryName: p.categoryName,
        missingDetails: [],
        missingComponents: [],
        hasExistingRecipe: true,
        confidence: guardrails.alerts.some((a) => a.severity === 'error') ? 'review' : 'saved',
        items,
        source: 'saved',
        resale: {
          saved: true,
          withRecipe: true,
          baseCost: p.resaleBaseCost ?? 0,
          signals: ['Reventa con insumos extra'],
        },
        ...guardrails,
      };
    });

    const resaleRows = savedResale.map((p) => ({
      productId: p.id,
      productName: p.name,
      categoryId: p.categoryId,
      categoryName: p.categoryName,
      missingDetails: [],
      missingComponents: [],
      hasExistingRecipe: false,
      confidence: 'saved',
      items: [],
      source: 'saved',
      resale: { saved: true, signals: ['Confirmado como el mismo artículo (reventa)'] },
      ...evaluateResaleCost(p),
    }));

    const byPid = new Map([
      ...resaleRows.map((r) => [r.productId, r]),
      ...resaleRecipeRows.map((r) => [r.productId, r]),
      ...savedRows.map((r) => [r.productId, r]),
      ...generated.map((r) => [r.productId, r]),
    ]);
    const suggestions = targetProducts.map((p) => byPid.get(p.id)).filter(Boolean);

    res.json({
      ...aiMeta,
      stats: {
        analyzed: suggestions.length,
        saved: suggestions.filter((s) => s.confidence === 'saved').length,
        high: suggestions.filter((s) => s.confidence === 'high').length,
        review: suggestions.filter((s) => s.confidence === 'review').length,
        missing: suggestions.filter((s) => s.confidence === 'missing').length,
      },
      suggestions,
    });
  } catch (error) {
    next(error);
  }
});

// Marca (o quita la marca de) artículos de reventa: lo que se compra y se vende tal cual.
router.post('/recipes/resale', async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.productIds) ? req.body.productIds : [];
    if (!ids.length) return res.status(400).json({ error: 'Elige al menos un producto' });
    if (ids.length > 500) return res.status(400).json({ error: 'Máximo 500 productos por lote' });
    const on = req.body?.resale !== false;
    await ensureResaleSchema(req.tdb);
    const result = await req.tdb.tx(async (tx) => {
      const out = await setResale(tx, ids, on, req.user?.username || 'admin');
      // Quitar la marca a una reventa con extras la deja como receta normal: su costo
      // ya no incluye la compra del artículo.
      if (!on && out.hadExtras?.length) {
        await recalculateAffectedRecipeCosts(tx, out.hadExtras, out.hadExtras, {
          referenceLabel: 'Reventa sin marca',
          notes: 'Se quitó la marca de reventa: el costo es la suma de la receta',
          actor: req.user?.username || 'admin',
        });
      }
      return out;
    });
    res.json({ ok: true, resale: on, changed: result.changed, skipped: result.skipped });
  } catch (error) {
    next(error);
  }
});

router.post('/recipes/bulk-save', async (req, res, next) => {
  try {
    await ensureResaleSchema(req.tdb);
    const recipes = Array.isArray(req.body?.recipes) ? req.body.recipes : [];
    if (!recipes.length) return res.status(400).json({ error: 'Envía al menos una receta para guardar' });
    if (recipes.length > 200) return res.status(400).json({ error: 'Máximo 200 recetas por lote' });

    const result = await req.tdb.tx(async (tx) => {
      // Order base products before combos that reference products in the same batch
      const batchByPid = new Map();
      // Reventa (con o sin extras): el propio artículo sigue descontando su inventario.
      const resalePids = new Set();
      for (const entry of recipes) {
        const pid = Number(entry?.productId ?? entry?.product_id ?? 0);
        if (!Number.isInteger(pid) || pid <= 0) {
          throw Object.assign(new Error('productId inválido en lote de recetas'), { statusCode: 400 });
        }
        batchByPid.set(pid, Array.isArray(entry.items) ? entry.items : []);
        if (entry.resale === true) resalePids.add(pid);
      }

      // Topological sort within batch so base products update before combos referencing them
      const orderedPids = [];
      const visited = new Set();
      const visiting = new Set();
      const visit = (pid) => {
        if (visited.has(pid)) return;
        if (visiting.has(pid)) {
          throw Object.assign(new Error('Se detectó una referencia circular dentro del lote de recetas'), { statusCode: 400 });
        }
        visiting.add(pid);
        for (const item of batchByPid.get(pid) || []) {
          const cid = Number(item?.componentId ?? item?.component_id ?? 0);
          if (batchByPid.has(cid)) visit(cid);
        }
        visiting.delete(pid);
        visited.add(pid);
        orderedPids.push(pid);
      };
      for (const pid of batchByPid.keys()) visit(pid);

      // Una receta normal reemplaza la marca de reventa (antes de guardar, para que su
      // costo sea sólo la suma de la receta).
      await clearResale(tx, orderedPids.filter((pid) => !resalePids.has(pid)));

      const saved = [];
      const updatedCostIds = new Set();
      const resaleStates = await loadResaleStates(tx);
      for (const pid of orderedPids) {
        const items = batchByPid.get(pid);
        const isResale = resalePids.has(pid);
        if (isResale && !items.length && !resaleStates.get(pid)?.withRecipe) {
          // Reventa simple: sólo queda la marca; no se toca ninguna receta existente.
          await setResale(tx, [pid], true, req.user?.username || 'admin');
          saved.push({ productId: pid });
          continue;
        }
        // La marca con extras fija el costo de compra aparte antes de guardar los extras.
        if (isResale && items.length) await prepareResaleRecipe(tx, pid, req.user?.username || 'admin');
        const { details, affectedProducts } = await saveProductRecipe(
          tx,
          pid,
          items,
          req.user?.username || 'admin'
        );
        // Sin extras sigue siendo reventa simple.
        if (isResale && !items.length) await setResale(tx, [pid], true, req.user?.username || 'admin');
        saved.push(details);
        for (const row of affectedProducts || []) updatedCostIds.add(Number(row.productId));
      }

      return { savedCount: saved.length, updatedCostsCount: updatedCostIds.size, saved };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.post('/recipes/bulk-add-component', async (req, res, next) => {
  try {
    const productIds = [...new Set((Array.isArray(req.body?.productIds) ? req.body.productIds : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0))];
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const mode = req.body?.mode === 'replace_component' ? 'replace_component' : 'add';

    if (!productIds.length) return res.status(400).json({ error: 'Selecciona al menos un producto' });
    if (!items.length) return res.status(400).json({ error: 'Agrega al menos un insumo o producto' });

    const cleanAdd = [];
    for (const row of items) {
      const componentId = Number(row?.componentId ?? row?.component_id ?? 0);
      const quantity = n(row?.quantity ?? row?.qty ?? 0);
      const notes = String(row?.notes || '').trim().slice(0, 160);
      if (!Number.isInteger(componentId) || componentId <= 0) {
        return res.status(400).json({ error: 'Componente inválido' });
      }
      if (quantity <= 0 || quantity > 999999) {
        return res.status(400).json({ error: 'La cantidad debe ser mayor a cero' });
      }
      cleanAdd.push({ componentId, quantity, notes });
    }

    const result = await req.tdb.tx(async (tx) => {
      const summaries = await listRecipeSummaries(tx, productIds);
      const resaleMarks = await loadResaleStates(tx);
      const saved = [];
      for (const pid of productIds) {
        const current = summaries.get(pid)?.items || [];
        const merged = new Map(current.map((it) => [Number(it.componentId), {
          componentId: Number(it.componentId),
          quantity: n(it.quantity),
          notes: it.notes || '',
          deductFull: Boolean(it.deductFull),
        }]));
        for (const add of cleanAdd) {
          if (add.componentId === pid) continue;
          const existing = merged.get(add.componentId);
          if (existing) {
            existing.quantity = mode === 'replace_component' ? add.quantity : n(existing.quantity + add.quantity);
            if (add.notes) existing.notes = add.notes;
          } else {
            merged.set(add.componentId, { ...add });
          }
        }
        // Un artículo de reventa recibe el insumo como extra: sigue descontando su propio inventario.
        const mark = resaleMarks.get(pid);
        if (mark && (mark.withRecipe || !current.length) && merged.size) {
          await prepareResaleRecipe(tx, pid, req.user?.username || 'admin');
        }
        const { details } = await saveProductRecipe(tx, pid, [...merged.values()], req.user?.username || 'admin');
        saved.push(details);
      }
      return { updatedCount: saved.length, saved };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.post('/recipes/clone', async (req, res, next) => {
  try {
    const sourceProductId = Number(req.body?.sourceProductId || 0);
    const targetProductIds = [...new Set((Array.isArray(req.body?.targetProductIds) ? req.body.targetProductIds : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0 && id !== sourceProductId))];
    const multiplier = n(req.body?.multiplier ?? 1);
    const mode = req.body?.mode === 'merge' ? 'merge' : 'replace';
    const extraItems = Array.isArray(req.body?.extraItems) ? req.body.extraItems : [];

    if (!Number.isInteger(sourceProductId) || sourceProductId <= 0) {
      return res.status(400).json({ error: 'Selecciona el producto origen con receta' });
    }
    if (!targetProductIds.length) {
      return res.status(400).json({ error: 'Selecciona al menos un producto destino' });
    }
    if (multiplier <= 0 || multiplier > 100) {
      return res.status(400).json({ error: 'El multiplicador debe ser mayor a 0 y máximo 100' });
    }

    const result = await req.tdb.tx(async (tx) => {
      const summaries = await listRecipeSummaries(tx, [sourceProductId, ...targetProductIds]);
      const sourceItems = summaries.get(sourceProductId)?.items || [];
      if (!sourceItems.length) {
        throw Object.assign(new Error('El producto origen no tiene insumos configurados en su receta'), { statusCode: 400 });
      }

      const scaledSource = sourceItems.map((it) => ({
        componentId: Number(it.componentId),
        quantity: n(it.quantity * multiplier),
        notes: it.notes || '',
        deductFull: Boolean(it.deductFull),
      }));

      const extras = extraItems
        .map((row) => ({
          componentId: Number(row?.componentId ?? row?.component_id ?? 0),
          quantity: n(row?.quantity ?? row?.qty ?? 0),
          notes: String(row?.notes || '').trim().slice(0, 160),
        }))
        .filter((row) => Number.isInteger(row.componentId) && row.componentId > 0 && row.quantity > 0);

      const saved = [];
      for (const targetId of targetProductIds) {
        const baseList = mode === 'merge'
          ? (summaries.get(targetId)?.items || []).map((it) => ({
              componentId: Number(it.componentId),
              quantity: n(it.quantity),
              notes: it.notes || '',
              deductFull: Boolean(it.deductFull),
            }))
          : [];
        const combined = [...baseList, ...scaledSource, ...extras].filter((it) => it.componentId !== targetId);
        const { details } = await saveProductRecipe(tx, targetId, combined, req.user?.username || 'admin');
        saved.push(details);
      }
      return { clonedCount: saved.length, saved };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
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
    const skipStockDineIn = flagValue(req.body?.skipStockDineIn ?? req.body?.skip_stock_dine_in);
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
         (name, description, price, unit_cost, active, pos_active, item_type, supply_category, stock_unit, min_stock, supply_active, barcode, skip_stock_dine_in)
         VALUES ($1, $2, 0, $3, 0, 0, 'supply', $4, $5, $6, $7, $8, $9)
         RETURNING id`,
        [name, description, preciseCost(unitCost), supplyCategory, stockUnit, n(minStock), active, barcode, skipStockDineIn]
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
      const skipRaw = req.body?.skipStockDineIn ?? req.body?.skip_stock_dine_in;
      const skipStockDineIn = skipRaw === undefined ? (Number(existing.skip_stock_dine_in) === 1 ? 1 : 0) : flagValue(skipRaw);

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
             skip_stock_dine_in = $10,
             active = 0, pos_active = 0, price = 0
         WHERE id = $9`,
        [name, description, supplyCategory, stockUnit, nextCost, n(minStock), active, barcode, id, skipStockDineIn]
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
