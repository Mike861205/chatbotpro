/**
 * Vendedor externo (venta en ruta): el dueño carga mercancía a sus vendedores —o los deja vender del
 * inventario de su sucursal— y ellos cobran desde el celular en los negocios que visitan.
 *
 * Cada venta es un pedido normal (`channel='pos'`, `source_channel='vendedor'`), por eso aparece en
 * Pedidos, Ventas, Dashboard y facturación sin nada extra. Lo propio del vendedor (mercancía en su
 * poder, clientes de su ruta, efectivo por entregar) vive en las tablas `field_*`, que se crean al
 * primer uso.
 *
 * Pedidos (preventa): el vendedor levanta el pedido, el almacén lo surte y se lo entrega, y al dejarlo
 * con el cliente se vuelve una de estas ventas. Ver `fieldOrders.js`.
 *
 * Inventario:
 *  - `assigned`: lo cargado sale de la sucursal al vendedor; la venta descuenta al vendedor
 *    (la sucursal ya lo había entregado). El inventario global baja con el pedido, como siempre.
 *  - `general`: no carga nada; cada venta descuenta de su sucursal, igual que la caja.
 */
const { encrypt, decrypt } = require('./crypto');
const { itemsCost, ensureCostingSchema } = require('./costing');
const { ensurePurchasingSchema } = require('./purchasing');
const {
  ensureBranchStockSchema, initializeBranchStock, applyBranchSaleStock, restoreBranchSaleStock,
} = require('./branchStock');
const { ensureSupplyRecipeSchema, loadRecipeGraph } = require('./recipes');
const { isProductAvailableToday } = require('./productAvailability');
const { loadProductTaxConfig, effectiveProductPrice } = require('./productTax');

const FIELD_SALES_MODULE = 'vendedores-externos';
const FIELD_SALES_MODELS = Object.freeze(['grocery', 'furniture', 'health']);
const FIELD_SALE_SOURCE = 'vendedor';
const FIELD_PAYMENT_METHODS = Object.freeze(['cash', 'transfer', 'card', 'credit']);
const STOCK_MODES = Object.freeze(['assigned', 'general']);
// `orders`: sólo levanta pedidos; `both`: además vende y cobra en el momento lo que trae.
const SALES_MODES = Object.freeze(['orders', 'both']);
// Una venta guardada sin señal se acepta con su hora original hasta 3 días después.
const OFFLINE_MAX_AGE_MS = 72 * 60 * 60 * 1000;

const ensuredSchemas = new Set();

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}
const qtyRound = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(4)) : 0;
};
const money = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(2)) : 0;
};
const clean = (value, max) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const positiveId = (value) => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

