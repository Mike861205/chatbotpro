// Rutas para gestión de Push Subscriptions (Web Push API)
const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const config = require('../config');
const { tdb } = require('../db');
const { sendTenantPush, ensurePushPreferenceColumns, PUSH_EVENT_KINDS } = require('../notifications');
const { decrypt } = require('../utils/crypto');
const { buildPosActivity, itemsSummary, moneyLabel, parseObject, paymentLabel, saleChannelLabel } = require('../utils/posActivity');
const { countActivity, presentReport } = require('../utils/stockCounts');

const CHATBOT_SOURCES = new Set(['chatbot', 'whatsapp', 'whatsapp_bot', 'web']);
const FEED_LIMIT = 150;

const router = express.Router();
router.use(requireAuth);
router.use(requireModules('pedidos', 'pos', 'whatsapp'));
router.use(requireOwner);

// Devuelve la clave pública VAPID para que el frontend pueda suscribirse
router.get('/vapid-public-key', (req, res) => {
  if (!config.VAPID_PUBLIC_KEY) {
    return res.status(503).json({ error: 'Web Push no está configurado en este servidor' });
  }
  res.json({ publicKey: config.VAPID_PUBLIC_KEY });
});

// Guarda una nueva suscripción push del cliente
router.post('/subscribe', async (req, res, next) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!endpoint || typeof endpoint !== 'string' || endpoint.length > 500) {
      return res.status(400).json({ error: 'endpoint inválido' });
    }
    if (!keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: 'keys inválidas' });
    }
    const tenantSlug = req.tenant?.slug || req.user.slug;
    const topic = ['orders', 'whatsapp'].includes(req.body?.topic) ? req.body.topic : 'orders';
    const canSeeWhatsapp = req.user.role === 'owner' || (req.user.permissions || []).includes('whatsapp');
    const canSeeOrders = req.user.role === 'owner' || ['pedidos', 'pos'].some((key) => (req.user.permissions || []).includes(key));
    if ((topic === 'whatsapp' && !canSeeWhatsapp) || (topic === 'orders' && !canSeeOrders)) {
      return res.status(403).json({ error: 'No tienes permiso para estas notificaciones' });
    }
    const t = tdb(tenantSlug);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 200);
    let withPreferences = true;
    try {
      await ensurePushPreferenceColumns(t);
    } catch (error) {
      withPreferences = false;
      console.error('[push] preferencias no disponibles:', error.message);
    }
    if (!withPreferences) {
      // One browser holds one subscription for the whole site: a device used for both apps becomes 'all'.
      await t.run(
        `INSERT INTO {s}.push_subscriptions (endpoint, p256dh, auth, user_agent, topic)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent,
           topic = CASE WHEN {s}.push_subscriptions.topic = EXCLUDED.topic THEN EXCLUDED.topic ELSE 'all' END`,
        [endpoint, keys.p256dh, keys.auth, userAgent, topic]
      );
      return res.json({ ok: true, tenant: tenantSlug, role: req.user.role, muted: [] });
    }
    // El rol decide quién recibe la actividad de caja (sólo el dueño). Se actualiza cada vez que la
    // app se abre, porque al abrirla vuelve a registrar el dispositivo.
    const saved = await t.get(
      `INSERT INTO {s}.push_subscriptions (endpoint, p256dh, auth, user_agent, topic, user_role)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent,
         topic = CASE WHEN {s}.push_subscriptions.topic = EXCLUDED.topic THEN EXCLUDED.topic ELSE 'all' END,
         user_role = EXCLUDED.user_role
       RETURNING muted_events`,
      [endpoint, keys.p256dh, keys.auth, userAgent, topic, String(req.user.role || '')]
    );
    res.json({ ok: true, tenant: tenantSlug, role: req.user.role, muted: saved?.muted_events || [] });
  } catch (e) { next(e); }
});

