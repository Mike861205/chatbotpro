/** Panel del dueño (o personal con permiso): vendedores externos, su carga, sus ventas y su liquidación. */
const express = require('express');
const bcrypt = require('bcryptjs');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { getSetting } = require('../db');
const { notifyPosActivity } = require('../utils/posActivity');
const { emitFieldSales } = require('../notifications');
const { loadRecipeGraph } = require('../utils/recipes');
const { loadProductTaxConfig, effectiveProductPrice } = require('../utils/productTax');
const fieldSales = require('../utils/fieldSales');
const fieldOrders = require('../utils/fieldOrders');
const { ordersPdf, pickingPdf } = require('../utils/fieldOrdersPdf');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules(fieldSales.FIELD_SALES_MODULE));
router.use(requireOwner);

router.use(async (req, res, next) => {
  try {
    if (!fieldSales.isFieldSalesModel(await getSetting(req.tdb, 'business_type', 'restaurant'))) {
      return res.status(403).json({ error: 'Vendedor externo está disponible para Tienda / abarrotes, Mueblería y Salud / clínica' });
    }
    await fieldSales.prepareFieldSales(req.tdb, req.user.username);
    next();
  } catch (error) { next(error); }
});

function handle(handler) {
  return async (req, res, next) => {
    try { await handler(req, res); } catch (error) {
      if (error.statusCode >= 400 && error.statusCode < 500) return res.status(error.statusCode).json({ error: error.message, code: error.code });
      next(error);
    }
  };
}

function changed(req, sellerId) {
  emitFieldSales(req.tenant.slug, { sellerId: Number(sellerId) || null });
}

function mapSeller(row, extra = {}) {
  return {
    id: Number(row.id), name: row.name, phone: row.phone, username: row.username,
    branchId: Number(row.branch_id), stockMode: row.stock_mode, salesMode: row.sales_mode,
    allowCredit: Boolean(Number(row.allow_credit)), active: Boolean(Number(row.active)),
    lastSeenAt: row.last_seen_at || null,
    ...extra,
  };
}

router.get('/overview', handle(async (req, res) => {
  const period = fieldSales.resolvePeriod(req.query, req.timezone);
  const [sellers, branches, sales, held, pendingCash, credits, orders] = await Promise.all([
    req.tdb.all(`SELECT id, name, phone, username, branch_id, stock_mode, sales_mode, allow_credit, active,
      to_char(last_seen_at AT TIME ZONE '${req.timezone}', 'DD/MM HH24:MI') AS last_seen_at
      FROM {s}.field_sellers ORDER BY active DESC, lower(name)`),
    req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name'),
    fieldSales.listSales(req.tdb, { ...period, timeZone: req.timezone, limit: 2000 }),
    fieldSales.listHeldStock(req.tdb),
    fieldSales.pendingCashBySeller(req.tdb),
    fieldSales.listPendingCredits(req.tdb, { timeZone: req.timezone }),
    fieldOrders.listFieldOrders(req.tdb, { timeZone: req.timezone, startDate: period.startDate, endDate: period.endDate }),
  ]);
  const branchNames = new Map(branches.map((row) => [Number(row.id), row.name]));
  const rows = sellers.map((seller) => {
    const id = Number(seller.id);
    const own = fieldSales.summarizeSales(sales.filter((sale) => sale.sellerId === id));
    const stock = held.filter((line) => line.sellerId === id);
    return mapSeller(seller, {
      branchName: branchNames.get(Number(seller.branch_id)) || 'Sin sucursal',
      sales: { count: own.count, total: own.total, units: own.units },
      stockUnits: Number(stock.reduce((sum, line) => sum + line.quantity, 0).toFixed(3)),
      stockValue: Number(stock.reduce((sum, line) => sum + line.value, 0).toFixed(2)),
      freeUnits: Number(stock.reduce((sum, line) => sum + line.free, 0).toFixed(3)),
      openOrders: orders.filter((order) => order.sellerId === id && fieldOrders.OPEN_STATUSES.includes(order.status)).length,
      pendingCash: pendingCash.get(id)?.cash || 0,
      pendingOther: pendingCash.get(id)?.other || 0,
      pendingCredit: Number(credits.filter((sale) => sale.sellerId === id).reduce((sum, sale) => sum + sale.total, 0).toFixed(2)),
    });
  });
  res.json({
    period,
    appPath: `/vendedor/${req.tenant.slug}`,
    branches: branches.filter((row) => Number(row.active)).map((row) => ({ id: Number(row.id), name: row.name })),
    sellers: rows,
    summary: fieldSales.summarizeSales(sales),
    totals: {
      pendingCash: Number(rows.reduce((sum, row) => sum + row.pendingCash, 0).toFixed(2)),
      stockValue: Number(rows.reduce((sum, row) => sum + row.stockValue, 0).toFixed(2)),
      pendingCredit: Number(rows.reduce((sum, row) => sum + row.pendingCredit, 0).toFixed(2)),
    },
    sales: sales.slice(0, 500),
    credits,
    orders,
  });
}));

