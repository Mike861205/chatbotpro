'use strict';

/**
 * Mensajes en caja: recordatorios de tareas que el dueño programa por hora, día y sucursal, y que
 * aparecen en la pantalla de los cajeros. Aquí vive la regla de cuándo toca cada uno; la pantalla de
 * la caja sólo recibe instantes ya calculados y espera con su propio reloj, sin consultar cada minuto.
 */
const { onDataWrite, getSetting, setSetting } = require('../db');
const { localParts, localDateKey, dateKeyAddDays, weekdayForDateKey, localDateTimeToDate, validDateKey } = require('./businessHours');

const AREAS = Object.freeze(['caja', 'cocina', 'bodega', 'limpieza', 'sucursal', 'cierre', 'seguridad', 'aviso']);
const LIMITS = Object.freeze({ messages: 60, tasks: 12, task: 120, title: 70, note: 300, times: 8 });
const CONFIG_KEY = 'pos_messages_config';
// Un mensaje se muestra hasta una hora después (caja apagada, cobrando…). Si el cajero lo pospone,
// sigue vigente hasta tres horas después; de ahí en adelante ya no tiene sentido interrumpir.
const SHOW_MINUTES = 60;
const KEEP_MINUTES = 180;
const AHEAD_HOURS = 36;
const MINUTE = 60 * 1000;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const parseList = (value) => {
  if (Array.isArray(value)) return value;
  try { const list = JSON.parse(value || '[]'); return Array.isArray(list) ? list : []; } catch { return []; }
};
const validTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''));
const floorMinute = (date) => new Date(Math.floor(new Date(date).getTime() / MINUTE) * MINUTE);

// Las tablas se crean al primer uso (no en createTenantSchema) para no re-migrar todos los negocios al desplegar.
const ready = new Map();
onDataWrite((change) => { for (const schema of change.droppedSchemas || []) ready.delete(schema); });

function ensureMessagesSchema(t) {
  if (!ready.has(t.schema)) {
    const creating = createTables(t).catch((error) => { ready.delete(t.schema); throw error; });
    ready.set(t.schema, creating);
  }
  return ready.get(t.schema);
}

