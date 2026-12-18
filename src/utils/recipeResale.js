// Artículos de reventa: productos que se compran y se venden tal cual (refresco,
// cerveza, botana). Descuentan su propio inventario y su costo es el de compra.
// Pueden llevar insumos extra (vaso, hielo, empaque): "reventa con receta". Ahí se
// descuenta el propio artículo MÁS los extras, y el costo es compra + extras.
// Aquí sólo se guarda la marca que el negocio confirmó y el costo de compra aparte
// (products.unit_cost guarda el total, así que sin este dato las compras y las
// entradas de inventario mezclarían los extras dentro del promedio).
const { onDataWrite } = require('../db');
const { preciseCost, recordCostLedgerEntry } = require('./costing');

const ensuredSchemas = new Set();
const missingUntil = new Map();
onDataWrite((change) => {
  for (const schema of change.droppedSchemas || []) {
    ensuredSchemas.delete(schema);
    missingUntil.delete(schema);
  }
});

// Se crea al primer uso (no en createTenantSchema) para no re-migrar todos los
// negocios durante un despliegue. Si se borra el producto, la marca se va con él.
async function ensureResaleSchema(t) {
  if (t?.schema && ensuredSchemas.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.recipe_resale_items (
      product_id INTEGER PRIMARY KEY REFERENCES {s}.products(id) ON DELETE CASCADE,
      marked_by TEXT NOT NULL DEFAULT '',
      marked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      with_recipe INTEGER NOT NULL DEFAULT 0,
      base_cost NUMERIC(14,4)
    );
    ALTER TABLE {s}.recipe_resale_items ADD COLUMN IF NOT EXISTS with_recipe INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE {s}.recipe_resale_items ADD COLUMN IF NOT EXISTS base_cost NUMERIC(14,4);
  `);
  if (t?.schema) {
    ensuredSchemas.add(t.schema);
    missingUntil.delete(t.schema);
  }
}

// Lectura sin DDL para rutas calientes (ventas, compras): si el negocio nunca usó
// reventa no existe la tabla y no se crea nada.
async function resaleTableReady(t) {
  const schema = t?.schema;
  if (!schema) return false;
  if (ensuredSchemas.has(schema)) return true;
  const until = missingUntil.get(schema);
  if (until && until > Date.now()) return false;
  const exists = await t.get("SELECT to_regclass('{s}.recipe_resale_items') AS reg");
  if (!exists?.reg) {
    missingUntil.set(schema, Date.now() + 60000);
    return false;
  }
  const column = await t.get(
    `SELECT 1 AS ok FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'recipe_resale_items' AND column_name = 'with_recipe'`,
    [schema]
  );
  if (column) ensuredSchemas.add(schema);
  else await ensureResaleSchema(t);
  return true;
}

async function loadResaleIds(t) {
  await ensureResaleSchema(t);
  const rows = await t.all('SELECT product_id FROM {s}.recipe_resale_items');
  return new Set(rows.map((row) => Number(row.product_id)));
}

// Estado de cada marca: ¿lleva insumos extra? ¿cuál es el costo de compra aparte?
async function loadResaleStates(t) {
  await ensureResaleSchema(t);
  const rows = await t.all(
    'SELECT product_id, with_recipe, base_cost::float AS base_cost FROM {s}.recipe_resale_items'
  );
  return new Map(rows.map((row) => [Number(row.product_id), {
    withRecipe: Number(row.with_recipe) === 1,
    baseCost: row.base_cost === null || row.base_cost === undefined ? null : preciseCost(row.base_cost),
  }]));
}

// Marcas de reventa para el catálogo: product_id -> { withRecipe, baseCost }. Sin DDL:
// si el negocio nunca usó reventa no existe la tabla y no se crea nada.
async function loadResaleMarks(t) {
  if (!(await resaleTableReady(t))) return new Map();
  const rows = await t.all(
    'SELECT product_id, with_recipe, COALESCE(base_cost, 0)::float AS base_cost FROM {s}.recipe_resale_items'
  );
  return new Map(rows.map((row) => [Number(row.product_id), {
    withRecipe: Number(row.with_recipe) === 1,
    baseCost: preciseCost(row.base_cost),
  }]));
}

// Reventa con receta: product_id -> { baseCost }. Barata y sin crear nada.
async function loadResaleRecipeInfo(t) {
  if (!(await resaleTableReady(t))) return new Map();
  const rows = await t.all(
    'SELECT product_id, COALESCE(base_cost, 0)::float AS base_cost FROM {s}.recipe_resale_items WHERE with_recipe = 1'
  );
  return new Map(rows.map((row) => [Number(row.product_id), { baseCost: preciseCost(row.base_cost) }]));
}

// Costo de compra aparte del producto, o null si no es reventa con receta.
async function getResaleBaseCost(t, productId) {
  if (!(await resaleTableReady(t))) return null;
  const row = await t.get(
    'SELECT with_recipe, COALESCE(base_cost, 0)::float AS base_cost FROM {s}.recipe_resale_items WHERE product_id = $1',
    [Number(productId)]
  );
  return row && Number(row.with_recipe) === 1 ? preciseCost(row.base_cost) : null;
}

// Una compra o entrada cambió el costo de compra: el costo del producto es ese costo
// más lo que cuestan los extras de hoy.
async function applyResaleBaseCost(t, productId, newBaseCost) {
  const pid = Number(productId);
  const base = preciseCost(newBaseCost);
  await t.run('UPDATE {s}.recipe_resale_items SET base_cost = $1 WHERE product_id = $2', [base, pid]);
  const extras = await t.get(
    `SELECT COALESCE(SUM(r.quantity * COALESCE(p.unit_cost, 0)), 0)::float AS cost
     FROM {s}.product_recipe_items r
     JOIN {s}.products p ON p.id = r.component_id
     WHERE r.product_id = $1`,
    [pid]
  );
  const total = preciseCost(base + preciseCost(extras?.cost || 0));
  await t.run('UPDATE {s}.products SET unit_cost = $1 WHERE id = $2', [total, pid]);
  return { baseCost: base, unitCost: total };
}

// Marca o desmarca. Un producto con receta no se marca por esta vía (la receta ya lo
// costea): se devuelve en `skipped` para que la pantalla lo explique. Al desmarcar
// se devuelve en `hadExtras` lo que llevaba extras: su costo hay que recalcularlo.
async function setResale(t, productIds, on, username = '') {
  await ensureResaleSchema(t);
  const ids = [...new Set((productIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return { changed: 0, skipped: [], hadExtras: [] };

  if (!on) {
    const withExtras = await t.all(
      'SELECT product_id FROM {s}.recipe_resale_items WHERE product_id = ANY($1::int[]) AND with_recipe = 1',
      [ids]
    );
    await t.run('DELETE FROM {s}.recipe_resale_items WHERE product_id = ANY($1::int[])', [ids]);
    return { changed: ids.length, skipped: [], hadExtras: withExtras.map((row) => Number(row.product_id)) };
  }

  const eligible = await t.all(
    `SELECT p.id,
            EXISTS (SELECT 1 FROM {s}.product_recipe_items r WHERE r.product_id = p.id) AS has_recipe
     FROM {s}.products p
     WHERE p.id = ANY($1::int[]) AND COALESCE(p.item_type, 'product') = 'product'`,
    [ids]
  );
  const okIds = eligible.filter((row) => !row.has_recipe).map((row) => Number(row.id));
  const skipped = ids.filter((id) => !okIds.includes(id)).map((id) => ({
    productId: id,
    reason: eligible.find((row) => Number(row.id) === id)?.has_recipe
      ? 'Ya tiene receta: quítasela primero si quieres tratarlo como reventa.'
      : 'No es un producto de venta.',
  }));
  if (okIds.length) {
    await t.run(
      `INSERT INTO {s}.recipe_resale_items (product_id, marked_by, base_cost)
       SELECT p.id, $2, COALESCE(p.unit_cost, 0) FROM {s}.products p WHERE p.id = ANY($1::int[])
       ON CONFLICT (product_id) DO UPDATE SET marked_by = EXCLUDED.marked_by, marked_at = now()`,
      [okIds, String(username || '').slice(0, 80)]
    );
  }
  return { changed: okIds.length, skipped, hadExtras: [] };
}

// Antes de guardar los insumos extra de una reventa: deja la marca con `with_recipe`
// y fija el costo de compra aparte. Si el producto aún no tenía receta, su costo
// actual ES el de compra; si ya tenía extras se conserva el que ya estaba guardado.
async function prepareResaleRecipe(t, productId, username = '') {
  await ensureResaleSchema(t);
  const pid = Number(productId);
  const product = await t.get(
    `SELECT COALESCE(p.unit_cost, 0)::float AS unit_cost,
            COALESCE(p.item_type, 'product') AS item_type,
            EXISTS (SELECT 1 FROM {s}.product_recipe_items r WHERE r.product_id = p.id) AS has_recipe
     FROM {s}.products p WHERE p.id = $1 FOR UPDATE`,
    [pid]
  );
  if (!product) throw Object.assign(new Error('Producto no encontrado'), { statusCode: 404 });
  if (product.item_type === 'supply') {
    throw Object.assign(new Error('Un insumo no puede marcarse como reventa'), { statusCode: 400 });
  }
  const row = await t.get(
    'SELECT with_recipe, base_cost::float AS base_cost FROM {s}.recipe_resale_items WHERE product_id = $1',
    [pid]
  );
  let baseCost;
  if (row && Number(row.with_recipe) === 1) baseCost = preciseCost(row.base_cost || 0);
  else if (!product.has_recipe) baseCost = preciseCost(product.unit_cost);
  else baseCost = preciseCost(row?.base_cost || 0);

  await t.run(
    `INSERT INTO {s}.recipe_resale_items (product_id, marked_by, with_recipe, base_cost)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (product_id) DO UPDATE SET with_recipe = 1, base_cost = EXCLUDED.base_cost, marked_at = now()`,
    [pid, String(username || '').slice(0, 80), baseCost]
  );
  return { baseCost };
}

// Se vaciaron los extras: vuelve a ser reventa simple y su costo, el de compra.
async function dropResaleExtras(t, productId, actor = '') {
  if (!(await resaleTableReady(t))) return false;
  const pid = Number(productId);
  const row = await t.get(
    'SELECT with_recipe, base_cost::float AS base_cost FROM {s}.recipe_resale_items WHERE product_id = $1',
    [pid]
  );
  if (!row || Number(row.with_recipe) !== 1) return false;
  await t.run('UPDATE {s}.recipe_resale_items SET with_recipe = 0 WHERE product_id = $1', [pid]);
  const base = preciseCost(row.base_cost || 0);
  const product = await t.get('SELECT COALESCE(unit_cost, 0)::float AS unit_cost FROM {s}.products WHERE id = $1', [pid]);
  const previous = preciseCost(product?.unit_cost || 0);
  if (product && Math.abs(previous - base) > 0.00001) {
    await t.run('UPDATE {s}.products SET unit_cost = $1 WHERE id = $2', [base, pid]);
    if (t?.schema) {
      await recordCostLedgerEntry(t, {
        productId: pid,
        sourceType: 'recipe_recalc',
        referenceLabel: 'Reventa sin insumos extra',
        previousStock: 0,
        previousCost: previous,
        entryQuantity: 0,
        entryCost: base,
        newStock: 0,
        newCost: base,
        method: 'resale_base',
        notes: 'Se quitaron los insumos extra: el costo vuelve a ser el de compra del artículo',
        actor: actor || 'sistema',
      });
    }
  }
  return true;
}

// Una receta guardada (sin ser reventa) reemplaza la marca de reventa.
async function clearResale(t, productIds) {
  await ensureResaleSchema(t);
  const ids = [...new Set((productIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length) await t.run('DELETE FROM {s}.recipe_resale_items WHERE product_id = ANY($1::int[])', [ids]);
}

module.exports = {
  ensureResaleSchema,
  loadResaleIds,
  loadResaleStates,
  loadResaleMarks,
  loadResaleRecipeInfo,
  getResaleBaseCost,
  applyResaleBaseCost,
  setResale,
  prepareResaleRecipe,
  dropResaleExtras,
  clearResale,
};
