// Alta masiva de productos desde Excel o CSV, sin IA: se detectan las columnas por su
// encabezado, se sacan las fotos (insertadas en la hoja o como liga) y se decide qué
// renglón crea, actualiza u omite un producto.
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const XLSX = require('xlsx');
const { normalizeProductBarcode, isValidProductBarcode } = require('./barcode');

const MAX_ROWS = 2000;
const MAX_COLUMNS = 60;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const FIELDS = [
  { key: 'name', label: 'Nombre del producto' },
  { key: 'barcode', label: 'Código de barras' },
  { key: 'description', label: 'Descripción' },
  { key: 'brand', label: 'Marca' },
  { key: 'presentation', label: 'Presentación' },
  { key: 'unit', label: 'Unidad de venta' },
  { key: 'price', label: 'Precio de venta' },
  { key: 'cost', label: 'Precio de costo' },
  { key: 'category', label: 'Categoría' },
  { key: 'image', label: 'Imagen (liga)' },
];

// [campo, patrón, puntos]. Gana la coincidencia con más puntos; cada columna se usa una vez.
const HEADER_RULES = [
  ['barcode', /barra|barcode|\bean\b|\bupc\b|\bgtin\b/, 100],
  ['barcode', /^(codigo|cod)( (de |del )?(producto|articulo))?$/, 60],
  ['barcode', /\bsku\b|^clave( (de |del )?(producto|articulo))?$/, 40],
  ['cost', /\bcosto\b|\bcost\b/, 100],
  ['cost', /compra|proveedor/, 70],
  ['price', /precio (de )?(venta|publico|menudeo|unitario)|\bpvp\b|\bp (venta|publico)\b/, 100],
  ['price', /^(precio|venta|price|importe)$/, 90],
  ['price', /precio|price/, 50],
  ['name', /^(nombre|producto|articulo|item|name|product)$|nombre (del |de )?(producto|articulo)|product name/, 100],
  ['name', /nombre|producto|articulo/, 50],
  ['description', /descripcion|description|detalle/, 80],
  ['brand', /marca|brand|fabricante|laboratorio/, 90],
  ['unit', /^(unidad|um|u m|unit|uom)$|unidad (de )?(venta|medida)/, 100],
  ['presentation', /presentacion|contenido|tamano|medida|presentation|size/, 85],
  ['category', /categoria|category|departamento|depto|familia|linea|seccion/, 90],
  ['image', /imagen|foto|image|photo/, 90],
];
const HEADER_BLOCKERS = {
  price: /costo|cost\b|compra|proveedor|mayoreo/,
  cost: /mayoreo|venta|publico/,
  name: /codigo|clave|precio|costo|marca|categoria|imagen|foto|unidad|descripcion|tipo/,
};

const plain = (value) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const importError = (message) => Object.assign(new Error(message), { status: 400 });

function detectMapping(headers = []) {
  const candidates = [];
  headers.forEach((header, column) => {
    const text = plain(header);
    if (!text || /\bsat\b/.test(text)) return;
    for (const [field, pattern, score] of HEADER_RULES) {
      if (pattern.test(text) && !HEADER_BLOCKERS[field]?.test(text)) candidates.push({ field, column, score });
    }
  });
  candidates.sort((a, b) => b.score - a.score || a.column - b.column);
  const mapping = {};
  const used = new Set();
  for (const { field, column } of candidates) {
    if (mapping[field] !== undefined || used.has(column)) continue;
    mapping[field] = column;
    used.add(column);
  }
  // Muchas listas de proveedor llaman "Descripción" al nombre del artículo.
  if (mapping.name === undefined && mapping.description !== undefined) {
    mapping.name = mapping.description;
    delete mapping.description;
  }
  return mapping;
}

function sanitizeMapping(input, columns) {
  const mapping = {};
  for (const { key } of FIELDS) {
    const column = Number(input?.[key]);
    if (input?.[key] !== '' && input?.[key] !== null && Number.isInteger(column) && column >= 0 && column < columns) mapping[key] = column;
  }
  return mapping;
}

