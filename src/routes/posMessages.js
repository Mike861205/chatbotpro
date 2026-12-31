// Módulo Mensajes en caja: el dueño los programa; las cajas leen los suyos y confirman.
const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { q, getSetting } = require('../db');
const { emitPosMessages } = require('../notifications');
const { localDateTimeToDate, dateKeyAddDays, validDateKey, businessDateKey } = require('../utils/businessHours');
const { isBusinessModel } = require('../utils/businessModels');
const pm = require('../utils/posMessages');

const router = express.Router();
router.use(requireAuth);

const handle = (action) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await action(req, res);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
};

// ───────── Cajas: sólo lo de su sucursal, que sale de su sesión y no de lo que mande la pantalla ─────────

router.get('/due', handle(async (req, res) => {
  if (req.user.role !== 'cashier') return res.json({ now: Date.now(), items: [] });
  const slots = await pm.dueForCashier(req.tdb, { timeZone: req.timezone, branchId: req.user.branchId, username: req.user.username });
  res.json({
    now: Date.now(),
    showMinutes: pm.SHOW_MINUTES,
    keepMinutes: pm.KEEP_MINUTES,
    items: slots.map(({ key, at, manual, message }) => ({
      key, at: at.getTime(), manual,
      area: message.area, title: message.title, note: message.note, tasks: message.tasks,
      sound: message.sound, requireTasks: message.requireTasks,
    })),
  });
}));

router.post('/confirm', handle(async (req, res) => {
  if (req.user.role !== 'cashier') throw pm.fail('Sólo las cajas confirman mensajes', 403);
  await pm.confirmRead(req.tdb, {
    key: String(req.body?.key || ''), done: req.body?.done,
    timeZone: req.timezone, branchId: req.user.branchId, username: req.user.username, name: req.user.displayName,
  });
  res.json({ ok: true });
}));

// ───────── Dueño y personal con el módulo ─────────

router.use(requireModules('mensajes-caja'));
router.use(requireOwner);

const listBranches = (req) => req.tdb.all('SELECT id, name, active FROM {s}.branches ORDER BY active DESC, name ASC');
const messageId = (req) => { const id = Number(req.params.id); if (!Number.isSafeInteger(id) || id <= 0) throw pm.fail('Mensaje no encontrado', 404); return id; };
// Mismo criterio que el panel: un giro desconocido se trata como restaurante.
async function isRestaurant(req) {
  const type = await getSetting(req.tdb, 'business_type', 'restaurant');
  return type === 'restaurant' || !isBusinessModel(type);
}

async function moduleState(req) {
  const [messages, config, branches, restaurant, cashiers] = await Promise.all([
    pm.listMessages(req.tdb),
    pm.loadConfig(req.tdb),
    listBranches(req),
    isRestaurant(req),
    q("SELECT COUNT(*)::int AS count FROM users WHERE tenant_id = $1 AND role = 'cashier' AND active = 1", [req.tenant.id]),
  ]);
  return {
    now: Date.now(), today: businessDateKey(new Date(), req.timezone), timeZone: req.timezone,
    messages, paused: config.paused, limits: pm.LIMITS, restaurant, cashiers: cashiers.rows[0].count,
    branches: branches.map((row) => ({ id: Number(row.id), name: row.name, active: Number(row.active) !== 0 })),
  };
}

// Todo cambio avisa a las cajas abiertas para que vuelvan a leer sus mensajes.
const changing = (action) => handle(async (req, res) => {
  await action(req);
  emitPosMessages(req.tenant.slug);
  res.json(await moduleState(req));
});

router.get('/', handle(async (req, res) => res.json(await moduleState(req))));

router.post('/', changing(async (req) => {
  const branches = await listBranches(req);
  await pm.createMessages(req.tdb, [pm.readMessage(req.body, branches.map((row) => row.id))]);
}));

router.post('/starters', changing(async (req) => {
  await pm.createMessages(req.tdb, pm.starterMessages(await isRestaurant(req)), { onlyIfEmpty: true });
}));

router.put('/paused', changing(async (req) => {
  if (typeof req.body?.paused !== 'boolean') throw pm.fail('Indica si los mensajes van encendidos o apagados');
  await pm.savePaused(req.tdb, req.body.paused);
}));

router.get('/follow-up', handle(async (req, res) => {
  const timeZone = req.timezone;
  const today = businessDateKey(new Date(), timeZone);
  const dateKey = req.query.date ? validDateKey(req.query.date) : today;
  if (!dateKey) throw pm.fail('Fecha no válida');
  const from = localDateTimeToDate(dateKey, '00:00', timeZone);
  const to = localDateTimeToDate(dateKeyAddDays(dateKey, 1), '00:00', timeZone);
  const [messages, config, branches, cashiers] = await Promise.all([
    pm.listMessages(req.tdb),
    pm.loadConfig(req.tdb),
    listBranches(req),
    q("SELECT username FROM users WHERE tenant_id = $1 AND role = 'cashier'", [req.tenant.id]),
  ]);
  const [reads, sessions] = await Promise.all([
    req.tdb.all('SELECT * FROM {s}.pos_message_reads WHERE due_at >= $1 AND due_at < $2 ORDER BY read_at', [from, to]),
    req.tdb.all(
      `SELECT COALESCE(branch_id, 0) AS branch_id, opened_at, closed_at FROM {s}.pos_sessions
       WHERE opened_by = ANY($3) AND opened_at < $2::timestamptz + interval '1 hour' AND (closed_at IS NULL OR closed_at > $1)`,
      [from, to, cashiers.rows.map((row) => row.username)]
    ),
  ]);
  res.json({ today, date: dateKey, rows: pm.buildFollowUp({ messages, reads, sessions, branches, dateKey, timeZone, config }) });
}));

router.put('/:id', changing(async (req) => {
  const branches = await listBranches(req);
  const next = pm.readMessage(req.body, branches.map((row) => row.id));
  await pm.updateMessage(req.tdb, messageId(req), () => next);
}));

router.patch('/:id/active', changing(async (req) => {
  await pm.updateMessage(req.tdb, messageId(req), (before) => ({ ...before, active: req.body?.active === true }));
}));

router.post('/:id/send', changing(async (req) => {
  await pm.ensureMessagesSchema(req.tdb);
  const sent = await req.tdb.get('UPDATE {s}.pos_messages SET sent_at = now() WHERE id = $1 RETURNING id', [messageId(req)]);
  if (!sent) throw pm.fail('Ese mensaje ya no existe', 404);
}));

router.delete('/:id', changing(async (req) => {
  await pm.ensureMessagesSchema(req.tdb);
  await req.tdb.run('DELETE FROM {s}.pos_messages WHERE id = $1', [messageId(req)]);
}));

module.exports = router;
