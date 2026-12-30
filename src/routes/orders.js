const express = require('express');
const { requireAuth, requireModules } = require('../middleware/auth');
const { getSetting } = require('../db');
const { decrypt } = require('../utils/crypto');
const { ensurePurchasingSchema } = require('../utils/purchasing');
const { ensureBranchStockSchema, initializeBranchStock, applyBranchSaleStock, restoreBranchSaleStock } = require('../utils/branchStock');
const { cancelFieldSale, saleClients, FIELD_SALE_SOURCE } = require('../utils/fieldSales');
const { operationalOrderNote } = require('../utils/orderNotes');
const { PLATFORM_PROVIDERS, parseCustomPaymentMethods, normalizePlatformProvider } = require('../utils/paymentMethods');
const { localDateBoundary, localDayRange } = require('../utils/queryDates');

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('pedidos', 'pos'));
router.use(async (req, res, next) => {
  try {
    await ensurePurchasingSchema(req.tdb);
    await ensureBranchStockSchema(req.tdb);
    await initializeBranchStock(req.tdb, req.user?.username || 'system');
    next();
  } catch (error) {
    next(error);
  }
});

const STATUSES = ['pendiente', 'confirmado', 'preparando', 'enviado', 'entregado', 'cancelado'];

const CORE_ORDER_PAYMENT_METHODS = [
  { id: 'cash', label: 'Efectivo', icon: 'ph-money' },
  { id: 'card', label: 'Tarjeta', icon: 'ph-credit-card' },
  { id: 'transfer', label: 'Transferencia', icon: 'ph-bank' },
  // Referencia, no es otro medio: estos pedidos se cobran como transferencia y siguen contando ahí.
  { id: 'online_pay', label: 'Mercado Pago / Stripe / PayPal', icon: 'ph-globe' },
  { id: 'platform', label: 'Plataforma', icon: 'ph-device-mobile' },
  { id: 'mixed', label: 'Pago mixto', icon: 'ph-arrows-split' },
];

function parsePaymentMethodsFilter(rawQuery = {}) {
  const raw = rawQuery.paymentMethods ?? rawQuery.paymentMethod ?? '';
  const values = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const out = [];
  const seen = new Set();
  for (const item of values) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean || clean === 'all' || !/^[a-z0-9_-]{1,40}$/.test(clean)) continue;
    const canonical = clean === 'multiple' ? 'mixed' : clean;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

// Un pedido es "a domicilio" si el modo de recepción configurado es de reparto o si el pedido
// se capturó con delivery = 'domicilio' (pedidos viejos y de caja). Misma regla que usa la tabla.
const DELIVERY_ORDER_SQL = "(COALESCE(receiving_mode_behavior, '') = 'delivery' OR COALESCE(delivery, '') = 'domicilio')";

// Pagado en la tienda web con un proveedor en línea (el desglose lleva online: true).
const ONLINE_PAY_SQL = `(LOWER(TRIM(COALESCE(payment_method, ''))) = 'transfer'
  AND CASE WHEN payment_breakdown ~ '^\\s*\\{.*\\}\\s*$' THEN payment_breakdown::jsonb ->> 'online' = 'true' ELSE false END)`;

// '' = todos · 'web' = sólo los que entraron por la tienda web (aunque después se cobraran en caja).
function parseSourceFilter(rawQuery = {}) {
  return String(rawQuery.source ?? '').trim().toLowerCase() === 'web' ? 'web' : '';
}

// '' = todos · 'delivery' = sólo domicilio · 'pickup' = todo lo que NO es domicilio (recoger / comer en sucursal).
function parseDeliveryModeFilter(rawQuery = {}) {
  const clean = String(rawQuery.deliveryMode ?? '').trim().toLowerCase();
  return clean === 'delivery' || clean === 'pickup' ? clean : '';
}

function expandPaymentMethodsForSql(methods) {
  const expanded = new Set(methods);
  if (expanded.has('mixed')) expanded.add('multiple');
  return [...expanded];
}