router.get('/sellers/:id', handle(async (req, res) => {
  const seller = await fieldSales.getSeller(req.tdb, req.params.id);
  if (!seller) return res.status(404).json({ error: 'Vendedor no encontrado' });
  const id = Number(seller.id);
  const period = fieldSales.resolvePeriod(req.query, req.timezone);
  const stamp = (column) => `to_char(${column} AT TIME ZONE '${req.timezone}', 'DD/MM/YYYY HH24:MI')`;
  const [sales, stock, moves, settlements, clients, pendingCash] = await Promise.all([
    fieldSales.listSales(req.tdb, { ...period, timeZone: req.timezone, sellerId: id }),
    fieldSales.listHeldStock(req.tdb, { sellerId: id }),
    req.tdb.all(`SELECT id, product_name, kind, quantity::float AS quantity, order_id, created_by, ${stamp('created_at')} AS created_at
      FROM {s}.field_stock_moves WHERE seller_id=$1 ORDER BY id DESC LIMIT 100`, [id]),
    req.tdb.all(`SELECT id, expected_cash::float AS expected, received_cash::float AS received, difference::float AS difference,
      other_total::float AS other, notes, created_by, ${stamp('created_at')} AS created_at
      FROM {s}.field_settlements WHERE seller_id=$1 ORDER BY id DESC LIMIT 30`, [id]),
    fieldSales.listClients(req.tdb, id),
    fieldSales.pendingCashBySeller(req.tdb),
  ]);
  res.json({
    seller: mapSeller(seller), period, sales, summary: fieldSales.summarizeSales(sales), stock, moves, settlements, clients,
    pendingCash: pendingCash.get(id)?.cash || 0, pendingOther: pendingCash.get(id)?.other || 0,
  });
}));

/** Existencias de una sucursal para armar la carga. */
router.get('/branches/:id/stock', handle(async (req, res) => {
  const branchId = Number(req.params.id);
  if (!Number.isInteger(branchId) || branchId <= 0) return res.status(400).json({ error: 'Sucursal inválida' });
  const [products, taxConfig, graph] = await Promise.all([
    req.tdb.all(`SELECT p.id, p.name, p.barcode, p.price::float AS price, p.grocery_presentation, p.grocery_unit,
        COALESCE(bi.quantity,0)::float AS quantity
      FROM {s}.products p LEFT JOIN {s}.branch_inventory bi ON bi.product_id=p.id AND bi.branch_id=$1
      WHERE p.pos_active=1 AND COALESCE(p.item_type,'product')='product' ORDER BY p.name`, [branchId]),
    loadProductTaxConfig(req.tdb),
    loadRecipeGraph(req.tdb),
  ]);
  res.json(products.filter((row) => !graph.has(Number(row.id))).map((row) => ({
    productId: Number(row.id), name: row.name, barcode: row.barcode || '', presentation: row.grocery_presentation || '',
    unit: row.grocery_unit || 'pcs', price: effectiveProductPrice(row.price, taxConfig), quantity: Number(row.quantity),
  })));
}));