async function createTables(t) {
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.pos_messages (
      id SERIAL PRIMARY KEY,
      area TEXT NOT NULL DEFAULT 'aviso',
      title TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      tasks_json TEXT NOT NULL DEFAULT '[]',
      times_json TEXT NOT NULL DEFAULT '[]',
      days_json TEXT NOT NULL DEFAULT '[]',
      branches_json TEXT NOT NULL DEFAULT '[]',
      start_date TEXT NOT NULL DEFAULT '',
      end_date TEXT NOT NULL DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      sound BOOLEAN NOT NULL DEFAULT TRUE,
      require_tasks BOOLEAN NOT NULL DEFAULT FALSE,
      sent_at TIMESTAMPTZ,
      schedule_since TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // Guarda lo que decía el mensaje al confirmarlo: editarlo o borrarlo después no cambia el seguimiento.
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.pos_message_reads (
      slot_key TEXT NOT NULL,
      username TEXT NOT NULL,
      reader_name TEXT NOT NULL DEFAULT '',
      message_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL DEFAULT 0,
      due_at TIMESTAMPTZ NOT NULL,
      area TEXT NOT NULL DEFAULT 'aviso',
      title TEXT NOT NULL DEFAULT '',
      tasks_total INTEGER NOT NULL DEFAULT 0,
      tasks_done INTEGER NOT NULL DEFAULT 0,
      read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (slot_key, username)
    )
  `);
  await t.run('CREATE INDEX IF NOT EXISTS pos_message_reads_due_idx ON {s}.pos_message_reads (due_at)');
}

function rowToMessage(row) {
  return {
    id: Number(row.id),
    area: AREAS.includes(row.area) ? row.area : 'aviso',
    title: row.title,
    note: row.note || '',
    tasks: parseList(row.tasks_json).map(String),
    times: parseList(row.times_json).filter(validTime),
    days: parseList(row.days_json).map(Number),
    branches: parseList(row.branches_json).map(Number),
    startDate: row.start_date || '',
    endDate: row.end_date || '',
    active: row.active === true,
    sound: row.sound !== false,
    requireTasks: row.require_tasks === true,
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    scheduleSince: row.schedule_since ? new Date(row.schedule_since).toISOString() : null,
  };
}

/** Valida lo que manda el panel. `branchIds` son las sucursales que existen. */
function readMessage(body, branchIds = []) {
  const title = clean(body?.title, LIMITS.title);
  if (title.length < 3) throw fail('Escribe el título del mensaje');
  const tasks = (Array.isArray(body?.tasks) ? body.tasks : []).map((task) => clean(task, LIMITS.task)).filter(Boolean);
  if (tasks.length > LIMITS.tasks) throw fail(`Puedes poner hasta ${LIMITS.tasks} tareas por mensaje`);
  const note = clean(body?.note, LIMITS.note);
  if (!tasks.length && !note) throw fail('Agrega al menos una tarea o una nota');

  const times = [...new Set((Array.isArray(body?.times) ? body.times : []).map(String))];
  if (!times.length) throw fail('Agrega al menos una hora');
  if (times.some((time) => !validTime(time))) throw fail('Revisa las horas: hay una vacía o incompleta');
  if (times.length > LIMITS.times) throw fail(`Puedes poner hasta ${LIMITS.times} horas por mensaje`);
  const days = [...new Set((Array.isArray(body?.days) ? body.days : []).map(Number))].filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
  if (!days.length) throw fail('Elige al menos un día');

  const wanted = [...new Set((Array.isArray(body?.branches) ? body.branches : []).map(Number))];
  const known = new Set(branchIds.map(Number));
  const branches = wanted.filter((id) => known.has(id));
  // Una lista vacía significa «todas»: perder las elegidas en silencio lo mandaría a quien no toca.
  if (wanted.length && !branches.length) throw fail('Las sucursales elegidas ya no existen. Vuelve a elegirlas.');

  const startDate = body?.startDate ? validDateKey(body.startDate) : '';
  const endDate = body?.endDate ? validDateKey(body.endDate) : '';
  if ((body?.startDate && !startDate) || (body?.endDate && !endDate)) throw fail('Revisa las fechas');
  if (startDate && endDate && startDate > endDate) throw fail('La fecha final debe ser posterior a la inicial');

  return {
    area: AREAS.includes(body?.area) ? body.area : 'aviso',
    title, note, tasks,
    times: times.sort(), days: days.sort(), branches: branches.sort((a, b) => a - b),
    startDate, endDate,
    active: body?.active !== false,
    sound: body?.sound !== false,
    requireTasks: tasks.length > 0 && body?.requireTasks === true,
  };
}

const scheduleOf = (message) => JSON.stringify([message.active, message.times, message.days, message.branches, message.startDate, message.endDate]);
const reaches = (message, branchId) => !message.branches.length || message.branches.includes(Number(branchId) || 0);

/** Horas programadas de un mensaje en un día local, sin contar las anteriores a que se programó o reactivó. */
function slotsOnDate(message, dateKey, timeZone, since = null) {
  if (!message.active || !message.days.includes(weekdayForDateKey(dateKey))) return [];
  if ((message.startDate && dateKey < message.startDate) || (message.endDate && dateKey > message.endDate)) return [];
  const from = Math.max(message.scheduleSince ? floorMinute(message.scheduleSince) : 0, since ? floorMinute(since) : 0);
  return message.times
    .map((time) => ({ key: `${message.id}|${dateKey}|${time}`, at: localDateTimeToDate(dateKey, time, timeZone), manual: false }))
    .filter((slot) => slot.at.getTime() >= from);
}

const manualSlot = (message) => {
  if (!message.sentAt) return null;
  const at = new Date(message.sentAt);
  return { key: `${message.id}|envio|${at.getTime()}`, at, manual: true };
};

/** Lo que una sucursal debe mostrar entre hace tres horas y las próximas 36: así la caja no pregunta a cada rato. */
function dueSlots(messages, { now = new Date(), timeZone, branchId = 0, config = {} }) {
  const from = now.getTime() - KEEP_MINUTES * MINUTE;
  const to = now.getTime() + AHEAD_HOURS * 60 * MINUTE;
  const today = localDateKey(localParts(now, timeZone));
  const dates = [-1, 0, 1, 2].map((offset) => dateKeyAddDays(today, offset));
  const out = [];
  for (const message of messages) {
    if (!reaches(message, branchId)) continue;
    const slots = config.paused ? [] : dates.flatMap((date) => slotsOnDate(message, date, timeZone, config.since));
    const manual = manualSlot(message); // «Enviar ahora» sale aunque el mensaje o el módulo estén apagados.
    if (manual) slots.push(manual);
    for (const slot of slots) {
      if (slot.at.getTime() >= from && slot.at.getTime() <= to) out.push({ ...slot, message });
    }
  }
  return out.sort((a, b) => a.at - b.at || a.message.id - b.message.id);
}

async function listMessages(t) {
  await ensureMessagesSchema(t);
  return (await t.all('SELECT * FROM {s}.pos_messages ORDER BY id')).map(rowToMessage);
}

async function loadConfig(t) {
  let raw = {};
  try { raw = JSON.parse(await getSetting(t, CONFIG_KEY, '{}')) || {}; } catch { /* configuración ilegible: encendido */ }
  return { paused: raw.paused === true, since: raw.since || null };
}

async function savePaused(t, paused) {
  const config = { paused: paused === true, since: new Date().toISOString() };
  await setSetting(t, CONFIG_KEY, JSON.stringify(config));
  return config;
}

const VALUES = (message) => [
  message.area, message.title, message.note, JSON.stringify(message.tasks), JSON.stringify(message.times), JSON.stringify(message.days),
  JSON.stringify(message.branches), message.startDate, message.endDate, message.active, message.sound, message.requireTasks,
];

async function createMessages(t, list, { onlyIfEmpty = false } = {}) {
  await ensureMessagesSchema(t);
  await t.tx(async (tx) => {
    // Candado: dos altas a la vez no rebasan el tope ni duplican los recordatorios sugeridos.
    await tx.run('SELECT pg_advisory_xact_lock(hashtext($1))', [`mensajes-caja:${t.schema}`]);
    const { count } = await tx.get('SELECT COUNT(*)::int AS count FROM {s}.pos_messages');
    if (onlyIfEmpty && count) throw fail('Ya tienes mensajes creados', 409);
    if (count + list.length > LIMITS.messages) throw fail(`Llegaste al máximo de ${LIMITS.messages} mensajes. Borra los que ya no uses.`, 409);
    for (const message of list) {
      await tx.run(
        `INSERT INTO {s}.pos_messages (area,title,note,tasks_json,times_json,days_json,branches_json,start_date,end_date,active,sound,require_tasks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        VALUES(message)
      );
    }
  });
}

