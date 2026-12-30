/**
 * Pedidos de vendedores externos (preventa). El camino de un pedido:
 *
 *   pending   el vendedor lo levantó en el negocio (con o sin señal) y llegó al almacén
 *   ready     el almacén ya lo surtió, quizá con menos piezas de las pedidas
 *   loaded    se le entregó al vendedor: la mercancía sale de la sucursal y queda a su cargo
 *   delivered el cliente lo recibió: se registra la venta y el cobro (o el crédito)
 *   cancelled
 *
 * No es una venta hasta que se entrega: ni suma en reportes ni debe facturarse antes.
 * El precio se fija al levantar el pedido, para cobrarle al cliente lo que se le ofreció.
 */
const { decrypt } = require('./crypto');
const { loadRecipeGraph } = require('./recipes');
const fieldSales = require('./fieldSales');

const OPEN_STATUSES = Object.freeze(['pending', 'ready', 'loaded']);
// Un pedido levantado sin señal conserva su fecha hasta 30 días.
const TAKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const fail = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const round = (value, digits) => Number((Number(value) || 0).toFixed(digits));
const qtyRound = (value) => round(value, 4);
const money = (value) => round(value, 2);
const clean = (value, max) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const positiveId = (value) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null);
const folioOf = (id) => `P-${String(id).padStart(4, '0')}`;

