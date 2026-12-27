// Checkout de la tienda web: cotiza en el servidor, cobra (si es en línea) y crea UN pedido.
//
// Cada intento es una fila de web_checkouts. Con pago al recibir se convierte en pedido al momento;
// con pago en línea sólo cuando el proveedor confirma el cobro, así un pago abandonado no ensucia
// ventas, cocina ni inventario. El pedido nace como los del chatbot (channel='chatbot') para usar el
// mismo circuito —Pedidos, KDS, avisos, pasar a caja— y se distingue por source_channel='web'.
const crypto = require('node:crypto');
const { onDataWrite } = require('../db');
const { encrypt, decrypt } = require('./crypto');
const { normalizeInternationalPhone } = require('./phone');
const { ensurePurchasingSchema } = require('./purchasing');
const { ensureBranchStockSchema, initializeBranchStock, applyBranchSaleStock } = require('./branchStock');
const { itemsCost, preciseCost } = require('./costing');
const { attachStockDeductionsToItems } = require('./recipes');
const { applyPromotions, getActivePromotions } = require('./promotions');
const {
  businessDateKey, closedEntry, formatBusinessDateTime, normalizeClosedDays, parseRequestedDateTime, validateScheduledDate,
} = require('./businessHours');
const { formatCurrencyAmount } = require('./currencyConversion');
const { createSingleFlight } = require('./singleFlight');
const { emitNewOrder } = require('../notifications');
const { buildOrderText, cartTotal, getLabels, phoneHashCandidates, resolveDeliveryFee } = require('../chatbot/engine');
const { normalizeCartItems } = require('../routes/selfService');
const { availablePayments, deliveryByLocation, loadStoreConfig, loadStoreContext, storeStatus, whatsappForBranch } = require('./webStore');
const { PROVIDERS, createProviderCheckout, lookupProviderPayment, mercadoPagoCheckoutToken } = require('./webStorePayments');
const { normalizeAttribution } = require('./webStoreMarketing');
const benefits = require('./benefits');

const WEB_CHANNEL = 'web';
// Calle y colonia son opcionales: la ubicación manda. Este texto evita que Pedidos, Caja o los avisos
// caigan en la dirección guardada de un pedido anterior cuando el cliente no escribió nada.
const MAP_ONLY_ADDRESS = 'Ubicación marcada en el mapa';
const deliveryAddress = (customer, delivery) => customer.address || (delivery === 'domicilio' ? MAP_ONLY_ADDRESS : '');
const STATUS_LABELS = { pendiente: 'Recibido', confirmado: 'Confirmado', preparando: 'En preparación', enviado: 'En camino', entregado: 'Entregado', cancelado: 'Cancelado' };