function sheetGrid(sheet) {
  if (!sheet?.['!ref']) return null;
  const full = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (full.e.r > MAX_ROWS + 15) throw importError(`El archivo tiene más de ${MAX_ROWS} filas. Divídelo en partes.`);
  const lastColumn = Math.min(range.e.c, MAX_COLUMNS - 1);
  const rows = [];
  for (let r = 0; r <= range.e.r; r += 1) {
    const cells = [];
    for (let c = 0; c <= lastColumn; c += 1) cells.push(sheet[XLSX.utils.encode_cell({ r, c })] || null);
    rows.push(cells);
  }
  return rows;
}

const cellText = (cell) => (cell ? String(cell.w ?? cell.v ?? '').trim() : '');

/** Abre el libro, elige la hoja y el renglón de encabezados que mejor se parecen a un catálogo. */
function readImportSheet(bytes, { sheetName = '' } = {}) {
  // Un CSV llega sin marca de codificación: se lee como texto para no romper los acentos.
  const isBinary = bytes.length > 3 && ((bytes[0] === 0x50 && bytes[1] === 0x4b) || (bytes[0] === 0xd0 && bytes[1] === 0xcf));
  let workbook;
  try {
    const options = { raw: true, cellNF: true, cellText: true, cellFormula: false, cellHTML: false, sheetRows: MAX_ROWS + 16 };
    workbook = isBinary
      ? XLSX.read(bytes, { ...options, type: 'buffer' })
      : XLSX.read(new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, ''), { ...options, type: 'string' });
  } catch {
    throw importError('No se pudo leer el archivo. Usa un Excel sin contraseña (.xlsx o .xls) o un CSV.');
  }
  const names = workbook.SheetNames.includes(sheetName) ? [sheetName] : workbook.SheetNames.slice(0, 20);
  let best = null;
  for (const name of names) {
    const grid = sheetGrid(workbook.Sheets[name]);
    if (!grid) continue;
    for (let r = 0; r < Math.min(grid.length, 15); r += 1) {
      const headers = grid[r].map(cellText);
      if (!headers.some(Boolean)) continue;
      const mapping = detectMapping(headers);
      const score = Object.keys(mapping).length + (mapping.name !== undefined ? 0.5 : 0);
      if (!best || score > best.score) best = { sheetName: name, headerRow: r, headers, mapping, grid, score };
    }
  }
  if (!best) throw importError('El archivo no tiene filas con datos.');
  return { ...best, sheetNames: workbook.SheetNames };
}

function parseAmount(cell) {
  if (!cell) return null;
  if (typeof cell.v === 'number') return Number.isFinite(cell.v) && cell.v >= 0 ? Number(cell.v.toFixed(4)) : null;
  let text = String(cell.v ?? '').replace(/[^0-9,.-]/g, '').replace(/^[.,]+/, '');
  if (!text) return null;
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replace(/,/g, '');
  else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(text)) text = text.replace(/\./g, '').replace(',', '.');
  else text = text.replace(',', '.');
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? Number(value.toFixed(4)) : null;
}

function parseBarcode(cell, warnings) {
  if (!cell) return '';
  let raw = String(cell.v ?? '').trim();
  if (typeof cell.v === 'number') {
    if (!Number.isSafeInteger(cell.v) || String(Math.abs(cell.v)).length > 15) {
      warnings.push('El código de barras perdió dígitos en Excel: guarda la columna como texto');
      return '';
    }
    // El formato de la celda puede conservar ceros iniciales que el número pierde.
    raw = /^\d+$/.test(String(cell.w || '')) ? String(cell.w) : String(cell.v);
  } else if (/^\d+(\.\d+)?e\+\d+$/i.test(raw)) {
    warnings.push('El código de barras está en notación científica: guarda la columna como texto');
    return '';
  }
  const barcode = normalizeProductBarcode(raw);
  if (barcode && !isValidProductBarcode(barcode)) {
    warnings.push(`Código de barras no válido (${clean(raw, 30)}): se importa sin código`);
    return '';
  }
  return barcode || '';
}

function parseUnit(text) {
  const key = plain(text);
  if (/^(kg|kgs|kilo|kilos|kilogramo|kilogramos)$/.test(key)) return { unit: 'kg', extra: '' };
  if (/^(l|lt|lts|litro|litros|liter)$/.test(key)) return { unit: 'liter', extra: '' };
  const isPiece = !key || /^(pz|pza|pzas|pieza|piezas|unidad|unidades|und|u|envase|piece)$/.test(key);
  return { unit: 'piece', extra: isPiece ? '' : clean(text, 100) };
}

