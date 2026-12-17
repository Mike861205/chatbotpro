const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseSegmentQuantity,
  suggestRecipesForCatalog,
  evaluateRecipeGuardrails,
  buildComponentIndex,
  selectAiComponents,
  checkComponentForProduct,
  similarWord,
  detectResaleSignals,
  evaluateResaleCost,
  applyAiRows,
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

const wingProducts = [
  { id: 17, name: 'Alitas 17 BBQ', itemType: 'product', unit: 'pcs', unitCost: 85 },
  { id: 8, name: 'Alitas 8 pza Picositas', itemType: 'product', unit: 'pcs', unitCost: 55 },
];
const potato = { id: 90, name: 'PAPA', itemType: 'supply', unit: 'g', unitCost: 0.063 };
const wingCombos = [
  { id: 501, name: 'ALITAS BBQ 12 + PAPAS', price: 199 },
  { id: 502, name: 'ALITAS PICOSITAS 12 PZA + PAPAS', price: 199 },
  { id: 503, name: 'ALITAS PICOSITAS 17 PZA + PAPAS', price: 239 },
];

test('nunca descuenta un producto de otro número de piezas: lo marca como insumo faltante', () => {
  const rows = suggestRecipesForCatalog(wingCombos, [...wingProducts, potato], new Map());
  for (const row of rows) {
    assert.ok(!row.items.some((i) => [17, 8].includes(i.componentId)), `${row.productName} usó otra presentación`);
    assert.equal(row.items.find((i) => i.componentId === 90)?.needsQtyReview, true);
    assert.equal(row.confidence, 'review');
  }
  assert.deepEqual(rows.map((r) => [r.missingDetails[0].name, r.missingDetails[0].quantity]), [
    ['alitas bbq', 12], ['alitas picositas', 12], ['alitas picositas', 17],
  ]);
});

test('con insumo de alitas la cantidad sale del nombre y el sabor no se cruza', () => {
  const rows = suggestRecipesForCatalog(wingCombos, [
    ...wingProducts, potato,
    { id: 91, name: 'Alitas', itemType: 'supply', unit: 'pcs', unitCost: 6 },
    { id: 92, name: 'Salsa BBQ', itemType: 'supply', unit: 'ml', unitCost: 0.1 },
  ], new Map());
  assert.deepEqual(rows.map((r) => r.items.find((i) => i.componentId === 91)?.quantity), [12, 12, 17]);
  assert.ok(rows[0].items.some((i) => i.componentId === 92));
  assert.ok(!rows[1].items.some((i) => i.componentId === 92), 'picositas no lleva salsa BBQ');
  assert.ok(rows.every((r) => r.missingComponents.length === 0));
});

test('una base con receta se multiplica sólo si las piezas cuadran exactas', () => {
  const base = [{ id: 8, name: 'Alitas BBQ 8 pza', itemType: 'product', unit: 'pcs', unitCost: 55, hasRecipe: true }];
  const [sixteen, twelve] = suggestRecipesForCatalog([
    { id: 601, name: 'ALITAS BBQ 16 PZA', price: 300 },
    { id: 602, name: 'ALITAS BBQ 12 PZA', price: 240 },
  ], base, new Map());
  assert.equal(sixteen.items[0].quantity, 2);
  assert.equal(sixteen.items[0].needsQtyReview, true);
  assert.equal(twelve.items.length, 0);
});

