/**
 * Beneficios: tarjeta de fidelidad (sellos) y cashback para quien compra por la tienda web o el chatbot.
 *
 * - El teléfono identifica al cliente (phoneKey): da igual si lo escribió con o sin lada de país.
 * - Se gana cuando el pedido queda ENTREGADO (o cobrado en caja) y se descuenta al hacer el pedido.
 * - Todo es un libro de movimientos: el saldo nunca se guarda, se calcula. Un movimiento ligado a un
 *   pedido cancelado se anula y, si el pedido se reactiva, vuelve a contar.
 * - Los pedidos cambian de estado en muchas rutas (Pedidos, caja, mesas, WhatsApp). En vez de tocar cada
 *   una, syncBenefits revisa los pedidos pendientes de acreditar antes de cada consulta o canje.
 */
const crypto = require('node:crypto');
const { onDataWrite, getSetting } = require('../db');
const { encrypt, decrypt, lookupHash } = require('./crypto');
const { phoneKey } = require('./customerReport');
const { formatCurrencyAmount } = require('./currencyConversion');

const SETTING_KEY = 'benefits_config_json';
const REWARD_TYPES = ['product', 'amount', 'percent'];
const COLORS = ['noche', 'cafe', 'menta', 'bosque', 'oceano', 'uva', 'rosa', 'coral', 'fuego', 'oro'];
// Cada icono es un archivo de public/img/benefits (Fluent Emoji de Microsoft, licencia MIT).
const ICONS = ['star', 'heart', 'hamburger', 'chicken', 'fries', 'pizza', 'hotdog', 'taco', 'burrito', 'steak', 'sushi', 'fish', 'shrimp', 'ramen', 'bread', 'coffee', 'drink', 'beer', 'ice-cream', 'cupcake', 'donut', 'cake', 'shopping-bag', 'shirt', 'flower', 'paw', 'gem', 'crown', 'sparkles', 'gift'];
const LOOKBACK_DAYS = 60;