/** Convierte los renglones en productos según el mapeo de columnas. */
function parseImportRows(sheet, mapping) {
  if (mapping.name === undefined) return { products: [], ignored: 0 };
  const products = [];
  let ignored = 0;
  for (let r = sheet.headerRow + 1; r < sheet.grid.length; r += 1) {
    const cells = sheet.grid[r];
    if (!cells.some((cell) => cellText(cell))) continue;
    const at = (key) => (mapping[key] === undefined ? null : cells[mapping[key]]);
    const name = clean(cellText(at('name')), 160);
    // Sin nombre, o un título de sección suelto ("BEBIDAS") en una lista que sí trae precios.
    const onlyName = mapping.price !== undefined && cells.filter((cell) => cellText(cell)).length === 1;
    if (!name || onlyName) { ignored += 1; continue; }
    const warnings = [];
    const unit = parseUnit(cellText(at('unit')));
    const price = parseAmount(at('price'));
    const cost = parseAmount(at('cost'));
    if (cellText(at('price')) && price === null) warnings.push('El precio de venta no es un número');
    if (cellText(at('cost')) && cost === null) warnings.push('El precio de costo no es un número');
    const imageCell = at('image');
    const link = String(imageCell?.l?.Target || cellText(imageCell)).trim();
    products.push({
      row: r + 1,
      name,
      barcode: parseBarcode(at('barcode'), warnings),
      description: clean(cellText(at('description')), 1000),
      brand: clean(cellText(at('brand')), 100),
      presentation: clean(cellText(at('presentation')), 100) || unit.extra,
      unit: unit.unit,
      price: price ?? 0,
      cost: cost ?? 0,
      category: clean(cellText(at('category')), 120),
      imageUrl: /^https?:\/\//i.test(link) ? link.slice(0, 1000) : '',
      warnings,
    });
  }
  return { products, ignored };
}

/* ── Fotos insertadas dentro del .xlsx ── */
function extractSheetImages(bytes, sheetName) {
  const images = new Map();
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) return images;
  try {
    const zip = XLSX.CFB.read(bytes, { type: 'buffer' });
    const files = new Map(zip.FullPaths.map((full, i) => [full.replace(/^[^/]*\//, ''), zip.FileIndex[i]]));
    const read = (file) => (files.get(file)?.content ? Buffer.from(files.get(file).content) : null);
    const xml = (file) => read(file)?.toString('utf8') || '';
    const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    const attr = (tag, name) => unescape(tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] || '');
    const relations = (file) => {
      const dir = path.posix.dirname(file);
      const rels = xml(`${dir}/_rels/${path.posix.basename(file)}.rels`);
      return new Map((rels.match(/<Relationship\b[^>]*>/g) || []).map((tag) => {
        const target = attr(tag, 'Target');
        return [attr(tag, 'Id'), {
          type: attr(tag, 'Type'),
          file: target.startsWith('/') ? target.slice(1) : path.posix.normalize(`${dir}/${target}`),
        }];
      }));
    };
    const sheetTag = (xml('xl/workbook.xml').match(/<(?:\w+:)?sheet\b[^>]*>/g) || []).find((tag) => attr(tag, 'name') === sheetName);
    const sheetFile = sheetTag && relations('xl/workbook.xml').get(attr(sheetTag, 'r:id'))?.file;
    if (!sheetFile) return images;
    for (const drawing of relations(sheetFile).values()) {
      if (!drawing.type.endsWith('/drawing')) continue;
      const media = relations(drawing.file);
      const anchors = xml(drawing.file).match(/<(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/(?:xdr:)?(?:twoCellAnchor|oneCellAnchor)>/g) || [];
      for (const anchor of anchors) {
        const row = anchor.match(/<(?:xdr:)?from>[\s\S]*?<(?:xdr:)?row>(\d+)</)?.[1];
        const embed = anchor.match(/r:embed="([^"]+)"/)?.[1];
        const file = embed && media.get(embed)?.file;
        if (row === undefined || !file || !/\.(png|jpe?g|webp|gif)$/i.test(file)) continue;
        const content = read(file);
        if (content && content.length <= MAX_IMAGE_BYTES && !images.has(Number(row) + 1)) images.set(Number(row) + 1, content);
      }
    }
  } catch {
    // Un libro con dibujos raros se importa igual, sólo que sin esas fotos.
  }
  return images;
}

/* ── Fotos por liga: sólo direcciones públicas, para que nadie use el servidor como puente ── */
const blocked = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]
  .forEach(([address, prefix]) => blocked.addSubnet(address, prefix, 'ipv4'));
[['::', 128], ['::1', 128], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]
  .forEach(([address, prefix]) => blocked.addSubnet(address, prefix, 'ipv6'));

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (!family || address.toLowerCase().startsWith('::ffff:')) return false;
  return !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some((item) => !isPublicAddress(item.address))) return callback(new Error('Dirección no permitida'));
    return options?.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
}

