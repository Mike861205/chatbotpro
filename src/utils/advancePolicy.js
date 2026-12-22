'use strict';

/**
 * Candados de los adelantos de nómina que se dan desde las cajas.
 *
 * Los configura el dueño en Reloj checador → Configurar → "Adelantos de nómina en cajas":
 *  - Alerta: cuando los adelantos acumulados del periodo (quincena, semana o mes) llegan a X % del
 *    sueldo del periodo, la caja ve un aviso con el acumulado antes de registrar el adelanto.
 *  - Límite: si el acumulado pasaría de Y % del sueldo, la caja NO puede registrarlo sola: pide una
 *    autorización. El dueño la ve en el reloj checador, la aprueba y el sistema genera una clave de
 *    un solo uso (no es el NIP del negocio) que él le dicta a la caja.
 *
 * La caja nunca recibe el sueldo ni el porcentaje: sólo los adelantos acumulados.
 * El dueño no pasa por estos candados.
 */
const crypto = require('crypto');
const { money } = require('./costing');
const { normalizeConfig } = require('./timeClock');

const POLICY_KEY = 'payroll_advance_policy_json';
const CLOCK_CONFIG_KEY = 'time_clock_config';
const PERIODS = Object.freeze(['biweekly', 'weekly', 'monthly']);
const PERIOD_DAYS = Object.freeze({ weekly: 7, biweekly: 15, monthly: 30 });
const PERIOD_NAMES = Object.freeze({ biweekly: 'la quincena', weekly: 'la semana', monthly: 'el mes' });

const REQUEST_TTL_MINUTES = 120; // lo que espera una solicitud sin respuesta del dueño
const CODE_TTL_MINUTES = 30;     // lo que vale la clave una vez autorizada
const MAX_CODE_ATTEMPTS = 5;
const MAX_OPEN_REQUESTS = 25;

const DEFAULT_POLICY = Object.freeze({
  enabled: false,
  period: 'biweekly',
  alert_enabled: true,
  alert_percent: 50,
  limit_enabled: true,
  limit_percent: 100,
});

const cents = (value) => Math.round(Number(value || 0) * 100);
const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

function flag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function percent(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(300, Math.max(1, round2(number)));
}

/** Configuración guardada (o enviada por el panel) → política limpia. Un valor dañado = valores de fábrica. */
function normalizePolicy(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw || '{}'); } catch { parsed = {}; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  return {
    enabled: flag(parsed.enabled, DEFAULT_POLICY.enabled),
    period: PERIODS.includes(parsed.period) ? parsed.period : DEFAULT_POLICY.period,
    alert_enabled: flag(parsed.alert_enabled, DEFAULT_POLICY.alert_enabled),
    alert_percent: percent(parsed.alert_percent, DEFAULT_POLICY.alert_percent),
    limit_enabled: flag(parsed.limit_enabled, DEFAULT_POLICY.limit_enabled),
    limit_percent: percent(parsed.limit_percent, DEFAULT_POLICY.limit_percent),
  };
}

/** Lo que manda el panel → `{ error }` o `{ policy }`. */
function validatePolicyInput(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (input.period !== undefined && !PERIODS.includes(input.period)) return { error: 'Elige si el periodo es quincena, semana o mes' };
  for (const key of ['alert_percent', 'limit_percent']) {
    if (input[key] === undefined) continue;
    const number = Number(input[key]);
    if (!Number.isFinite(number) || number < 1 || number > 300) return { error: 'Los porcentajes deben estar entre 1 y 300' };
  }
  const policy = normalizePolicy(input);
  if (policy.alert_enabled && policy.limit_enabled && policy.alert_percent > policy.limit_percent) {
    return { error: 'El porcentaje de la alerta no puede ser mayor que el del límite: la caja nunca vería la alerta' };
  }
  return { policy };
}

/* ── Periodo y sueldo del periodo ── */
const pad = (n) => String(n).padStart(2, '0');

function parseIso(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!match) return null;
  const value = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  return Number.isNaN(value.getTime()) ? null : value;
}

