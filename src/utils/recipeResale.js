// Artículos de reventa: productos que se compran y se venden tal cual (refresco,
// cerveza, botana). No llevan receta: descuentan su propio inventario y su costo
// es el de compra. Aquí sólo se guarda la marca que el negocio confirmó.
const { onDataWrite } = require('../db');

const ensuredSchemas = new Set();
onDataWrite((change) => {
  for (const schema of change.droppedSchemas || []) ensuredSchemas.delete(schema);
});

// Se crea al primer uso (no en createTenantSchema) para no re-migrar todos los
// negocios durante un despliegue. Si se borra el producto, la marca se va con él.
async function ensureResaleSchema(t) {
  if (t?.schema && ensuredSchemas.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.recipe_resale_items (
      product_id INTEGER PRIMARY KEY REFERENCES {s}.products(id) ON DELETE CASCADE,
      marked_by TEXT NOT NULL DEFAULT '',
      marked_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  if (t?.schema) ensuredSchemas.add(t.schema);
}

async function loadResaleIds(t) {
  await ensureResaleSchema(t);
  const rows = await t.all('SELECT product_id FROM {s}.recipe_resale_items');
  return new Set(rows.map((row) => Number(row.product_id)));
}

// Marca o desmarca. Un producto con receta no se marca (la receta ya lo costea):
// se devuelve en `skipped` para que la pantalla lo explique.
async function setResale(t, productIds, on, username = '') {
  await ensureResaleSchema(t);
  const ids = [...new Set((productIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return { changed: 0, skipped: [] };

  if (!on) {
    await t.run('DELETE FROM {s}.recipe_resale_items WHERE product_id = ANY($1::int[])', [ids]);
    return { changed: ids.length, skipped: [] };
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
      `INSERT INTO {s}.recipe_resale_items (product_id, marked_by)
       SELECT UNNEST($1::int[]), $2
       ON CONFLICT (product_id) DO UPDATE SET marked_by = EXCLUDED.marked_by, marked_at = now()`,
      [okIds, String(username || '').slice(0, 80)]
    );
  }
  return { changed: okIds.length, skipped };
}

// Una receta guardada reemplaza la marca de reventa.
async function clearResale(t, productIds) {
  await ensureResaleSchema(t);
  const ids = [...new Set((productIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length) await t.run('DELETE FROM {s}.recipe_resale_items WHERE product_id = ANY($1::int[])', [ids]);
}

module.exports = { ensureResaleSchema, loadResaleIds, setResale, clearResale };