const round = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100 || 0;
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const between = (value, min, max, fallback) => {
  if (value === '' || value === null || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};
const whole = (value, min, max, fallback) => Math.round(between(value, min, max, fallback));
const days = (value) => [...new Set((Array.isArray(value) ? value : []).map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort();
const isoOrEmpty = (value) => (value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : '');
const fail = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, statusCode: status, ...extra });

// ───────────── Configuración ─────────────
function normalizeBenefits(raw) {
  let input = raw;
  if (typeof raw === 'string') { try { input = JSON.parse(raw); } catch { input = {}; } }
  input = input && typeof input === 'object' ? input : {};
  const stamps = input.stamps || {};
  const reward = stamps.reward || {};
  const cashback = input.cashback || {};
  return {
    channels: { web: input.channels?.web !== false, chatbot: input.channels?.chatbot !== false },
    // Con el teléfono basta para reconocer al cliente. El dueño puede exigir además el número de un
    // pedido anterior, para que nadie gaste el saldo de otro sabiendo sólo su teléfono.
    askProof: input.askProof === true,
    stamps: {
      enabled: stamps.enabled === true,
      startedAt: isoOrEmpty(stamps.startedAt),
      name: clean(stamps.name, 40) || 'Tarjeta de cliente frecuente',
      color: COLORS.includes(stamps.color) ? stamps.color : 'noche',
      icon: ICONS.includes(stamps.icon) ? stamps.icon : 'star',
      needed: whole(stamps.needed, 2, 30, 10),
      earnBy: stamps.earnBy === 'amount' ? 'amount' : 'order',
      amountPerStamp: round(between(stamps.amountPerStamp, 1, 1000000, 100)),
      minPurchase: round(between(stamps.minPurchase, 0, 1000000, 0)),
      maxPerDay: whole(stamps.maxPerDay, 0, 20, 1),
      welcome: whole(stamps.welcome, 0, 10, 0),
      doubleDays: days(stamps.doubleDays),
      expireDays: whole(stamps.expireDays, 0, 730, 180),
      reward: {
        type: REWARD_TYPES.includes(reward.type) ? reward.type : 'amount',
        productIds: [...new Set((Array.isArray(reward.productIds) ? reward.productIds : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 40),
        value: round(between(reward.value, 0, 1000000, reward.type === 'percent' ? 20 : 100)),
        maxDiscount: round(between(reward.maxDiscount, 0, 1000000, 0)),
        label: clean(reward.label, 60),
      },
    },
    cashback: {
      enabled: cashback.enabled === true,
      startedAt: isoOrEmpty(cashback.startedAt),
      name: clean(cashback.name, 40) || 'Cashback',
      color: COLORS.includes(cashback.color) ? cashback.color : 'bosque',
      percent: round(between(cashback.percent, 0.5, 50, 5)),
      minPurchase: round(between(cashback.minPurchase, 0, 1000000, 0)),
      maxPerOrder: round(between(cashback.maxPerOrder, 0, 1000000, 0)),
      onPromos: cashback.onPromos !== false,
      boostDays: days(cashback.boostDays),
      boostPercent: round(between(cashback.boostPercent, 0, 50, 10)),
      welcome: round(between(cashback.welcome, 0, 1000000, 0)),
      expireDays: whole(cashback.expireDays, 0, 730, 90),
      redeemMin: round(between(cashback.redeemMin, 0, 1000000, 0)),
      redeemMaxPercent: whole(cashback.redeemMaxPercent, 5, 100, 50),
    },
  };
}

/** Revisa lo que manda el panel. Lo ya ganado no cambia: la fecha de inicio sólo se mueve al encender. */
function prepareConfig(input, previous, now = new Date()) {
  const next = normalizeBenefits(input);
  const { stamps, cashback } = next;
  if (stamps.enabled) {
    const { reward } = stamps;
    if (reward.type === 'product' && !reward.productIds.length) throw fail('Elige al menos un producto para la recompensa de la tarjeta');
    if (reward.type !== 'product' && !(reward.value > 0)) throw fail('Escribe de cuánto es la recompensa de la tarjeta');
    if (reward.type === 'percent' && reward.value > 100) throw fail('El descuento de la recompensa no puede pasar de 100 %');
  }
  if ((stamps.enabled || cashback.enabled) && !next.channels.web && !next.channels.chatbot) throw fail('Elige al menos un canal: tienda web o chatbot');
  for (const key of ['stamps', 'cashback']) {
    const before = previous[key];
    next[key].startedAt = !next[key].enabled ? '' : before.enabled && before.startedAt ? before.startedAt : now.toISOString();
  }
  return next;
}

const loadBenefits = async (t) => normalizeBenefits(await getSetting(t, SETTING_KEY, '{}'));
const isActive = (config, channel = '') => (config.stamps.enabled || config.cashback.enabled) && (!channel || config.channels[channel]);

function rewardLabel(stamps, currency = 'MXN', productNames = []) {
  const { reward } = stamps;
  if (reward.label) return reward.label;
  if (reward.type === 'product') return productNames.length === 1 ? `${productNames[0]} gratis` : 'Un producto gratis';
  if (reward.type === 'percent') return `${reward.value} % de descuento`;
  return `${formatCurrencyAmount(reward.value, currency)} de descuento`;
}

// ───────────── Cálculos (sin base de datos) ─────────────
/**
 * Saldo a partir de los movimientos. Se gasta primero lo que vence antes. Si se anuló una compra cuyo
 * beneficio ya se había usado, queda un adeudo que se cubre con lo siguiente que gane.
 */
function ledgerState(moves, now = new Date()) {
  const at = (value) => new Date(value).getTime();
  const lots = [];
  let debt = 0;
  const ordered = moves.filter((move) => !move.voided).sort((a, b) => at(a.created_at) - at(b.created_at) || Number(a.id) - Number(b.id));
  for (const move of ordered) {
    let amount = Number(move.amount);
    if (amount > 0) {
      const covered = Math.min(debt, amount);
      debt = round(debt - covered);
      amount = round(amount - covered);
      if (amount > 0) lots.push({ left: amount, expires: move.expires_at ? at(move.expires_at) : Infinity });
      continue;
    }
    let pending = -amount;
    const usable = lots.filter((lot) => lot.left > 0 && lot.expires > at(move.created_at)).sort((a, b) => a.expires - b.expires);
    for (const lot of usable) {
      const used = Math.min(lot.left, pending);
      lot.left = round(lot.left - used);
      pending = round(pending - used);
      if (pending <= 0) break;
    }
    if (pending > 0) debt = round(debt + pending);
  }
  const alive = lots.filter((lot) => lot.left > 0 && lot.expires > now.getTime()).sort((a, b) => a.expires - b.expires);
  const balance = round(alive.reduce((sum, lot) => sum + lot.left, 0) - debt);
  const next = alive[0] && alive[0].expires !== Infinity ? alive[0].expires : null;
  return {
    balance: Math.max(0, balance),
    expiresAt: balance > 0 && next ? new Date(next).toISOString() : null,
    expiring: balance > 0 && next ? Math.min(balance, round(alive.filter((lot) => lot.expires - next < 86400000).reduce((sum, lot) => sum + lot.left, 0))) : 0,
  };
}

const lineNet = (item) => Number(item.lineTotal ?? Number(item.price || 0) * Number(item.qty || 1));
const weekdayIn = (date, timeZone) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(date));

/** Lo que gana una compra. `net` es lo pagado por productos: sin envío y ya con descuentos. */
function earnFor(config, { net, promoNet = 0, weekday, stampsToday = 0 }) {
  const { stamps, cashback } = config;
  const result = { stamps: 0, cashback: 0 };
  if (!(net > 0)) return result;
  if (stamps.enabled && net >= stamps.minPurchase) {
    let count = stamps.earnBy === 'amount' ? Math.floor(net / stamps.amountPerStamp + 1e-9) : 1;
    if (stamps.doubleDays.includes(weekday)) count *= 2;
    // El tope diario cuenta compras premiadas, no sellos: un martes doble sigue valiendo dos.
    if (stamps.maxPerDay > 0 && stampsToday >= stamps.maxPerDay) count = 0;
    result.stamps = Math.min(count, 100);
  }
  if (cashback.enabled && net >= cashback.minPurchase) {
    const base = Math.max(0, cashback.onPromos ? net : net - promoNet);
    const percent = cashback.boostDays.includes(weekday) ? Math.max(cashback.percent, cashback.boostPercent) : cashback.percent;
    const amount = round(base * percent / 100);
    result.cashback = cashback.maxPerOrder > 0 ? Math.min(amount, cashback.maxPerOrder) : amount;
  }
  return result;
}

/** Descuento que da un canje sobre este carrito (los renglones ya traen sus promociones). */
function redeemQuote(config, program, balance, items) {
  const gross = round(items.reduce((sum, item) => sum + lineNet(item) + Number(item.benefitDiscount || 0), 0));
  if (program === 'cashback') {
    const { cashback } = config;
    if (!(balance > 0) || balance < cashback.redeemMin) return { discount: 0, cost: 0, reason: balance > 0 ? 'min' : 'empty' };
    const discount = round(Math.min(balance, Math.floor(gross * cashback.redeemMaxPercent) / 100));
    return { discount, cost: discount, reason: '' };
  }
  const { reward, needed } = config.stamps;
  if (balance < needed) return { discount: 0, cost: 0, reason: 'empty' };
  let discount = 0;
  if (reward.type === 'amount') discount = reward.value;
  if (reward.type === 'percent') {
    discount = gross * reward.value / 100;
    if (reward.maxDiscount > 0) discount = Math.min(discount, reward.maxDiscount);
  }
  if (reward.type === 'product') {
    // Se regala la pieza elegible de mayor precio, sin los extras que haya agregado.
    for (const item of items) {
      if (!reward.productIds.includes(Number(item.productId ?? item.id))) continue;
      const unit = (lineNet(item) + Number(item.benefitDiscount || 0)) / Math.max(1, Number(item.qty || 1)) - Number(item.modifiersExtraPrice || 0);
      discount = Math.max(discount, unit);
    }
    if (!discount) return { discount: 0, cost: 0, reason: 'product' };
  }
  return { discount: round(Math.min(discount, gross)), cost: needed, reason: '' };
}

/**
 * Reparte el descuento entre los renglones, al centavo. Así la suma de productos sigue siendo el total y
 * caja, ticket, factura y reportes no necesitan saber de beneficios. Llamarla con 0 quita el anterior.
 */
function applyBenefitDiscount(items, discount) {
  const restored = items.map((raw) => {
    const item = { ...raw };
    if (item.benefitDiscount) item.lineTotal = round(lineNet(item) + Number(item.benefitDiscount));
    delete item.benefitDiscount;
    delete item.benefitQty;
    return item;
  });
  const totals = restored.map((item) => Math.round(lineNet(item) * 100));
  const gross = totals.reduce((sum, value) => sum + value, 0);
  const target = Math.min(gross, Math.round(Number(discount || 0) * 100));
  let pending = target;
  const shares = totals.map((value) => { const part = gross ? Math.floor(value * target / gross) : 0; pending -= part; return part; });
  for (let index = 0; pending > 0 && index < shares.length; index += 1) {
    const extra = Math.min(pending, totals[index] - shares[index]);
    shares[index] += extra;
    pending -= extra;
  }
  return restored.map((item, index) => {
    if (item.lineTotal === undefined && !shares[index]) return item;
    const qty = Math.max(0.001, Number(item.qty || 1));
    item.lineTotal = (totals[index] - shares[index]) / 100;
    if (shares[index]) { item.benefitDiscount = shares[index] / 100; item.benefitQty = qty; }
    item.price = Number((item.lineTotal / qty).toFixed(6));
    if (item.taxEnabled === true && Number.isFinite(Number(item.taxRate))) {
      item.taxBasePrice = Number((item.price / (1 + Number(item.taxRate))).toFixed(6));
      item.taxAmount = Number((item.price - item.taxBasePrice).toFixed(6));
    }
    return item;
  });
}

const benefitTotal = (items) => round(items.reduce((sum, item) => sum + Number(item.benefitDiscount || 0), 0));

// ───────────── Tablas (al primer uso, para no migrar todos los negocios al desplegar) ─────────────
const readySchemas = new Set();
const lastSync = new Map();
onDataWrite((change) => { for (const schema of change.droppedSchemas || []) { readySchemas.delete(schema); lastSync.delete(schema); } });

async function ensureBenefitsSchema(t) {
  if (readySchemas.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.benefit_members (
      id BIGSERIAL PRIMARY KEY,
      phone_hash TEXT NOT NULL UNIQUE,
      phone_enc TEXT NOT NULL,
      name_enc TEXT NOT NULL,
      card_token TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS {s}.benefit_moves (
      id BIGSERIAL PRIMARY KEY,
      member_id BIGINT NOT NULL REFERENCES {s}.benefit_members(id) ON DELETE CASCADE,
      program TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      discount NUMERIC(12,2) NOT NULL DEFAULT 0,
      order_id INTEGER,
      voided BOOLEAN NOT NULL DEFAULT FALSE,
      note TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_benefit_moves_order ON {s}.benefit_moves(order_id,program,kind) WHERE order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_benefit_moves_member ON {s}.benefit_moves(member_id,id);
    CREATE TABLE IF NOT EXISTS {s}.benefit_orders (
      order_id INTEGER PRIMARY KEY,
      member_id BIGINT,
      order_day DATE NOT NULL,
      processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_benefit_orders_member ON {s}.benefit_orders(member_id,order_day);
  `);
  readySchemas.add(t.schema);
}

// ───────────── Acreditar y anular ─────────────
const WEB_SQL = "o.source_channel='web'";
const CHAT_SQL = "(o.channel IN ('chatbot','whatsapp') OR o.source_channel IN ('chatbot','whatsapp','whatsapp_bot')) AND COALESCE(o.source_channel,'')<>'web'";
const memberHash = (phone) => { const key = phoneKey(phone); return key ? lookupHash(`beneficios:${key}`) : ''; };
const PENDING_SQL = (config) => `
  FROM {s}.orders o JOIN {s}.customers c ON c.id=o.customer_id
  WHERE o.status='entregado' AND COALESCE(o.payment_status,'paid')='paid'
    AND o.created_at >= GREATEST($1::timestamptz, now() - interval '${LOOKBACK_DAYS} days')
    AND (${[config.channels.web && `(${WEB_SQL})`, config.channels.chatbot && `(${CHAT_SQL})`].filter(Boolean).join(' OR ') || 'FALSE'})
    AND NOT EXISTS (SELECT 1 FROM {s}.benefit_orders b WHERE b.order_id=o.id)`;
const CHANGED_SQL = `m.order_id=o.id AND m.created_at > now() - interval '180 days' AND m.voided IS DISTINCT FROM (o.status='cancelado')`;

// El chatbot aparta el saldo justo antes de crear el pedido; si el pedido no llegó a crearse, se devuelve.
const ORPHAN_SQL = "FROM {s}.benefit_moves WHERE kind='redeem' AND order_id IS NULL AND created_at < now() - interval '10 minutes'";

const startOf = (config) => [config.stamps, config.cashback].filter((program) => program.enabled && program.startedAt).map((program) => program.startedAt).sort()[0] || '';
const expiry = (program, from) => (program.expireDays ? new Date(from.getTime() + program.expireDays * 86400000) : null);

async function addMove(tx, memberId, program, kind, amount, { discount = 0, orderId = null, note = '', actor = '', expiresAt = null } = {}) {
  return tx.get(
    `INSERT INTO {s}.benefit_moves(member_id,program,kind,amount,discount,order_id,note,actor,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [memberId, program, kind, amount, discount, orderId, note, actor, expiresAt]
  );
}

async function creditOrder(tx, config, order, timezone, now) {
  const phone = decrypt(order.phone_enc) || '';
  const hash = memberHash(phone);
  if (!hash) return tx.run('INSERT INTO {s}.benefit_orders(order_id,order_day) VALUES($1,$2)', [order.id, order.day]);
  const name = clean(decrypt(order.name_enc), 80) || 'Cliente';
  let member = await tx.get('SELECT id FROM {s}.benefit_members WHERE phone_hash=$1 FOR UPDATE', [hash]);
  const created = new Date(order.created_at);
  const applies = (program) => program.enabled && program.startedAt && created >= new Date(program.startedAt);
  const active = {
    ...config,
    stamps: { ...config.stamps, enabled: applies(config.stamps) },
    cashback: { ...config.cashback, enabled: applies(config.cashback) },
  };
  const isNew = !member;
  if (isNew) {
    member = await tx.get('INSERT INTO {s}.benefit_members(phone_hash,phone_enc,name_enc,card_token) VALUES($1,$2,$3,$4) RETURNING id',
      [hash, encrypt(phone), encrypt(name), crypto.randomBytes(24).toString('base64url')]);
  } else {
    await tx.run('UPDATE {s}.benefit_members SET name_enc=$1,phone_enc=$2 WHERE id=$3', [encrypt(name), encrypt(phone), member.id]);
  }
  const today = await tx.get(
    `SELECT COUNT(*)::int AS count FROM {s}.benefit_orders b JOIN {s}.benefit_moves m ON m.order_id=b.order_id AND m.program='stamps' AND m.kind='earn' AND NOT m.voided
     WHERE b.member_id=$1 AND b.order_day=$2::date`, [member.id, order.day]);
  let items = [];
  try { items = JSON.parse(order.items || '[]'); } catch { /* pedido sin detalle: gana sobre el total */ }
  const promoNet = (Array.isArray(items) ? items : []).filter((item) => item.promotion).reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 1), 0);
  const earned = earnFor(active, { net: round(order.net), promoNet, weekday: weekdayIn(created, timezone), stampsToday: today.count });
  await tx.run('INSERT INTO {s}.benefit_orders(order_id,member_id,order_day) VALUES($1,$2,$3)', [order.id, member.id, order.day]);
  for (const program of ['stamps', 'cashback']) {
    const expiresAt = expiry(config[program], now);
    if (earned[program] > 0) await addMove(tx, member.id, program, 'earn', earned[program], { orderId: order.id, expiresAt });
    // La bienvenida se liga al primer pedido: si se cancela, también se anula.
    if (isNew && active[program].enabled && config[program].welcome > 0) await addMove(tx, member.id, program, 'welcome', config[program].welcome, { orderId: order.id, expiresAt });
  }
}

/** Pone al día sellos y cashback. Es repetible: cada pedido se acredita una sola vez. */
async function syncBenefits(t, config, { force = false } = {}) {
  await ensureBenefitsSchema(t);
  if (!force && Date.now() - (lastSync.get(t.schema) || 0) < 5000) return;
  lastSync.set(t.schema, Date.now());
  const since = startOf(config);
  const work = await t.get(
    `SELECT EXISTS(SELECT 1 FROM {s}.benefit_moves m JOIN {s}.orders o ON ${CHANGED_SQL}) OR EXISTS(SELECT 1 ${ORPHAN_SQL}) AS changed,
            ${since ? `EXISTS(SELECT 1 ${PENDING_SQL(config)})` : 'FALSE'} AS pending`, since ? [since] : []);
  if (!work.changed && !work.pending) return;
  await t.tx(async (tx) => {
    await tx.run('SELECT pg_advisory_xact_lock(hashtext($1))', [`beneficios:${t.schema}`]);
    await tx.run(`DELETE ${ORPHAN_SQL}`);
    await tx.run(`UPDATE {s}.benefit_moves m SET voided=(o.status='cancelado') FROM {s}.orders o WHERE ${CHANGED_SQL}`);
    if (!since) return;
    const timezone = t.timezone || 'America/Mexico_City';
    const rows = await tx.all(
      `SELECT o.id,o.items,o.created_at,GREATEST(0,o.total-COALESCE(o.delivery_fee,0))::float AS net,
              to_char(o.created_at AT TIME ZONE $2::text,'YYYY-MM-DD') AS day,c.phone_enc,c.name_enc
       ${PENDING_SQL(config)} ORDER BY o.created_at,o.id LIMIT 2000`, [since, timezone]);
    const now = new Date();
    for (const order of rows) await creditOrder(tx, config, order, timezone, now);
  });
}

// ───────────── Cliente ─────────────
const findMember = (t, phone) => { const hash = memberHash(phone); return hash ? t.get('SELECT * FROM {s}.benefit_members WHERE phone_hash=$1', [hash]) : null; };

async function memberBalances(t, memberId, now = new Date()) {
  const moves = await t.all('SELECT id,program,amount::float AS amount,voided,expires_at,created_at FROM {s}.benefit_moves WHERE member_id=$1', [memberId]);
  return {
    stamps: ledgerState(moves.filter((move) => move.program === 'stamps'), now),
    cashback: ledgerState(moves.filter((move) => move.program === 'cashback'), now),
  };
}

const sameToken = (a, b) => { const [x, y] = [Buffer.from(String(a || '')), Buffer.from(String(b || ''))]; return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Socio que ya demostró ser él: por la llave de su dispositivo, por WhatsApp, o si el negocio no lo pide. */
async function trustedMember(t, config, { phone, card = '', trusted = false }) {
  await syncBenefits(t, config);
  const member = await findMember(t, phone);
  if (!member) return null;
  return trusted || !config.askProof || sameToken(member.card_token, card) ? member : null;
}

const attempts = new Map();
const MAX_ATTEMPTS = 5;
/** Demuestra que la tarjeta es suya con el número de un pedido suyo ya entregado. */
async function proveMember(t, config, phone, orderNumber) {
  const wrong = () => fail('No encontramos un pedido entregado con ese número y ese teléfono. Revisa tu ticket o tu WhatsApp.', 404, { errorCode: 'NOT_PROVEN' });
  const hash = memberHash(phone);
  if (!hash) throw fail('Escribe tu teléfono con lada');
  await syncBenefits(t, config);
  if (!config.askProof) { const open = await findMember(t, phone); if (!open) throw fail('Todavía no tienes beneficios con este teléfono. Empiezas con tu primera compra.', 404); return open; }
  const key = `${t.schema}:${hash}`;
  const now = Date.now();
  if (attempts.size > 5000) attempts.clear();
  const tries = (attempts.get(key) || []).filter((at) => now - at < 60 * 60 * 1000);
  if (tries.length >= MAX_ATTEMPTS) throw fail('Hiciste varios intentos. Prueba de nuevo en una hora.', 429);
  const id = Number(String(orderNumber || '').replace(/\D/g, ''));
  // Sin número no es un intento: es alguien que aún no lo escribe.
  if (!id) throw fail('Escribe el número de un pedido que ya hayas recibido', 400, { errorCode: 'NOT_PROVEN' });
  const row = Number.isInteger(id) && id > 0 && id < 2147483647
    ? await t.get("SELECT c.phone_enc FROM {s}.orders o JOIN {s}.customers c ON c.id=o.customer_id WHERE o.id=$1 AND o.status='entregado'", [id]) : null;
  const member = row && memberHash(decrypt(row.phone_enc)) === hash ? await findMember(t, phone) : null;
  if (!member) { attempts.set(key, [...tries, now]); throw wrong(); }
  attempts.delete(key);
  return member;
}

/** Tarjeta del cliente con sus últimos movimientos. */
async function memberCard(t, config, member) {
  const balances = await memberBalances(t, member.id);
  const moves = await t.all(
    `SELECT program,kind,amount::float AS amount,discount::float AS discount,order_id,voided,note,actor,expires_at,created_at
     FROM {s}.benefit_moves WHERE member_id=$1 ORDER BY created_at DESC,id DESC LIMIT 40`, [member.id]);
  return {
    name: decrypt(member.name_enc) || 'Cliente',
    stamps: stampView(config, balances.stamps),
    cashback: balances.cashback,
    moves,
  };
}

function stampView(config, state) {
  const { needed } = config.stamps;
  const rewards = Math.floor(state.balance / needed);
  return { ...state, needed, rewards, progress: state.balance - rewards * needed };
}

/** Registra el canje. El candado sobre el socio evita gastar dos veces el mismo saldo. */
async function claimBenefit(tx, config, memberId, { program, cost, discount, orderId = null, note = '', force = false }) {
  const member = await tx.get('SELECT id FROM {s}.benefit_members WHERE id=$1 FOR UPDATE', [memberId]);
  if (!member) throw fail('Tu beneficio ya no está disponible', 409, { errorCode: 'BENEFIT_CHANGED' });
  const balance = (await memberBalances(tx, memberId))[program].balance;
  // `force`: ya se cobró en línea con el descuento; si el saldo no alcanza queda como adeudo.
  if (!force && balance + 0.001 < cost) throw fail('Tu saldo cambió mientras hacías el pedido. Revisa el total e intenta de nuevo.', 409, { errorCode: 'BENEFIT_CHANGED' });
  return addMove(tx, memberId, program, 'redeem', -cost, { discount, orderId, note });
}

/** Canjes posibles de un socio con este carrito. */
async function redeemOptions(t, config, member, items) {
  const balances = await memberBalances(t, member.id);
  const options = {};
  if (config.cashback.enabled) options.cashback = { ...balances.cashback, ...redeemQuote(config, 'cashback', balances.cashback.balance, items) };
  if (config.stamps.enabled) options.stamps = { ...stampView(config, balances.stamps), ...redeemQuote(config, 'stamps', balances.stamps.balance, items) };
  return options;
}

/** Lo que se anuncia al público, sin datos de clientes. */
async function publicBenefits(t, config, currency, channel) {
  if (!isActive(config, channel)) return null;
  const { stamps, cashback } = config;
  let names = [];
  let ids = [];
  if (stamps.enabled && stamps.reward.type === 'product' && stamps.reward.productIds.length) {
    const rows = await t.all('SELECT id,name FROM {s}.products WHERE id=ANY($1::int[]) AND active=1 ORDER BY name', [stamps.reward.productIds]);
    names = rows.map((row) => row.name);
    ids = rows.map((row) => Number(row.id));
  }
  return {
    protect: config.askProof,
    stamps: stamps.enabled ? {
      name: stamps.name, color: stamps.color, icon: stamps.icon, needed: stamps.needed, earnBy: stamps.earnBy, amountPerStamp: stamps.amountPerStamp,
      minPurchase: stamps.minPurchase, maxPerDay: stamps.maxPerDay, doubleDays: stamps.doubleDays, expireDays: stamps.expireDays, reward: rewardLabel(stamps, currency, names), rewardProducts: names.slice(0, 12), rewardProductIds: ids,
    } : null,
    cashback: cashback.enabled ? {
      name: cashback.name, color: cashback.color, percent: cashback.percent, minPurchase: cashback.minPurchase, boostDays: cashback.boostDays, boostPercent: cashback.boostPercent,
      expireDays: cashback.expireDays, redeemMaxPercent: cashback.redeemMaxPercent, redeemMin: cashback.redeemMin,
    } : null,
  };
}

// ───────────── Liga personal ─────────────
// La liga nace de un pedido: quien la tiene es quien lo hizo (o el negocio que lo recibió por WhatsApp).
// La firma incluye el teléfono, así un número de pedido adivinado o reutilizado no abre la tarjeta de otro.
const linkSignature = (slug, orderId, phone) => { const key = phoneKey(phone); return key ? lookupHash(`tarjeta:${slug}:${Number(orderId)}:${key}`).slice(0, 24) : ''; };
function cardUrl(origin, slug, orderId, phone) {
  const signature = linkSignature(slug, orderId, phone);
  // Sólo el dominio: si la dirección configurada trae algo pegado, no debe llegar al cliente.
  let base = '';
  try { base = new URL(origin).origin; } catch { return ''; }
  return /^https?:/.test(base) && signature ? `${base}/beneficios/${slug}/${Number(orderId)}-${signature}` : '';
}
/** Renglón para el resumen de WhatsApp, según lo que el negocio tenga encendido. */
function cardLinkText(config, url) {
  if (!url) return '';
  const what = [config.stamps.enabled && 'tu tarjeta de fidelidad', config.cashback.enabled && 'tu cashback'].filter(Boolean).join(' y ');
  return `🎁 *Mira cómo va ${what}:*\n${url}`;
}

/** Tarjeta que se abre desde la liga. Devuelve null si la liga no es válida. */
async function linkedCard(t, slug, token, currency) {
  const [, id, signature] = /^(\d{1,9})-([a-f0-9]{24})$/.exec(String(token || '')) || [];
  if (!id) return null;
  const order = await t.get(
    `SELECT o.id,o.status,o.items,GREATEST(0,o.total-COALESCE(o.delivery_fee,0))::float AS net,o.created_at,c.phone_enc,c.name_enc
     FROM {s}.orders o JOIN {s}.customers c ON c.id=o.customer_id WHERE o.id=$1`, [Number(id)]);
  const phone = order ? decrypt(order.phone_enc) || '' : '';
  if (!order || !sameToken(linkSignature(slug, id, phone), signature)) return null;
  const config = await loadBenefits(t);
  const rewards = await publicBenefits(t, config, currency, '');
  const name = (decrypt(order.name_enc) || '').trim().split(' ')[0];
  if (!rewards) return { name, rewards: null, card: null, pending: null };
  // Aquí el cliente viene a ver lo que acaba de ganar: siempre al momento.
  await syncBenefits(t, config, { force: true });
  const member = await findMember(t, phone);
  // Si el negocio exige comprobar, un pedido sin entregar todavía no demuestra que el teléfono sea suyo.
  const known = member && (!config.askProof || order.status === 'entregado');
  const card = known ? await memberCard(t, config, member) : null;
  let pending = null;
  if (!['entregado', 'cancelado'].includes(order.status)) {
    let items = [];
    try { items = JSON.parse(order.items || '[]'); } catch { /* sin detalle */ }
    const promoNet = (Array.isArray(items) ? items : []).filter((item) => item.promotion).reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 1), 0);
    const text = earnText(earnFor(config, { net: round(order.net), promoNet, weekday: weekdayIn(new Date(order.created_at), t.timezone || 'America/Mexico_City') }), currency);
    if (text) pending = { orderId: Number(order.id), text };
  }
  return {
    name, rewards, pending,
    card: {
      stamps: card?.stamps || stampView(config, { balance: 0, expiresAt: null, expiring: 0 }),
      cashback: card?.cashback || { balance: 0, expiresAt: null, expiring: 0 },
      moves: (card?.moves || []).filter((move) => !move.voided).slice(0, 15).map(({ program, kind, amount, order_id: orderId, created_at: at }) => ({ program, kind, amount, orderId, at })),
    },
  };
}

const DAY_LIST = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
const dayText = (list) => (list.length === 7 ? 'todos los días' : `los ${list.map((day) => DAY_LIST[day]).join(', ').replace(/, ([^,]*)$/, ' y $1')}`);

/** Los programas explicados en texto, para el chatbot. */
function programText(info, currency) {
  const money = (value) => formatCurrencyAmount(value, currency);
  const lines = [];
  if (info.stamps) {
    const { stamps } = info;
    lines.push(`🎟️ *${stamps.name}*\n${stamps.earnBy === 'amount' ? `Ganas 1 sello por cada ${money(stamps.amountPerStamp)} de compra.` : `Ganas 1 sello en cada compra${stamps.minPurchase ? ` desde ${money(stamps.minPurchase)}` : ''}.`} Al juntar ${stamps.needed}: *${stamps.reward}*.${stamps.doubleDays.length ? ` Sellos dobles ${dayText(stamps.doubleDays)}.` : ''}`);
  }
  if (info.cashback) {
    const { cashback } = info;
    lines.push(`💰 *${cashback.name}*\nTe regresamos ${cashback.percent} % de cada compra${cashback.minPurchase ? ` desde ${money(cashback.minPurchase)}` : ''} como saldo para la siguiente.${cashback.boostDays.length && cashback.boostPercent > cashback.percent ? ` ${cashback.boostPercent} % ${dayText(cashback.boostDays)}.` : ''}`);
  }
  return `${lines.join('\n\n')}\n\nTu número de teléfono es tu tarjeta: se acredita solo cuando recibes tu pedido.`;
}

function earnText(earned, currency) {
  return [earned.stamps > 0 && `${earned.stamps} ${earned.stamps === 1 ? 'sello' : 'sellos'}`, earned.cashback > 0 && `${formatCurrencyAmount(earned.cashback, currency)} de saldo`].filter(Boolean).join(' y ');
}
const benefitNote = (program, discount, currency, label) => (program === 'cashback'
  ? `Beneficio: usó ${formatCurrencyAmount(discount, currency)} de su saldo`
  : `Beneficio: canjeó su tarjeta (${label}), ${formatCurrencyAmount(discount, currency)} de descuento`);

module.exports = {
  COLORS, ICONS, SETTING_KEY,
  addMove, applyBenefitDiscount, benefitNote, benefitTotal, cardLinkText, cardUrl, claimBenefit, earnFor, earnText, ensureBenefitsSchema, expiry, fail, findMember, isActive, linkedCard,
  ledgerState, loadBenefits, memberBalances, programText, memberCard, memberHash, normalizeBenefits, prepareConfig, proveMember, publicBenefits, redeemOptions,
  redeemQuote, rewardLabel, stampView, syncBenefits, trustedMember, weekdayIn,
};