const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// La tabla se crea al primer uso (no en createTenantSchema) para no re-migrar todos los negocios al desplegar.
const readySchemas = new Set();
onDataWrite((change) => { for (const schema of change.droppedSchemas || []) readySchemas.delete(schema); });
async function ensureCheckoutSchema(t) {
  if (readySchemas.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.web_checkouts (
      id BIGSERIAL PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL UNIQUE,
      payment TEXT NOT NULL,
      provider_ref TEXT NOT NULL DEFAULT '',
      provider_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      amount NUMERIC(12,2) NOT NULL,
      currency TEXT NOT NULL,
      payload_enc TEXT NOT NULL,
      order_id INTEGER,
      order_token UUID,
      payment_reference TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_web_checkouts_provider_ref ON {s}.web_checkouts(provider_ref) WHERE provider_ref <> '';
    CREATE INDEX IF NOT EXISTS idx_web_checkouts_created ON {s}.web_checkouts(created_at DESC);
  `);
  readySchemas.add(t.schema);
}

function requestedCoordinates(body) {
  if (body.lat === null || body.lat === undefined || body.lat === '' || body.lng === null || body.lng === undefined || body.lng === '') return null;
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

async function priceItems(t, context, requestedItems, at) {
  const items = await normalizeCartItems(t, requestedItems, at);
  const hidden = new Set(context.config.hidden);
  const categories = context.config.categories || {};
  const rows = await t.all('SELECT id,category_id FROM {s}.products WHERE id=ANY($1::int[])', [items.map((item) => Number(item.id))]);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  for (const item of items) {
    const product = byId.get(Number(item.id));
    if (hidden.has(Number(item.id)) || !product || categories[Number(product.category_id)]?.hidden) throw fail(`${item.name} ya no está disponible en la tienda`, 409);
    item.categoryId = Number(product.category_id || 0);
  }
  // Sólo para medir cuánto se vende gracias a las sugerencias; no cambia el precio.
  items.forEach((item, index) => { if (requestedItems[index]?.suggested) item.suggested = true; });
  return applyPromotions(items, await getActivePromotions(t, 'chatbot'));
}

async function quoteDelivery(context, body, subtotal) {
  const { config, zones, feeRules, branches, distancePlan } = context;
  const coordinates = requestedCoordinates(body);
  const base = { fee: 0, zoneName: '', branchId: null, branchName: '', resolvedLabel: '', pendingReview: false };
  if (!deliveryByLocation(context)) base.fee = config.delivery.flatFee;
  else if (coordinates) {
    const found = await resolveDeliveryFee({ ...coordinates, label: '' }, clean(body.address, 220), feeRules, zones, distancePlan);
    Object.assign(base, found);
    // Fuera de las zonas o tarifas del negocio: se acepta y el negocio confirma el costo por WhatsApp.
    base.pendingReview = !found.zoneName;
  } else base.pendingReview = true;
  if (base.pendingReview) Object.assign(base, { fee: 0, zoneName: 'Pendiente de validar' });
  const branch = branches.find((item) => item.id === Number(base.branchId)) || (branches.length === 1 ? branches[0] : null);
  Object.assign(base, { branchId: branch?.id || null, branchName: branch?.name || '' });
  if (!base.pendingReview && config.delivery.freeFrom > 0 && subtotal >= config.delivery.freeFrom) base.fee = 0;
  return base;
}

/**
 * Beneficios de este carrito: qué gana, qué puede canjear quien ya demostró ser el cliente y, si eligió
 * un canje, los renglones con su descuento. Sin demostrarlo la respuesta es igual para cualquier teléfono.
 */
async function quoteBenefits(t, context, body, items, at) {
  if (!t?.schema) return null;
  const config = await benefits.loadBenefits(t);
  if (!benefits.isActive(config, 'web')) return null;
  const member = body.phone ? await benefits.trustedMember(t, config, { phone: body.phone, card: body.card }) : null;
  const options = member ? await benefits.redeemOptions(t, config, member, items) : {};
  const program = ['cashback', 'stamps'].includes(body.benefit) ? body.benefit : '';
  const chosen = options[program]?.discount > 0 ? options[program] : null;
  const final = chosen ? benefits.applyBenefitDiscount(items, chosen.discount) : items;
  const net = roundMoney(cartTotal(final));
  const promoNet = final.filter((item) => item.promotion).reduce((sum, item) => sum + Number(item.lineTotal || 0), 0);
  const earned = benefits.earnFor(config, { net, promoNet, weekday: benefits.weekdayIn(new Date(), context.timezone) });
  const label = benefits.rewardLabel(config.stamps, context.currency);
  return {
    items: final,
    discount: chosen?.discount || 0,
    redeem: chosen ? { program, memberId: Number(member.id), cost: chosen.cost, discount: chosen.discount, note: benefits.benefitNote(program, chosen.discount, context.currency, label) } : null,
    view: { verified: Boolean(member), used: chosen ? program : '', discount: chosen?.discount || 0, earn: earned, earnText: benefits.earnText(earned, context.currency), options },
  };
}

/** Precio final calculado por el servidor. El navegador sólo manda productos y cantidades. */
async function quoteOrder(t, context, body, at = new Date()) {
  const items = await priceItems(t, context, body.items, at);
  const subtotal = roundMoney(cartTotal(items));
  const delivery = body.mode === 'delivery' ? await quoteDelivery(context, body, subtotal) : null;
  const deliveryFee = roundMoney(delivery?.fee || 0);
  // El mínimo de compra y el envío gratis se miden antes del canje: usar un beneficio no los quita.
  const benefit = await quoteBenefits(t, context, body, items, at);
  return {
    items: benefit?.items || items, subtotal, delivery, deliveryFee, benefit,
    total: roundMoney(subtotal - (benefit?.discount || 0) + deliveryFee),
  };
}

function resolveSchedule(context, value) {
  const status = storeStatus(context);
  const requested = clean(value, 40);
  if (!requested) {
    if (status.open) return null;
    const closed = status.closedToday ? `Hoy estamos cerrados${status.closedReason ? ` (${status.closedReason})` : ''}.` : 'Ahora estamos cerrados.';
    throw fail(status.preorders
      ? `${closed} Elige día y hora para programar tu pedido.`
      : `${closed}${status.nextOpening ? ` Abrimos ${status.nextOpening.replace(/\.$/, '')}.` : ''}`, 409, { errorCode: 'STORE_CLOSED' });
  }
  if (!status.preorders) throw fail('Este negocio no recibe pedidos programados', 409);
  const parsed = parseRequestedDateTime(requested.replace('T', ' '), new Date(), context.timezone);
  if (parsed.error) throw fail(parsed.error);
  const { leadMinutes, daysAhead } = context.config.preorder;
  // Quince minutos de gracia: el cliente eligió la hora antes de terminar de llenar sus datos.
  if (parsed.date.getTime() - Date.now() < Math.max(0, leadMinutes - 15) * 60000) {
    throw fail(`Elige una hora con al menos ${leadMinutes} minutos de anticipación`, 409, { errorCode: 'STORE_CLOSED' });
  }
  const lastDay = businessDateKey(new Date(Date.now() + daysAhead * 86400000), context.timezone);
  if (businessDateKey(parsed.date, context.timezone) > lastDay) throw fail(`Elige una fecha dentro de los próximos ${daysAhead} días`);
  const valid = validateScheduledDate(context.settings.business_hours_json, parsed.date, context.timezone, normalizeClosedDays(context.settings.business_closed_days_json));
  if (!valid.valid) throw fail(valid.error);
  return { at: parsed.date, label: formatBusinessDateTime(parsed.date, context.timezone) };
}

function customerFrom(body, country) {
  const name = clean(body.name, 80);
  if (name.length < 2) throw fail('Escribe tu nombre');
  const phone = normalizeInternationalPhone(clean(body.phone, 30), clean(body.phoneCountry, 2) || country || 'MX');
  return { name, phone: phone.e164 };
}

/** Valida todo el pedido y devuelve la foto que se guardará; aquí no se escribe nada. */
async function prepareCheckout(t, tenant, context, body) {
  const { config } = context;
  const mode = body.mode === 'delivery' ? 'delivery' : body.mode === 'pickup' ? 'pickup' : '';
  if (!mode) throw fail('Elige cómo quieres recibir tu pedido');
  if (mode === 'delivery' && !config.delivery.enabled) throw fail('Este negocio no está haciendo envíos por ahora', 409);
  if (mode === 'pickup' && !config.delivery.pickup) throw fail('Este negocio no ofrece recoger en sucursal', 409);

  const contact = customerFrom(body, tenant.phone_country);
  const schedule = resolveSchedule(context, body.scheduledFor);
  const quote = await quoteOrder(t, context, { ...body, mode }, schedule?.at || new Date());
  // El cierre de una sola sucursal se revisa aquí, cuando ya se sabe cuál atiende el pedido.
  const branchId = mode === 'pickup' ? Number(body.branchId) : Number(quote.delivery?.branchId);
  if (branchId) {
    const day = businessDateKey(schedule?.at || new Date(), context.timezone);
    const closed = closedEntry(normalizeClosedDays(context.settings.business_closed_days_json), day, branchId);
    if (closed) {
      const name = context.branches.find((branch) => Number(branch.id) === branchId)?.name || 'elegida';
      throw fail(`La sucursal ${name} no atiende ${schedule ? 'ese día' : 'hoy'}${closed.label ? ` (${closed.label})` : ''}. ${mode === 'pickup' ? 'Elige otra sucursal u otro día.' : 'Elige otro día.'}`, 409, { errorCode: 'BRANCH_CLOSED' });
    }
  }
  if (config.delivery.minOrder > 0 && quote.subtotal < config.delivery.minOrder) {
    throw fail(`El pedido mínimo es de ${formatCurrencyAmount(config.delivery.minOrder, context.currency)}`, 409);
  }
  if (Number.isFinite(Number(body.expectedTotal)) && Math.abs(Number(body.expectedTotal) - quote.total) > 0.01) {
    throw fail(`El total cambió a ${formatCurrencyAmount(quote.total, context.currency)}. Revísalo y confirma de nuevo.`, 409, { errorCode: 'TOTAL_CHANGED' });
  }

  const payment = availablePayments(context).find((option) => option.id === body.payment);
  if (!payment) throw fail('Elige una forma de pago disponible');
  if (payment.online && quote.delivery?.pendingReview) {
    throw fail('Para pagar en línea necesitamos calcular el envío: marca tu ubicación dentro de nuestra zona de reparto o elige otra forma de pago.', 409, { errorCode: 'DELIVERY_REVIEW' });
  }
  if (payment.online && quote.total <= 0) throw fail('Este pedido no tiene importe por cobrar en línea', 409);

  const customer = {
    ...contact,
    // Lo cobrado en línea es una transferencia para la caja y los reportes; el proveedor va aparte.
    paymentMethod: payment.online ? 'transfer' : payment.id,
    paymentMethodLabel: payment.label,
    orderNote: [clean(body.note, 220), quote.benefit?.redeem?.note].filter(Boolean).join('. '),
    receivingModeBehavior: mode === 'delivery' ? 'delivery' : 'branch',
    receivingModeLabel: mode === 'delivery' ? 'Envío a domicilio' : 'Recoger en sucursal',
    scheduledFor: schedule ? schedule.at.toISOString() : null,
    scheduledForLabel: schedule?.label || '',
    deliveryFee: quote.deliveryFee,
  };

  if (payment.id === 'cash') {
    const tendered = roundMoney(Number(body.cashTendered) || 0);
    if (tendered > 0 && tendered < quote.total) throw fail(`Indica un billete mayor o igual a ${formatCurrencyAmount(quote.total, context.currency)}`);
    customer.cashChangePreference = tendered > quote.total ? 'change' : 'exact';
    if (tendered > quote.total) customer.cashTendered = tendered;
  }

  if (mode === 'delivery') {
    const coordinates = requestedCoordinates(body);
    if (!coordinates) throw fail('Marca tu ubicación en el mapa para continuar');
    Object.assign(customer, {
      address: clean(body.address, 220),
      neighborhood: clean(body.neighborhood, 120),
      reference: clean(body.reference, 200),
      locationLat: coordinates.lat,
      locationLng: coordinates.lng,
      locationResolved: quote.delivery.resolvedLabel || '',
      deliveryZoneName: quote.delivery.zoneName,
      deliveryPendingReview: quote.delivery.pendingReview,
      deliveryBranchId: quote.delivery.branchId,
      deliveryBranchName: quote.delivery.branchName,
    });
  } else {
    const branch = context.branches.find((item) => item.id === Number(body.branchId) && item.pickup);
    if (!branch) throw fail('Elige la sucursal donde recogerás tu pedido');
    Object.assign(customer, { branchId: branch.id, branchName: branch.name });
  }

  const serviceBranchId = customer.branchId || customer.deliveryBranchId || null;
  const customMethod = context.customMethods.find((method) => method.id === payment.id);
  return {
    payment,
    payload: {
      items: quote.items, subtotal: roundMoney(quote.total - quote.deliveryFee), total: quote.total, customer,
      benefit: quote.benefit?.redeem || null,
      benefitEarn: quote.benefit?.view.earnText || '',
      delivery: mode === 'delivery' ? 'domicilio' : 'recoger',
      currency: context.currency,
      businessName: context.businessName,
      businessType: context.settings.business_type,
      serviceBranchId,
      serviceBranchName: customer.branchName || customer.deliveryBranchName || '',
      whatsapp: whatsappForBranch(context, serviceBranchId),
      accounts: payment.id === 'transfer' ? context.bankAccounts : (customMethod?.accountDetailsEnabled ? customMethod.accounts : []),
      onlineLabel: payment.online ? PROVIDERS[payment.id].source : '',
      // De qué campaña llegó, para el reporte de la tienda.
      attribution: normalizeAttribution(body.attribution),
    },
  };
}

// Números de cuenta, CLABE, tarjeta o teléfono: solos en su renglón y sin espacios, para copiarlos de un toque.
const isAccountNumber = (value) => /^\+?[\d\s-]{8,}$/.test(value);
function accountsText(accounts) {
  const blocks = (accounts || []).map((account) => account.fields.map(({ label, value }) => (isAccountNumber(value)
    ? `${label}:\n${String(value).replace(/[\s-]/g, '')}`
    : `${label}: ${value}`)).join('\n'));
  return blocks.length ? `\n\n🏦 *Datos para tu pago*\n\n${blocks.join('\n\n———\n\n')}` : '';
}

function summaryText(payload, orderId, paid, orderUrl = '', cardText = '') {
  const base = { ...payload.customer, address: deliveryAddress(payload.customer, payload.delivery) };
  const customer = paid ? { ...base, paymentMethodLabel: `${payload.onlineLabel} ✅ PAGADO EN LÍNEA` }
    : base.paymentMethod === 'transfer' ? { ...base, paymentMethodLabel: `${base.paymentMethodLabel} ⏳ PENDIENTE: falta la foto del comprobante` }
      : base;
  // El nombre ya trae la variante ("Pizza · Grande"); sin esto saldría dos veces.
  const items = payload.items.map((item) => ({ ...item, variantName: '' }));
  const order = buildOrderText(payload.businessName, items, customer, payload.delivery, payload.currency,
    { ...getLabels(payload.businessType), newOrderHeader: 'Pedido de la tienda web' }, orderId, null);
  const accounts = paid ? '' : accountsText(payload.accounts);
  return `${order}${accounts}${accounts && orderUrl ? `\n\n📋 Cópialos con un toque:\n${orderUrl}` : ''}${cardText ? `\n\n${cardText}` : ''}`;
}

async function costItems(t, items) {
  const rows = await t.all('SELECT id,COALESCE(unit_cost,0)::float AS unit_cost FROM {s}.products WHERE id=ANY($1::int[])', [items.map((item) => Number(item.id))]);
  const costs = new Map(rows.map((row) => [Number(row.id), preciseCost(row.unit_cost)]));
  return attachStockDeductionsToItems(t, items.map((item) => {
    const unitCost = costs.get(Number(item.id)) || 0;
    return { ...item, unitCost, lineCost: preciseCost(unitCost * Number(item.qty || 0)) };
  }));
}

/**
 * Convierte el checkout en pedido exactamente una vez: la fila queda bloqueada mientras se crea, así que
 * el regreso del cliente, el aviso del proveedor y la revisión automática pueden coincidir sin duplicar.
 */
async function fulfillCheckout(t, tenant, checkoutId, paid = null) {
  await ensurePurchasingSchema(t);
  await ensureBranchStockSchema(t);
  await initializeBranchStock(t, 'tienda-web');
  const benefitsConfig = await benefits.loadBenefits(t);
  if (benefits.isActive(benefitsConfig)) await benefits.ensureBenefitsSchema(t);
  const result = await t.tx(async (tx) => {
    const checkout = await tx.get('SELECT id,payment,payload_enc,order_id FROM {s}.web_checkouts WHERE id=$1 FOR UPDATE', [checkoutId]);
    if (!checkout) throw fail('Pedido no encontrado', 404);
    if (checkout.order_id) return { orderId: Number(checkout.order_id), created: false };
    if (PROVIDERS[checkout.payment] && !paid) throw fail('El pago aún no está confirmado', 409);
    const payload = JSON.parse(decrypt(checkout.payload_enc));
    const { customer } = payload;
    const digits = customer.phone.replace(/\D/g, '');
    const hashes = phoneHashCandidates(digits);
    const identity = [encrypt(customer.name), encrypt(customer.phone)];
    let row = await tx.get('SELECT id FROM {s}.customers WHERE phone_hash=ANY($1::text[]) ORDER BY id DESC LIMIT 1', [hashes]);
    if (row) {
      await tx.run('UPDATE {s}.customers SET name_enc=$1,phone_enc=$2,address_enc=COALESCE($3,address_enc) WHERE id=$4', [...identity, encrypt(customer.address || ''), row.id]);
    } else {
      row = await tx.get('INSERT INTO {s}.customers(name_enc,phone_enc,phone_hash,address_enc) VALUES($1,$2,$3,$4) RETURNING id', [...identity, hashes[0], encrypt(customer.address || '')]);
    }
    const items = await costItems(tx, payload.items);
    const isDelivery = payload.delivery === 'domicilio';
    const cashNote = customer.cashTendered ? `Paga con ${formatCurrencyAmount(customer.cashTendered, payload.currency)}` : '';
    const paymentMethod = paid ? 'transfer' : customer.paymentMethod;
    let breakdown = String(paymentMethod).startsWith('custom_') ? { customLabel: customer.paymentMethodLabel } : {};
    if (paid) breakdown = { cash: 0, card: 0, transfer: payload.total, online: true, transferSource: PROVIDERS[checkout.payment].source };
    const order = await tx.get(
      `INSERT INTO {s}.orders
       (customer_id,items,subtotal,total,status,channel,source_channel,delivery,receiving_mode_label,receiving_mode_behavior,
        notes,order_notes,pickup_branch_id,pickup_branch_name,customer_location_lat,customer_location_lng,customer_location_resolved,
        delivery_fee,delivery_zone_name,service_branch_id,service_branch_name,delivery_address,delivery_neighborhood,delivery_reference,
        scheduled_for,payment_method,payment_breakdown,payment_provider,payment_reference,cogs_total)
       VALUES ($1,$2,$3,$4,'pendiente','chatbot','${WEB_CHANNEL}',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
       RETURNING id,invoice_token`,
      [row.id, JSON.stringify(items), payload.subtotal, payload.total, payload.delivery, customer.receivingModeLabel, customer.receivingModeBehavior,
        isDelivery ? customer.reference || null : null, [customer.orderNote, cashNote].filter(Boolean).join('. '),
        customer.branchId || null, customer.branchName || null,
        customer.locationLat ?? null, customer.locationLng ?? null, customer.locationResolved || null,
        customer.deliveryFee || 0, customer.deliveryZoneName || null, payload.serviceBranchId, payload.serviceBranchName || null,
        deliveryAddress(customer, payload.delivery), customer.neighborhood || '', customer.reference || '', customer.scheduledFor,
        paymentMethod, JSON.stringify(breakdown), paid ? checkout.payment : '', paid?.reference || '', itemsCost(items)]
    );
    if (payload.benefit) {
      await benefits.claimBenefit(tx, benefitsConfig, payload.benefit.memberId, { ...payload.benefit, orderId: order.id, force: Boolean(paid) });
    }
    if (await applyBranchSaleStock(tx, payload.serviceBranchId, items)) {
      await tx.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [order.id]);
    }
    await tx.run(
      `UPDATE {s}.web_checkouts SET status='completed',order_id=$1,order_token=$2,payment_reference=$3,last_error='',updated_at=now() WHERE id=$4`,
      [order.id, order.invoice_token, paid?.reference || '', checkout.id]
    );
    return { orderId: Number(order.id), created: true, payload, provider: checkout.payment };
  });

  if (result.created) {
    const { payload, orderId } = result;
    emitNewOrder(tenant.slug, {
      id: orderId,
      total: payload.total,
      totalLabel: formatCurrencyAmount(payload.total, payload.currency),
      delivery: payload.delivery,
      receivingModeLabel: payload.customer.receivingModeLabel,
      receivingModeBehavior: payload.customer.receivingModeBehavior,
      customerName: payload.customer.name,
      items: payload.items.map((item) => `${item.qty}x ${item.name}`).join(', '),
      summary: summaryText(payload, orderId, paid),
      businessName: payload.businessName,
      branchId: payload.serviceBranchId,
      paymentMethod: paid ? `Transferencia · ${PROVIDERS[result.provider].source} (pagado en línea)` : payload.customer.paymentMethodLabel,
      scheduledFor: payload.customer.scheduledFor,
      scheduledForLabel: payload.customer.scheduledForLabel,
    }).catch((error) => console.error('[web-store][notify]', error?.message || error));
  }
  return result;
}

const verifyOnce = createSingleFlight();
const lastLookup = new Map();
const LOOKUP_GAP_MS = 3000;

/** Pregunta al proveedor por un cobro en línea y, si ya está pagado, crea el pedido. */
function verifyCheckout(t, tenant, checkoutId, { force = false } = {}) {
  const key = `${t.schema}:${checkoutId}`;
  return verifyOnce(key, async () => {
    const row = await t.get('SELECT id,token,payment,provider_ref,status,amount::float AS amount,currency,order_id FROM {s}.web_checkouts WHERE id=$1', [checkoutId]);
    if (!row || row.order_id || !PROVIDERS[row.payment] || !row.provider_ref) return row;
    if (!force && Date.now() - (lastLookup.get(key) || 0) < LOOKUP_GAP_MS) return row;
    if (lastLookup.size > 2000) lastLookup.clear();
    lastLookup.set(key, Date.now());
    const context = await loadStoreContext(t, tenant, await loadStoreConfig(t, tenant));
    const secrets = context.secrets[row.payment];
    if (!secrets) return row;
    const found = await lookupProviderPayment(row.payment, secrets, { token: row.token, ref: row.provider_ref });
    if (found.status === 'paid') {
      if (Math.abs(found.amount - row.amount) > 0.01 || String(found.currency).toUpperCase() !== row.currency) {
        const message = `El proveedor reporta ${found.amount} ${found.currency} y el pedido era de ${row.amount} ${row.currency}. Revísalo con el cliente (cobro ${found.reference}).`;
        await t.run("UPDATE {s}.web_checkouts SET status='review',last_error=$1,payment_reference=$2,updated_at=now() WHERE id=$3", [message, found.reference, row.id]);
        console.error('[web-store][amount-mismatch]', tenant.slug, row.id, found.reference);
        return { ...row, status: 'review' };
      }
      const { orderId } = await fulfillCheckout(t, tenant, row.id, found);
      return { ...row, status: 'completed', order_id: orderId };
    }
    const status = found.status === 'rejected' ? 'rejected' : 'pending';
    if (status !== row.status) await t.run('UPDATE {s}.web_checkouts SET status=$1,updated_at=now() WHERE id=$2 AND order_id IS NULL', [status, row.id]);
    return { ...row, status };
  });
}

/** Cobro de la tienda al que corresponde un aviso de pago de Mercado Pago que llegó sin nuestra clave. */
async function findMercadoPagoCheckout(t, tenant, paymentId) {
  const context = await loadStoreContext(t, tenant, await loadStoreConfig(t, tenant));
  const secrets = context.secrets.mercadopago;
  if (!secrets) return null;
  const token = await mercadoPagoCheckoutToken(secrets, paymentId);
  // La cuenta también avisa cobros de terminal y otras ventas: sólo interesan los que abrió la tienda.
  if (!/^[\w-]{32}$/.test(token)) return null;
  return t.get("SELECT id FROM {s}.web_checkouts WHERE token=$1 AND payment='mercadopago'", [token]);
}

// Red de seguridad si el cliente paga y cierra la ventana antes de volver y el aviso no llega: se revisa
// unas cuantas veces y ya (nada de consultar la base cada minuto). El panel también puede verificar a mano.
const FOLLOW_UP_MINUTES = [2, 5, 10, 20, 45, 125];
function scheduleFollowUp(t, tenant, checkoutId, step = 0) {
  if (step >= FOLLOW_UP_MINUTES.length) return;
  const wait = FOLLOW_UP_MINUTES[step] - (FOLLOW_UP_MINUTES[step - 1] || 0);
  setTimeout(async () => {
    let row = null;
    try { row = await verifyCheckout(t, tenant, checkoutId, { force: true }); } catch (error) {
      console.error('[web-store][follow-up]', tenant.slug, checkoutId, error?.message || error);
    }
    if (!row?.order_id && row?.status !== 'review') scheduleFollowUp(t, tenant, checkoutId, step + 1);
  }, wait * 60 * 1000).unref();
}

async function createCheckout(t, tenant, context, body, { origin }) {
  const requestId = clean(body.requestId, 64);
  if (!/^[\w-]{16,64}$/.test(requestId)) throw fail('Recarga la página e intenta de nuevo');
  await ensureCheckoutSchema(t);
  const existing = await t.get('SELECT id,token,payment,provider_url,order_id,status FROM {s}.web_checkouts WHERE request_id=$1', [requestId]);
  if (existing) return resumeCheckout(t, tenant, existing);

  const { payment, payload } = await prepareCheckout(t, tenant, context, body);
  const token = crypto.randomBytes(24).toString('base64url');
  const row = await t.get(
    `INSERT INTO {s}.web_checkouts(token,request_id,payment,status,amount,currency,payload_enc)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(request_id) DO NOTHING RETURNING id`,
    [token, requestId, payment.id, payment.online ? 'creating' : 'pending', payload.total, payload.currency, encrypt(JSON.stringify(payload))]
  );
  // Doble toque simultáneo: el otro envío ya registró este mismo pedido.
  if (!row) return resumeCheckout(t, tenant, await t.get('SELECT id,token,payment,provider_url,order_id,status FROM {s}.web_checkouts WHERE request_id=$1', [requestId]));

  if (!payment.online) {
    await fulfillCheckout(t, tenant, row.id);
    return { token };
  }
  const base = `${origin}/tienda/${tenant.slug}?pedido=${token}`;
  try {
    const created = await createProviderCheckout(payment.id, context.secrets[payment.id], {
      token,
      amount: payload.total,
      currency: payload.currency,
      description: `Pedido en ${payload.businessName}`.slice(0, 120),
      returnUrl: base,
      cancelUrl: `${base}&pago=cancelado`,
      webhookUrl: `${origin}/api/store/${tenant.slug}/webhook/${payment.id}?checkout=${token}`,
    });
    await t.run("UPDATE {s}.web_checkouts SET status='pending',provider_ref=$1,provider_url=$2,updated_at=now() WHERE id=$3", [created.ref, created.url, row.id]);
    scheduleFollowUp(t, tenant, row.id);
    return { token, redirectUrl: created.url };
  } catch (error) {
    // Se libera la clave del intento para que el cliente pueda reintentar o cambiar de forma de pago.
    await t.run("UPDATE {s}.web_checkouts SET status='failed',request_id=request_id||':'||id,last_error=$1,updated_at=now() WHERE id=$2", [String(error.message || '').slice(0, 240), row.id]);
    console.error('[web-store][provider]', tenant.slug, payment.id, error?.message || error);
    if (error.provider) throw fail('No pudimos abrir la página de pago. Intenta de nuevo o elige otra forma de pago.', 409, { errorCode: 'PROVIDER_ERROR' });
    throw error;
  }
}

async function resumeCheckout(t, tenant, row) {
  if (row.order_id) return { token: row.token };
  if (!PROVIDERS[row.payment]) {
    await fulfillCheckout(t, tenant, row.id);
    return { token: row.token };
  }
  if (!row.provider_url) throw fail('Tu pago se está preparando. Espera unos segundos e intenta de nuevo.', 409);
  return { token: row.token, redirectUrl: row.provider_url };
}

/** La llave de la tarjeta se entrega con el pedido ya recibido: pedir con el teléfono de otro no la da. */
async function deliveredCard(t, config, row, customer) {
  if (row.order_status !== 'entregado' || !customer.phone || !benefits.isActive(config, 'web')) return '';
  await benefits.syncBenefits(t, config);
  return (await benefits.findMember(t, customer.phone))?.card_token || '';
}

/** Lo que ve el cliente después de comprar (sólo quien tiene la liga con el token). */
async function checkoutView(t, token, { invoiceUrl = '', orderUrl = '', cardUrl = null } = {}) {
  await ensureCheckoutSchema(t);
  const row = await t.get(
    `SELECT w.id,w.payment,w.status,w.amount::float AS amount,w.currency,w.payload_enc,w.order_id,w.provider_url,
            o.id AS live_id,o.status AS order_status,o.invoice_code
     FROM {s}.web_checkouts w LEFT JOIN {s}.orders o ON o.id=w.order_id AND o.invoice_token=w.order_token
     WHERE w.token=$1`,
    [String(token || '')]
  );
  if (!row) return null;
  const payload = JSON.parse(decrypt(row.payload_enc) || '{}');
  const online = Boolean(PROVIDERS[row.payment]);
  const completed = Boolean(row.order_id);
  const customer = payload.customer || {};
  const benefitsConfig = await benefits.loadBenefits(t);
  const cardLink = completed && cardUrl && benefits.isActive(benefitsConfig, 'web') ? cardUrl(row.order_id, customer.phone) : '';
  const summary = completed ? summaryText(payload, row.order_id, online, orderUrl, benefits.cardLinkText(benefitsConfig, cardLink)) : '';
  const isDelivery = payload.delivery === 'domicilio';
  return {
    id: Number(row.id),
    state: completed ? 'completed' : row.status,
    orderId: completed ? Number(row.order_id) : null,
    orderStatus: row.order_status || '',
    orderStatusLabel: row.order_status === 'enviado' && !isDelivery ? 'Listo para recoger' : STATUS_LABELS[row.order_status] || '',
    items: (payload.items || []).map((item) => ({ name: item.name, qty: item.qty, options: item.modifiersLabel || '', total: roundMoney(Number(item.lineTotal) + Number(item.benefitDiscount || 0)) })),
    benefits: { discount: payload.benefit?.discount || 0, earn: completed && row.order_status !== 'cancelado' ? payload.benefitEarn || '' : '', card: await deliveredCard(t, benefitsConfig, row, customer), link: cardLink },
    subtotal: payload.subtotal, deliveryFee: customer.deliveryFee || 0, deliveryPendingReview: Boolean(customer.deliveryPendingReview),
    total: row.amount, currency: row.currency,
    mode: isDelivery ? 'delivery' : 'pickup',
    address: customer.address || '',
    branchId: payload.serviceBranchId, branchName: payload.serviceBranchName || '',
    scheduledForLabel: customer.scheduledForLabel || '',
    payment: { id: row.payment, label: customer.paymentMethodLabel || '', online, paid: online && completed },
    accounts: completed ? payload.accounts || [] : [],
    payUrl: !completed && online && ['pending', 'rejected'].includes(row.status) ? row.provider_url : '',
    whatsappUrl: completed && payload.whatsapp ? `https://wa.me/${payload.whatsapp}?text=${encodeURIComponent(summary)}` : '',
    invoice: completed && invoiceUrl && row.invoice_code ? { url: invoiceUrl, ticket: Number(row.order_id), code: row.invoice_code } : null,
  };
}

async function recentCheckouts(t) {
  await ensureCheckoutSchema(t);
  const rows = await t.all(
    `SELECT id,payment,status,amount::float AS amount,currency,order_id,payment_reference,last_error,payload_enc,created_at
     FROM {s}.web_checkouts ORDER BY id DESC LIMIT 25`
  );
  return rows.map((row) => {
    const payload = JSON.parse(decrypt(row.payload_enc) || '{}');
    return {
      id: Number(row.id), payment: PROVIDERS[row.payment]?.source || payload.customer?.paymentMethodLabel || row.payment,
      online: Boolean(PROVIDERS[row.payment]), status: row.order_id ? 'completed' : row.status, amount: row.amount, currency: row.currency,
      orderId: row.order_id ? Number(row.order_id) : null, reference: row.payment_reference, error: row.last_error,
      customer: payload.customer?.name || '', mode: payload.delivery === 'domicilio' ? 'Domicilio' : 'Recoger',
      branch: payload.serviceBranchName || '', createdAt: row.created_at,
    };
  });
}

module.exports = {
  WEB_CHANNEL,
  checkoutView,
  createCheckout, findMercadoPagoCheckout,
  ensureCheckoutSchema,
  fulfillCheckout,
  prepareCheckout,
  quoteOrder,
  recentCheckouts,
  verifyCheckout,
};