async function updateMessage(t, id, build) {
  await ensureMessagesSchema(t);
  await t.tx(async (tx) => {
    const row = await tx.get('SELECT * FROM {s}.pos_messages WHERE id=$1 FOR UPDATE', [id]);
    if (!row) throw fail('Ese mensaje ya no existe', 404);
    const before = rowToMessage(row);
    const next = build(before);
    // Sólo un cambio de horario o destino reinicia desde cuándo cuenta: corregir el texto no.
    const rescheduled = scheduleOf(before) !== scheduleOf(next);
    await tx.run(
      `UPDATE {s}.pos_messages SET area=$1,title=$2,note=$3,tasks_json=$4,times_json=$5,days_json=$6,branches_json=$7,start_date=$8,end_date=$9,
              active=$10,sound=$11,require_tasks=$12,updated_at=now(),schedule_since=CASE WHEN $14::boolean THEN now() ELSE schedule_since END
       WHERE id=$13`,
      [...VALUES(next), id, rescheduled]
    );
  });
}

/** Lo que le toca a esta caja y su usuario todavía no confirma. */
async function dueForCashier(t, { timeZone, branchId, username, now = new Date() }) {
  const [messages, config] = await Promise.all([listMessages(t), loadConfig(t)]);
  const slots = dueSlots(messages, { now, timeZone, branchId, config });
  if (!slots.length) return [];
  const reads = await t.all('SELECT slot_key FROM {s}.pos_message_reads WHERE username=$1 AND slot_key = ANY($2)', [username, slots.map((slot) => slot.key)]);
  const done = new Set(reads.map((row) => row.slot_key));
  return slots.filter((slot) => !done.has(slot.key));
}

async function confirmRead(t, { key, done, timeZone, branchId, username, name, now = new Date() }) {
  const [messages, config] = await Promise.all([listMessages(t), loadConfig(t)]);
  // Quince minutos de gracia: la confirmación pudo quedarse en cola por falta de internet.
  const slot = [now, new Date(now.getTime() - 15 * MINUTE)]
    .flatMap((moment) => dueSlots(messages, { now: moment, timeZone, branchId, config }))
    .find((item) => item.key === key && item.at.getTime() <= now.getTime() + MINUTE);
  if (!slot) throw fail('Ese mensaje cambió o ya no está vigente', 404);
  const { message } = slot;
  const marked = new Set((Array.isArray(done) ? done : []).map(Number).filter((index) => Number.isInteger(index) && index >= 0 && index < message.tasks.length));
  if (message.requireTasks && marked.size < message.tasks.length) throw fail('Marca todas las tareas para terminar');
  await t.run(
    `INSERT INTO {s}.pos_message_reads (slot_key,username,reader_name,message_id,branch_id,due_at,area,title,tasks_total,tasks_done)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (slot_key, username) DO NOTHING`,
    [slot.key, username, clean(name, 80), message.id, Number(branchId) || 0, slot.at, message.area, message.title, message.tasks.length, marked.size]
  );
}

