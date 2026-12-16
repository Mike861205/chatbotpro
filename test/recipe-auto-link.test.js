const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseSegmentQuantity,
  suggestRecipesForCatalog,
  evaluateRecipeGuardrails,
  buildComponentIndex,
} = require('../src/utils/recipeAutoLink');

const suppliesRouteJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'supplies.js'), 'utf8');
const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const recipeBulkJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'recipe-bulk.js'), 'utf8');

test('parseSegmentQuantity extracts exact inventory multipliers for combos, 3x2/2x1 promos and piece counts', () => {
  const combo = parseSegmentQuantity('2 papas con pollo mediano');
  assert.equal(combo.multiplier, 2);
  assert.equal(combo.promoRatio, null);

  const promo3x2 = parseSegmentQuantity('3x2 burguer');
  assert.equal(promo3x2.multiplier, 3);
  assert.equal(promo3x2.promoRatio, '3x2');
  assert.ok(promo3x2.tokens.includes('hamburguesa'));

  const promo2x1 = parseSegmentQuantity('2x1 boneles');
  assert.equal(promo2x1.multiplier, 2);
  assert.equal(promo2x1.promoRatio, '2x1');
  assert.ok(promo2x1.tokens.includes('boneless'));

  const wings = parseSegmentQuantity('alitas 12 pza');
  assert.equal(wings.pieceCount, 12);
});

test('autolinks "2 PAPAS CON POLLO MEDIANO + COCA 1 LITRO" using base recipe + beverage and expands leaf deductions', () => {
  const components = [
    { id: 101, name: 'plato mediano', itemType: 'supply', supplyCategory: 'Desechables y Empaques', unit: 'pcs', unitCost: 3 },
    { id: 102, name: 'Pollo congelado', itemType: 'supply', supplyCategory: 'Congelados', unit: 'kg', unitCost: 90 },
    { id: 103, name: 'Papa francesa', itemType: 'supply', supplyCategory: 'Congelados', unit: 'kg', unitCost: 45 },
    { id: 201, name: 'Papas con pollo mediano', itemType: 'product', unit: 'pcs', unitCost: 43.5, hasRecipe: true },
    { id: 202, name: 'Coca 1 Litro', itemType: 'product', unit: 'pcs', unitCost: 22, hasRecipe: false },
    { id: 203, name: 'Hamburguesa clásica', itemType: 'product', unit: 'pcs', unitCost: 35, hasRecipe: true },
    { id: 204, name: 'Boneless', itemType: 'product', unit: 'pcs', unitCost: 40, hasRecipe: true },
  ];

  // Base recipe for Papas con pollo mediano (201)
  const recipeGraph = new Map([
    [201, [
      { componentId: 101, quantity: 1 },
      { componentId: 102, quantity: 0.25 },
      { componentId: 103, quantity: 0.3 },
    ]],
  ]);

  const productsToSuggest = [
    { id: 301, name: '2 PAPAS CON POLLO MEDIANO + COCA 1 LITRO', price: 398, categoryId: 1, categoryName: 'PAPAS CON POLLO' },
    { id: 302, name: '3X2 BURGUER', price: 240, categoryId: 2, categoryName: 'HAMBURGUESAS' },
    { id: 303, name: '2X1 BONELES', price: 180, categoryId: 3, categoryName: 'BONELESS' },
    { id: 304, name: '2 PAPAS CON POLLO MEDIANO + COCA 2 LITROS GRATIS', price: 420, categoryId: 1, categoryName: 'PAPAS CON POLLO' },
  ];

  const suggestions = suggestRecipesForCatalog(productsToSuggest, components, recipeGraph);

  // 1) Combo 2 papas mediano + coca 1L -> high confidence nested recipe!
  const sCombo = suggestions.find((s) => s.productId === 301);
  assert.equal(sCombo.confidence, 'high');
  assert.equal(sCombo.items.find((i) => i.componentId === 201)?.quantity, 2);
  assert.equal(sCombo.items.find((i) => i.componentId === 202)?.quantity, 1);
  assert.equal(sCombo.draftCost, 109); // 2*43.5 + 22
  // Leaf deductions must expand base recipe ×2 + Coca 1L!
  assert.equal(sCombo.expandedDeductions.find((d) => d.componentId === 101)?.quantity, 2);
  assert.equal(sCombo.expandedDeductions.find((d) => d.componentId === 102)?.quantity, 0.5);
  assert.equal(sCombo.expandedDeductions.find((d) => d.componentId === 103)?.quantity, 0.6);
  assert.equal(sCombo.expandedDeductions.find((d) => d.componentId === 202)?.quantity, 1);

  // 2) 3X2 BURGUER -> deducts 3 burgers!
  const s3x2 = suggestions.find((s) => s.productId === 302);
  assert.equal(s3x2.confidence, 'high');
  assert.equal(s3x2.items.find((i) => i.componentId === 203)?.quantity, 3);

  // 3) 2X1 BONELES -> deducts 2 boneless!
  const s2x1 = suggestions.find((s) => s.productId === 303);
  assert.equal(s2x1.confidence, 'high');
  assert.equal(s2x1.items.find((i) => i.componentId === 204)?.quantity, 2);

  // 4) Missing Coca 2 Litros is explicitly flagged in missingComponents!
  const sMissing = suggestions.find((s) => s.productId === 304);
  assert.equal(sMissing.confidence, 'review');
  assert.ok(sMissing.missingComponents.some((m) => m.includes('coca 2l')));
});