function buildOrderPaymentMethodOptions(customMethods = [], observedRows = [], platformSettings = {}) {
  const byId = new Map();
  for (const core of CORE_ORDER_PAYMENT_METHODS) {
    byId.set(core.id, { id: core.id, label: core.label, icon: core.icon, type: 'core', active: true });
  }

  const observedLabels = new Map();
  const observedIds = new Set();
  const observedProviders = new Set();
  for (const row of observedRows || []) {
    const rawId = String(row?.method || '').trim().toLowerCase();
    if (!rawId) continue;
    const id = rawId === 'multiple' ? 'mixed' : rawId;
    observedIds.add(id);
    if (row?.platform_provider) {
      const normalizedProv = normalizePlatformProvider(row.platform_provider);
      if (normalizedProv) observedProviders.add(normalizedProv);
    }
    if (row?.sample_breakdown && !observedLabels.has(id)) {
      try {
        const parsed = typeof row.sample_breakdown === 'string'
          ? JSON.parse(row.sample_breakdown)
          : row.sample_breakdown;
        if (parsed?.customLabel) observedLabels.set(id, String(parsed.customLabel).trim());
        const prov = normalizePlatformProvider(parsed?.platformProvider || parsed?.platform_provider);
        if (prov) observedProviders.add(prov);
      } catch {}
    }
  }

  const platformEnabled = String(platformSettings?.chatbot_payment_pickup_platform || '0') === '1';
  if (platformEnabled || observedIds.has('platform') || observedProviders.size > 0) {
    for (const provider of PLATFORM_PROVIDERS) {
      const isEnabled = platformEnabled && String(platformSettings?.[provider.settingKey] ?? '1') !== '0';
      if (isEnabled || observedProviders.has(provider.id)) {
        byId.set(`platform_${provider.id}`, {
          id: `platform_${provider.id}`,
          label: provider.label,
          icon: 'ph-moped',
          type: 'platform',
          active: isEnabled || !platformEnabled,
        });
      }
    }
  }

  if (observedIds.has('credit')) {
    byId.set('credit', { id: 'credit', label: 'Crédito / Fiado', icon: 'ph-wallet', type: 'core', active: true });
  }

  for (const custom of customMethods || []) {
    if (!custom?.id || !custom?.label) continue;
    const id = String(custom.id).trim().toLowerCase();
    if (custom.active === false && !observedIds.has(id)) continue;
    byId.set(id, {
      id,
      label: custom.label,
      icon: 'ph-wallet',
      type: 'custom',
      active: custom.active !== false,
    });
  }

  for (const id of observedIds) {
    if (byId.has(id)) continue;
    const label = observedLabels.get(id)
      || id.replace(/^custom_/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
    byId.set(id, { id, label, icon: 'ph-wallet', type: 'custom', active: false });
  }

  return [...byId.values()];
}

function decorate(o, customers) {
  const customer = customers.get(Number(o.customer_id)) || null;
  let paymentBreakdown = null;
  try {
    paymentBreakdown = typeof o.payment_breakdown === 'string'
      ? JSON.parse(o.payment_breakdown || 'null')
      : (o.payment_breakdown || null);
  } catch {
    paymentBreakdown = null;
  }
  return {
    ...o,
    delivery_address: String(o.delivery_address || (customer ? decrypt(customer.address_enc) : '') || ''),
    delivery_neighborhood: String(o.delivery_neighborhood || ''),
    delivery_reference: String(o.delivery_reference || (['chatbot', 'whatsapp'].includes(o.channel) ? o.notes : '') || ''),
    order_note: operationalOrderNote(o),
    subtotal: Number(o.subtotal || 0),
    total: Number(o.total),
    payment_breakdown: paymentBreakdown,
    delivery_fee: Number(o.delivery_fee || 0),
    items: JSON.parse(o.items || '[]'),
    customer: customer
      ? {
          name: decrypt(customer.name_enc) || 'Cliente',
          phone: decrypt(customer.phone_enc) || '',
          address: decrypt(customer.address_enc) || '',
        }
      : null,
  };
}

router.get('/branches', async (req, res, next) => {
  try {
    if (req.user?.role === 'cashier') return res.json([]);
    const rows = await req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC');
    res.json(rows.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) })));
  } catch (e) { next(e); }
});