test('a la IA sólo se le manda lo relacionado y se rechaza lo que no cuadra con el nombre', () => {
  const sent = selectAiComponents(['ALITAS BBQ 12 + PAPAS'], [
    ...wingProducts, potato,
    { id: 300, name: 'Hamburguesa clásica', itemType: 'product', unit: 'pcs' },
    { id: 301, name: 'Coca 600 ml', itemType: 'product', unit: 'pcs' },
  ]);
  assert.deepEqual(sent.map((c) => c.id).sort(), [17, 8, 90].sort());

  const wings = { id: 91, name: 'Alitas', itemType: 'supply', unit: 'pcs', unitCost: 6 };
  assert.deepEqual(checkComponentForProduct('ALITAS BBQ 12 + PAPAS', wings), { fits: true, quantity: 12, review: false });
  assert.equal(checkComponentForProduct('ALITAS BBQ 12 + PAPAS', wingProducts[0]).fits, false);

  const components = [...wingProducts, wings, potato].map((c) => ({ ...c }));
  const suggestions = suggestRecipesForCatalog([wingCombos[0]], components.filter((c) => c.id !== 91), new Map());
  applyAiRows({
    suggestions,
    aiRows: [{
      productId: 501,
      items: [{ componentId: 17, quantity: 1 }, { componentId: 90, quantity: 200 }],
      missing: [{ name: 'Salsa BBQ', quantity: 30, unit: 'ml' }],
    }],
    componentMap: new Map(components.map((c) => [c.id, c])),
    productsById: new Map([[501, wingCombos[0]]]),
  });
  assert.deepEqual(suggestions[0].items.map((i) => [i.componentId, i.quantity]), [[90, 150]]);
  assert.deepEqual(suggestions[0].missingComponents, ['Salsa BBQ', 'alitas bbq']);
  assert.equal(suggestions[0].confidence, 'review');
});