test('direct supply matching flags weight supplies (kg) for user review while matching exact packaging counts', () => {
  const components = [
    { id: 101, name: 'plato chico', itemType: 'supply', supplyCategory: 'Desechables y Empaques', unit: 'pcs', unitCost: 2 },
    { id: 102, name: 'Pollo', itemType: 'supply', supplyCategory: 'Carnes y Pollo', unit: 'kg', unitCost: 90 },
    { id: 103, name: 'Papas', itemType: 'supply', supplyCategory: 'Congelados', unit: 'kg', unitCost: 40 },
    { id: 202, name: 'Coca 1 Litro', itemType: 'product', unit: 'pcs', unitCost: 22 },
  ];

  const [suggestion] = suggestRecipesForCatalog(
    [{ id: 401, name: '2 PAPAS CON POLLO CHICO + COCA 1 LITRO', price: 278 }],
    components,
    new Map()
  );

  assert.equal(suggestion.items.find((i) => i.componentId === 101)?.quantity, 2);
  assert.equal(suggestion.items.find((i) => i.componentId === 202)?.quantity, 1);
  assert.equal(suggestion.items.find((i) => i.componentId === 102)?.needsQtyReview, true);
  assert.equal(suggestion.confidence, 'review');
});

test('99.9% guardrails catch kg-vs-g mistakes, cost > price, $0 components, and cycles', () => {
  const indexed = buildComponentIndex([
    { id: 10, name: 'Pollo', itemType: 'supply', unit: 'kg', unitCost: 100 },
    { id: 11, name: 'Aderezo', itemType: 'supply', unit: 'pcs', unitCost: 0 },
  ]);
  const compMap = new Map(indexed.map((c) => [c.id, c]));

  const badWeight = evaluateRecipeGuardrails({
    product: { id: 50, name: 'Papas con pollo', price: 150 },
    draftItems: [
      { componentId: 10, quantity: 250 }, // user typed 250 instead of 0.250 kg!
      { componentId: 11, quantity: 1 },
    ],
    componentMap: compMap,
    recipeGraph: new Map(),
  });

  assert.ok(badWeight.alerts.some((a) => a.code === 'unit_weight_suspicious' && a.severity === 'error'));
  assert.ok(badWeight.alerts.some((a) => a.code === 'cost_exceeds_price' && a.severity === 'error'));
  assert.ok(badWeight.alerts.some((a) => a.code === 'zero_cost_component' && a.severity === 'warning'));

  const cycle = evaluateRecipeGuardrails({
    product: { id: 50, name: 'Combo A', price: 200 },
    draftItems: [{ componentId: 51, quantity: 1 }],
    componentMap: compMap,
    recipeGraph: new Map([[51, [{ componentId: 50, quantity: 1 }]]]),
  });
  assert.equal(cycle.hasCycle, true);
  assert.ok(cycle.alerts.some((a) => a.code === 'cycle_detected'));
});