// Avisos que este dispositivo no quiere recibir (p. ej. cada venta, pero sí las cancelaciones).
router.post('/preferences', async (req, res, next) => {
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
    if (!endpoint || endpoint.length > 500) return res.status(400).json({ error: 'endpoint inválido' });
    if (!Array.isArray(req.body?.muted)) return res.status(400).json({ error: 'Lista de avisos inválida' });
    const muted = [...new Set(req.body.muted.filter((kind) => PUSH_EVENT_KINDS.includes(kind)))];
    const t = tdb(req.tenant?.slug || req.user.slug);
    await ensurePushPreferenceColumns(t);
    const row = await t.get(
      'UPDATE {s}.push_subscriptions SET muted_events = $2::text[] WHERE endpoint = $1 RETURNING muted_events',
      [endpoint, muted]
    );
    if (!row) return res.status(404).json({ error: 'Activa primero las notificaciones en este dispositivo' });
    res.json({ ok: true, muted: row.muted_events || [] });
  } catch (e) { next(e); }
});

function chatbotFeedOrder(row, currency) {
  let customerName = 'Cliente';
  let whatsappLink = '';
  try { customerName = decrypt(row.name_enc) || 'Cliente'; } catch {}
  try {
    const digits = String(decrypt(row.phone_enc) || '').replace(/\D/g, '');
    if (digits.length >= 8) whatsappLink = `https://wa.me/${digits}`;
  } catch {}
  return {
    kind: 'new_order',
    key: `order:${row.id}`,
    id: Number(row.id),
    total: Number(row.total || 0),
    totalLabel: moneyLabel(row.total, currency),
    delivery: row.delivery || '',
    receivingModeLabel: row.receiving_mode_label || '',
    receivingModeBehavior: row.receiving_mode_behavior || '',
    customerName,
    whatsappLink,
    items: itemsSummary(row.items, 400),
    notes: row.order_notes || '',
    paymentMethod: row.payment_method ? paymentLabel(row.payment_method, row.payment_breakdown, currency) : '',
    branchId: Number(row.branch_id) || null,
    branchName: row.branch_name || '',
    status: row.status || '',
    cancelled: row.status === 'cancelado',
    ts: new Date(row.created_at).toISOString(),
  };
}

function auditFeedEvent(row, currency) {
  const before = parseObject(row.before_data);
  const after = parseObject(row.after_data);
  const common = {
    orderId: row.order_id, auditId: row.id, total: row.amount, branchId: row.branch_id, branchName: row.branch_name,
    user: row.actor_username, authorizedBy: row.authorized_by, reason: row.reason, ts: row.created_at,
  };
  if (row.event_type === 'sale_payment_edited') {
    return buildPosActivity({
      ...common, kind: 'pos_payment_change', reason: '',
      previousPaymentMethod: before.paymentMethod, previousBreakdown: before.paymentBreakdown,
      paymentMethod: after.paymentMethod, paymentBreakdown: after.paymentBreakdown,
    }, { currency });
  }
  if (row.event_type === 'sale_cancelled') {
    return buildPosActivity({ ...common, kind: 'pos_cancel', paymentMethod: before.paymentMethod }, { currency });
  }
  return buildPosActivity({
    ...common, kind: 'pos_reprint', docType: after.document, refId: row.order_id || row.table_round_id,
    copy: after.copy, roundNumber: row.round_number, tableNumber: row.table_number,
  }, { currency });
}

// Lo que pasó hoy, para que la app no abra vacía: pedidos del chatbot y, para el dueño, también
// ventas de caja, cambios de pago, cancelaciones y reimpresiones de todas las sucursales.
// Con ?summary=1 sólo devuelve el resumen por sucursal (la app lo refresca tras cada aviso).
const DAY_START = `(date_trunc('day', now() AT TIME ZONE $1::text) AT TIME ZONE $1::text)`;
const AUDIT_FEED_EVENTS = ['sale_payment_edited', 'sale_cancelled', 'ticket_reprinted'];
const AUDIT_BRANCH = 'COALESCE(a.branch_id, NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0), ta.branch_id)';
const AUDIT_JOINS = `LEFT JOIN {s}.orders o ON o.id = a.order_id
           LEFT JOIN {s}.table_rounds tr ON tr.id = a.table_round_id
           LEFT JOIN {s}.table_accounts ta ON ta.id = COALESCE(a.table_account_id, tr.account_id)`;