test('la IA sólo corre sobre productos nombrados y todo el catálogo pide confirmación', () => {
  assert.match(suppliesRouteJs, /useAi && !\(requestedIds\?\.size && requestedIds\.size <= AI_BATCH_MAX\)/);
  assert.match(recipeBulkJs, /kind === 'all'\) \{[\s\S]{0,500}?askConfirm\(/);
  assert.match(recipeBulkJs, /productIds: chunk, useAi: true/);
  assert.doesNotMatch(recipeBulkJs, /categoryId: [^\n]*\n\s*useAi: true/);
});

const wingCatalog = [
  { id: 1, name: 'Alitas', itemType: 'supply', unit: 'pcs', unitCost: 6 },
  { id: 2, name: 'PLATO CHICO', itemType: 'supply', supplyCategory: 'Desechables y Empaques', unit: 'pcs', unitCost: 2 },
  { id: 3, name: 'Plato mediano', itemType: 'supply', supplyCategory: 'Desechables y Empaques', unit: 'pcs', unitCost: 3 },
  { id: 4, name: 'plato Grande', itemType: 'supply', supplyCategory: 'Desechables y Empaques', unit: 'pcs', unitCost: 4 },
  { id: 5, name: 'Salsa BBQ', itemType: 'supply', unit: 'ml', unitCost: 0.1 },
  { id: 6, name: 'PAPA', itemType: 'supply', unit: 'g', unitCost: 0.063 },
];
const rawWings = [
  { id: 7, name: 'Alitas crudas', itemType: 'supply', unit: 'kg', unitCost: 95 },
  ...wingCatalog.filter((c) => c.id !== 1),
];
const suggestFor = (name, catalog) => suggestRecipesForCatalog([{ id: 1000, name, price: 150 }], catalog, new Map())[0];
const packagingOf = (row) => row.items.filter((i) => /^plato/i.test(i.componentName)).map((i) => i.componentName.toLowerCase());

test('mayúsculas, minúsculas, mezclas, plurales y errores de dedo dan el mismo resultado', () => {
  const baseline = suggestFor('ALITAS BBQ 12', wingCatalog);
  for (const name of ['alitas bbq 12', 'AlItAs BbQ 12', 'Alitas BBQ 12 pzas', 'ALITAS DE 12 BBQ', 'wings bbq 12']) {
    const row = suggestFor(name, wingCatalog);
    assert.deepEqual(row.items.map((i) => [i.componentId, i.quantity]), baseline.items.map((i) => [i.componentId, i.quantity]), name);
  }
  assert.ok(similarWord('hamburgesa', 'hamburguesa'));
  assert.ok(parseSegmentQuantity('PAPITAS').tokens.includes('papas'));
  assert.ok(similarWord('Alitas', 'alita'));
  assert.ok(!similarWord('pollo', 'polvo'), 'palabras cortas distintas no se mezclan');
  assert.ok(!similarWord('papa', 'pasta'));
  const burger = suggestFor('HAMBURGESA doble', [{ id: 8, name: 'Hamburguesa', itemType: 'supply', unit: 'pcs', unitCost: 12 }]);
  assert.equal(burger.items[0]?.componentId, 8);
});

test('8, 12 y 17 piezas (o 300, 500 y 700 g) llevan plato chico, mediano y grande', () => {
  const byPieces = [['ALITAS 8', 'plato chico'], ['Alitas ed 12', 'plato mediano'], ['alitas de 17', 'plato grande']];
  for (const [name, plate] of byPieces) assert.deepEqual(packagingOf(suggestFor(name, wingCatalog)), [plate], name);

  const byGrams = [['Alitas 300 gr', 'plato chico', 8], ['ALITAS 500 g', 'plato mediano', 12], ['alitas 700g', 'plato grande', 17]];
  for (const [name, plate, pieces] of byGrams) {
    const row = suggestFor(name, wingCatalog);
    assert.deepEqual(packagingOf(row), [plate], name);
    assert.equal(row.items.find((i) => i.componentId === 1).quantity, pieces, name);
    assert.equal(row.items.find((i) => i.componentId === 1).needsQtyReview, true);
  }
  // Un empaque con tamaño explícito en el nombre no se contradice.
  assert.deepEqual(packagingOf(suggestFor('ALITAS 8 mediano', wingCatalog)), ['plato mediano']);
  // Una bebida no lleva plato.
  assert.deepEqual(packagingOf(suggestFor('Coca 600 ml', wingCatalog)), []);
});

test('con alitas controladas en kg el gramaje del nombre es exacto y las piezas usan la media nacional', () => {
  const exact = suggestFor('Alitas 500 g', rawWings);
  const wings = exact.items.find((i) => i.componentId === 7);
  assert.equal(wings.quantity, 0.5);
  assert.equal(wings.needsQtyReview, false);

  const grams = [['alitas 8', 0.3], ['alitas 12', 0.5], ['alitas 17', 0.7], ['alitas 700 gramos', 0.7], ['alitas 1 kilo', 1]];
  for (const [name, kg] of grams) {
    assert.equal(suggestFor(name, rawWings).items.find((i) => i.componentId === 7).quantity, kg, name);
  }
  const estimated = suggestFor('alitas 12', rawWings).items.find((i) => i.componentId === 7);
  assert.equal(estimated.needsQtyReview, true);
  assert.match(estimated.reason, /Porción media: 500 g para 12 piezas/);
});

test('el costo de cada insumo y el total cuadran: cantidad × costo unitario', () => {
  const row = suggestFor('ALITAS BBQ 12 + PAPAS', [...rawWings, { id: 9, name: 'Salsa BBQ', itemType: 'supply', unit: 'ml', unitCost: 0.1 }]);
  const lines = row.items.map((i) => [i.componentName, Number((i.quantity * i.unitCost).toFixed(4))]);
  assert.deepEqual(lines, [
    ['Plato mediano', 3],
    ['Alitas crudas', 47.5],
    ['Salsa BBQ', 5],
    ['PAPA', 9.45],
  ]);
  const sum = lines.reduce((total, [, cost]) => total + cost, 0);
  assert.equal(Number(sum.toFixed(2)), 64.95);
  assert.equal(row.draftCost, 64.95);
  assert.equal(row.marginPercent, 56.7);
  assert.equal(row.alerts.some((a) => a.code === 'cost_ratio_high'), false);
});

test('avisa cuando el costo se come demasiado del precio aunque todavía no lo supere', () => {
  const result = evaluateRecipeGuardrails({
    product: { id: 1, name: 'Platillo', price: 100 },
    draftItems: [{ componentId: 5, quantity: 1 }],
    componentMap: new Map([[5, { id: 5, name: 'Insumo', itemType: 'supply', unit: 'pcs', unitCost: 80 }]]),
    recipeGraph: new Map(),
  });
  assert.ok(result.alerts.some((a) => a.code === 'cost_ratio_high' && a.severity === 'warning'));
});

test('la pantalla muestra costo por insumo, suma y porcentaje del precio', () => {
  assert.match(recipeBulkJs, /rb-comp-cost" data-rb-line=/);
  assert.match(recipeBulkJs, /rbRefreshRowCosts\(row\)/);
  assert.match(recipeBulkJs, /Suma de insumos/);
  assert.match(recipeBulkJs, /Costo \$\{share\}% del precio/);
  assert.match(appHtml, /recipe-bulk\.js\?v=20261216-rb-resale/);
});

const resaleCatalog = [
  { id: 1, name: 'Agua de sabor', price: 39, unitCost: 0 },
  { id: 2, name: 'COCA 1 LTS', price: 59, unitCost: 31.5 },
  { id: 3, name: 'COCA 600 MIL', price: 39, unitCost: 0 },
  { id: 4, name: 'Mini coca', price: 25, unitCost: 0 },
  { id: 5, name: 'Sabritas 45 g', price: 22, unitCost: 14, barcode: '7501011111111' },
  { id: 6, name: 'Cerveza Corona 355 ml', price: 45, unitCost: 0, hasPurchases: true },
  { id: 7, name: 'Alitas 500 g', price: 149, unitCost: 0 },
  { id: 8, name: 'COCA 600 ml + ALITAS 8', price: 129, unitCost: 0 },
];

test('lo que se compra y se vende tal cual se propone como reventa, sin inventar recetas', () => {
  const rows = suggestRecipesForCatalog(resaleCatalog, [], new Map());
  const by = (name) => rows.find((r) => r.productName === name);
  for (const name of ['COCA 1 LTS', 'COCA 600 MIL', 'Mini coca', 'Sabritas 45 g', 'Cerveza Corona 355 ml']) {
    assert.ok(by(name).resale, name + ' debe proponerse como reventa');
    assert.equal(by(name).confidence, 'review', 'queda por confirmar, nunca confirmado solo');
    assert.equal(by(name).items.length, 0);
  }
  // Un platillo preparado, un platillo con peso y un combo no son reventa.
  for (const name of ['Agua de sabor', 'Alitas 500 g', 'COCA 600 ml + ALITAS 8']) assert.equal(by(name).resale, undefined, name);
  assert.match(by('Sabritas 45 g').resale.signals.join('|'), /código de barras/);
  assert.match(by('Cerveza Corona 355 ml').resale.signals.join('|'), /compra directo/);
  assert.equal(parseSegmentQuantity('COCA 600 MIL').tokens.includes('600ml'), true, '600 MIL es 600 ml');
});

test('si existe el insumo, la receta 1 a 1 gana y no se ofrece reventa', () => {
  const rows = suggestRecipesForCatalog([{ id: 2, name: 'COCA 1 LTS', price: 59 }],
    [{ id: 50, name: 'Coca 1 L', itemType: 'supply', unit: 'pcs', unitCost: 30 }], new Map());
  assert.equal(rows[0].resale, undefined);
  assert.deepEqual(rows[0].items.map((i) => [i.componentId, i.quantity]), [[50, 1]]);
});

test('la reventa se costea con su propio costo de compra y avisa si falta o es incoherente', () => {
  const ok = evaluateResaleCost({ price: 59, unitCost: 31.5 });
  assert.equal(ok.draftCost, 31.5);
  assert.equal(ok.margin, 27.5);
  assert.equal(ok.marginPercent, 46.6);
  assert.deepEqual(ok.alerts, []);
  assert.equal(evaluateResaleCost({ price: 39, unitCost: 0 }).alerts[0].code, 'resale_no_cost');
  assert.equal(evaluateResaleCost({ price: 39, unitCost: 45 }).alerts[0].code, 'cost_exceeds_price');
  assert.equal(evaluateResaleCost({ price: 100, unitCost: 80 }).alerts[0].code, 'cost_ratio_high');
});

test('la reventa quedó conectada: tabla perezosa, ruta, IA excluida y botones', () => {
  const resaleJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'recipeResale.js'), 'utf8');
  const dbJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'index.js'), 'utf8');
  assert.ok(resaleJs.includes('CREATE TABLE IF NOT EXISTS {s}.recipe_resale_items'));
  assert.ok(resaleJs.includes('ON DELETE CASCADE'));
  assert.ok(suppliesRouteJs.includes("router.post('/recipes/resale'"));
  assert.ok(suppliesRouteJs.includes('generated.filter((row) => !row.resale)'));
  assert.ok(suppliesRouteJs.includes('await clearResale(tx, orderedPids.filter((pid) => !resalePids.has(pid)))'));
  assert.ok(recipeBulkJs.includes('data-rb-resale-on'));
  assert.ok(recipeBulkJs.includes('/api/supplies/recipes/resale'));
  assert.ok(appHtml.includes('id="rbMarkResaleBtn"'));
  assert.ok(!dbJs.includes('recipe_resale_items'), 'no cambia el esquema que se migra al desplegar');
});