function parseItems(raw) {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function orderKey(value) {
  const key = String(value || '').trim();
  if (!/^[a-zA-Z0-9_-]{12,60}$/.test(key)) throw fail(400, 'La clave de seguridad del pedido no es válida');
  return key;
}

function takenAtFrom(value, now = Date.now()) {
  const stamp = new Date(value || '').getTime();
  return Number.isFinite(stamp) && stamp <= now && now - stamp <= TAKEN_MAX_AGE_MS ? new Date(stamp) : null;
}

const validDate = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`)) ? String(value) : null);

/** Piezas que cuentan hoy: lo entregado, si no lo surtido, si no lo pedido. */
const currentQty = (item) => Number(item.delivered ?? item.picked ?? item.qty ?? 0);
const itemsTotal = (items) => money(items.reduce((sum, item) => sum + Number(item.price) * currentQty(item), 0));

/** Levanta un pedido. Se puede reenviar las veces que haga falta: la clave evita duplicarlo. */
async function createFieldOrder(t, sellerId, body, deps) {
  const key = orderKey(body?.idempotencyKey);
  const find = (db) => db.get('SELECT id FROM {s}.field_orders WHERE seller_id=$1 AND order_key=$2', [sellerId, key]);
  const existing = await find(t);
  if (existing) return { duplicate: true, id: Number(existing.id) };
  return t.tx(async (tx) => {
    const seller = await fieldSales.getSeller(tx, sellerId);
    if (!seller || !Number(seller.active)) throw fail(403, 'Tu acceso está desactivado');
    const client = await fieldSales.findClient(tx, seller.id, body);
    if (!client) throw fail(400, 'Elige el negocio que te está pidiendo');

    const input = await fieldSales.buildSaleInput(tx, body?.items);
    const ids = [...new Set(input.map((line) => line.productId))];
    const [products, graph] = await Promise.all([
      tx.all('SELECT id, name, pos_active, grocery_unit FROM {s}.products WHERE id = ANY($1::int[])', [ids]),
      loadRecipeGraph(tx),
    ]);
    const byId = new Map(products.map((row) => [Number(row.id), row]));
    for (const id of ids) {
      const product = byId.get(id);
      if (!product || !Number(product.pos_active)) throw fail(400, `${product?.name || 'Un producto'} ya no está a la venta: quítalo del pedido`);
      if (graph.has(id)) throw fail(400, `${product.name} se prepara al momento y no se puede surtir por pedido`);
    }
    const items = (await deps.normalizeItems(tx, input)).map((item) => ({ ...item, unit: byId.get(Number(item.id))?.grocery_unit || 'pcs' }));
    const total = itemsTotal(items);
    const quoted = Number(body?.quotedTotal);
    const offline = body?.offline === true;
    const row = await tx.get(`INSERT INTO {s}.field_orders
        (seller_id, order_key, client_id, client_name, branch_id, items, total, quoted_total, notes, delivery_date, offline, taken_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12::timestamptz, now()))
      ON CONFLICT(seller_id, order_key) DO NOTHING RETURNING id`,
    [seller.id, key, client.id, client.name, seller.branch_id, JSON.stringify(items), total,
      body?.quotedTotal !== null && Number.isFinite(quoted) ? money(quoted) : null, clean(body?.notes, 240),
      validDate(body?.deliveryDate), offline ? 1 : 0, offline ? takenAtFrom(body?.takenAt) : null]);
    // Dos envíos iguales a la vez: gana el primero.
    if (!row) return { duplicate: true, id: Number((await find(tx)).id) };
    return { duplicate: false, id: Number(row.id), folio: folioOf(row.id), clientName: client.name, sellerName: seller.name, total };
  });
}

function mapOrder(row, stock = new Map()) {
  const items = parseItems(row.items);
  const open = row.status === 'pending' || row.status === 'ready';
  return {
    id: Number(row.id), folio: folioOf(row.id), status: row.status,
    sellerId: Number(row.seller_id), sellerName: row.seller_name || '',
    clientId: Number(row.client_id), clientName: row.client_name,
    contact: decrypt(row.contact_enc) || '', phone: decrypt(row.phone_enc) || '', address: decrypt(row.address_enc) || '',
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
    branchId: Number(row.branch_id), branchName: row.branch_name || '',
    lines: items.map((item, line) => ({
      line, productId: Number(item.id), name: item.name, variantId: item.variantId || null, price: Number(item.price), unit: item.unit || 'pcs',
      ordered: Number(item.qty), picked: item.picked ?? null, delivered: item.delivered ?? null, qty: currentQty(item),
      ...(open ? { stock: stock.get(`${row.branch_id}:${item.id}`) || 0 } : {}),
    })),
    units: qtyRound(items.reduce((sum, item) => sum + currentQty(item), 0)),
    total: itemsTotal(items), orderedTotal: Number(row.total),
    quotedTotal: row.quoted_total === null || row.quoted_total === undefined ? null : Number(row.quoted_total),
    notes: row.notes, deliveryDate: row.delivery_day || '', offline: Number(row.offline) === 1,
    takenAt: row.taken_label || '', printed: Boolean(row.printed_at), readyAt: row.ready_label || '',
    loadedAt: row.loaded_label || '', closedAt: row.closed_label || '',
    saleId: row.sale_order_id ? Number(row.sale_order_id) : null, failNote: row.fail_note, cancelNote: row.cancel_note,
  };
}

/** Pedidos abiertos de cualquier fecha y los cerrados dentro del periodo. */
async function listFieldOrders(t, { timeZone, sellerId = null, startDate = null, endDate = null, ids = null }) {
  const label = (column) => `to_char(o.${column} AT TIME ZONE '${timeZone}', 'DD/MM/YYYY HH24:MI')`;
  const params = [];
  const add = (value) => { params.push(value); return `$${params.length}`; };
  const where = [];
  if (ids) where.push(`o.id = ANY(${add(ids)}::int[])`);
  else {
    const closed = startDate ? ` OR (o.closed_at AT TIME ZONE '${timeZone}')::date BETWEEN ${add(startDate)}::date AND ${add(endDate)}::date` : '';
    where.push(`(o.status IN ('pending','ready','loaded')${closed})`);
  }
  if (sellerId) where.push(`o.seller_id=${add(sellerId)}`);
  const rows = await t.all(`SELECT o.*, to_char(o.delivery_date, 'YYYY-MM-DD') AS delivery_day, ${label('taken_at')} AS taken_label,
      ${label('ready_at')} AS ready_label, ${label('loaded_at')} AS loaded_label, ${label('closed_at')} AS closed_label,
      s.name AS seller_name, b.name AS branch_name, c.contact_enc, c.phone_enc, c.address_enc, c.lat, c.lng
    FROM {s}.field_orders o LEFT JOIN {s}.field_sellers s ON s.id=o.seller_id LEFT JOIN {s}.branches b ON b.id=o.branch_id
      LEFT JOIN {s}.field_clients c ON c.id=o.client_id
    WHERE ${where.join(' AND ')}
    ORDER BY (o.status IN ('pending','ready','loaded')) DESC, o.delivery_date NULLS LAST, o.id LIMIT 600`, params);
  const productIds = [...new Set(rows.filter((row) => ['pending', 'ready'].includes(row.status)).flatMap((row) => parseItems(row.items).map((item) => Number(item.id))))];
  const stockRows = productIds.length
    ? await t.all('SELECT branch_id, product_id, quantity::float AS quantity FROM {s}.branch_inventory WHERE product_id = ANY($1::int[])', [productIds]) : [];
  const stock = new Map(stockRows.map((row) => [`${row.branch_id}:${row.product_id}`, qtyRound(row.quantity)]));
  return rows.map((row) => mapOrder(row, stock));
}

/**
 * Lo que compra cada negocio del vendedor (pedidos y ventas directas de los últimos cuatro meses),
 * para ofrecerle lo de siempre aunque no haya internet.
 */
async function clientHabits(t, sellerId, { timeZone }) {
  const rows = await t.all(`SELECT * FROM (
      SELECT o.client_id, o.items, o.total, o.taken_at AS moment, to_char(o.taken_at AT TIME ZONE '${timeZone}', 'YYYY-MM-DD') AS day
        FROM {s}.field_orders o WHERE o.seller_id=$1 AND o.status <> 'cancelled' AND o.taken_at > now() - INTERVAL '120 days'
      UNION ALL
      SELECT f.client_id, s.items::text, s.total, s.created_at, to_char(s.created_at AT TIME ZONE '${timeZone}', 'YYYY-MM-DD')
        FROM {s}.field_sales f JOIN {s}.orders s ON s.id=f.order_id
        WHERE f.seller_id=$1 AND f.client_id IS NOT NULL AND s.status <> 'cancelado' AND s.created_at > now() - INTERVAL '120 days'
          AND NOT EXISTS (SELECT 1 FROM {s}.field_orders o WHERE o.sale_order_id=s.id)
    ) visits ORDER BY moment DESC LIMIT 800`, [sellerId]);
  return summarizeHabits(rows);
}

/** `rows` del más reciente al más antiguo. */
function summarizeHabits(rows) {
  const clients = {};
  for (const row of rows) {
    const items = parseItems(row.items).filter((item) => Number(item.qty) > 0)
      .map((item) => ({ productId: Number(item.id), variantId: item.variantId ? Number(item.variantId) : null, qty: qtyRound(item.qty) }));
    if (!items.length) continue;
    const client = clients[row.client_id] ||= { lastDay: row.day, lastTotal: money(row.total), last: items, usual: new Map() };
    for (const item of items) {
      const key = `${item.productId}:${item.variantId || 0}`;
      const entry = client.usual.get(key) || { ...item, qty: 0, times: 0 };
      entry.qty += item.qty;
      entry.times += 1;
      entry.whole = entry.whole !== false && Number.isInteger(item.qty);
      client.usual.set(key, entry);
    }
  }
  for (const client of Object.values(clients)) {
    client.usual = [...client.usual.values()].sort((a, b) => b.times - a.times).slice(0, 12)
      .map(({ productId, variantId, qty, times, whole }) => ({ productId, variantId, qty: whole ? Math.max(1, Math.round(qty / times)) : round(qty / times, 1) || round(qty / times, 3) }));
  }
  return clients;
}

/** Bloquea vendedor y pedido, siempre en ese orden (el mismo que usa la entrega). */
async function lockOrder(tx, orderId) {
  const id = positiveId(orderId);
  const found = id && await tx.get('SELECT seller_id FROM {s}.field_orders WHERE id=$1', [id]);
  if (!found) throw fail(404, 'Pedido no encontrado');
  const seller = await fieldSales.getSeller(tx, found.seller_id, { lock: true });
  const order = await tx.get('SELECT * FROM {s}.field_orders WHERE id=$1 FOR UPDATE', [id]);
  return { seller, order: { ...order, id, items: parseItems(order.items), folio: folioOf(id) } };
}

/** Cantidades por renglón que llegan de pantalla; cada una entre cero y su tope. */
function lineQuantities(items, lines, capOf, tooMany) {
  const wanted = new Map((Array.isArray(lines) ? lines : []).map((line) => [Number(line?.line), Number(line?.qty)]));
  return items.map((item, index) => {
    const cap = capOf(item);
    const qty = wanted.has(index) ? wanted.get(index) : cap;
    if (!Number.isFinite(qty) || qty < 0) throw fail(400, `Revisa la cantidad de ${item.name}`);
    if (qty > cap) throw fail(400, tooMany(item, cap));
    if (!['kg', 'liter'].includes(item.unit) && !Number.isInteger(qty)) throw fail(400, `${item.name} se maneja por pieza completa`);
    return qtyRound(qty);
  });
}

/** El almacén ya juntó el pedido. No mueve inventario: la mercancía sigue ahí. */
async function prepareFieldOrder(t, orderId, { lines }) {
  return t.tx(async (tx) => {
    const { order } = await lockOrder(tx, orderId);
    if (!['pending', 'ready'].includes(order.status)) throw fail(409, 'Este pedido ya salió del almacén');
    const picked = lineQuantities(order.items, lines, (item) => Number(item.qty), (item, cap) => `Sólo pidieron ${cap} de ${item.name}`);
    if (!picked.some((qty) => qty > 0)) throw fail(400, 'No surtiste ningún producto. Si no hay nada que enviar, cancela el pedido.');
    const items = order.items.map((item, index) => ({ ...item, picked: picked[index] }));
    await tx.run("UPDATE {s}.field_orders SET status='ready', items=$1, ready_at=now() WHERE id=$2", [JSON.stringify(items), order.id]);
    return { sellerId: Number(order.seller_id) };
  });
}

/** Mueve lo surtido entre la sucursal y el vendedor. `sign` 1 = se lo lleva, -1 = lo regresa. */
async function moveOrderStock(tx, order, sign, actor, { force = false } = {}) {
  const totals = new Map();
  for (const item of order.items) {
    const entry = totals.get(Number(item.id)) || { name: item.name, qty: 0 };
    entry.qty = qtyRound(entry.qty + Number(item.picked || 0));
    totals.set(Number(item.id), entry);
  }
  const moving = [...totals].filter(([, entry]) => entry.qty > 0).sort(([a], [b]) => a - b);
  if (sign > 0 && !force) {
    const missing = [];
    for (const [productId, entry] of moving) {
      const row = await tx.get('SELECT quantity::float AS quantity FROM {s}.branch_inventory WHERE branch_id=$1 AND product_id=$2 FOR UPDATE', [order.branch_id, productId]);
      const available = qtyRound(row?.quantity);
      if (available < entry.qty) missing.push(`${entry.name}: hay ${Math.max(0, available)} de ${entry.qty}`);
    }
    if (missing.length) throw fail(409, `Al almacén le falta mercancía para ${order.folio}. ${missing.join(' · ')}`, { code: 'STOCK_SHORT' });
  }
  for (const [productId, entry] of moving) {
    const delta = qtyRound(entry.qty * sign);
    await tx.run(`INSERT INTO {s}.branch_inventory(branch_id, product_id, quantity, initial_quantity, baseline_started_at, updated_at)
      VALUES($1,$2,$3,0,now(),now()) ON CONFLICT(branch_id, product_id) DO UPDATE
      SET quantity={s}.branch_inventory.quantity+EXCLUDED.quantity, updated_at=now()`, [order.branch_id, productId, -delta]);
    await fieldSales.addSellerStock(tx, order.seller_id, productId, delta);
    await fieldSales.recordMove(tx, {
      sellerId: order.seller_id, productId, productName: entry.name, kind: sign > 0 ? 'order_load' : 'order_return', quantity: delta,
      orderId: order.id, branchId: order.branch_id, actor,
    });
  }
}

/** Entrega el pedido al vendedor. Si nadie capturó el surtido, se entiende que va completo. */
async function handOverFieldOrder(t, orderId, { actor, force = false }) {
  return t.tx(async (tx) => {
    const { seller, order } = await lockOrder(tx, orderId);
    if (!['pending', 'ready'].includes(order.status)) throw fail(409, `${order.folio} ya no está en el almacén`);
    if (!seller || !Number(seller.active)) throw fail(409, 'El vendedor está desactivado');
    order.items = order.items.map((item) => ({ ...item, picked: item.picked ?? Number(item.qty) }));
    await moveOrderStock(tx, order, 1, actor, { force });
    await tx.run(`UPDATE {s}.field_orders SET status='loaded', items=$1, ready_at=COALESCE(ready_at, now()), loaded_at=now(), fail_note='' WHERE id=$2`,
      [JSON.stringify(order.items), order.id]);
    return { sellerId: Number(order.seller_id), folio: order.folio };
  });
}

/** El pedido no se entregó y la mercancía volvió: queda surtido, listo para otro intento. */
async function returnFieldOrder(t, orderId, { actor }) {
  return t.tx(async (tx) => {
    const { order } = await lockOrder(tx, orderId);
    if (order.status !== 'loaded') throw fail(409, 'Este pedido no lo trae el vendedor');
    await moveOrderStock(tx, order, -1, actor);
    await tx.run("UPDATE {s}.field_orders SET status='ready', loaded_at=NULL WHERE id=$1", [order.id]);
    return { sellerId: Number(order.seller_id) };
  });
}

/** `sellerId` = lo cancela el vendedor, que sólo puede mientras el almacén no lo surta. */
async function cancelFieldOrder(t, orderId, { reason, actor, sellerId = null }) {
  const note = clean(reason, 180);
  if (note.length < 3) throw fail(400, 'Escribe el motivo de la cancelación');
  return t.tx(async (tx) => {
    const { order } = await lockOrder(tx, orderId);
    if (sellerId && Number(order.seller_id) !== Number(sellerId)) throw fail(404, 'Pedido no encontrado');
    if (sellerId && order.status !== 'pending') throw fail(409, 'El almacén ya surtió este pedido. Pide al administrador que lo cancele.');
    if (!OPEN_STATUSES.includes(order.status)) throw fail(409, 'Este pedido ya está cerrado');
    if (order.status === 'loaded') await moveOrderStock(tx, order, -1, actor);
    await tx.run("UPDATE {s}.field_orders SET status='cancelled', cancel_note=$1, closed_at=now() WHERE id=$2", [note, order.id]);
    return { sellerId: Number(order.seller_id) };
  });
}

/** El vendedor avisa que no lo pudo dejar; sigue trayendo la mercancía y puede reintentar. */
async function markOrderFailed(t, orderId, { reason, sellerId }) {
  const note = clean(reason, 180);
  if (note.length < 3) throw fail(400, 'Escribe por qué no se entregó');
  const row = await t.get("UPDATE {s}.field_orders SET fail_note=$1 WHERE id=$2 AND seller_id=$3 AND status='loaded' RETURNING id",
    [note, positiveId(orderId), sellerId]);
  if (!row) throw fail(409, 'Este pedido ya no lo traes');
  return { id: Number(row.id) };
}

/** Convierte la entrega de un pedido en la venta que registra `createFieldSale`. */
function deliveryHook(orderId, lines) {
  return {
    async open(tx, seller) {
      const order = await tx.get('SELECT * FROM {s}.field_orders WHERE id=$1 AND seller_id=$2 FOR UPDATE', [positiveId(orderId), seller.id]);
      if (!order) throw fail(404, 'Pedido no encontrado');
      if (order.status === 'delivered') throw fail(409, 'Este pedido ya estaba entregado');
      if (order.status !== 'loaded') throw fail(409, 'Este pedido ya no lo traes: el almacén lo cambió. Actualiza la app.');
      const stored = parseItems(order.items);
      const quantities = lineQuantities(stored, lines, (item) => Number(item.picked || 0), (item, cap) => `De ${item.name} sólo traes ${cap} para este pedido`);
      if (!quantities.some((qty) => qty > 0)) throw fail(400, 'Marca al menos un producto entregado');
      const items = stored.map(({ picked, unit, ...item }, index) => ({
        ...item, qty: quantities[index], lineCost: round(Number(item.unitCost || 0) * quantities[index], 6),
      })).filter((item) => item.qty > 0);
      return {
        id: Number(order.id), folio: folioOf(order.id), clientId: Number(order.client_id), items,
        stored: stored.map((item, index) => ({ ...item, delivered: quantities[index] })),
      };
    },
    async close(tx, { order, saleId }) {
      await tx.run("UPDATE {s}.field_orders SET status='delivered', items=$1, sale_order_id=$2, fail_note='', closed_at=now() WHERE id=$3",
        [JSON.stringify(order.stored), saleId, order.id]);
    },
  };
}

module.exports = {
  OPEN_STATUSES,
  folioOf,
  orderKey,
  takenAtFrom,
  lineQuantities,
  createFieldOrder,
  listFieldOrders,
  clientHabits,
  summarizeHabits,
  prepareFieldOrder,
  handOverFieldOrder,
  returnFieldOrder,
  cancelFieldOrder,
  markOrderFailed,
  deliveryHook,
};