test('bulk recipe endpoints and UI workbench are wired end-to-end', () => {
  assert.match(suppliesRouteJs, /router\.get\('\/recipes\/overview'/);
  assert.match(suppliesRouteJs, /router\.post\('\/recipes\/auto-suggest'/);
  assert.match(suppliesRouteJs, /router\.post\('\/recipes\/bulk-save'/);
  assert.match(suppliesRouteJs, /router\.post\('\/recipes\/bulk-add-component'/);
  assert.match(suppliesRouteJs, /router\.post\('\/recipes\/clone'/);
  assert.match(appHtml, /id="recipeBulkModal"/);
  assert.match(appHtml, /id="insumosBulkRecipesBtn"/);
  assert.match(appHtml, /id="prodBulkRecipesBtn"/);
  assert.match(appHtml, /id="prodRecipeGuardrailBox"/);
  assert.match(recipeBulkJs, /\/api\/supplies\/recipes\/auto-suggest/);
  assert.match(recipeBulkJs, /\/api\/supplies\/recipes\/bulk-save/);
  assert.match(recipeBulkJs, /\/api\/supplies\/recipes\/bulk-add-component/);
  assert.match(recipeBulkJs, /\/api\/supplies\/recipes\/clone/);
  assert.match(suppliesRouteJs, /source:\s*'saved'/);
  assert.match(suppliesRouteJs, /reanalyzeExisting/);
  assert.match(suppliesRouteJs, /replacesExisting\s*=\s*true/);
  assert.match(recipeBulkJs, /reanalyzeExisting:\s*true/);
  assert.match(recipeBulkJs, /reanalyzeExisting:\s*false/);
  assert.match(recipeBulkJs, /rbAddManualComponentToRow/);
  assert.match(recipeBulkJs, /data-rb-add-sel.*addEventListener\('change'/s);
});

test('saveProductRecipe completely replaces any prior recipe in product_recipe_items and updates product unit_cost', async () => {
  const { saveProductRecipe } = require('../src/utils/recipes');

  const products = new Map([
    [1, { id: 1, name: 'PAPAS CON POLLO CHICO', item_type: 'product', price: 139, unit_cost: 5, stock_unit: 'pcs' }],
    [10, { id: 10, name: 'insumo viejo', item_type: 'supply', price: 0, unit_cost: 5, stock_unit: 'pcs' }],
    [11, { id: 11, name: 'plato chico', item_type: 'supply', price: 0, unit_cost: 2, stock_unit: 'pcs' }],
    [12, { id: 12, name: 'pollo', item_type: 'supply', price: 0, unit_cost: 0.12, stock_unit: 'g' }],
    [13, { id: 13, name: 'papa', item_type: 'supply', price: 0, unit_cost: 0.06, stock_unit: 'g' }],
  ]);

  // Existing old recipe on product 1: had [ { component_id: 10, quantity: 1 } ]
  let recipeRows = [{ id: 1, product_id: 1, component_id: 10, quantity: 1, notes: 'anterior' }];

  const tx = {
    schema: 'test_replace_schema',
    async run(sql, params = []) {
      if (sql.includes('DELETE FROM {s}.product_recipe_items WHERE product_id = $1')) {
        recipeRows = recipeRows.filter((r) => r.product_id !== Number(params[0]));
      } else if (sql.includes('INSERT INTO {s}.product_recipe_items')) {
        recipeRows.push({
          id: recipeRows.length + 1,
          product_id: Number(params[0]),
          component_id: Number(params[1]),
          quantity: Number(params[2]),
          notes: String(params[3] || ''),
        });
      } else if (sql.includes('UPDATE {s}.products SET unit_cost = $1 WHERE id = $2')) {
        const p = products.get(Number(params[1]));
        if (p) p.unit_cost = Number(params[0]);
      }
      return { rowCount: 1 };
    },
    async get(sql, params = []) {
      if (sql.includes('FROM {s}.products WHERE id = $1')) {
        return products.get(Number(params[0])) || null;
      }
      if (sql.includes('SUM(GREATEST(quantity, 0))')) {
        return { qty: 0 };
      }
      return null;
    },
    async all(sql, params = []) {
      if (sql.includes('SELECT id, name FROM {s}.products WHERE id = ANY')) {
        const ids = params[0] || [];
        return ids.map((id) => products.get(Number(id))).filter(Boolean);
      }
      if (sql.includes('SELECT id, name, COALESCE(unit_cost, 0)::float AS unit_cost FROM {s}.products')) {
        return [...products.values()].map((p) => ({ ...p }));
      }
      if (sql.includes('FROM {s}.product_recipe_items') && !sql.includes('JOIN {s}.products')) {
        return recipeRows.map((r) => ({ ...r }));
      }
      if (sql.includes('JOIN {s}.products p ON p.id = r.component_id') && sql.includes('WHERE r.product_id = $1')) {
        const pid = Number(params[0]);
        return recipeRows
          .filter((r) => r.product_id === pid)
          .map((r) => {
            const comp = products.get(r.component_id);
            return {
              ...r,
              component_name: comp.name,
              item_type: comp.item_type,
              supply_category: 'Congelados',
              stock_unit: comp.stock_unit,
              grocery_unit: null,
              unit_cost: comp.unit_cost,
              price: comp.price,
            };
          });
      }
      return [];
    },
  };

  const { details } = await saveProductRecipe(
    tx,
    1,
    [
      { componentId: 11, quantity: 1, notes: 'plato' },
      { componentId: 12, quantity: 250, notes: 'pollo' },
      { componentId: 13, quantity: 250, notes: 'papa' },
    ],
    'mike'
  );

  // Old component (10) MUST be completely gone, replaced by 11, 12, 13!
  assert.equal(recipeRows.length, 3);
  assert.ok(!recipeRows.some((r) => r.component_id === 10), 'old component must be deleted and replaced');
  assert.deepEqual(recipeRows.map((r) => r.component_id), [11, 12, 13]);
  // Cost = 1*2 + 250*0.12 + 250*0.06 = 2 + 30 + 15 = 47
  assert.equal(products.get(1).unit_cost, 47);
  assert.equal(details.recipeCost, 47);
});