test('reventa con receta: costo = compra + extras y el propio artículo también descuenta', () => {
  const { expandProductRecipe } = require('../src/utils/recipes');
  const indexed = buildComponentIndex([
    { id: 20, name: 'Vaso', itemType: 'supply', unit: 'pcs', unitCost: 1.2 },
    { id: 21, name: 'Hielo', itemType: 'supply', unit: 'pcs', unitCost: 0.8 },
  ]);
  const componentMap = new Map(indexed.map((c) => [c.id, c]));
  componentMap.set(5, { id: 5, name: 'Refresco 600', itemType: 'product', unit: 'pcs', unitCost: 14.8 });

  const resale = evaluateRecipeGuardrails({
    product: { id: 5, name: 'Refresco 600', price: 30 },
    draftItems: [{ componentId: 20, quantity: 1 }, { componentId: 21, quantity: 2 }],
    componentMap,
    recipeGraph: new Map(),
    resaleBaseCost: 12,
  });
  assert.equal(resale.draftCost, 14.8);
  assert.equal(resale.margin, 15.2);
  const own = resale.expandedDeductions.find((d) => d.componentId === 5);
  assert.ok(own && own.quantity === 1, 'descuenta su propio inventario');
  assert.equal(resale.expandedDeductions.find((d) => d.componentId === 21).quantity, 2);

  const plain = evaluateRecipeGuardrails({
    product: { id: 5, name: 'Refresco 600', price: 30 },
    draftItems: [{ componentId: 20, quantity: 1 }],
    componentMap,
    recipeGraph: new Map(),
  });
  assert.ok(!plain.expandedDeductions.some((d) => d.componentId === 5), 'una receta normal no descuenta el propio producto');
  assert.equal(plain.draftCost, 1.2);

  const noCost = evaluateRecipeGuardrails({
    product: { id: 5, name: 'Refresco 600', price: 30 },
    draftItems: [{ componentId: 20, quantity: 1 }],
    componentMap,
    recipeGraph: new Map(),
    resaleBaseCost: 0,
  });
  assert.ok(noCost.alerts.some((a) => a.code === 'resale_no_cost'));

  // Así lo arma loadRecipeGraph: la arista a sí mismo baja 1 pieza y el resto sus cantidades.
  const graph = new Map([[5, [{ componentId: 5, quantity: 1, self: true }, { componentId: 20, quantity: 1 }]]]);
  const expanded = expandProductRecipe(5, graph);
  assert.deepEqual(expanded.map((e) => [e.productId, e.quantity]).sort(), [[20, 1], [5, 1]]);
  // Dentro de un combo (la reventa es un componente) también baja el propio artículo.
  const combo = expandProductRecipe(9, new Map([[9, [{ componentId: 5, quantity: 2 }]], ...graph]));
  assert.deepEqual(combo.map((e) => [e.productId, e.quantity]).sort(), [[20, 2], [5, 2]]);
});