async function assertSellerData(req, data, currentId = 0) {
  const branch = await req.tdb.get('SELECT id FROM {s}.branches WHERE id=$1 AND active=1', [data.branchId]);
  if (!branch) throw Object.assign(new Error('La sucursal no existe o está inactiva'), { statusCode: 400 });
  const duplicate = await req.tdb.get('SELECT id FROM {s}.field_sellers WHERE lower(username)=$1 AND id<>$2', [data.username, currentId]);
  if (duplicate) throw Object.assign(new Error('Ese usuario ya lo tiene otro vendedor'), { statusCode: 409 });
}

router.post('/sellers', handle(async (req, res) => {
  const data = fieldSales.normalizeSellerInput(req.body, { isNew: true });
  await assertSellerData(req, data);
  const row = await req.tdb.get(`INSERT INTO {s}.field_sellers(name, phone, username, password_hash, branch_id, stock_mode, allow_credit, active, sales_mode)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, name, phone, username, branch_id, stock_mode, sales_mode, allow_credit, active`,
  [data.name, data.phone, data.username, await bcrypt.hash(data.password, 12), data.branchId, data.stockMode, data.allowCredit, data.active, data.salesMode]);
  changed(req, row.id);
  res.status(201).json(mapSeller(row));
}));

router.put('/sellers/:id', handle(async (req, res) => {
  const id = Number(req.params.id);
  const current = await fieldSales.getSeller(req.tdb, id);
  if (!current) return res.status(404).json({ error: 'Vendedor no encontrado' });
  const data = fieldSales.normalizeSellerInput(req.body);
  await assertSellerData(req, data, id);
  const moving = data.branchId !== Number(current.branch_id) || data.stockMode !== current.stock_mode;
  if (moving && await fieldSales.heldUnits(req.tdb, id) > 0) {
    return res.status(409).json({ error: 'Registra primero la devolución de su mercancía para cambiarlo de sucursal o de forma de inventario' });
  }
  const passwordHash = data.password ? await bcrypt.hash(data.password, 12) : null;
  // Cambiar usuario, contraseña o desactivar cierra la sesión del celular.
  const signOut = Boolean(passwordHash) || data.username !== current.username || !data.active;
  const row = await req.tdb.get(`UPDATE {s}.field_sellers SET name=$1, phone=$2, username=$3, password_hash=COALESCE($4,password_hash),
      branch_id=$5, stock_mode=$6, allow_credit=$7, active=$8, token_version=token_version+$9, sales_mode=$11
    WHERE id=$10 RETURNING id, name, phone, username, branch_id, stock_mode, sales_mode, allow_credit, active`,
  [data.name, data.phone, data.username, passwordHash, data.branchId, data.stockMode, data.allowCredit, data.active, signOut ? 1 : 0, id, data.salesMode]);
  changed(req, id);
  res.json(mapSeller(row));
}));

for (const [path, direction] of [['load', 'load'], ['return', 'return']]) {
  router.post(`/sellers/:id/${path}`, handle(async (req, res) => {
    const result = await fieldSales.moveSellerStock(req.tdb, req.params.id, direction, req.body?.lines, req.user.username);
    changed(req, req.params.id);
    res.json({ ok: true, ...result });
  }));
}

router.post('/sellers/:id/settle', handle(async (req, res) => {
  const result = await fieldSales.settleSeller(req.tdb, req.params.id, {
    receivedCash: req.body?.receivedCash, notes: req.body?.notes, actor: req.user.username,
  });
  changed(req, req.params.id);
  res.json({ ok: true, ...result });
}));

// ───────────── Pedidos de los vendedores ─────────────

