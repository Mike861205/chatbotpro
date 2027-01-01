// Modulo centralizado de notificaciones en tiempo real.
// Gestiona Socket.io rooms por tenant y Web Push para segundo plano.
const EventEmitter = require('events');
const webpush = require('web-push');
const config = require('./config');
const db = require('./db');

const { tdb } = db;

const emitter = new EventEmitter();
let _io = null;

// Avisos que cada dispositivo puede silenciar desde Pedidos en vivo.
const PUSH_EVENT_KINDS = Object.freeze(['new_order', 'pos_sale', 'pos_payment_change', 'pos_cancel', 'pos_reprint', 'stock_count']);
// Sala de socket sólo para sesiones del dueño: ahí viaja la actividad de caja de todas las sucursales.
const ownerRoom = (slug) => `owner:${slug}`;

// Rol del usuario que registró el dispositivo y avisos silenciados. Las columnas se agregan al
// primer uso (no en createTenantSchema) para no re-migrar todos los negocios al desplegar.
const pushPrefsReady = new Set();
if (typeof db.onDataWrite === 'function') {
  db.onDataWrite((change) => {
    for (const schema of change.droppedSchemas || []) pushPrefsReady.delete(schema);
  });
}
async function ensurePushPreferenceColumns(t) {
  const key = t?.schema || '';
  if (key && pushPrefsReady.has(key)) return;
  const present = await t.get(
    `SELECT COUNT(*)::int AS n FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'push_subscriptions' AND column_name IN ('user_role', 'muted_events')`,
    [key]
  );
  if (Number(present?.n) < 2) {
    await t.run(`ALTER TABLE {s}.push_subscriptions
      ADD COLUMN IF NOT EXISTS user_role TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS muted_events TEXT[] NOT NULL DEFAULT '{}'::text[]`);
  }
  if (key) pushPrefsReady.add(key);
}

const sessionPushMarks = new Map();
const SESSION_PUSH_TTL_MS = 30 * 60 * 1000;

if (config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    config.VAPID_SUBJECT,
    config.VAPID_PUBLIC_KEY,
    config.VAPID_PRIVATE_KEY
  );
}

function setIo(io) {
  _io = io;
}

function canSendWebPush() {
  return Boolean(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY);
}

function cleanSessionPushMarks() {
  const now = Date.now();
  for (const [key, ts] of sessionPushMarks) {
    if (now - ts > SESSION_PUSH_TTL_MS) sessionPushMarks.delete(key);
  }
}

async function sendTenantPush(slug, payload, options = {}) {
  if (!canSendWebPush()) return { sent: 0, skipped: 'vapid' };
  try {
    const t = tdb(slug);
    // Devices subscribe to 'orders', 'whatsapp' or 'all'; each event only reaches its own audience.
    const topics = [options.topic || 'orders', 'all'];
    let subscriptions;
    if (options.kind) {
      // Avisos con tipo: respetan lo que cada dispositivo silenció y, si son de caja, sólo van al dueño.
      const audience = ['owners', 'non_owners'].includes(options.audience) ? options.audience : 'all';
      try {
        await ensurePushPreferenceColumns(t);
      } catch (error) {
        if (audience === 'owners') throw error;
        console.error('[push] preferencias no disponibles:', error.message);
      }
      subscriptions = pushPrefsReady.has(t.schema || '')
        ? await t.all(
          `SELECT endpoint, p256dh, auth FROM {s}.push_subscriptions
           WHERE topic = ANY($1) AND NOT ($2 = ANY(muted_events))
             AND ($3 = 'all' OR ($3 = 'owners' AND user_role = 'owner') OR ($3 = 'non_owners' AND user_role <> 'owner'))`,
          [topics, options.kind, audience]
        )
        : await t.all('SELECT endpoint, p256dh, auth FROM {s}.push_subscriptions WHERE topic = ANY($1)', [topics]);
    } else {
      subscriptions = await t.all('SELECT endpoint, p256dh, auth FROM {s}.push_subscriptions WHERE topic = ANY($1)', [topics]);
    }
    if (!Array.isArray(subscriptions)) throw new TypeError('Resultado de suscripciones inválido');
    if (!subscriptions.length) return { sent: 0, skipped: 'no_subscriptions' };

    const dead = [];
    let sent = 0;
    let invalid = 0;
    await Promise.all(
      subscriptions.map(async (sub) => {
        const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint.trim() : '';
        const p256dh = typeof sub?.p256dh === 'string' ? sub.p256dh.trim() : '';
        const auth = typeof sub?.auth === 'string' ? sub.auth.trim() : '';
        if (!endpoint || !p256dh || !auth) {
          invalid += 1;
          console.warn('[push] suscripción inválida omitida', endpoint ? endpoint.slice(-20) : '(sin endpoint)');
          return;
        }
        try {
          await webpush.sendNotification(
            { endpoint, keys: { p256dh, auth } },
            JSON.stringify(payload),
            { TTL: options.ttl || 300, urgency: options.urgency || 'high' }
          );
          sent += 1;
        } catch (err) {
          if (err.statusCode === 410 || err.statusCode === 404) dead.push(endpoint);
          else console.error('[push] error enviando a', endpoint.slice(-20), err.statusCode || err.message);
        }
      })
    );

    if (dead.length) {
      for (const ep of dead) {
        await t.run('DELETE FROM {s}.push_subscriptions WHERE endpoint = $1', [ep]).catch(() => {});
      }
    }
    return { sent, dead: dead.length, invalid };
  } catch (e) {
    console.error('[push] error general:', e.message);
    return { sent: 0, error: e.message };
  }
}