test('descontar completa: el decimal sólo costea y el inventario baja piezas enteras', () => {
  const { deductQuantity, expandProductRecipe } = require('../src/utils/recipes');
  assert.equal(deductQuantity(0.4, true), 1);
  assert.equal(deductQuantity(0.3, true), 1);
  assert.equal(deductQuantity(2, true), 2);
  assert.equal(deductQuantity(2.5, true), 3);
  assert.equal(deductQuantity(0.4, false), 0.4, 'sin la casilla todo sigue proporcional');
  assert.equal(deductQuantity(1.0000001, true), 1, 'el ruido de decimales no sube una pieza');

  const indexed = buildComponentIndex([
    { id: 30, name: 'Plato mediano', itemType: 'supply', unit: 'pcs', unitCost: 2 },
    { id: 31, name: 'Carne', itemType: 'supply', unit: 'g', unitCost: 0.1 },
  ]);
  const componentMap = new Map(indexed.map((c) => [c.id, c]));
  componentMap.set(40, { id: 40, name: 'Hamburguesa', itemType: 'product', unit: 'pcs', unitCost: 17 });
  const graph = new Map([[40, [{ componentId: 30, quantity: 1 }, { componentId: 31, quantity: 150 }]]]);

  const proportional = evaluateRecipeGuardrails({
    product: { id: 90, name: 'Combo especial', price: 300 },
    draftItems: [{ componentId: 40, quantity: 0.4 }],
    componentMap,
    recipeGraph: graph,
  });
  assert.equal(proportional.expandedDeductions.find((d) => d.componentId === 30).quantity, 0.4);
  assert.equal(proportional.expandedDeductions.find((d) => d.componentId === 31).quantity, 60);
  assert.equal(proportional.draftCost, 6.8);

  const full = evaluateRecipeGuardrails({
    product: { id: 90, name: 'Combo especial', price: 300 },
    draftItems: [{ componentId: 40, quantity: 0.4, deductFull: true }],
    componentMap,
    recipeGraph: graph,
  });
  assert.equal(full.expandedDeductions.find((d) => d.componentId === 30).quantity, 1, 'el plato baja entero');
  assert.equal(full.expandedDeductions.find((d) => d.componentId === 31).quantity, 150);
  assert.equal(full.draftCost, 6.8, 'el costo del combo conserva el decimal');
  // El graph de la base ya trae la cantidad a descontar (así lo arma loadRecipeGraph).
  const live = expandProductRecipe(90, new Map([[90, [{ componentId: 40, quantity: deductQuantity(0.4, true) }]], ...graph]));
  assert.deepEqual(live.map((e) => [e.productId, e.quantity]).sort(), [[30, 1], [31, 150]]);
});