function parseArray(raw) {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
function parseObject(raw) {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function isFieldSalesModel(businessType) {
  return FIELD_SALES_MODELS.includes(String(businessType || '').trim().toLowerCase());
}

/** Crea lo que hace falta la primera vez (no en el arranque: ver deploy con cambios de esquema). */
async function ensureFieldSalesSchema(t) {
  if (!t?.schema || ensuredSchemas.has(t.schema)) return;
  await ensureCostingSchema(t);
  await ensurePurchasingSchema(t);
  await ensureBranchStockSchema(t);
  await ensureSupplyRecipeSchema(t);
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.field_sellers (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', username TEXT NOT NULL,
      password_hash TEXT NOT NULL, branch_id INTEGER NOT NULL, stock_mode TEXT NOT NULL DEFAULT 'assigned',
      allow_credit INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
      token_version INTEGER NOT NULL DEFAULT 1, last_seen_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_field_sellers_username ON {s}.field_sellers(lower(username));
    CREATE TABLE IF NOT EXISTS {s}.field_stock (
      seller_id INTEGER NOT NULL, product_id INTEGER NOT NULL, quantity NUMERIC(14,4) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (seller_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS {s}.field_stock_moves (
      id SERIAL PRIMARY KEY, seller_id INTEGER NOT NULL, product_id INTEGER NOT NULL, product_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL, quantity NUMERIC(14,4) NOT NULL, order_id INTEGER, branch_id INTEGER,
      created_by TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_field_stock_moves_seller ON {s}.field_stock_moves(seller_id, id DESC);
    CREATE TABLE IF NOT EXISTS {s}.field_clients (
      id SERIAL PRIMARY KEY, seller_id INTEGER NOT NULL, name TEXT NOT NULL, contact_enc TEXT, phone_enc TEXT,
      address_enc TEXT, lat NUMERIC(10,7), lng NUMERIC(10,7), created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS {s}.field_sales (
      order_id INTEGER PRIMARY KEY, seller_id INTEGER NOT NULL, client_id INTEGER, client_name TEXT NOT NULL DEFAULT '',
      stock_mode TEXT NOT NULL, offline INTEGER NOT NULL DEFAULT 0, charged_total NUMERIC(12,2)
    );
    CREATE INDEX IF NOT EXISTS idx_field_sales_seller ON {s}.field_sales(seller_id, order_id DESC);
    CREATE TABLE IF NOT EXISTS {s}.field_cash (
      id SERIAL PRIMARY KEY, seller_id INTEGER NOT NULL, order_id INTEGER, kind TEXT NOT NULL,
      method TEXT NOT NULL, amount NUMERIC(12,2) NOT NULL, settlement_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_field_cash_pending ON {s}.field_cash(seller_id) WHERE settlement_id IS NULL;
    CREATE TABLE IF NOT EXISTS {s}.field_settlements (
      id SERIAL PRIMARY KEY, seller_id INTEGER NOT NULL, expected_cash NUMERIC(12,2) NOT NULL,
      received_cash NUMERIC(12,2) NOT NULL, difference NUMERIC(12,2) NOT NULL, other_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE {s}.field_sellers ADD COLUMN IF NOT EXISTS sales_mode TEXT NOT NULL DEFAULT 'both';
    ALTER TABLE {s}.field_clients ADD COLUMN IF NOT EXISTS client_key TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_field_clients_key ON {s}.field_clients(seller_id, client_key);
    CREATE TABLE IF NOT EXISTS {s}.field_orders (
      id SERIAL PRIMARY KEY, seller_id INTEGER NOT NULL, order_key TEXT NOT NULL, client_id INTEGER NOT NULL,
      client_name TEXT NOT NULL, branch_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      items TEXT NOT NULL, total NUMERIC(12,2) NOT NULL, quoted_total NUMERIC(12,2), notes TEXT NOT NULL DEFAULT '',
      delivery_date DATE, offline INTEGER NOT NULL DEFAULT 0, sale_order_id INTEGER,
      fail_note TEXT NOT NULL DEFAULT '', cancel_note TEXT NOT NULL DEFAULT '',
      taken_at TIMESTAMPTZ NOT NULL DEFAULT now(), created_at TIMESTAMPTZ NOT NULL DEFAULT now(), printed_at TIMESTAMPTZ,
      ready_at TIMESTAMPTZ, loaded_at TIMESTAMPTZ, closed_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_field_orders_key ON {s}.field_orders(seller_id, order_key);
    CREATE INDEX IF NOT EXISTS idx_field_orders_open ON {s}.field_orders(seller_id, status) WHERE status IN ('pending','ready','loaded');
  `);
  ensuredSchemas.add(t.schema);
}

async function prepareFieldSales(t, actor = 'system') {
  await ensureFieldSalesSchema(t);
  await initializeBranchStock(t, actor);
}

// ───────────────────────── Vendedores ─────────────────────────

const USERNAME_RE = /^[a-z0-9._-]{3,40}$/;

function normalizeSellerInput(body = {}, { isNew = false } = {}) {
  const name = clean(body.name, 100);
  const phone = clean(body.phone, 30);
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  const branchId = positiveId(body.branchId);
  const stockMode = STOCK_MODES.includes(body.stockMode) ? body.stockMode : null;
  const salesMode = SALES_MODES.includes(body.salesMode) ? body.salesMode : 'both';
  if (name.length < 2) throw fail(400, 'Escribe el nombre del vendedor');
  if (!USERNAME_RE.test(username)) throw fail(400, 'El usuario debe tener de 3 a 40 letras, números, puntos o guiones (sin espacios)');
  if ((isNew || password) && (password.length < 6 || password.length > 128)) throw fail(400, 'La contraseña debe tener al menos 6 caracteres');
  if (!branchId) throw fail(400, 'Selecciona la sucursal del vendedor');
  if (!stockMode) throw fail(400, 'Elige de qué inventario vende');
  return {
    name, phone, username, password, branchId, stockMode, salesMode,
    allowCredit: body.allowCredit ? 1 : 0,
    active: body.active === false || body.active === 0 ? 0 : 1,
  };
}

const SELLER_COLUMNS = `id, name, phone, username, branch_id, stock_mode, sales_mode, allow_credit, active, token_version,
  last_seen_at, created_at`;

async function getSeller(t, id, { lock = false } = {}) {
  const sellerId = positiveId(id);
  if (!sellerId) return null;
  return t.get(`SELECT ${SELLER_COLUMNS} FROM {s}.field_sellers WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [sellerId]);
}

async function heldUnits(t, sellerId) {
  const row = await t.get('SELECT COALESCE(SUM(quantity),0)::float AS units FROM {s}.field_stock WHERE seller_id=$1 AND quantity>0', [sellerId]);
  return qtyRound(row?.units);
}

/** Mercancía que el vendedor trae apartada para entregar pedidos: no la puede vender ni devolver suelta. */
async function reservedUnits(t, sellerId) {
  const rows = await t.all("SELECT items FROM {s}.field_orders WHERE seller_id=$1 AND status='loaded'", [sellerId]);
  const reserved = new Map();
  for (const item of rows.flatMap((row) => parseArray(row.items))) {
    reserved.set(Number(item.id), qtyRound((reserved.get(Number(item.id)) || 0) + Number(item.picked || 0)));
  }
  return reserved;
}

/** Lo que ya está pedido y sigue en el almacén, por producto. */
async function committedUnits(t, branchId) {
  const rows = await t.all("SELECT items FROM {s}.field_orders WHERE branch_id=$1 AND status IN ('pending','ready')", [branchId]);
  const committed = new Map();
  for (const item of rows.flatMap((row) => parseArray(row.items))) {
    committed.set(Number(item.id), qtyRound((committed.get(Number(item.id)) || 0) + Number(item.picked ?? item.qty ?? 0)));
  }
  return committed;
}

// ───────────────────────── Catálogo del vendedor ─────────────────────────

/**
 * Todo lo que el vendedor puede ofrecer. `stock` es lo que puede vender en el momento (lo que trae o,
 * con inventario general, lo de la sucursal) y `warehouse` lo que el almacén tiene libre para un pedido.
 */
async function loadSellerCatalog(t, seller, { timeZone = 'America/Mexico_City' } = {}) {
  const assigned = seller.stock_mode === 'assigned';
  const [products, variants, categories, branchRows, carriedRows, reserved, committed, taxConfig, recipeGraph] = await Promise.all([
    t.all(`SELECT id, category_id, name, price::float AS price, image, sale_days, barcode, grocery_brand, grocery_presentation, grocery_unit
           FROM {s}.products WHERE pos_active=1 AND COALESCE(item_type,'product')='product' ORDER BY name`),
    t.all('SELECT id, product_id, name, price::float AS price FROM {s}.product_variants WHERE active=1 ORDER BY sort, id'),
    t.all('SELECT id, name FROM {s}.categories ORDER BY sort, name'),
    t.all('SELECT product_id, quantity::float AS quantity FROM {s}.branch_inventory WHERE branch_id=$1', [seller.branch_id]),
    t.all('SELECT product_id, quantity::float AS quantity FROM {s}.field_stock WHERE seller_id=$1', [seller.id]),
    reservedUnits(t, seller.id),
    committedUnits(t, seller.branch_id),
    loadProductTaxConfig(t),
    loadRecipeGraph(t),
  ]);
  const branchStock = new Map(branchRows.map((row) => [Number(row.product_id), qtyRound(row.quantity)]));
  const carried = new Map(carriedRows.map((row) => [Number(row.product_id), qtyRound(row.quantity - (reserved.get(Number(row.product_id)) || 0))]));
  const list = [];
  for (const product of products) {
    if (!isProductAvailableToday(product, new Date(), timeZone)) continue;
    const id = Number(product.id);
    const hasRecipe = recipeGraph.has(id);
    list.push({
      id,
      categoryId: Number(product.category_id || 0),
      name: product.name,
      presentation: product.grocery_presentation || '',
      brand: product.grocery_brand || '',
      unit: product.grocery_unit || 'pcs',
      barcode: product.barcode || '',
      image: product.image || '',
      price: effectiveProductPrice(product.price, taxConfig),
      // Un producto con receta no tiene existencia propia.
      stock: hasRecipe ? null : ((assigned ? carried : branchStock).get(id) || 0),
      warehouse: hasRecipe ? null : qtyRound((branchStock.get(id) || 0) - (committed.get(id) || 0)),
      // Lo que se prepara al momento no se puede surtir desde el almacén.
      orderable: !hasRecipe,
      variants: variants.filter((variant) => Number(variant.product_id) === id)
        .map((variant) => ({ id: Number(variant.id), name: variant.name, price: effectiveProductPrice(variant.price, taxConfig) })),
    });
  }
  return { categories: categories.map((row) => ({ id: Number(row.id), name: row.name })), products: list };
}

/**
 * Convierte lo que manda el celular (sólo producto, cantidad y variante) en lo que espera la caja.
 * El precio de una variante se lee aquí: el celular nunca decide precios.
 */
async function buildSaleInput(t, rawItems) {
  const lines = (Array.isArray(rawItems) ? rawItems : []).slice(0, 200).map((item) => ({
    productId: positiveId(item?.productId),
    variantId: positiveId(item?.variantId),
    qty: Number(item?.qty),
  }));
  if (!lines.length) throw fail(400, 'Agrega al menos un producto');
  if (lines.some((line) => !line.productId)) throw fail(400, 'Uno de los productos no es válido');
  const variantIds = lines.map((line) => line.variantId).filter(Boolean);
  const [variants, products] = variantIds.length
    ? await Promise.all([
      t.all('SELECT id, product_id, name, price::float AS price FROM {s}.product_variants WHERE active=1 AND id = ANY($1::int[])', [variantIds]),
      t.all('SELECT id, name FROM {s}.products WHERE id = ANY($1::int[])', [lines.map((line) => line.productId)]),
    ])
    : [[], []];
  const taxConfig = variantIds.length ? await loadProductTaxConfig(t) : null;
  const variantById = new Map(variants.map((row) => [Number(row.id), row]));
  const productNames = new Map(products.map((row) => [Number(row.id), row.name]));
  return lines.map((line) => {
    if (!line.variantId) return { productId: line.productId, qty: line.qty };
    const variant = variantById.get(line.variantId);
    if (!variant || Number(variant.product_id) !== line.productId) throw fail(400, 'Esa presentación ya no está disponible');
    return {
      productId: line.productId,
      qty: line.qty,
      variantId: line.variantId,
      variantName: variant.name,
      name: `${productNames.get(line.productId) || 'Producto'} (${variant.name})`,
      price: effectiveProductPrice(variant.price, taxConfig),
      cartKey: `${line.productId}:${line.variantId}`,
    };
  });
}

function quantitiesByProduct(items) {
  const totals = new Map();
  for (const item of items) {
    const id = Number(item.id);
    totals.set(id, qtyRound((totals.get(id) || 0) + Number(item.qty || 0)));
  }
  return totals;
}

async function addSellerStock(t, sellerId, productId, delta) {
  await t.run(`INSERT INTO {s}.field_stock(seller_id, product_id, quantity, updated_at) VALUES($1,$2,$3,now())
    ON CONFLICT(seller_id, product_id) DO UPDATE SET quantity={s}.field_stock.quantity+EXCLUDED.quantity, updated_at=now()`,
  [sellerId, productId, delta]);
}

async function recordMove(t, move) {
  await t.run(`INSERT INTO {s}.field_stock_moves(seller_id, product_id, product_name, kind, quantity, order_id, branch_id, created_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [move.sellerId, move.productId, move.productName || '', move.kind, move.quantity, move.orderId || null, move.branchId || null, move.actor || '']);
}

// ───────────────────────── Venta ─────────────────────────

const SALE_SELECT = `o.id, o.items, o.subtotal::float AS subtotal, o.total::float AS total, o.status,
  o.payment_status, o.payment_method, o.payment_breakdown, o.cash_received::float AS cash_received,
  o.cash_change::float AS cash_change, o.order_notes, o.cancel_note, f.seller_id, f.client_id, f.client_name,
  f.offline, f.charged_total::float AS charged_total`;

function mapSale(row) {
  const breakdown = parseObject(row.payment_breakdown);
  return {
    id: Number(row.id),
    sellerId: Number(row.seller_id),
    sellerName: row.seller_name || '',
    clientId: row.client_id ? Number(row.client_id) : null,
    clientName: row.client_name || '',
    items: parseArray(row.items).map((item) => ({ id: Number(item.id), name: item.name, qty: Number(item.qty), price: Number(item.price) })),
    subtotal: Number(row.subtotal || 0),
    total: Number(row.total || 0),
    status: row.status,
    cancelled: row.status === 'cancelado',
    cancelNote: row.cancel_note || '',
    paymentStatus: row.payment_status || 'paid',
    paymentMethod: row.payment_method,
    pendingCredit: row.status !== 'cancelado' && row.payment_status === 'pending',
    soldOnCredit: Boolean(breakdown.creditOriginalAmount),
    cashReceived: Number(row.cash_received || 0),
    cashChange: Number(row.cash_change || 0),
    notes: row.order_notes || '',
    offline: Number(row.offline) === 1,
    chargedTotal: row.charged_total === null || row.charged_total === undefined ? null : Number(row.charged_total),
    createdAt: row.created_at || '',
  };
}

async function getSale(t, orderId, { timeZone }) {
  const row = await t.get(`SELECT ${SALE_SELECT}, s.name AS seller_name,
      to_char(o.created_at AT TIME ZONE '${timeZone}', 'DD/MM/YYYY HH24:MI') AS created_at
    FROM {s}.field_sales f JOIN {s}.orders o ON o.id=f.order_id LEFT JOIN {s}.field_sellers s ON s.id=f.seller_id
    WHERE f.order_id=$1`, [orderId]);
  return row ? mapSale(row) : null;
}

function saleKey(sellerId, clientKey) {
  const key = String(clientKey || '').trim();
  if (!/^[a-zA-Z0-9_-]{12,60}$/.test(key)) throw fail(400, 'La clave de seguridad de la venta no es válida');
  return `vs${sellerId}_${key}`;
}

function soldAtFrom(value, offline, now = Date.now()) {
  if (!offline) return null;
  const stamp = new Date(value || '').getTime();
  if (!Number.isFinite(stamp) || stamp > now || now - stamp > OFFLINE_MAX_AGE_MS) return null;
  return new Date(stamp);
}

/** Negocio de la ruta por su número o, si se dio de alta sin señal, por la clave que le puso el celular. */
async function findClient(t, sellerId, body = {}) {
  const id = positiveId(body?.clientId);
  const key = clientKey(body?.clientKey);
  if (!id && !key) return null;
  const client = id
    ? await t.get('SELECT id, name, phone_enc FROM {s}.field_clients WHERE id=$1 AND seller_id=$2', [id, sellerId])
    : await t.get('SELECT id, name, phone_enc FROM {s}.field_clients WHERE client_key=$1 AND seller_id=$2', [key, sellerId]);
  if (!client) throw fail(400, 'Ese cliente ya no está en tu ruta');
  return client;
}

/**
 * Registra una venta del vendedor. `deps` trae las reglas de la caja (precios, impuestos,
 * promociones y medios de pago) para que ambos cobren igual. Con `deps.order` la venta es la entrega
 * de un pedido ya surtido: productos, precios y cliente salen del pedido.
 */
async function createFieldSale(t, sellerId, body, deps) {
  const key = saleKey(sellerId, body?.idempotencyKey);
  const findExisting = async () => t.get("SELECT id FROM {s}.orders WHERE channel='pos' AND pos_idempotency_key=$1 LIMIT 1", [key]);
  const existing = await findExisting();
  if (existing) return { duplicate: true, orderId: Number(existing.id) };

  // Una venta guardada sin señal ya ocurrió: se registra aunque el inventario no cuadre.
  const offline = body?.offline === true;
  const soldAt = soldAtFrom(body?.soldAt, offline);
  const method = String(body?.paymentMethod || '').trim();
  if (!FIELD_PAYMENT_METHODS.includes(method)) throw fail(400, 'Elige cómo te pagaron');
  const notes = clean(body?.notes, 240);

  try {
    return await t.tx(async (tx) => {
      // Un vendedor, una venta a la vez: evita vender dos veces la misma pieza.
      const seller = await getSeller(tx, sellerId, { lock: true });
      if (!seller || !Number(seller.active)) throw fail(403, 'Tu acceso está desactivado');
      const branch = await tx.get('SELECT id, name FROM {s}.branches WHERE id=$1', [seller.branch_id]);
      if (!branch) throw fail(409, 'Tu sucursal ya no existe. Avisa al administrador.');

      const order = deps.order ? await deps.order.open(tx, seller) : null;
      // Lo surtido en un pedido siempre va en manos del vendedor, trabaje como trabaje.
      const fromSeller = Boolean(order) || seller.stock_mode === 'assigned';
      if (!order && !offline && seller.sales_mode === 'orders') throw fail(403, 'Tu usuario sólo levanta pedidos. Pide al administrador activar la venta directa.');
      const client = await findClient(tx, seller.id, order ? { clientId: order.clientId } : body);

      const items = order ? order.items : await deps.normalizeItems(tx, await buildSaleInput(tx, body?.items));
      const subtotal = money(items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0));
      const total = subtotal;

      const paymentInput = {};
      if (method === 'credit') {
        if (!Number(seller.allow_credit)) throw fail(403, 'No tienes permitido vender a crédito');
        if (!client) throw fail(400, 'Para vender a crédito elige el negocio que te va a deber');
        paymentInput.creditCustomerName = client.name;
        paymentInput.creditCustomerPhone = decrypt(client.phone_enc) || '';
      }
      if (method === 'card') paymentInput.cardType = body?.cardType === 'credit' ? 'credit' : 'debit';
      const payment = await deps.normalizePayment(tx, method, paymentInput, total, method === 'cash' ? (body?.cashReceived || total) : 0);
      const paymentStatus = method === 'credit' ? 'pending' : 'paid';

      const quantities = quantitiesByProduct(items);
      if (!order && fromSeller) {
        const reserved = await reservedUnits(tx, seller.id);
        for (const [productId, quantity] of quantities) {
          const row = await tx.get('SELECT quantity::float AS quantity FROM {s}.field_stock WHERE seller_id=$1 AND product_id=$2 FOR UPDATE', [seller.id, productId]);
          const available = qtyRound((row?.quantity || 0) - (reserved.get(productId) || 0));
          if (!offline && available < quantity) {
            const name = items.find((item) => Number(item.id) === productId)?.name || 'Producto';
            throw fail(409, `Sólo te quedan ${Math.max(0, available)} de ${name}`);
          }
        }
      }

      const orderNote = [`Vendedor: ${seller.name}`, client ? `Cliente: ${client.name}` : '', order ? `Pedido ${order.folio}` : '', notes].filter(Boolean).join(' · ').slice(0, 240);
      const saved = await tx.get(
        `INSERT INTO {s}.orders
          (customer_id, items, subtotal, total, status, channel, source_channel, delivery, notes, order_notes,
           payment_method, payment_breakdown, cash_received, cash_change, service_branch_id, service_branch_name,
           cogs_total, pos_idempotency_key, payment_status, created_at)
         VALUES (NULL,$1,$2,$3,'entregado','pos',$4,'ruta',$5,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, COALESCE($15::timestamptz, now()))
         RETURNING id`,
        [JSON.stringify(items), subtotal, total, FIELD_SALE_SOURCE, orderNote, payment.method, JSON.stringify(payment.breakdown),
          payment.cashReceived || null, payment.cashChange || null, branch.id, branch.name, itemsCost(items), key, paymentStatus, soldAt]
      );

      if (fromSeller) {
        for (const [productId, quantity] of quantities) {
          await addSellerStock(tx, seller.id, productId, -quantity);
          await recordMove(tx, {
            sellerId: seller.id, productId, kind: 'sale', quantity: -quantity, orderId: saved.id, branchId: branch.id,
            productName: items.find((item) => Number(item.id) === productId)?.name, actor: seller.username,
          });
        }
      } else if (await applyBranchSaleStock(tx, branch.id, items)) {
        await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [saved.id]);
      }

      const chargedTotal = Number.isFinite(Number(body?.chargedTotal)) && body?.chargedTotal !== null ? money(body.chargedTotal) : null;
      await tx.run(`INSERT INTO {s}.field_sales(order_id, seller_id, client_id, client_name, stock_mode, offline, charged_total)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [saved.id, seller.id, client?.id || null, client?.name || '', fromSeller ? 'assigned' : 'general', offline ? 1 : 0, chargedTotal]);
      if (payment.method !== 'credit') {
        await tx.run(`INSERT INTO {s}.field_cash(seller_id, order_id, kind, method, amount) VALUES($1,$2,'sale',$3,$4)`,
          [seller.id, saved.id, payment.method, total]);
      }
      if (order) await deps.order.close(tx, { order, saleId: Number(saved.id), total });
      return {
        duplicate: false, orderId: Number(saved.id), total, items, branchId: Number(branch.id), branchName: branch.name,
        paymentMethod: payment.method, paymentBreakdown: payment.breakdown, sellerName: seller.name, clientName: client?.name || '',
      };
    });
  } catch (error) {
    // Dos envíos iguales a la vez: gana el primero.
    if (error.code === '23505') {
      const row = await findExisting();
      if (row) return { duplicate: true, orderId: Number(row.id) };
    }
    throw error;
  }
}

async function assertNoFiscalDocuments(tx, orderId) {
  const invoice = await tx.get("SELECT id FROM {s}.invoices WHERE order_id=$1 AND status IN ('pending','unknown','active','cancel_pending') LIMIT 1", [orderId]);
  if (invoice) throw fail(409, 'Cancela primero el CFDI de esta venta desde Facturación MX');
  const sar = await tx.get("SELECT id FROM {s}.sar_documents WHERE order_id=$1 AND status='issued' LIMIT 1", [orderId]);
  if (sar) throw fail(409, 'Anula primero la factura SAR desde Facturación Honduras');
  const global = await tx.get(`SELECT gi.status FROM {s}.global_invoice_orders gio JOIN {s}.global_invoices gi ON gi.id=gio.global_invoice_id
    WHERE gio.order_id=$1 AND gio.active=1 AND gi.status IN ('pending','unknown','active') LIMIT 1`, [orderId]);
  if (global) throw fail(409, 'Esta venta está en una factura global; cancela primero ese CFDI');
}

/** Cancela una venta en ruta: la mercancía y el dinero vuelven a como estaban. */
async function cancelFieldSale(t, orderId, { reason, actor, actorRole = 'owner' }) {
  const id = positiveId(orderId);
  const note = clean(reason, 180);
  if (!id) throw fail(400, 'Venta inválida');
  if (note.length < 3) throw fail(400, 'Escribe el motivo de la cancelación');
  await ensureFieldSalesSchema(t);
  return t.tx(async (tx) => {
    const order = await tx.get(`SELECT id, status, items, total::float AS total, payment_method, service_branch_id, branch_stock_applied, source_channel
      FROM {s}.orders WHERE id=$1 FOR UPDATE`, [id]);
    if (!order || order.source_channel !== FIELD_SALE_SOURCE) throw fail(404, 'No se encontró la venta del vendedor');
    if (order.status === 'cancelado') throw fail(409, 'La venta ya está cancelada');
    await assertNoFiscalDocuments(tx, id);
    const sale = await tx.get('SELECT seller_id, stock_mode FROM {s}.field_sales WHERE order_id=$1', [id]);
    if (Number(order.branch_stock_applied)) {
      await restoreBranchSaleStock(tx, order.service_branch_id, order.items);
    } else if (sale?.stock_mode === 'assigned') {
      const seller = await getSeller(tx, sale.seller_id, { lock: true });
      // Si el vendedor ya no trabaja con carga, la mercancía regresa a la sucursal.
      if (seller?.stock_mode === 'assigned') {
        for (const item of parseArray(order.items)) {
          await addSellerStock(tx, seller.id, Number(item.id), qtyRound(item.qty));
          await recordMove(tx, {
            sellerId: seller.id, productId: Number(item.id), productName: item.name, kind: 'cancel', quantity: qtyRound(item.qty),
            orderId: id, branchId: order.service_branch_id, actor,
          });
        }
      } else {
        await restoreBranchSaleStock(tx, order.service_branch_id, order.items);
      }
    }
    await tx.run("UPDATE {s}.orders SET status='cancelado', cancel_note=$1, branch_stock_applied=0 WHERE id=$2", [note, id]);
    await tx.run("UPDATE {s}.field_orders SET status='cancelled', cancel_note=$1, closed_at=now() WHERE sale_order_id=$2", [note, id]);
    // El dinero ya contado se compensa con un renglón en contra.
    await tx.run(`INSERT INTO {s}.field_cash(seller_id, order_id, kind, method, amount)
      SELECT seller_id, order_id, 'cancel', method, -SUM(amount) FROM {s}.field_cash
      WHERE order_id=$1 GROUP BY seller_id, order_id, method HAVING SUM(amount) <> 0`, [id]);
    await tx.run(`INSERT INTO {s}.sales_audit_log
      (event_type, order_id, branch_id, amount, reason, actor_username, actor_role, authorized_by, before_data, after_data)
      VALUES ('sale_cancelled',$1,$2,$3,$4,$5,$6,'',$7,$8)`,
    [id, order.service_branch_id, money(order.total), note, actor || '', actorRole,
      JSON.stringify({ status: order.status, total: money(order.total), paymentMethod: order.payment_method, items: parseArray(order.items) }),
      JSON.stringify({ status: 'cancelado' })]);
    return { orderId: id, total: money(order.total), branchId: order.service_branch_id, paymentMethod: order.payment_method, reason: note };
  });
}

/**
 * Cobra una venta a crédito. Si la cobra el vendedor (`sellerId`), el dinero queda en su cuenta por
 * entregar; si la registra el dueño, ya lo tiene él.
 */
async function collectFieldCredit(t, orderId, { method, actor, sellerId = null }) {
  const id = positiveId(orderId);
  if (!id) throw fail(400, 'Venta inválida');
  if (!['cash', 'transfer', 'card'].includes(method)) throw fail(400, 'Elige cómo te pagaron');
  return t.tx(async (tx) => {
    const order = await tx.get(`SELECT o.id, o.status, o.total::float AS total, o.payment_status, o.payment_method, o.payment_breakdown, f.seller_id
      FROM {s}.orders o JOIN {s}.field_sales f ON f.order_id=o.id WHERE o.id=$1 FOR UPDATE OF o`, [id]);
    if (!order || (sellerId && Number(order.seller_id) !== Number(sellerId))) throw fail(404, 'No se encontró la venta');
    if (order.status === 'cancelado' || order.payment_status !== 'pending' || order.payment_method !== 'credit') {
      throw fail(409, 'Esta venta ya no tiene saldo pendiente');
    }
    const total = money(order.total);
    const breakdown = {
      ...parseObject(order.payment_breakdown), cash: 0, card: 0, transfer: 0, [method]: total,
      creditSettledAt: new Date().toISOString(), creditSettledBy: actor,
    };
    await tx.run(`UPDATE {s}.orders SET payment_status='paid', payment_method=$1, payment_breakdown=$2,
      credit_paid_at=now(), credit_paid_by=$3 WHERE id=$4`, [method, JSON.stringify(breakdown), actor, id]);
    if (sellerId) {
      await tx.run(`INSERT INTO {s}.field_cash(seller_id, order_id, kind, method, amount) VALUES($1,$2,'collection',$3,$4)`,
        [sellerId, id, method, total]);
    }
    return { orderId: id, total, method };
  });
}

// ───────────────────────── Carga, devolución y liquidación ─────────────────────────

function stockLines(raw) {
  const totals = new Map();
  for (const line of (Array.isArray(raw) ? raw : []).slice(0, 500)) {
    const id = positiveId(line?.productId);
    const quantity = qtyRound(line?.quantity);
    if (!id || !(quantity > 0) || quantity > 1000000) throw fail(400, 'Revisa las cantidades: deben ser mayores a cero');
    totals.set(id, qtyRound((totals.get(id) || 0) + quantity));
  }
  if (!totals.size) throw fail(400, 'Indica al menos un producto y su cantidad');
  return totals;
}

/** `direction` = 'load' (sucursal → vendedor) o 'return' (vendedor → sucursal). */
async function moveSellerStock(t, sellerId, direction, rawLines, actor) {
  const lines = stockLines(rawLines);
  const loading = direction === 'load';
  return t.tx(async (tx) => {
    const seller = await getSeller(tx, sellerId, { lock: true });
    if (!seller) throw fail(404, 'Vendedor no encontrado');
    if (loading && !Number(seller.active)) throw fail(409, 'El vendedor está desactivado');
    if (loading && seller.stock_mode !== 'assigned') throw fail(409, 'Este vendedor vende del inventario de la sucursal; no necesita carga');
    const graph = await loadRecipeGraph(tx);
    const reserved = loading ? new Map() : await reservedUnits(tx, seller.id);
    const products = await tx.all(`SELECT id, name FROM {s}.products WHERE id = ANY($1::int[]) AND COALESCE(item_type,'product')='product'`, [[...lines.keys()]]);
    const names = new Map(products.map((row) => [Number(row.id), row.name]));
    for (const [productId, quantity] of lines) {
      const name = names.get(productId);
      if (!name) throw fail(400, 'Uno de los productos ya no existe');
      if (loading && graph.has(productId)) throw fail(400, `${name} se prepara con receta y no se puede cargar al vendedor`);
      if (loading) {
        const row = await tx.get('SELECT quantity::float AS quantity FROM {s}.branch_inventory WHERE branch_id=$1 AND product_id=$2 FOR UPDATE', [seller.branch_id, productId]);
        const available = qtyRound(row?.quantity);
        if (available < quantity) throw fail(409, `La sucursal sólo tiene ${available} de ${name}`);
      } else {
        const row = await tx.get('SELECT quantity::float AS quantity FROM {s}.field_stock WHERE seller_id=$1 AND product_id=$2 FOR UPDATE', [seller.id, productId]);
        const held = qtyRound((row?.quantity || 0) - (reserved.get(productId) || 0));
        if (held < quantity) throw fail(409, `El vendedor sólo tiene ${Math.max(0, held)} de ${name}${reserved.has(productId) ? ' fuera de sus pedidos por entregar' : ''}`);
      }
      const delta = loading ? quantity : -quantity;
      await tx.run(`INSERT INTO {s}.branch_inventory(branch_id, product_id, quantity, initial_quantity, baseline_started_at, updated_at)
        VALUES($1,$2,$3,0,now(),now()) ON CONFLICT(branch_id, product_id) DO UPDATE
        SET quantity={s}.branch_inventory.quantity+EXCLUDED.quantity, updated_at=now()`, [seller.branch_id, productId, -delta]);
      await addSellerStock(tx, seller.id, productId, delta);
      await recordMove(tx, {
        sellerId: seller.id, productId, productName: name, kind: loading ? 'load' : 'return', quantity: delta,
        branchId: seller.branch_id, actor,
      });
    }
    return { products: lines.size, units: qtyRound([...lines.values()].reduce((sum, value) => sum + value, 0)) };
  });
}

/** El vendedor entrega lo cobrado: todo lo pendiente queda liquidado y se anota la diferencia. */
async function settleSeller(t, sellerId, { receivedCash, notes, actor }) {
  const received = Number(receivedCash);
  if (!Number.isFinite(received) || Math.abs(received) > 99999999) throw fail(400, 'Escribe cuánto efectivo recibiste');
  return t.tx(async (tx) => {
    const seller = await getSeller(tx, sellerId, { lock: true });
    if (!seller) throw fail(404, 'Vendedor no encontrado');
    const pending = await tx.all('SELECT id, method, amount::float AS amount FROM {s}.field_cash WHERE seller_id=$1 AND settlement_id IS NULL FOR UPDATE', [seller.id]);
    if (!pending.length) throw fail(409, 'Este vendedor no tiene cobros pendientes de liquidar');
    const expected = money(pending.filter((row) => row.method === 'cash').reduce((sum, row) => sum + row.amount, 0));
    const other = money(pending.filter((row) => row.method !== 'cash').reduce((sum, row) => sum + row.amount, 0));
    // Negativo = le devuelves dinero: sólo cuando el saldo está a su favor.
    if (received < 0 && expected >= 0) throw fail(400, 'El efectivo recibido no puede ser negativo');
    const row = await tx.get(`INSERT INTO {s}.field_settlements(seller_id, expected_cash, received_cash, difference, other_total, notes, created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [seller.id, expected, money(received), money(received - expected), other, clean(notes, 240), actor || '']);
    await tx.run('UPDATE {s}.field_cash SET settlement_id=$1 WHERE id = ANY($2::int[])', [row.id, pending.map((entry) => entry.id)]);
    return { id: Number(row.id), expectedCash: expected, receivedCash: money(received), difference: money(received - expected), otherTotal: other };
  });
}

// ───────────────────────── Consultas ─────────────────────────

const PERIODS = Object.freeze(['today', 'yesterday', 'week', 'month', 'custom']);

function localToday(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
function shiftDate(date, days) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Fechas locales del periodo elegido (semana de lunes a domingo). */
function resolvePeriod(query = {}, timeZone = 'America/Mexico_City', now = new Date()) {
  const today = localToday(timeZone, now);
  const period = PERIODS.includes(query.period) ? query.period : 'today';
  if (period === 'yesterday') return { period, startDate: shiftDate(today, -1), endDate: shiftDate(today, -1) };
  if (period === 'week') {
    const weekday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
    return { period, startDate: shiftDate(today, -weekday), endDate: today };
  }
  if (period === 'month') return { period, startDate: `${today.slice(0, 8)}01`, endDate: today };
  if (period === 'custom') {
    const valid = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
    const start = valid(query.startDate) ? String(query.startDate) : today;
    const end = valid(query.endDate) ? String(query.endDate) : start;
    return { period, startDate: start <= end ? start : end, endDate: start <= end ? end : start };
  }
  return { period: 'today', startDate: today, endDate: today };
}

async function listSales(t, { timeZone, startDate, endDate, sellerId = null, limit = 500 }) {
  const params = [startDate, endDate];
  let where = `(o.created_at AT TIME ZONE '${timeZone}')::date BETWEEN $1::date AND $2::date`;
  if (sellerId) { params.push(sellerId); where += ` AND f.seller_id=$${params.length}`; }
  params.push(limit);
  const rows = await t.all(`SELECT ${SALE_SELECT}, s.name AS seller_name,
      to_char(o.created_at AT TIME ZONE '${timeZone}', 'DD/MM/YYYY HH24:MI') AS created_at
    FROM {s}.field_sales f JOIN {s}.orders o ON o.id=f.order_id LEFT JOIN {s}.field_sellers s ON s.id=f.seller_id
    WHERE ${where} ORDER BY o.id DESC LIMIT $${params.length}`, params);
  return rows.map(mapSale);
}

/** Ventas a crédito sin cobrar, de cualquier fecha. */
async function listPendingCredits(t, { timeZone, sellerId = null }) {
  const params = [];
  let where = "o.status <> 'cancelado' AND o.payment_status='pending'";
  if (sellerId) { params.push(sellerId); where += ` AND f.seller_id=$${params.length}`; }
  const rows = await t.all(`SELECT ${SALE_SELECT}, s.name AS seller_name,
      to_char(o.created_at AT TIME ZONE '${timeZone}', 'DD/MM/YYYY HH24:MI') AS created_at
    FROM {s}.field_sales f JOIN {s}.orders o ON o.id=f.order_id LEFT JOIN {s}.field_sellers s ON s.id=f.seller_id
    WHERE ${where} ORDER BY o.created_at LIMIT 300`, params);
  return rows.map(mapSale);
}

/** Totales de una lista de ventas (las canceladas no suman). */
function summarizeSales(sales) {
  const summary = { count: 0, total: 0, units: 0, cash: 0, transfer: 0, card: 0, credit: 0, cancelled: 0 };
  const products = new Map();
  for (const sale of sales) {
    if (sale.cancelled) { summary.cancelled += 1; continue; }
    summary.count += 1;
    summary.total = money(summary.total + sale.total);
    const key = sale.pendingCredit ? 'credit' : sale.paymentMethod;
    if (key in summary) summary[key] = money(summary[key] + sale.total);
    for (const item of sale.items) {
      summary.units = qtyRound(summary.units + item.qty);
      const entry = products.get(item.name) || { name: item.name, quantity: 0, amount: 0 };
      entry.quantity = qtyRound(entry.quantity + item.qty);
      entry.amount = money(entry.amount + item.qty * item.price);
      products.set(item.name, entry);
    }
  }
  return { ...summary, products: [...products.values()].sort((a, b) => b.amount - a.amount) };
}

/** Mercancía en poder de los vendedores, valuada a precio de venta. */
async function listHeldStock(t, { sellerId = null } = {}) {
  const params = [];
  let where = 'fs.quantity <> 0';
  if (sellerId) { params.push(sellerId); where += ` AND fs.seller_id=$${params.length}`; }
  const [rows, loaded, taxConfig] = await Promise.all([
    t.all(`SELECT fs.seller_id, fs.product_id, fs.quantity::float AS quantity, p.name, p.price::float AS price,
        p.grocery_presentation, p.grocery_unit
      FROM {s}.field_stock fs LEFT JOIN {s}.products p ON p.id=fs.product_id WHERE ${where} ORDER BY p.name`, params),
    t.all("SELECT seller_id, items FROM {s}.field_orders WHERE status='loaded'"),
    loadProductTaxConfig(t),
  ]);
  const reserved = new Map();
  for (const order of loaded) {
    for (const item of parseArray(order.items)) {
      const key = `${order.seller_id}:${item.id}`;
      reserved.set(key, qtyRound((reserved.get(key) || 0) + Number(item.picked || 0)));
    }
  }
  return rows.map((row) => {
    const price = effectiveProductPrice(row.price || 0, taxConfig);
    return {
      sellerId: Number(row.seller_id), productId: Number(row.product_id), quantity: qtyRound(row.quantity),
      // Lo que no está apartado para un pedido: es lo que puede vender suelto o devolver.
      free: qtyRound(Math.max(0, row.quantity - (reserved.get(`${row.seller_id}:${row.product_id}`) || 0))),
      name: row.name || 'Producto eliminado', presentation: row.grocery_presentation || '', unit: row.grocery_unit || 'pcs',
      price, value: money(price * Math.max(0, row.quantity)),
    };
  });
}

async function pendingCashBySeller(t) {
  const rows = await t.all(`SELECT seller_id, method, COALESCE(SUM(amount),0)::float AS total
    FROM {s}.field_cash WHERE settlement_id IS NULL GROUP BY seller_id, method`);
  const map = new Map();
  for (const row of rows) {
    const entry = map.get(Number(row.seller_id)) || { cash: 0, other: 0 };
    if (row.method === 'cash') entry.cash = money(entry.cash + row.total);
    else entry.other = money(entry.other + row.total);
    map.set(Number(row.seller_id), entry);
  }
  return map;
}

// ───────────────────────── Clientes de la ruta ─────────────────────────

function mapClient(row) {
  return {
    id: Number(row.id),
    key: row.client_key || '',
    name: row.name,
    contact: decrypt(row.contact_enc) || '',
    phone: decrypt(row.phone_enc) || '',
    address: decrypt(row.address_enc) || '',
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
  };
}

async function listClients(t, sellerId) {
  const rows = await t.all('SELECT * FROM {s}.field_clients WHERE seller_id=$1 ORDER BY lower(name) LIMIT 1000', [sellerId]);
  return rows.map(mapClient);
}

/** Clave que pone el celular a un negocio dado de alta sin señal, para reconocerlo al sincronizar. */
function clientKey(value) {
  const key = String(value || '').trim();
  return /^[a-zA-Z0-9_-]{12,60}$/.test(key) ? key : null;
}

async function saveClient(t, sellerId, body = {}, clientId = null) {
  const name = clean(body.name, 120);
  if (name.length < 2) throw fail(400, 'Escribe el nombre del negocio o cliente');
  const coordinate = (value, max) => (value !== null && value !== '' && Number.isFinite(Number(value)) && Math.abs(Number(value)) <= max ? Number(value) : null);
  const values = [
    name, encrypt(clean(body.contact, 100)), encrypt(clean(body.phone, 30)), encrypt(clean(body.address, 240)),
    coordinate(body.lat, 90), coordinate(body.lng, 180),
  ];
  const row = clientId
    ? await t.get(`UPDATE {s}.field_clients SET name=$1, contact_enc=$2, phone_enc=$3, address_enc=$4,
        lat=COALESCE($5,lat), lng=COALESCE($6,lng) WHERE id=$7 AND seller_id=$8 RETURNING *`, [...values, positiveId(clientId), sellerId])
    : await t.get(`INSERT INTO {s}.field_clients(name, contact_enc, phone_enc, address_enc, lat, lng, seller_id, client_key)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(seller_id, client_key) DO UPDATE SET name=EXCLUDED.name RETURNING *`,
    [...values, sellerId, clientKey(body.key)]);
  if (!row) throw fail(404, 'Cliente no encontrado');
  return mapClient(row);
}

/** Negocio de la ruta de cada venta, para mostrarlo en Pedidos. */
async function saleClients(t, orderIds) {
  if (!orderIds.length) return new Map();
  const rows = await t.all(`SELECT fs.order_id, fs.client_name, c.phone_enc, c.address_enc
    FROM {s}.field_sales fs LEFT JOIN {s}.field_clients c ON c.id=fs.client_id
    WHERE fs.order_id = ANY($1::int[]) AND fs.client_name <> ''`, [orderIds]);
  return new Map(rows.map((row) => [Number(row.order_id), {
    name: row.client_name,
    phone: decrypt(row.phone_enc) || '',
    address: decrypt(row.address_enc) || '',
  }]));
}

module.exports = {
  saleClients,
  FIELD_SALES_MODULE,
  FIELD_SALES_MODELS,
  FIELD_SALE_SOURCE,
  FIELD_PAYMENT_METHODS,
  STOCK_MODES,
  SALES_MODES,
  isFieldSalesModel,
  ensureFieldSalesSchema,
  prepareFieldSales,
  normalizeSellerInput,
  getSeller,
  heldUnits,
  reservedUnits,
  addSellerStock,
  recordMove,
  findClient,
  loadSellerCatalog,
  buildSaleInput,
  saleKey,
  soldAtFrom,
  createFieldSale,
  getSale,
  cancelFieldSale,
  collectFieldCredit,
  moveSellerStock,
  settleSeller,
  resolvePeriod,
  listSales,
  listPendingCredits,
  summarizeSales,
  listHeldStock,
  pendingCashBySeller,
  listClients,
  saveClient,
  stockLines,
};