router.get('/payment-methods', async (req, res, next) => {
  try {
    const [customRaw, platformFlag, uberFlag, didiFlag, rappiFlag, observedRows] = await Promise.all([
      getSetting(req.tdb, 'custom_payment_methods_json', '[]'),
      getSetting(req.tdb, 'chatbot_payment_pickup_platform', '0'),
      getSetting(req.tdb, 'platform_provider_uber', '1'),
      getSetting(req.tdb, 'platform_provider_didi', '1'),
      getSetting(req.tdb, 'platform_provider_rappi', '1'),
      req.tdb.all(
        `SELECT LOWER(TRIM(COALESCE(payment_method, ''))) AS method,
                CASE WHEN payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
                  THEN LOWER(COALESCE(payment_breakdown::jsonb ->> 'platformProvider', ''))
                  ELSE '' END AS platform_provider,
                MAX(CASE WHEN payment_breakdown IS NOT NULL AND payment_breakdown <> '' THEN payment_breakdown ELSE NULL END) AS sample_breakdown
         FROM {s}.orders
         WHERE channel <> 'table_account'
           AND COALESCE(TRIM(payment_method), '') <> ''
         GROUP BY 1, 2`
      ),
    ]);
    const customMethods = parseCustomPaymentMethods(customRaw);
    res.json(buildOrderPaymentMethodOptions(customMethods, observedRows, {
      chatbot_payment_pickup_platform: platformFlag,
      platform_provider_uber: uberFlag,
      platform_provider_didi: didiFlag,
      platform_provider_rappi: rappiFlag,
    }));
  } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
  try {
    const { status, limit, todayOnly, startDate, endDate, scheduled, branchId } = req.query;
    const paymentMethods = parsePaymentMethodsFilter(req.query);
    let sql = `SELECT id, customer_id, items, subtotal::float AS subtotal, total::float AS total,
      delivery_fee::float AS delivery_fee, delivery_zone_name, receiving_mode_label, receiving_mode_behavior, delivery_address, delivery_neighborhood, delivery_reference, cancel_note, status, channel, source_channel, self_service_device_id, self_service_folio, delivery, notes, order_notes, payment_method, payment_breakdown,
        pickup_branch_name, service_branch_name, customer_location_lat, customer_location_lng, customer_location_text, scheduled_for,
        customer_location_resolved,
        to_char(scheduled_for AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS scheduled_for_label,
                      to_char(created_at AT TIME ZONE '${req.timezone}', 'DD Mon YYYY, HH24:MI') AS created_at
               FROM {s}.orders`;
    const params = [];
    const where = ["channel <> 'table_account'", "NOT (channel = 'kiosk' AND status = 'pendiente_cobro')"];

    if (req.user?.role === 'cashier') {
      if (req.user.branchId) {
        params.push(Number(req.user.branchId));
        where.push(`COALESCE(service_branch_id, pickup_branch_id) = $${params.length}`);
      } else {
        where.push('COALESCE(service_branch_id, pickup_branch_id) IS NULL');
      }
    }

    if (status && STATUSES.includes(status)) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }

    if (paymentMethods.length) {
      const platformSubProviders = paymentMethods
        .filter((m) => /^platform_(uber|didi|rappi)$/.test(m))
        .map((m) => m.replace(/^platform_/, ''));
      const regularMethods = paymentMethods.filter((m) => m !== 'online_pay' && !/^platform_(uber|didi|rappi)$/.test(m));
      const payClauses = [];
      if (paymentMethods.includes('online_pay')) payClauses.push(ONLINE_PAY_SQL);
      if (regularMethods.length) {
        params.push(expandPaymentMethodsForSql(regularMethods));
        payClauses.push(`LOWER(TRIM(COALESCE(payment_method, ''))) = ANY($${params.length}::text[])`);
      }
      if (platformSubProviders.length) {
        params.push(platformSubProviders);
        payClauses.push(
          `((LOWER(TRIM(COALESCE(payment_method, ''))) = 'platform'
             OR (LOWER(TRIM(COALESCE(payment_method, ''))) IN ('mixed', 'multiple')
               AND payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
               AND COALESCE((payment_breakdown::jsonb ->> 'platform')::numeric, 0) > 0))
            AND payment_breakdown ~ '^\\s*\\{.*\\}\\s*$'
            AND LOWER(COALESCE(payment_breakdown::jsonb ->> 'platformProvider', payment_breakdown::jsonb ->> 'platform_provider', '')) = ANY($${params.length}::text[]))`
        );
      }
      if (payClauses.length) {
        where.push(`(${payClauses.join(' OR ')})`);
      }
    }

    if (parseSourceFilter(req.query) === 'web') where.push("source_channel = 'web'");

    const deliveryMode = parseDeliveryModeFilter(req.query);
    if (deliveryMode === 'delivery') where.push(DELIVERY_ORDER_SQL);
    else if (deliveryMode === 'pickup') where.push(`NOT ${DELIVERY_ORDER_SQL}`);

    if (req.user?.role !== 'cashier') {
      const branchFilter = String(branchId || '').trim();
      if (branchFilter === 'none') {
        where.push('COALESCE(NULLIF(service_branch_id, 0), NULLIF(pickup_branch_id, 0)) IS NULL');
      } else if (/^\d+$/.test(branchFilter) && Number(branchFilter) > 0) {
        params.push(Number(branchFilter));
        where.push(`COALESCE(NULLIF(service_branch_id, 0), NULLIF(pickup_branch_id, 0)) = $${params.length}`);
      }
    }

    const scheduledOnly = String(scheduled || '').toLowerCase() === 'upcoming';
    const isTodayOnly = String(todayOnly || '').toLowerCase() === '1' || String(todayOnly || '').toLowerCase() === 'true';
    if (scheduledOnly) {
      where.push('scheduled_for IS NOT NULL');
      where.push('scheduled_for > now()');
      where.push("status <> 'cancelado'");
    } else if (isTodayOnly) {
      params.push(req.timezone);
      where.push(localDayRange('COALESCE(scheduled_for, created_at)', `$${params.length}::text`));
    } else {
      const validDate = /^\d{4}-\d{2}-\d{2}$/;
      if (startDate && validDate.test(String(startDate))) {
        params.push(String(startDate));
        const dateSql = `$${params.length}::date`;
        params.push(req.timezone);
        where.push(`COALESCE(scheduled_for, created_at) >= ${localDateBoundary(dateSql, `$${params.length}::text`)}`);
      }
      if (endDate && validDate.test(String(endDate))) {
        params.push(String(endDate));
        const dateSql = `$${params.length}::date`;
        params.push(req.timezone);
        where.push(`COALESCE(scheduled_for, created_at) < ${localDateBoundary(dateSql, `$${params.length}::text`, 1)}`);
      }
    }

    if (where.length) {
      sql += ` WHERE ${where.join(' AND ')}`;
    }

    params.push(Math.min(Number(limit) || 500, 500));
    sql += scheduledOnly
      ? ` ORDER BY scheduled_for ASC, id ASC LIMIT $${params.length}`
      : ` ORDER BY COALESCE(scheduled_for, created_at) DESC, id DESC LIMIT $${params.length}`;
    const rows = await req.tdb.all(sql, params);
    const customerIds = [...new Set(rows.map((o) => Number(o.customer_id)).filter(Boolean))];
    const customerRows = customerIds.length
      ? await req.tdb.all('SELECT id, name_enc, phone_enc, address_enc FROM {s}.customers WHERE id = ANY($1::int[])', [customerIds])
      : [];
    const customers = new Map(customerRows.map((customer) => [Number(customer.id), customer]));
    const routeClients = await saleClients(req.tdb, rows.filter((o) => o.source_channel === FIELD_SALE_SOURCE).map((o) => Number(o.id)));
    res.json(rows.map((o) => {
      const order = decorate(o, customers);
      // El negocio de una venta en ruta no está en los clientes del chatbot.
      if (!order.customer) order.customer = routeClients.get(Number(o.id)) || null;
      return order;
    }));
  } catch (e) { next(e); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const { status, cancel_note } = req.body || {};
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Estatus inválido' });

    if (req.user?.role === 'cashier') {
      const existing = await req.tdb.get('SELECT id, service_branch_id, pickup_branch_id FROM {s}.orders WHERE id = $1', [req.params.id]);
      if (!existing) return res.status(404).json({ error: 'Pedido no encontrado' });
      const orderBranch = existing.service_branch_id || existing.pickup_branch_id;
      if (req.user.branchId) {
        if (Number(orderBranch || 0) !== Number(req.user.branchId)) {
          return res.status(403).json({ error: 'No tienes permiso para modificar pedidos de otra sucursal' });
        }
      } else if (orderBranch != null) {
        return res.status(403).json({ error: 'No tienes permiso para modificar pedidos de otra sucursal' });
      }
    }

    // Una venta en ruta se cancela desde donde sea, pero devolviendo la mercancía al vendedor y su dinero.
    const source = await req.tdb.get('SELECT source_channel, status FROM {s}.orders WHERE id=$1', [req.params.id]);
    if (source?.source_channel === FIELD_SALE_SOURCE) {
      if (source.status === 'cancelado') return res.status(409).json({ error: 'Una venta de vendedor externo cancelada no se puede reactivar' });
      if (status === 'cancelado') {
        if (req.user?.role === 'cashier') return res.status(403).json({ error: 'Las ventas de vendedores externos las cancela el administrador' });
        try {
          await cancelFieldSale(req.tdb, req.params.id, { reason: cancel_note, actor: req.user.username, actorRole: req.user.role });
        } catch (error) {
          if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
          throw error;
        }
        return res.json({ ok: true });
      }
    }

    if (status === 'cancelado') {
      const note = String(cancel_note || '').trim();
      if (note.length < 3) return res.status(400).json({ error: 'Escribe un motivo de cancelación válido' });
      const changed = await req.tdb.tx(async (tx) => {
        const order = await tx.get('SELECT id,status,items,service_branch_id,pickup_branch_id,branch_stock_applied FROM {s}.orders WHERE id=$1 FOR UPDATE', [req.params.id]);
        if (!order) return false;
        if (order.status !== 'cancelado' && Number(order.branch_stock_applied)) {
          await restoreBranchSaleStock(tx, order.service_branch_id || order.pickup_branch_id, order.items);
        }
        await tx.run('UPDATE {s}.orders SET status=$1,cancel_note=$2,branch_stock_applied=0 WHERE id=$3', [status, note.slice(0, 280), req.params.id]);
        return true;
      });
      if (!changed) return res.status(404).json({ error: 'Pedido no encontrado' });
      return res.json({ ok: true });
    }

    const changed = await req.tdb.tx(async (tx) => {
      const order = await tx.get('SELECT id,status,items,service_branch_id,pickup_branch_id,branch_stock_applied FROM {s}.orders WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!order) return false;
      let applied = Number(order.branch_stock_applied);
      if (order.status === 'cancelado' && !applied && await applyBranchSaleStock(tx, order.service_branch_id || order.pickup_branch_id, order.items)) {
        applied = 1;
      }
      await tx.run('UPDATE {s}.orders SET status=$1,cancel_note=NULL,branch_stock_applied=$2 WHERE id=$3', [status, applied, req.params.id]);
      return true;
    });
    if (!changed) return res.status(404).json({ error: 'Pedido no encontrado' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});


// Agrupa los ítems del pedido por áreas KDS configuradas
router.get('/:id/comanda-areas', async (req, res, next) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ error: 'ID de pedido inválido' });
    }

    // Obtener el pedido
    const orderRow = await req.tdb.get(
      `SELECT id, items, service_branch_id, pickup_branch_id FROM {s}.orders WHERE id = $1`,
      [orderId]
    );
    if (!orderRow) return res.status(404).json({ error: 'Pedido no encontrado' });

    let items = [];
    try { items = JSON.parse(orderRow.items || '[]'); } catch { items = []; }
    if (!Array.isArray(items)) items = [];

    // Obtener todas las áreas KDS activas con sus asignaciones
    const areaRows = await req.tdb.all(
      `SELECT a.id, a.name, a.color, a.branch_id,
              COALESCE(array_agg(DISTINCT ac.category_id) FILTER (WHERE ac.category_id IS NOT NULL), '{}') AS category_ids,
              COALESCE(array_agg(DISTINCT ap.product_id)  FILTER (WHERE ap.product_id  IS NOT NULL), '{}') AS product_ids
       FROM {s}.kds_areas a
       LEFT JOIN {s}.kds_area_categories ac ON ac.area_id = a.id
       LEFT JOIN {s}.kds_area_products   ap ON ap.area_id = a.id
       WHERE a.active = 1
        AND (a.branch_id IS NULL OR a.branch_id = COALESCE(NULLIF($1::int, 0), NULLIF($2::int, 0)))
       GROUP BY a.id, a.name, a.color, a.branch_id
       ORDER BY (a.branch_id IS NULL) ASC, a.id ASC`,
      [orderRow.service_branch_id, orderRow.pickup_branch_id]
    );

    // Si no hay áreas configuradas → devolver todos los ítems como una sola comanda
    if (!areaRows || areaRows.length === 0) {
      return res.json({ areas: null, items });
    }

    // Obtener info de productos para resolver categoría
    const productIds = [...new Set(
      items.map((it) => Number(it?.id ?? it?.productId)).filter((id) => Number.isInteger(id) && id > 0)
    )];
    const productMap = new Map();
    if (productIds.length) {
      const products = await req.tdb.all(
        `SELECT id, category_id FROM {s}.products WHERE id = ANY($1::int[])`,
        [productIds]
      );
      products.forEach((p) => productMap.set(Number(p.id), Number(p.category_id)));
    }

    // Construir reglas de área
    const areas = areaRows.map((a) => ({
      id: Number(a.id),
      name: String(a.name),
      color: String(a.color || '#ff6b35'),
      categoryIds: new Set((a.category_ids || []).map(Number)),
      productIds: new Set((a.product_ids || []).map(Number)),
      items: [],
    }));

    const unassignedItems = [];

    for (const item of items) {
      const productId = Number(item?.id ?? item?.productId);
      const categoryId = productMap.get(productId);
      let assigned = false;

      for (const area of areas) {
        const byProduct  = Number.isInteger(productId) && productId > 0 && area.productIds.has(productId);
        const byCategory = Number.isInteger(categoryId) && area.categoryIds.has(categoryId);
        if (byProduct || byCategory) {
          area.items.push(item);
          assigned = true;
          break; // cada ítem va solo a la primera área que coincida
        }
      }

      if (!assigned) unassignedItems.push(item);
    }

    // Filtrar áreas sin ítems
    const activeAreas = areas
      .filter((a) => a.items.length > 0)
      .map(({ id, name, color, items: aItems }) => ({ id, name, color, items: aItems }));

    // Si hay ítems sin área asignada, agregar grupo "General"
    if (unassignedItems.length > 0) {
      activeAreas.push({ id: 0, name: 'General', color: '#6b7280', items: unassignedItems });
    }

    res.json({ areas: activeAreas, items });
  } catch (e) { next(e); }
});

router.parsePaymentMethodsFilter = parsePaymentMethodsFilter;
router.parseDeliveryModeFilter = parseDeliveryModeFilter;
router.DELIVERY_ORDER_SQL = DELIVERY_ORDER_SQL;
router.expandPaymentMethodsForSql = expandPaymentMethodsForSql;
router.buildOrderPaymentMethodOptions = buildOrderPaymentMethodOptions;

module.exports = router;