async function ownerSummary(t, timeZone, branches) {
  const [salesRows, auditRows] = await Promise.all([
    // Misma regla que los reportes de ventas: sin canceladas, sin cuentas de mesa abiertas,
    // sin autoservicio por cobrar y sin créditos pendientes.
    t.all(
      `SELECT COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0), 0) AS branch_id,
              COUNT(*)::int AS sales_count, COALESCE(SUM(o.total), 0)::float AS sales_total
       FROM {s}.orders o
       WHERE o.created_at >= ${DAY_START}
         AND o.status <> 'cancelado' AND o.status <> 'pendiente_cobro' AND o.channel <> 'table_account'
         AND COALESCE(o.payment_status, 'paid') = 'paid'
       GROUP BY 1`,
      [timeZone]
    ),
    t.all(
      `SELECT COALESCE(${AUDIT_BRANCH}, 0) AS branch_id,
              COUNT(*) FILTER (WHERE a.event_type = 'sale_cancelled')::int AS cancellations,
              COUNT(*) FILTER (WHERE a.event_type = 'sale_payment_edited')::int AS payment_changes,
              COUNT(*) FILTER (WHERE a.event_type = 'ticket_reprinted')::int AS reprints
       FROM {s}.sales_audit_log a
       ${AUDIT_JOINS}
       WHERE a.event_type = ANY($2::text[]) AND a.created_at >= ${DAY_START}
       GROUP BY 1`,
      [timeZone, AUDIT_FEED_EVENTS]
    ),
  ]);
  const sales = new Map(salesRows.map((row) => [Number(row.branch_id) || 0, row]));
  const audit = new Map(auditRows.map((row) => [Number(row.branch_id) || 0, row]));
  const rows = branches.map((branch) => ({ id: Number(branch.id), name: branch.name }));
  if (sales.has(0) || audit.has(0)) rows.push({ id: 0, name: 'Sin sucursal' });
  return rows.map((branch) => ({
    ...branch,
    salesCount: Number(sales.get(branch.id)?.sales_count || 0),
    salesTotal: Number(sales.get(branch.id)?.sales_total || 0),
    cancellations: Number(audit.get(branch.id)?.cancellations || 0),
    paymentChanges: Number(audit.get(branch.id)?.payment_changes || 0),
    reprints: Number(audit.get(branch.id)?.reprints || 0),
  }));
}

// Conteos de inventario que hicieron hoy las cajas. La tabla nace con el primer conteo: si todavía
// no existe, simplemente no hay nada que mostrar.
async function todayStockCounts(t, timeZone) {
  try {
    const rows = await t.all(
      `SELECT id, branch_id, branch_name, counted_by, counted_by_name, items_total, items_counted, items_missing, items_surplus, created_at
       FROM {s}.stock_count_reports WHERE created_at >= ${DAY_START} ORDER BY created_at DESC LIMIT 50`,
      [timeZone]
    );
    return rows.map((row) => countActivity(presentReport(row)));
  } catch (error) {
    if (error?.code !== '42P01') console.error('[push] conteos no disponibles:', error.message);
    return [];
  }
}

