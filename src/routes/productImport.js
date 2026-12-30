// Rutas del alta masiva desde Excel/CSV. Se montan dentro de /api/products (sólo dueño).
const express = require('express');
const fs = require('node:fs/promises');
const { getSetting } = require('../db');
const { catalogFileKind } = require('../utils/catalogFiles');
const { createImageUpload, deleteManagedUpload, saveImageBuffer, safeUnlink } = require('../utils/uploads');
const { ensureCostingSchema } = require('../utils/costing');
const { recalculateAffectedRecipeCosts } = require('../utils/recipes');
const {
  FIELDS, extractSheetImages, fetchPublicImage, parseImportRows, planImport, readImportSheet, sanitizeMapping,
} = require('../utils/productImport');

const router = express.Router();
// El proxy corta las peticiones largas: las fotos que no alcancen se completan al reimportar.
const IMAGE_BUDGET_MS = 35000;
const PREVIEW_ROWS = 200;

const upload = createImageUpload({
  scopeResolver: (req) => req.tenant.slug,
  fileValidator: (file) => catalogFileKind(file) === 'spreadsheet',
  unsupportedMessage: 'Usa un archivo Excel (.xlsx o .xls) o CSV.',
  tempPrefix: 'prod-import',
  maxFields: 10,
  fieldSize: 20 * 1024,
});

const flag = (value) => value === true || value === 'true' || value === '1';
const categoryKey = (name) => String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function analyze(req) {
  if (!req.file) throw Object.assign(new Error('Selecciona el archivo Excel o CSV'), { status: 400 });
  const bytes = await fs.readFile(req.file.path);
  const sheet = readImportSheet(bytes, { sheetName: String(req.body?.sheet || '') });
  let mapping = sheet.mapping;
  if (req.body?.mapping) {
    try { mapping = sanitizeMapping(JSON.parse(req.body.mapping), sheet.headers.length); } catch {
      throw Object.assign(new Error('La relación de columnas no es válida'), { status: 400 });
    }
  }
  const { products, ignored } = parseImportRows(sheet, mapping);
  await ensureCostingSchema(req.tdb);
  const existing = await req.tdb.all(
    `SELECT p.id, p.name, p.barcode, p.image, p.price::float AS price, COALESCE(p.unit_cost, 0)::float AS unit_cost,
            p.grocery_brand, p.grocery_presentation, COALESCE(p.item_type, 'product') AS item_type,
            EXISTS (SELECT 1 FROM {s}.product_recipe_items r WHERE r.product_id = p.id) AS has_recipe
       FROM {s}.products p`
  );
  const grocery = (await getSetting(req.tdb, 'business_type', 'restaurant')) === 'grocery';
  const plan = planImport(products, existing, { grocery, updateExisting: flag(req.body?.updateExisting) });
  const images = extractSheetImages(bytes, sheet.sheetName);
  return { sheet, mapping, plan, ignored, images, grocery };
}

const summarize = (plan) => ({
  create: plan.filter((item) => item.action === 'create').length,
  update: plan.filter((item) => item.action === 'update').length,
  skip: plan.filter((item) => item.action === 'skip').length,
});

router.post('/preview', upload.single('file'), async (req, res, next) => {
  try {
    const { sheet, mapping, plan, ignored, images, grocery } = await analyze(req);
    res.json({
      fields: FIELDS,
      headers: sheet.headers,
      mapping,
      sheet: sheet.sheetName,
      sheets: sheet.sheetNames,
      grocery,
      totals: {
        ...summarize(plan),
        rows: plan.length,
        ignored,
        images: plan.filter((item) => item.imageUrl || images.has(item.row)).length,
        warnings: plan.filter((item) => item.warnings.length).length,
        withoutPrice: plan.filter((item) => item.action === 'create' && !item.price).length,
      },
      rows: plan.slice(0, PREVIEW_ROWS).map(({ existing, imageUrl, ...item }) => ({
        ...item, hasImage: Boolean(imageUrl || images.has(item.row)),
      })),
    });
  } catch (error) { next(error); } finally {
    if (req.file) await safeUnlink(req.file.path).catch(() => {});
  }
});