/**
 * Seguimiento de un día: por cada envío, qué sucursal lo confirmó, cuál no y cuál tenía la caja cerrada.
 * Función pura; `sessions` son sólo turnos abiertos por cajeros (el dueño no recibe mensajes).
 */
function buildFollowUp({ messages, reads, sessions, branches, dateKey, timeZone, config = {}, now = new Date() }) {
  const groups = new Map();
  const add = (slot, base) => { if (!groups.has(slot.key)) groups.set(slot.key, { key: slot.key, at: slot.at, manual: slot.manual, reads: [], message: null, ...base }); return groups.get(slot.key); };
  for (const message of messages) {
    const slots = config.paused ? [] : slotsOnDate(message, dateKey, timeZone, config.since);
    const manual = manualSlot(message);
    if (manual && localDateKey(localParts(manual.at, timeZone)) === dateKey) slots.push(manual);
    for (const slot of slots) if (slot.at <= now) add(slot, { area: message.area, title: message.title, message });
  }
  for (const read of reads) {
    const group = add({ key: read.slot_key, at: new Date(read.due_at), manual: read.slot_key.includes('|envio|') }, { area: read.area, title: read.title });
    group.reads.push(read);
  }
  const names = new Map(branches.map((branch) => [Number(branch.id), branch.name]));
  const openAt = (branchId, at) => sessions.some((session) => {
    const opened = new Date(session.opened_at).getTime();
    const closed = session.closed_at ? new Date(session.closed_at).getTime() : Infinity;
    return (Number(session.branch_id) || 0) === branchId && opened <= at + SHOW_MINUTES * MINUTE && closed > at;
  });
  return [...groups.values()].sort((a, b) => b.at - a.at || String(a.key).localeCompare(String(b.key))).map((group) => {
    const at = group.at.getTime();
    const ids = new Set(group.reads.map((read) => Number(read.branch_id) || 0));
    if (group.message) {
      const targets = group.message.branches.length ? group.message.branches : branches.filter((branch) => Number(branch.active) !== 0).map((branch) => Number(branch.id));
      targets.forEach((id) => ids.add(id));
      if (!group.message.branches.length && openAt(0, at)) ids.add(0);
    }
    const rows = [...ids].map((id) => {
      const own = group.reads.filter((read) => (Number(read.branch_id) || 0) === id);
      const status = own.length ? 'read' : !openAt(id, at) ? 'closed' : now.getTime() < at + SHOW_MINUTES * MINUTE ? 'waiting' : 'missing';
      return {
        branchId: id,
        branch: id ? names.get(id) || 'Sucursal eliminada' : 'Caja general',
        status,
        reads: own.map((read) => ({ name: read.reader_name || read.username, at: new Date(read.read_at).toISOString(), done: Number(read.tasks_done), total: Number(read.tasks_total) })),
      };
    }).sort((a, b) => a.branch.localeCompare(b.branch, 'es'));
    return { key: group.key, at: group.at.toISOString(), manual: group.manual, area: group.area, title: group.title, branches: rows };
  });
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
/** Recordatorios para empezar: los de una jornada normal. El de cocina sólo si el negocio prepara alimentos. */
function starterMessages(restaurant) {
  return [
    { area: 'caja', title: 'Deja tu caja en orden', times: ['12:30'], tasks: ['Limpia la caja y el mostrador', 'Acomoda y rellena las bolsitas', 'Limpia tu área de trabajo'] },
    restaurant
      ? { area: 'cocina', title: 'Cocina limpia y segura', times: ['12:30'], tasks: ['Evita el cruce de alimentos: separa crudos y cocidos', 'Limpia la cocina y las superficies', 'Cierne la freidora'] }
      : { area: 'bodega', title: 'Bodega en orden', times: ['12:30'], tasks: ['Acomoda la mercancía', 'Deja libres los pasillos', 'Rellena lo que falte en exhibición'] },
    { area: 'sucursal', title: 'Mantén presentable la sucursal', times: ['16:00'], tasks: ['Revisa pisos, entrada y baños', 'Limpia lo que ve el cliente', 'Saca la basura si ya está llena'] },
    { area: 'cierre', title: 'Antes de cerrar', times: ['20:00'], tasks: ['Deja limpia tu área de trabajo', 'Apaga los equipos que no se usan', 'Revisa que puertas y caja queden seguras'] },
  ].map((message) => readMessage({ ...message, days: EVERY_DAY }));
}

module.exports = {
  AREAS, LIMITS, SHOW_MINUTES, KEEP_MINUTES,
  fail, ensureMessagesSchema, readMessage, listMessages, createMessages, updateMessage, loadConfig, savePaused,
  slotsOnDate, dueSlots, dueForCashier, confirmRead, buildFollowUp, starterMessages,
};