const toIso = (value) => `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;

function addDays(iso, days) {
  const value = parseIso(iso);
  value.setUTCDate(value.getUTCDate() + days);
  return toIso(value);
}

/**
 * Periodo que contiene `dateIso`.
 *  - quincena: 1–15 y 16–fin de mes (calendario);
 *  - semana: desde `weekStartsOn` (0 domingo … 6 sábado);
 *  - mes: del 1 al último día.
 */
function periodRange(dateIso, period = 'biweekly', weekStartsOn = 1) {
  const date = parseIso(dateIso);
  if (!date) return null;
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const ym = `${year}-${pad(month + 1)}`;
  if (period === 'weekly') {
    const start = Number.isInteger(Number(weekStartsOn)) ? ((Number(weekStartsOn) % 7) + 7) % 7 : 1;
    const back = (date.getUTCDay() - start + 7) % 7;
    const from = addDays(dateIso, -back);
    return { from, to: addDays(from, 6) };
  }
  if (period === 'monthly') return { from: `${ym}-01`, to: `${ym}-${pad(lastDay)}` };
  return date.getUTCDate() <= 15
    ? { from: `${ym}-01`, to: `${ym}-15` }
    : { from: `${ym}-16`, to: `${ym}-${pad(lastDay)}` };
}

/**
 * Sueldo que corresponde al periodo vigilado. Misma convención del checador: el sueldo mensual se
 * divide entre 30 días y la quincena son 15 días. 0 si el empleado no tiene sueldo registrado.
 */
function periodSalary(employee, config, period = 'biweekly') {
  const rate = Math.max(0, Number(employee?.pay_rate) || 0);
  if (!(rate > 0)) return 0;
  const days = PERIOD_DAYS[period] || PERIOD_DAYS.biweekly;
  const dailyHours = Number(config?.standard_daily_hours) > 0 ? Number(config.standard_daily_hours) : 8;
  switch (String(employee?.pay_type || 'monthly')) {
    case 'hourly': return round2(rate * dailyHours * days);
    case 'daily': return round2(rate * days);
    case 'weekly': return round2((rate / 7) * days);
    case 'biweekly': return round2((rate / 15) * days);
    case 'monthly':
    default: return round2((rate / 30) * days);
  }
}

/**
 * Decide qué pasa con un adelanto. Pura.
 * `ok`: pasa sin avisos · `alert`: la caja ve el acumulado y confirma · `blocked`: necesita autorización.
 * Sin sueldo registrado no hay con qué comparar y el adelanto pasa (`reason: 'no_salary'`).
 */
function evaluateAdvance({ policy, salary, accumulated, amount }) {
  const total = round2(Number(accumulated || 0) + Number(amount || 0));
  const base = { status: 'ok', total, accumulated: round2(accumulated), amount: round2(amount) };
  if (!policy?.enabled) return { ...base, reason: 'disabled' };
  if (!(Number(salary) > 0)) return { ...base, reason: 'no_salary' };
  const totalCents = cents(total);
  if (policy.limit_enabled && totalCents > Math.round(cents(salary) * policy.limit_percent / 100)) {
    return { ...base, status: 'blocked' };
  }
  if (policy.alert_enabled && totalCents >= Math.round(cents(salary) * policy.alert_percent / 100)) {
    return { ...base, status: 'alert' };
  }
  return base;
}

/* ── Lectura de datos ── */
async function readSetting(t, key) {
  const row = await t.get('SELECT value FROM {s}.settings WHERE key = $1', [key]);
  return row?.value ?? '';
}

async function loadPolicy(t) {
  return normalizePolicy(await readSetting(t, POLICY_KEY));
}

async function loadClockConfig(t) {
  return normalizeConfig(await readSetting(t, CLOCK_CONFIG_KEY));
}

/**
 * Estado de un empleado en el periodo que contiene `date` (hoy si no se da): sueldo del periodo y
 * adelantos acumulados. El gasto manual puede llevar otra fecha, y se juzga en el periodo de esa fecha.
 */
async function advanceStanding(t, { employeeId, timezone, policy, config, date = null }) {
  const employee = await t.get('SELECT id, name, pay_type, pay_rate::float AS pay_rate FROM {s}.employees WHERE id = $1', [employeeId]);
  const day = parseIso(date) ? date
    : (await t.get("SELECT to_char((now() AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS today", [timezone]))?.today || toIso(new Date());
  const range = periodRange(day, policy.period, config?.week_starts_on);
  const sums = await t.get(
    `SELECT COALESCE(SUM(amount), 0)::float AS total, COUNT(*)::int AS count
       FROM {s}.payroll_advances
      WHERE employee_id = $1 AND advance_date BETWEEN $2::date AND $3::date`,
    [employeeId, range.from, range.to]
  );
  return {
    employee,
    range,
    salary: periodSalary(employee, config, policy.period),
    accumulated: money(sums?.total || 0),
    count: Number(sums?.count || 0),
  };
}

/* ── Autorizaciones ── */
const ensured = new Set();

async function ensureAdvanceAuthSchema(t) {
  if (!t?.schema || ensured.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.payroll_advance_authorizations (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL DEFAULT '',
      amount NUMERIC(12,2) NOT NULL,
      accumulated NUMERIC(12,2) NOT NULL DEFAULT 0,
      advance_count INTEGER NOT NULL DEFAULT 0,
      salary NUMERIC(12,2) NOT NULL DEFAULT 0,
      period_kind TEXT NOT NULL DEFAULT 'biweekly',
      period_from DATE,
      period_to DATE,
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      requested_by TEXT NOT NULL DEFAULT '',
      requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      status TEXT NOT NULL DEFAULT 'pending',
      code_hash TEXT,
      approved_by TEXT NOT NULL DEFAULT '',
      approved_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used_at TIMESTAMPTZ,
      used_by TEXT NOT NULL DEFAULT '',
      used_movement_id INTEGER,
      used_source TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_payroll_adv_auth_status ON {s}.payroll_advance_authorizations(status, id DESC);
  `);
  ensured.add(t.schema);
}

const newAuthCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const hashAuthCode = (schema, id, code) => crypto.createHash('sha256').update(`${schema}:${id}:${String(code).trim()}`).digest('hex');

function codeMatches(schema, id, code, storedHash) {
  if (!storedHash || !/^\d{6}$/.test(String(code || '').trim())) return false;
  const given = Buffer.from(hashAuthCode(schema, id, code), 'hex');
  const stored = Buffer.from(String(storedHash), 'hex');
  return given.length === stored.length && crypto.timingSafeEqual(given, stored);
}

/** Estado visible de una solicitud: una pendiente o autorizada que ya venció se ve como vencida. */
function visibleStatus(row) {
  const status = String(row.status || '');
  if ((status === 'pending' || status === 'approved') && new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
  return status;
}

/** La caja pide autorización. Reemplaza lo que esa misma caja ya tenía abierto para ese empleado. */
async function createAuthorizationRequest(t, { employee, amount, standing, policy, session, requestedBy }) {
  return t.tx(async (tx) => {
    await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`advance-auth|${tx.schema}`]);
    const open = await tx.get(
      `SELECT COUNT(*)::int AS count FROM {s}.payroll_advance_authorizations
        WHERE status IN ('pending', 'approved') AND expires_at > now()`
    );
    if (Number(open?.count || 0) >= MAX_OPEN_REQUESTS) {
      throw Object.assign(new Error('Hay demasiadas solicitudes abiertas. Avisa al administrador para que las atienda.'), { statusCode: 429 });
    }
    await tx.run(
      `UPDATE {s}.payroll_advance_authorizations SET status = 'replaced'
        WHERE status IN ('pending', 'approved') AND employee_id = $1 AND requested_by = $2 AND COALESCE(branch_id, 0) = $3`,
      [employee.id, requestedBy, Number(session?.branch_id || 0)]
    );
    return tx.get(
      `INSERT INTO {s}.payroll_advance_authorizations
         (employee_id, employee_name, amount, accumulated, advance_count, salary, period_kind, period_from, period_to,
          branch_id, branch_name, requested_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10, $11, $12, now() + ($13 * interval '1 minute'))
       RETURNING id, expires_at`,
      [employee.id, employee.name, money(amount), standing.accumulated, standing.count, standing.salary, policy.period,
        standing.range.from, standing.range.to, session?.branch_id || null, session?.branch_name || '', requestedBy, REQUEST_TTL_MINUTES]
    );
  });
}