async function prepareImages(plan, embedded, scope) {
  const saved = new Map();
  const wanted = plan.filter((item) => (item.action === 'create' || (item.action === 'update' && !item.existing.image))
    && (embedded.has(item.row) || item.imageUrl));
  const deadline = Date.now() + IMAGE_BUDGET_MS;
  let next = 0;
  let failed = 0;
  async function worker() {
    while (next < wanted.length && Date.now() < deadline) {
      const item = wanted[next];
      next += 1;
      try {
        const bytes = embedded.get(item.row) || await fetchPublicImage(item.imageUrl);
        saved.set(item.row, await saveImageBuffer(bytes, { scope, outputPrefix: 'prod' }));
      } catch {
        failed += 1;
      }
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  return { saved, failed, pending: wanted.length - next };
}

router.post('/commit', upload.single('file'), async (req, res, next) => {
  let photos = { saved: new Map(), failed: 0, pending: 0 };
  try {
    const { plan, images, mapping } = await analyze(req);
    const creates = plan.filter((item) => item.action === 'create');
    const updates = plan.filter((item) => item.action === 'update');
    if (!creates.length && !updates.length) return res.status(400).json({ error: 'No hay productos nuevos ni cambios que importar' });
    const createCategories = req.body?.createCategories === undefined || flag(req.body.createCategories);
    photos = await prepareImages(plan, images, req.tenant.slug);
    const actor = req.user?.username || 'owner';

    const result = await req.tdb.tx(async (tx) => {
      const categories = new Map((await tx.all('SELECT id, name FROM {s}.categories ORDER BY id'))
        .map((row) => [categoryKey(row.name), row.id]));
      let createdCategories = 0;
      for (const item of [...creates, ...updates]) {
        const key = categoryKey(item.category);
        if (!key || categories.has(key) || !createCategories) continue;
        const row = await tx.get('INSERT INTO {s}.categories (name, sort) VALUES ($1, 0) RETURNING id', [item.category]);
        categories.set(key, row.id);
        createdCategories += 1;
      }
      const record = (item) => ({
        id: item.existingId || null,
        name: item.name,
        description: item.description,
        price: item.price,
        cost: item.cost,
        category_id: categories.get(categoryKey(item.category)) || null,
        image: photos.saved.get(item.row) || null,
        barcode: item.barcode || null,
        brand: item.brand,
        presentation: item.presentation,
        unit: item.unit,
      });
      const columns = `id int, name text, description text, price numeric, cost numeric, category_id int,
        image text, barcode text, brand text, presentation text, unit text`;
      const ledger = [];

      if (creates.length) {
        // Sin precio de venta el producto entra apagado para que no se venda en $0.
        const inserted = await tx.all(
          `INSERT INTO {s}.products (name, description, price, unit_cost, category_id, image, active, pos_active, barcode, grocery_brand, grocery_presentation, grocery_unit)
           SELECT x.name, x.description, x.price, x.cost, x.category_id, x.image,
                  CASE WHEN x.price > 0 THEN 1 ELSE 0 END, CASE WHEN x.price > 0 THEN 1 ELSE 0 END,
                  x.barcode, x.brand, x.presentation, x.unit
             FROM jsonb_to_recordset($1::jsonb) AS x(${columns})
           RETURNING id, unit_cost::float AS cost`,
          [JSON.stringify(creates.map(record))]
        );
        ledger.push(...inserted.filter((row) => row.cost > 0).map((row) => ({ id: row.id, previous: 0, cost: row.cost })));
      }

      const changedCosts = [];
      if (updates.length) {
        const fields = updates.map((item) => {
          const fixedCost = item.existing.has_recipe || !(item.cost > 0);
          if (!fixedCost && Math.abs(item.cost - item.existing.unit_cost) > 0.00001) {
            ledger.push({ id: item.existingId, previous: item.existing.unit_cost, cost: item.cost });
            changedCosts.push(item.existingId);
          }
          return { ...record(item), cost: fixedCost ? 0 : item.cost };
        });
        // Sólo se pisa lo que el archivo sí trae; el nombre y la foto ya puesta se respetan.
        await tx.run(
          `UPDATE {s}.products p SET
             description = COALESCE(NULLIF(x.description, ''), p.description),
             price = CASE WHEN x.price > 0 THEN x.price ELSE p.price END,
             unit_cost = CASE WHEN x.cost > 0 THEN x.cost ELSE p.unit_cost END,
             category_id = COALESCE(x.category_id, p.category_id),
             image = COALESCE(x.image, p.image),
             barcode = COALESCE(x.barcode, p.barcode),
             grocery_brand = COALESCE(NULLIF(x.brand, ''), p.grocery_brand),
             grocery_presentation = COALESCE(NULLIF(x.presentation, ''), p.grocery_presentation),
             grocery_unit = CASE WHEN $2::boolean THEN x.unit ELSE p.grocery_unit END
           FROM jsonb_to_recordset($1::jsonb) AS x(${columns})
           WHERE p.id = x.id`,
          [JSON.stringify(fields), mapping.unit !== undefined]
        );
      }

      if (ledger.length) {
        await tx.run(
          `INSERT INTO {s}.product_cost_ledger (product_id, source_type, reference_label, previous_cost, entry_cost, new_cost, method, notes, actor)
           SELECT x.id, 'manual_edit', 'Importación de catálogo', x.previous, x.cost, x.cost, 'manual', 'Costo tomado del archivo importado', $2
             FROM jsonb_to_recordset($1::jsonb) AS x(id int, previous numeric, cost numeric)`,
          [JSON.stringify(ledger), actor]
        );
      }
      if (changedCosts.length) {
        await recalculateAffectedRecipeCosts(tx, changedCosts, [], {
          referenceLabel: 'Importación de catálogo', notes: 'Recalculado por cambio de costo en componente', actor,
        });
      }
      return { createdCategories };
    });

    res.json({
      ok: true,
      ...summarize(plan),
      createdCategories: result.createdCategories,
      images: photos.saved.size,
      imagesFailed: photos.failed,
      imagesPending: photos.pending,
    });
  } catch (error) {
    for (const image of photos.saved.values()) await deleteManagedUpload(image).catch(() => {});
    next(error);
  } finally {
    if (req.file) await safeUnlink(req.file.path).catch(() => {});
  }
});

module.exports = router;