/** Hojas para imprimir: `type=picking` suma los productos de todos; si no, una hoja por pedido. */
router.get('/orders/pdf', handle(async (req, res) => {
  const ids = [...new Set(String(req.query.ids || '').split(',').map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 100);
  if (!ids.length) return res.status(400).json({ error: 'Elige al menos un pedido' });
  const found = await fieldOrders.listFieldOrders(req.tdb, { timeZone: req.timezone, ids });
  const orders = ids.map((id) => found.find((order) => order.id === id)).filter(Boolean);
  if (!orders.length) return res.status(404).json({ error: 'Pedido no encontrado' });
  const picking = req.query.type === 'picking';
  const business = {
    name: req.tenant.business_name, primaryColor: req.tenant.primary_color || '', currency: await getSetting(req.tdb, 'currency', 'MXN'),
  };
  const now = new Intl.DateTimeFormat('es-MX', { timeZone: req.timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
  const file = picking ? pickingPdf(orders, business, now) : ordersPdf(orders, business);
  if (!picking) await req.tdb.run('UPDATE {s}.field_orders SET printed_at=now() WHERE id = ANY($1::int[])', [orders.map((order) => order.id)]);
  // La política de seguridad de las páginas bloquea el visor de PDF del navegador; aquí no hay página que proteger.
  res.removeHeader('Content-Security-Policy');
  res.set({
    'Content-Type': 'application/pdf', 'Cache-Control': 'no-store',
    'Content-Disposition': `inline; filename="${picking ? 'lista-de-surtido' : orders.length === 1 ? `pedido-${orders[0].folio}` : 'pedidos'}.pdf"`,
  });
  res.send(file);
}));

/** Entrega varios pedidos al vendedor; los que no se puedan se reportan sin detener a los demás. */
router.post('/orders/hand-over', handle(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number))].slice(0, 100);
  if (!ids.length) return res.status(400).json({ error: 'Elige al menos un pedido' });
  const done = [];
  const failed = [];
  for (const id of ids) {
    try {
      done.push(await fieldOrders.handOverFieldOrder(req.tdb, id, { actor: req.user.username, force: req.body?.force === true }));
    } catch (error) {
      if (!(error.statusCode >= 400 && error.statusCode < 500)) throw error;
      failed.push({ id, error: error.message, short: error.code === 'STOCK_SHORT' });
    }
  }
  if (done.length) changed(req, null);
  res.json({ done, failed });
}));

const orderAction = (path, run) => router.post(`/orders/:id/${path}`, handle(async (req, res) => {
  const result = await run(req);
  changed(req, result.sellerId);
  res.json({ ok: true });
}));
orderAction('prepare', (req) => fieldOrders.prepareFieldOrder(req.tdb, req.params.id, { lines: req.body?.lines }));
orderAction('return', (req) => fieldOrders.returnFieldOrder(req.tdb, req.params.id, { actor: req.user.username }));
orderAction('cancel', (req) => fieldOrders.cancelFieldOrder(req.tdb, req.params.id, { reason: req.body?.reason, actor: req.user.username }));

router.post('/sales/:id/cancel', handle(async (req, res) => {
  const result = await fieldSales.cancelFieldSale(req.tdb, req.params.id, {
    reason: req.body?.reason, actor: req.user.username, actorRole: req.user.role,
  });
  notifyPosActivity(req, {
    kind: 'pos_cancel', orderId: result.orderId, total: result.total, branchId: result.branchId,
    paymentMethod: result.paymentMethod, reason: result.reason,
  });
  changed(req, null);
  res.json({ ok: true });
}));

router.post('/sales/:id/collect', handle(async (req, res) => {
  const result = await fieldSales.collectFieldCredit(req.tdb, req.params.id, {
    method: String(req.body?.method || ''), actor: req.user.username,
  });
  changed(req, null);
  res.json({ ok: true, ...result });
}));

module.exports = router;