/** El dueño autoriza: se genera la clave (sólo se ve ahora; si se pierde se genera otra). */
async function approveAuthorization(t, id, username) {
  return t.tx(async (tx) => {
    const row = await tx.get('SELECT id, status, expires_at FROM {s}.payroll_advance_authorizations WHERE id = $1 FOR UPDATE', [id]);
    if (!row) throw Object.assign(new Error('Solicitud no encontrada'), { statusCode: 404 });
    const status = visibleStatus(row);
    if (!['pending', 'approved'].includes(status)) {
      const why = { expired: 'La solicitud ya venció', used: 'La clave ya se usó', rejected: 'La solicitud ya fue rechazada', replaced: 'La caja hizo una solicitud más reciente' }[status] || 'La solicitud ya no está abierta';
      throw Object.assign(new Error(why), { statusCode: 409 });
    }
    const code = newAuthCode();
    const updated = await tx.get(
      `UPDATE {s}.payroll_advance_authorizations
          SET status = 'approved', code_hash = $2, approved_by = $3, approved_at = now(), attempts = 0,
              expires_at = now() + ($4 * interval '1 minute')
        WHERE id = $1 RETURNING expires_at`,
      [id, hashAuthCode(tx.schema, id, code), username || '', CODE_TTL_MINUTES]
    );
    return { id, code, expiresAt: updated.expires_at };
  });
}

async function rejectAuthorization(t, id, username) {
  const result = await t.run(
    `UPDATE {s}.payroll_advance_authorizations SET status = 'rejected', code_hash = NULL, approved_by = $2, approved_at = now()
      WHERE id = $1 AND status IN ('pending', 'approved') AND expires_at > now()`,
    [id, username || '']
  );
  return Number(result?.rowCount ?? result?.changes ?? 0) > 0;
}

/**
 * Valida la clave que dictó el dueño para ESTE adelanto (mismo empleado, monto igual o menor, misma sucursal)
 * y la deja usada, todo dentro de la transacción del movimiento. Un intento fallido suma al contador de la
 * solicitud (máximo 5) y como la transacción sigue su curso, el intento queda guardado.
 */
async function consumeAuthorization(tx, { id, code, employeeId, amount, branchId, username }) {
  const row = await tx.get('SELECT * FROM {s}.payroll_advance_authorizations WHERE id = $1 FOR UPDATE', [id]);
  const fail = (error, status = 403) => ({ ok: false, error, status });
  if (!row || row.requested_by !== username) return fail('La solicitud de autorización no existe. Pide una nueva al administrador.', 404);
  const status = visibleStatus(row);
  if (status === 'pending') return fail('El administrador todavía no autoriza esta solicitud.', 409);
  if (status === 'rejected') return fail('El administrador rechazó esta solicitud.', 403);
  if (status === 'used') return fail('Esa clave ya se usó. Pide una nueva autorización.', 409);
  if (status !== 'approved') return fail('La autorización venció o fue reemplazada. Pide una nueva.', 409);
  if (Number(row.attempts) >= MAX_CODE_ATTEMPTS) return fail('Se agotaron los intentos de esta clave. Pide una nueva autorización.', 429);
  if (!codeMatches(tx.schema, id, code, row.code_hash)) {
    await tx.run('UPDATE {s}.payroll_advance_authorizations SET attempts = attempts + 1 WHERE id = $1', [id]);
    const left = MAX_CODE_ATTEMPTS - Number(row.attempts) - 1;
    return fail(left > 0 ? `Clave incorrecta. Te quedan ${left} intento${left === 1 ? '' : 's'}.` : 'Clave incorrecta. Se agotaron los intentos; pide una nueva autorización.');
  }
  if (Number(row.employee_id) !== Number(employeeId) || cents(amount) > cents(row.amount)
    || Number(row.branch_id || 0) !== Number(branchId || 0)) {
    return fail('Esta clave se autorizó para otro empleado, otro monto u otra sucursal.');
  }
  await tx.run(
    `UPDATE {s}.payroll_advance_authorizations SET status = 'used', used_at = now(), used_by = $2, code_hash = NULL WHERE id = $1`,
    [id, username || '']
  );
  return { ok: true, id };
}