function fetchPublicImage(link, redirects = 3) {
  return new Promise((resolve, reject) => {
    const url = new URL(link);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.port || (net.isIP(host) && !isPublicAddress(host))) {
      return reject(new Error('Dirección no permitida'));
    }
    const client = url.protocol === 'https:' ? https : http;
    const request = client.get(url, { lookup: publicLookup, signal: AbortSignal.timeout(8000) }, (response) => {
      const { statusCode, headers } = response;
      if (statusCode >= 300 && statusCode < 400 && headers.location && redirects > 0) {
        response.resume();
        return resolve(fetchPublicImage(new URL(headers.location, url).href, redirects - 1));
      }
      if (statusCode !== 200 || !/^image\//i.test(headers['content-type'] || '')) {
        response.resume();
        return reject(new Error('La liga no devuelve una imagen'));
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) response.destroy(new Error('Imagen demasiado grande'));
        else chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

/* ── Qué se crea, qué se actualiza y qué se omite ── */
function shapeForBusiness(product, grocery) {
  if (grocery) return product;
  // Fuera de tienda no hay campos de marca/presentación: se conservan en nombre y descripción.
  const { brand, presentation } = product;
  const name = presentation && !plain(product.name).includes(plain(presentation))
    ? clean(`${product.name} ${presentation}`, 160) : product.name;
  const description = brand ? clean([product.description, `Marca: ${brand}`].filter(Boolean).join(' · '), 1000) : product.description;
  return { ...product, name, description, brand: '', presentation: '', unit: 'piece' };
}

const productKey = (name, brand, presentation) => [name, brand, presentation].map(plain).join('|');

function planImport(products, existing, { grocery = false, updateExisting = false } = {}) {
  const byBarcode = new Map();
  const byKey = new Map();
  for (const row of existing) {
    const barcode = normalizeProductBarcode(row.barcode);
    if (barcode) byBarcode.set(barcode, row);
    if (row.item_type === 'supply') continue;
    const key = grocery ? productKey(row.name, row.grocery_brand, row.grocery_presentation) : productKey(row.name, '', '');
    if (!byKey.has(key)) byKey.set(key, row);
  }
  const seenBarcodes = new Set();
  const seenKeys = new Set();
  const touched = new Set();
  return products.map((source) => {
    const product = shapeForBusiness(source, grocery);
    const key = productKey(product.name, product.brand, product.presentation);
    const skip = (reason) => ({ ...product, action: 'skip', reason });
    if (product.barcode ? seenBarcodes.has(product.barcode) : seenKeys.has(key)) {
      return skip(product.barcode ? 'Código de barras repetido en el archivo' : 'Producto repetido en el archivo');
    }
    if (product.barcode) seenBarcodes.add(product.barcode);
    seenKeys.add(key);

    let match = product.barcode ? byBarcode.get(product.barcode) : null;
    if (match?.item_type === 'supply') return skip('Ese código ya lo usa un insumo');
    if (!match) {
      const sameName = byKey.get(key);
      // Mismo nombre pero otro código de barras: es otro artículo.
      if (sameName && !(product.barcode && normalizeProductBarcode(sameName.barcode))) match = sameName;
    }
    if (!match) return { ...product, action: 'create' };
    if (!updateExisting) return { ...skip('Ya existe'), existingId: match.id };
    if (touched.has(match.id)) return skip('Producto repetido en el archivo');
    touched.add(match.id);
    return { ...product, action: 'update', existingId: match.id, existing: match };
  });
}

module.exports = {
  FIELDS,
  MAX_ROWS,
  detectMapping,
  extractSheetImages,
  fetchPublicImage,
  isPublicAddress,
  parseAmount,
  parseImportRows,
  planImport,
  readImportSheet,
  sanitizeMapping,
};
