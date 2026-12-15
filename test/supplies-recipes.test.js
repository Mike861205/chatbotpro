const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  detectRecipeCycle,
  expandProductRecipe,
  expandSaleItemsWithGraph,
  recalculateAffectedRecipeCosts,
  normalizeStockUnit,
  normalizeSupplyCategory,
} = require('../src/utils/recipes');
const { computeWeightedAverageCost, formatCostFormula } = require('../src/utils/costing');
const { applyBranchSaleStock, restoreBranchSaleStock } = require('../src/utils/branchStock');
const { MODULES, MODULE_KEYS } = require('../src/utils/modules');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('expande receta de combo con insumos y producto terminado (2 papas con pollo + coca 1L) y suma ventas directas', () => {
  // IDs:
  // 50 = 2 PAPAS CON POLLO CHICO + COCA 1 LITRO (producto combo)
  // 20 = Coca 1 Litro (producto terminado sin receta)
  // 101 = Plato chico (insumo)
  // 102 = Pollo congelado kg (insumo)
  // 103 = Papa congelada kg (insumo)
  const graph = new Map([
    [50, [
      { componentId: 101, quantity: 2 },
      { componentId: 102, quantity: 0.4 },
      { componentId: 103, quantity: 0.3 },
      { componentId: 20, quantity: 1 },
    ]],
  ]);

  // Venta: 3 combos (#50) + 2 Cocas 1L directas (#20)
  const deltas = expandSaleItemsWithGraph(graph, [
    { id: 50, qty: 3 },
    { id: 20, qty: 2 },
  ]);

  assert.equal(deltas.has(50), false, 'el platillo con receta no se descuenta a sí mismo');
  assert.equal(deltas.get(101), 6, '3 combos × 2 platos chicos = 6 platos');
  assert.equal(deltas.get(102), 1.2, '3 combos × 0.4 kg pollo = 1.2 kg');
  assert.equal(deltas.get(103), 0.9, '3 combos × 0.3 kg papas = 0.9 kg');
  assert.equal(deltas.get(20), 5, '3 cocas en combo + 2 cocas directas = 5 cocas');
});

test('expande recetas anidadas (combo que contiene otro platillo con receta) sin duplicar ni ciclar', () => {
  // 60 = Combo Familiar = 2 × Papas con Pollo Individual (#40) + 1 × Coca 2L (#21)
  // 40 = Papas con Pollo Individual = 1 × Plato chico (#101) + 0.25 × Pollo (#102) + 0.2 × Papas (#103)
  const graph = new Map([
    [40, [
      { componentId: 101, quantity: 1 },
      { componentId: 102, quantity: 0.25 },
      { componentId: 103, quantity: 0.2 },
    ]],
    [60, [
      { componentId: 40, quantity: 2 },
      { componentId: 21, quantity: 1 },
    ]],
  ]);

  const expanded = expandProductRecipe(60, graph);
  const byId = new Map(expanded.map((row) => [row.productId, row.quantity]));
  assert.equal(byId.get(101), 2);
  assert.equal(byId.get(102), 0.5);
  assert.equal(byId.get(103), 0.4);
  assert.equal(byId.get(21), 1);
  assert.equal(byId.has(40), false);
});

test('detectRecipeCycle bloquea autoreferencia y ciclos indirectos entre recetas', () => {
  const graph = new Map([
    [10, [{ componentId: 20, quantity: 1 }]],
    [20, [{ componentId: 30, quantity: 2 }]],
  ]);

  assert.equal(detectRecipeCycle(graph, 10, [{ componentId: 10, quantity: 1 }]), true);
  assert.equal(detectRecipeCycle(graph, 30, [{ componentId: 10, quantity: 1 }]), true);
  assert.equal(detectRecipeCycle(graph, 30, [{ componentId: 99, quantity: 1 }]), false);
});

test('respeta el snapshot inmutable stockDeductions al cancelar una venta aunque la receta cambie después', () => {
  // Receta actual ya cambió a 0.6 kg pollo, pero la venta histórica guardó snapshot con 0.4 kg
  const currentGraph = new Map([
    [50, [
      { componentId: 101, quantity: 2 },
      { componentId: 102, quantity: 0.6 },
    ]],
  ]);
  const historicalSaleItems = [
    {
      id: 50,
      qty: 2,
      stockDeductions: [
        { id: 101, qty: 2 },
        { id: 102, qty: 0.4 },
        { id: 20, qty: 1 },
      ],
    },
  ];

  const restored = expandSaleItemsWithGraph(currentGraph, historicalSaleItems);
  assert.equal(restored.get(101), 4);
  assert.equal(restored.get(102), 0.8, 'debe reponer 0.8 kg del snapshot, no 1.2 kg de la receta editada');
  assert.equal(restored.get(20), 2);
});