async function markAuthorizationMovement(tx, id, movementId, source) {
  await tx.run('UPDATE {s}.payroll_advance_authorizations SET used_movement_id = $2, used_source = $3 WHERE id = $1', [id, movementId, source]);
}

/** Lo único que la caja puede ver de un adelanto vigilado: acumulados, nunca sueldo ni porcentaje. */
function cashierAdvanceView(status, employee, verdict, standing, period) {
  return {
    status,
    employeeName: employee.name,
    accumulated: verdict.accumulated,
    amount: verdict.amount,
    total: verdict.total,
    count: standing.count,
    periodName: PERIOD_NAMES[period] || PERIOD_NAMES.biweekly,
  };
}

/**
 * Candado de un adelanto. Se llama DENTRO de la transacción que lo registra (caja o Gastos).
 * Devuelve `{ pass: true, authorizationId? }` o `{ stop: { status, body } }` con lo que la pantalla debe mostrar.
 * El dueño y los negocios sin la regla encendida pasan siempre.
 */
async function gateAdvance(tx, { user, employee, amount, timezone, branchId, date = null, ack = false, authId = null, authCode = '' }) {
  if (!employee || user?.role === 'owner') return { pass: true };
  const policy = await loadPolicy(tx);
  if (!policy.enabled) return { pass: true };
  // Dos cajas dándole adelantos al mismo empleado a la vez se serializan: ninguna se salta el límite.
  await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`advance|${tx.schema}|${employee.id}`]);
  const config = await loadClockConfig(tx);
  const standing = await advanceStanding(tx, { employeeId: employee.id, timezone, policy, config, date });
  const verdict = evaluateAdvance({ policy, salary: standing.salary, accumulated: standing.accumulated, amount });
  if (verdict.status === 'ok') return { pass: true };

  const period = PERIOD_NAMES[policy.period];
  if (verdict.status === 'alert') {
    if (ack) return { pass: true };
    return { stop: { status: 409, body: {
      error: `Revisa los adelantos acumulados de ${employee.name} en ${period} y confirma para registrarlo.`,
      advance: cashierAdvanceView('alert', employee, verdict, standing, policy.period),
    } } };
  }
  const view = cashierAdvanceView('blocked', employee, verdict, standing, policy.period);
  if (!authId || !authCode) {
    return { stop: { status: 409, body: {
      error: `Este adelanto de ${employee.name} necesita la autorización del administrador.`,
      advance: view,
    } } };
  }
  const used = await consumeAuthorization(tx, { id: Number(authId), code: authCode, employeeId: employee.id, amount, branchId, username: user.username });
  if (!used.ok) return { stop: { status: used.status, body: { error: used.error, advance: { ...view, authError: true } } } };
  return { pass: true, authorizationId: used.id };
}

module.exports = {
  POLICY_KEY,
  PERIODS,
  PERIOD_DAYS,
  CODE_TTL_MINUTES,
  REQUEST_TTL_MINUTES,
  MAX_CODE_ATTEMPTS,
  DEFAULT_POLICY,
  normalizePolicy,
  validatePolicyInput,
  parseIso,
  periodRange,
  periodSalary,
  evaluateAdvance,
  loadPolicy,
  loadClockConfig,
  advanceStanding,
  ensureAdvanceAuthSchema,
  newAuthCode,
  hashAuthCode,
  codeMatches,
  visibleStatus,
  createAuthorizationRequest,
  approveAuthorization,
  rejectAuthorization,
  consumeAuthorization,
  markAuthorizationMovement,
  gateAdvance,
};