test('reventa con extras y descontar completa quedaron conectados sin migrar el esquema', () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
  const recipesJs = read('src', 'utils', 'recipes.js');
  const resaleJs = read('src', 'utils', 'recipeResale.js');
  const dbJs = read('src', 'db', 'index.js');
  const purchasesJs = read('src', 'routes', 'purchases.js');
  const inventoryJs = read('src', 'routes', 'inventory.js');

  // costo y descuento
  assert.ok(recipesJs.includes('loadResaleRecipeInfo'));
  assert.ok(recipesJs.includes("componentId: productId, quantity: 1, notes: '', self: true"));
  assert.ok(recipesJs.includes('deduct_full'));
  assert.ok(recipesJs.includes('deductQuantity(quantity, Number(row.deduct_full) === 1)'));
  // el promedio ponderado de compras y entradas parte del costo de compra, sin los extras
  assert.ok(purchasesJs.includes('getResaleBaseCost') && purchasesJs.includes('applyResaleBaseCost'));
  assert.ok(inventoryJs.includes('getResaleBaseCost') && inventoryJs.includes('applyResaleBaseCost'));
  // columnas perezosas: nada se agrega a lo que se migra al desplegar
  assert.ok(resaleJs.includes('ADD COLUMN IF NOT EXISTS with_recipe'));
  assert.ok(!dbJs.includes('deduct_full') && !dbJs.includes('with_recipe'));
  // pantalla
  assert.ok(recipeBulkJs.includes('data-rb-full'));
  assert.ok(recipeBulkJs.includes('rbClientDeductions'));
  assert.ok(recipeBulkJs.includes('deductFull: Boolean(it.deductFull)'));
  assert.ok(recipeBulkJs.includes('Reventa con receta'));
  assert.ok(suppliesRouteJs.includes('prepareResaleRecipe') && suppliesRouteJs.includes('resalePids'));
  assert.match(appHtml, /recipe-bulk\.js\?v=20261216-rb-resale2/);
});