router.get('/activity', async (req, res, next) => {
  try {
    const t = req.tdb || tdb(req.tenant?.slug || req.user.slug);
    const timeZone = req.timezone || 'America/Mexico_City';
    const owner = req.user.role === 'owner';
    const summaryOnly = String(req.query?.summary || '') === '1';
    const [settings, branches] = await Promise.all([
      t.get("SELECT (SELECT value FROM {s}.settings WHERE key = 'currency') AS currency"),
      t.all('SELECT id, name FROM {s}.branches WHERE active = 1 ORDER BY name'),
    ]);
    const currency = settings?.currency || 'MXN';
    const [summary, orders, audits] = await Promise.all([
      owner ? ownerSummary(t, timeZone, branches) : null,
      summaryOnly ? [] : t.all(
        `SELECT o.id, o.total::float AS total, o.status, o.channel, o.source_channel, o.payment_method, o.payment_breakdown,
                o.delivery, o.receiving_mode_label, o.receiving_mode_behavior, o.table_number,
                o.self_service_folio, o.items, o.order_notes, o.created_at, ps.opened_by,
                COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0)) AS branch_id,
                COALESCE(NULLIF(o.service_branch_name, ''), b.name) AS branch_name,
                c.name_enc, c.phone_enc
         FROM {s}.orders o
         LEFT JOIN {s}.branches b ON b.id = COALESCE(NULLIF(o.service_branch_id, 0), NULLIF(o.pickup_branch_id, 0))
         LEFT JOIN {s}.pos_sessions ps ON ps.id = o.pos_session_id
         LEFT JOIN {s}.customers c ON c.id = o.customer_id
         WHERE o.created_at >= ${DAY_START}
           AND o.channel <> 'table_account' AND o.status <> 'pendiente_cobro'
           AND ($2::boolean OR o.channel IN ('chatbot', 'whatsapp') OR o.source_channel IN ('chatbot', 'whatsapp', 'whatsapp_bot', 'web'))
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT ${FEED_LIMIT}`,
        [timeZone, owner]
      ),
      summaryOnly || !owner ? [] : t.all(
        `SELECT a.id, a.event_type, a.order_id, a.table_round_id, a.amount::float AS amount, a.reason, a.actor_username,
                a.authorized_by, a.before_data, a.after_data, a.created_at, tr.round_number, ta.table_number,
                ${AUDIT_BRANCH} AS branch_id, b.name AS branch_name
         FROM {s}.sales_audit_log a
         ${AUDIT_JOINS}
         LEFT JOIN {s}.branches b ON b.id = ${AUDIT_BRANCH}
         WHERE a.event_type = ANY($2::text[]) AND a.created_at >= ${DAY_START}
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ${FEED_LIMIT}`,
        [timeZone, AUDIT_FEED_EVENTS]
      ),
    ]);

    const events = orders.map((row) => {
      if (CHATBOT_SOURCES.has(row.source_channel) || ['chatbot', 'whatsapp'].includes(row.channel)) return chatbotFeedOrder(row, currency);
      const sale = buildPosActivity({
        kind: 'pos_sale', orderId: row.id, total: row.total, branchId: row.branch_id, branchName: row.branch_name,
        paymentMethod: row.payment_method, paymentBreakdown: row.payment_breakdown, items: row.items, user: row.opened_by,
        channelLabel: saleChannelLabel({
          delivery: row.delivery, tableNumber: row.table_number,
          selfService: row.source_channel === 'kiosk' || Boolean(row.self_service_folio),
        }),
        ts: row.created_at,
      }, { currency });
      return { ...sale, cancelled: row.status === 'cancelado' };
    }).concat(audits.map((row) => auditFeedEvent(row, currency)).filter(Boolean));
    if (owner && !summaryOnly) events.push(...await todayStockCounts(t, timeZone));
    events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

    res.set('Cache-Control', 'no-store');
    res.json({
      owner,
      currency,
      branches: branches.map((branch) => ({ id: Number(branch.id), name: branch.name })),
      summary,
      events: summaryOnly ? [] : events.slice(-FEED_LIMIT),
    });
  } catch (e) { next(e); }
});

// Elimina una suscripción push (cuando el usuario des-activa notificaciones)
router.post('/test', async (req, res, next) => {
  try {
    const tenantSlug = req.tenant?.slug || req.user.slug;
    const whatsapp = req.body?.topic === 'whatsapp';
    const result = await sendTenantPush(tenantSlug, {
      title: `Prueba de notificaciones - ${req.tenant?.business_name || tenantSlug}`,
      body: whatsapp
        ? 'Si ves este aviso, recibirás los mensajes de WhatsApp aunque la app esté cerrada.'
        : 'Si ves este aviso, la PWA puede recibir pedidos con la app cerrada.',
      slug: tenantSlug,
      event: 'test_push',
      url: whatsapp ? '/bandeja' : '/notificaciones',
    }, { ttl: 60, urgency: 'high', topic: whatsapp ? 'whatsapp' : 'orders' });
    res.json({ ok: true, ...result });
  } catch (e) { next(e); }
});

router.post('/unsubscribe', async (req, res, next) => {
  try {
    const { endpoint } = req.body || {};
    if (!endpoint || typeof endpoint !== 'string') return res.status(400).json({ error: 'endpoint requerido' });
    const tenantSlug = req.tenant?.slug || req.user.slug;
    const t = tdb(tenantSlug);
    await t.run('DELETE FROM {s}.push_subscriptions WHERE endpoint = $1', [endpoint]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

module.exports = router;