test('recalculateAffectedRecipeCosts recalcula costo del platillo y propaga hacia combos padres', async () => {
  // 101 Plato chico = $3.50, 102 Pollo = $95.00, 103 Papas = $42.00, 20 Coca 1L = $18.00
  // 50 Combo (2 platos + 0.4 pollo + 0.3 papas + 1 coca) = 7 + 38 + 12.6 + 18 = $75.60
  // 60 Mega Combo (2 × Combo #50) = $151.20
  const costUpdates = [];
  const tx = {
    async all(sql) {
      if (sql.includes('FROM {s}.product_recipe_items')) {
        return [
          { product_id: 50, component_id: 101, quantity: 2 },
          { product_id: 50, component_id: 102, quantity: 0.4 },
          { product_id: 50, component_id: 103, quantity: 0.3 },
          { product_id: 50, component_id: 20, quantity: 1 },
          { product_id: 60, component_id: 50, quantity: 2 },
        ];
      }
      if (sql.includes('FROM {s}.products')) {
        return [
          { id: 101, name: 'Plato chico', unit_cost: 3.5 },
          { id: 102, name: 'Pollo congelado', unit_cost: 95 },
          { id: 103, name: 'Papa congelada', unit_cost: 42 },
          { id: 20, name: 'Coca 1 Litro', unit_cost: 18 },
          { id: 50, name: '2 Papas con pollo + Coca 1L', unit_cost: 60 },
          { id: 60, name: 'Mega Combo x2', unit_cost: 120 },
        ];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    async run(sql, params) {
      if (sql.includes('UPDATE {s}.products SET unit_cost')) {
        costUpdates.push({ id: params[1], unitCost: params[0] });
      }
      return { rowCount: 1 };
    },
  };

  const result = await recalculateAffectedRecipeCosts(tx, [102]);
  assert.equal(result.length, 2);
  assert.deepEqual(costUpdates, [
    { id: 50, unitCost: 75.6 },
    { id: 60, unitCost: 151.2 },
  ]);
});

test('applyBranchSaleStock y restoreBranchSaleStock descuentan y reponen los insumos de la receta en branch_inventory', async () => {
  const stock = new Map([
    [101, 50],
    [102, 10],
    [103, 10],
    [20, 24],
  ]);
  const tx = {
    inTransaction: true,
    async get(sql) {
      if (sql.includes("key='branch_inventory_initialized_at'")) return { value: '2026-12-14T00:00:00Z' };
      throw new Error(`Unexpected get: ${sql}`);
    },
    async all(sql) {
      if (sql.includes('FROM {s}.product_recipe_items')) {
        return [
          { product_id: 50, component_id: 101, quantity: 2, notes: '' },
          { product_id: 50, component_id: 102, quantity: 0.4, notes: '' },
          { product_id: 50, component_id: 103, quantity: 0.3, notes: '' },
          { product_id: 50, component_id: 20, quantity: 1, notes: '' },
        ];
      }
      throw new Error(`Unexpected all: ${sql}`);
    },
    async run(sql, params) {
      if (sql.includes('INSERT INTO {s}.branch_inventory')) {
        const [, productId, delta] = params;
        stock.set(productId, Number(((stock.get(productId) || 0) + delta).toFixed(4)));
      }
      return { rowCount: 1 };
    },
  };

  const applied = await applyBranchSaleStock(tx, 1, [{ id: 50, qty: 2 }]);
  assert.equal(applied, true);
  assert.equal(stock.get(101), 46);
  assert.equal(stock.get(102), 9.2);
  assert.equal(stock.get(103), 9.4);
  assert.equal(stock.get(20), 22);
  assert.equal(stock.has(50), false);

  const restored = await restoreBranchSaleStock(tx, 1, [{ id: 50, qty: 2 }]);
  assert.equal(restored, true);
  assert.equal(stock.get(101), 50);
  assert.equal(stock.get(102), 10);
  assert.equal(stock.get(103), 10);
  assert.equal(stock.get(20), 24);
});

test('normaliza unidades y categorías de insumos correctamente', () => {
  assert.equal(normalizeStockUnit('kg'), 'kg');
  assert.equal(normalizeStockUnit('litro'), 'L');
  assert.equal(normalizeStockUnit('pieza'), 'pcs');
  assert.equal(normalizeStockUnit('porcion'), 'porcion');
  assert.equal(normalizeSupplyCategory('Congelados'), 'Congelados');
  assert.equal(normalizeSupplyCategory(''), 'Otros insumos');
});

test('módulo Insumos y recetas están integrados en rutas, permisos, sidebar y vistas del panel', () => {
  assert.ok(MODULE_KEYS.has('insumos'));
  assert.ok(MODULES.some(([key, label]) => key === 'insumos' && label === 'Insumos'));

  const server = read('server.js');
  const appHtml = read('public', 'app.html');
  const appJs = read('public', 'js', 'app.js');
  const insumosJs = read('public', 'js', 'insumos.js');
  const productsRoute = read('src', 'routes', 'products.js');
  const inventoryRoute = read('src', 'routes', 'inventory.js');
  const purchasesRoute = read('src', 'routes', 'purchases.js');
  const costsRoute = read('src', 'routes', 'costs.js');

  assert.match(server, /app\.use\('\/api\/supplies', require\('\.\/src\/routes\/supplies'\)\)/);
  assert.match(appHtml, /href="#insumos" data-view="insumos" data-color="amber"/);
  assert.match(appHtml, /id="view-insumos"/);
  assert.match(appHtml, /id="supplyModal"/);
  assert.match(appHtml, /<select id="supplyCategory"/);
  assert.match(appHtml, /id="supplyCategoryCustom"/);
  assert.match(appHtml, /id="supplyBranchStocksList"/);
  assert.match(appHtml, /id="prodRecipeTab"/);
  assert.match(appHtml, /id="prodTabRecipe"/);
  assert.match(appHtml, /id="invTypeFilter"/);
  assert.match(appHtml, /id="branchStockType"/);
  assert.match(appHtml, /\/static\/js\/insumos\.js/);

  const suppliesRoute = read('src', 'routes', 'supplies.js');
  assert.match(suppliesRoute, /initialStocks/);
  assert.match(suppliesRoute, /branchesAssigned/);

  assert.match(appJs, /insumos:\s*\['Insumos'/);
  assert.match(appJs, /insumos:\s*\(\)\s*=>\s*window\.loadInsumos\?\.\(\)/);
  assert.match(appJs, /saveProductRecipeFromModal/);
  assert.match(insumosJs, /\/api\/supplies\/components/);
  assert.match(insumosJs, /\/api\/products\/\$\{pid\}\/recipe/);

  assert.match(productsRoute, /WHERE COALESCE\(p\.item_type, 'product'\) = 'product'/);
  assert.match(productsRoute, /router\.put\('\/:id\/recipe'/);
  assert.match(inventoryRoute, /expandSaleItemsWithGraph/);
  assert.match(inventoryRoute, /recalculateAffectedRecipeCosts/);
  assert.match(purchasesRoute, /recalculateAffectedRecipeCosts/);
  assert.match(costsRoute, /recalculateAffectedRecipeCosts/);
  assert.match(appHtml, /id="costBreakdownModal"/);
  assert.match(costsRoute, /router\.get\('\/products\/:id\/breakdown'/);
  assert.match(insumosJs, /openCostBreakdownModal/);
});

test('Costo Promedio Ponderado Móvil (NIF C-4): $20 -> sube a $25 -> baja a $15 pondera existencias remanentes', () => {
  // Semana 1: stock 0 -> entran 10 a $20 => CPP = $20.00
  const s1 = computeWeightedAverageCost({ previousStock: 0, previousCost: 0, entryQuantity: 10, entryCost: 20 });
  assert.equal(s1.newCost, 20);
  assert.equal(s1.newStock, 10);
  assert.equal(s1.method, 'new_lot_from_zero_stock');

  // Se venden 6 a costo $20 (salidas no cambian CPP; quedan 4 unidades valuadas a $20 = $80)
  // Semana 2: entran 10 a $25 ($250) => ($80 + $250) / 14 = $23.5714
  const s2 = computeWeightedAverageCost({ previousStock: 4, previousCost: s1.newCost, entryQuantity: 10, entryCost: 25 });
  assert.equal(s2.newStock, 14);
  assert.equal(s2.newCost, 23.5714);
  assert.equal(s2.method, 'weighted_average');
  assert.match(formatCostFormula(s2), /\(4 × \$20\.00 \+ 10 × \$25\.00\) ÷ 14 = \$23\.5714/);

  // Se venden 4 (quedan 10 a $23.5714 = $235.714)
  // Semana 3: baja el precio y entran 10 a $15 ($150) => ($235.714 + $150) / 20 = $19.2857
  const s3 = computeWeightedAverageCost({ previousStock: 10, previousCost: s2.newCost, entryQuantity: 10, entryCost: 15 });
  assert.equal(s3.newStock, 20);
  assert.equal(s3.newCost, 19.2857);
  assert.equal(s3.method, 'weighted_average');
});

test('stock previo sin valuar ($0) no diluye a la mitad el costo de la primera compra real', () => {
  const res = computeWeightedAverageCost({ previousStock: 100, previousCost: 0, entryQuantity: 100, entryCost: 3 });
  assert.equal(res.newCost, 3);
  assert.equal(res.newStock, 200);
  assert.equal(res.method, 'initial_valuation');
});

test('si el stock llegó a 0 o negativo, el nuevo lote adopta el costo real de la nueva compra', () => {
  const res = computeWeightedAverageCost({ previousStock: -3, previousCost: 20, entryQuantity: 10, entryCost: 25 });
  assert.equal(res.previousStock, 0);
  assert.equal(res.newStock, 10);
  assert.equal(res.newCost, 25);
  assert.equal(res.method, 'new_lot_from_zero_stock');
});