function maybePushSessionUpdate(slug, sessionData) {
  const sessionId = String(sessionData?.sessionId || '').trim();
  const step = String(sessionData?.step || '');
  if (!slug || !sessionId) return;

  cleanSessionPushMarks();

  const hasCart = Array.isArray(sessionData.cart) && sessionData.cart.length > 0;
  const milestones = [];
  if (step && step !== 'start') milestones.push('active');
  if (hasCart) milestones.push('cart');
  if (step === 'confirm') milestones.push('confirm');
  if (!milestones.length) return;

  const milestone = milestones[milestones.length - 1];
  const key = `${slug}:${sessionId}:${milestone}`;
  if (sessionPushMarks.has(key)) return;
  sessionPushMarks.set(key, Date.now());

  const title = milestone === 'confirm'
    ? `Cliente listo para confirmar - ${slug}`
    : `Cliente activo en chatbot - ${slug}`;
  const body = hasCart
    ? `Carrito: ${sessionData.cartTotalLabel || sessionData.cartTotal || ''}`
    : `Paso: ${step}`;

  sendTenantPush(slug, {
    title,
    body,
    slug,
    sessionId,
    event: milestone === 'confirm' ? 'session_confirm' : 'session_active',
    url: '/notificaciones',
  }, { ttl: 120, urgency: 'high' }).catch(() => {});
}

function emitSessionUpdate(slug, sessionData) {
  if (_io) {
    _io.to(`tenant:${slug}`).emit('session_update', sessionData);
  }
  maybePushSessionUpdate(slug, sessionData);
}

async function emitNewOrder(slug, order, options = {}) {
  if (_io) {
    _io.to(`tenant:${slug}`).emit('new_order', order);
  }

  await sendTenantPush(slug, {
    title: `Nuevo pedido #${order.id} - ${order.businessName || slug}`,
    body: order.summary || `Total: ${order.totalLabel || order.total}`,
    slug,
    orderId: order.id,
    event: 'new_order',
    url: '/notificaciones',
  }, { ttl: 300, urgency: 'high', kind: 'new_order', audience: options.audience });
}

/**
 * Actividad del punto de venta (venta, cambio de pago, cancelación, reimpresión) para el dueño:
 * llega en vivo a Pedidos en vivo y como aviso push a sus dispositivos que no la silenciaron.
 */
async function emitOwnerActivity(slug, activity) {
  if (!slug || !activity?.kind) return { sent: 0, skipped: 'invalid' };
  if (_io) _io.to(ownerRoom(slug)).emit('pos_activity', activity);
  const alert = activity.kind !== 'pos_sale';
  return sendTenantPush(slug, {
    title: activity.title,
    body: activity.body,
    slug,
    orderId: activity.orderId || null,
    event: activity.kind,
    tag: activity.key,
    url: '/notificaciones',
  }, { ttl: alert ? 3600 : 900, urgency: alert ? 'high' : 'normal', kind: activity.kind, audience: 'owners' });
}

function emitSelfServiceOrder(slug, order) {
  if (_io) _io.to(`tenant:${slug}`).emit('self_service_order', order);
}

function emitSelfServiceStatus(slug, update) {
  if (_io) _io.to(`tenant:${slug}`).emit('self_service_status', update);
}

/** Ventas, carga o liquidación de vendedores externos: el panel abierto se refresca. */
function emitFieldSales(slug, update) {
  if (_io) _io.to(`tenant:${slug}`).emit('field_sales_update', update);
}

/** Cambiaron los mensajes en caja: cada caja abierta vuelve a leer los suyos. No lleva contenido. */
function emitPosMessages(slug) {
  if (_io) _io.to(`tenant:${slug}`).emit('pos_messages_update');
}

function emitKdsUpdate(slug, update) {
  if (_io) _io.to(`tenant:${slug}`).emit('kds_update', update);
}

function emitWhatsAppUpdate(slug, update) {
  if (_io) _io.to(`tenant:${slug}`).emit('whatsapp_update', update);
}

module.exports = {
  emitter, setIo, emitNewOrder, emitOwnerActivity, emitSessionUpdate, emitSelfServiceOrder, emitSelfServiceStatus,
  emitKdsUpdate, emitWhatsAppUpdate, emitFieldSales, emitPosMessages, sendTenantPush, ensurePushPreferenceColumns, ownerRoom, PUSH_EVENT_KINDS,
};
