'use strict';

/* Gastos externos: lo que el negocio paga fuera de las cajas y del módulo Gastos
   (contador, IMSS, impuestos, publicidad, comisiones bancarias…).

   Una sola tabla con dos orígenes:
   - 'manual': se capturan en Ventas → Ventas por sucursal.
   - 'bancos': Bancos (FinControl) envía los gastos que se capturaron A MANO en Bancos y las
     comisiones de "Conciliar depósitos" (con su periodo, tipo y plataforma, ver utils/commissions). Lo que Bancos recibió de ChatbotPro (cortes y gastos)
     NO viene: ya está aquí y se contaría dos veces. Las categorías que en Bancos se marcan como
     "costo" SÍ vienen (casi todas lo están: Gastos generales, Publicidad, Telmex, Sigma…); qué cuenta
     lo decide el dueño por cuenta o gasto por gasto, abajo.
     Bancos manda la foto completa desde su fecha "Importar desde" y aquí se reemplaza tal cual,
     así lo que se edita o borra en Bancos se refleja en el siguiente envío. Junto con ella manda el
     catálogo de TODAS sus cuentas (aunque no tengan gastos) para poder decidir cuáles cuentan.

   Sólo restan en la subpestaña "Ventas por sucursal" (Utilidad operativa − Gastos externos −
   Comisiones = Utilidad final); el estado de resultados principal de Ventas no los incluye. Las
   comisiones de plataformas y terminales (kind='commission') también se pueden conciliar aquí.

   Qué cuenta de lo que manda Bancos lo decide el dueño AQUÍ, sin tocar Bancos:
   - por cuenta de Bancos (settings `bancos_external_accounts_json`): p. ej. EFECTIVO PRINCIPAL es la
     cuenta de las cajas y sus gastos no cuentan; MIKE y DIANA sí. Una cuenta sin decisión cuenta.
   - gasto por gasto ("Quitar de ChatbotPro"): tabla `external_expense_exclusions`, ligada a la
     referencia de Bancos (`source_ref`), así sobrevive a cada foto nueva (los ids cambian).
   Lo que no cuenta se sigue guardando y se ve en la lista; sólo deja de restar. */

const crypto = require('crypto');
const { money } = require('./costing');
const { normalizeReconInfo } = require('./commissions');

const ensuredSchemas = new Set();
const MAX_BANCOS_ROWS = 3000;
const KINDS = new Set(['expense', 'commission']);
const ORIGINS = new Set(['movement', 'foreign', 'statement', 'reconciliation']);
const PAYMENT_METHODS = { transfer: 'Transferencia', card: 'Tarjeta', cash: 'Efectivo', other: 'Otro' };
const SETTINGS = {
  hash: 'bancos_external_hash',
  syncedAt: 'bancos_external_synced_at',
  count: 'bancos_external_count',
  from: 'bancos_external_from',
  accounts: 'bancos_external_accounts_json',
  catalog: 'bancos_external_catalog_json',
};
const MAX_ACCOUNT_RULES = 200;
const MAX_CATALOG_ACCOUNTS = 200;
const ACCOUNT_TYPES = { CASH: 'Efectivo', BANK: 'Banco', CREDIT_CARD: 'Tarjeta de crédito' };
const REF_PATTERN = /^[a-z]{2,4}:[A-Za-z0-9_-]{1,64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

async function ensureExternalExpensesSchema(t) {
  if (!t?.schema || ensuredSchemas.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.external_expenses (
      id SERIAL PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'manual',
      source_ref TEXT,
      kind TEXT NOT NULL DEFAULT 'expense',
      origin TEXT NOT NULL DEFAULT '',
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      expense_date DATE NOT NULL,
      concept TEXT NOT NULL,
      category_name TEXT NOT NULL DEFAULT '',
      payment_method TEXT NOT NULL DEFAULT '',
      account_name TEXT NOT NULL DEFAULT '',
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      request_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_external_expenses_date ON {s}.external_expenses(expense_date);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_external_expenses_ref ON {s}.external_expenses(source, source_ref) WHERE source_ref IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_external_expenses_request ON {s}.external_expenses(request_id) WHERE request_id IS NOT NULL;
    -- Un gasto manual repartido entre varias sucursales es un renglón por sucursal con el mismo
    -- split_group: así cada sucursal suma su parte sin cambiar los reportes.
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS split_group TEXT;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS split_mode TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS split_total NUMERIC(14,2);
    CREATE INDEX IF NOT EXISTS idx_external_expenses_split ON {s}.external_expenses(split_group) WHERE split_group IS NOT NULL;
    -- Conciliación de la que nace una comisión: periodo, tipo y plataforma. recon_gross y
    -- recon_deposit sólo se llenan en las conciliadas aquí.
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recon_group TEXT;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recon_kind TEXT;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recon_flow TEXT;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS period_from DATE;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS period_to DATE;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recon_gross NUMERIC(14,2);
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recon_deposit NUMERIC(14,2);
    CREATE INDEX IF NOT EXISTS idx_external_expenses_period ON {s}.external_expenses(period_to) WHERE period_from IS NOT NULL;
    -- Hora original del movimiento (cuando Bancos la envía o al capturar a mano) y hora exacta en que
    -- sincronizó con Bancos, para distinguir el instante del gasto frente a la sincronización API.
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS recorded_time TEXT NOT NULL DEFAULT '';
    ALTER TABLE {s}.external_expenses ADD COLUMN IF NOT EXISTS synced_at TIMESTAMPTZ;
    -- Gastos de Bancos que el dueño quitó de ChatbotPro. Va aparte porque cada foto de Bancos
    -- borra y vuelve a crear sus renglones; la referencia de Bancos es lo que no cambia.
    CREATE TABLE IF NOT EXISTS {s}.external_expense_exclusions (
      source TEXT NOT NULL DEFAULT 'bancos',
      source_ref TEXT NOT NULL,
      concept TEXT NOT NULL DEFAULT '',
      amount NUMERIC(14,2),
      expense_date DATE,
      excluded_by TEXT NOT NULL DEFAULT '',
      excluded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (source, source_ref)
    );
  `);
  ensuredSchemas.add(t.schema);
}

function isIsoDate(value) {
  if (!ISO_DATE.test(String(value || ''))) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function cleanText(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Hora opcional HH:MM (o HH:MM:SS → HH:MM); cadena vacía si no es válida. */
function normalizeOptionalTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(String(value ?? '').trim());
  return match ? `${match[1]}:${match[2]}` : '';
}

/** Instante ISO opcional enviado por Bancos (recordedAt, createdAt, timestamp o datetime). */
function normalizeOptionalTimestamp(raw) {
  const candidate = raw?.recordedAt ?? raw?.createdAt ?? raw?.timestamp ?? raw?.datetime ?? '';
  const text = String(candidate ?? '').trim();
  if (!text || (!text.includes('T') && !text.includes(':'))) return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  const year = parsed.getUTCFullYear();
  if (year < 2000 || year > 2100) return null;
  return parsed.toISOString();
}

/**
 * Valida la foto que manda Bancos. `branchIds`: ids de sucursales que existen en ChatbotPro.
 * Un renglón inválido se descarta (se cuenta en `skipped`) para no frenar los demás.
 * Devuelve `{ error }` sólo si la foto completa no se puede aceptar.
 */
function normalizeBancosSnapshot(body, branchIds) {
  const from = String(body?.from || '');
  if (!isIsoDate(from)) return { error: 'Indica la fecha de inicio (from) como AAAA-MM-DD' };
  const list = Array.isArray(body?.expenses) ? body.expenses : null;
  if (!list) return { error: 'Falta la lista de gastos (expenses)' };
  if (list.length > MAX_BANCOS_ROWS) return { error: `Máximo ${MAX_BANCOS_ROWS} gastos por envío` };
  const byRef = new Map();
  let skipped = 0;
  // El catálogo de cuentas es opcional: un Bancos viejo no lo manda y entonces no se toca el que ya hay.
  const accounts = Array.isArray(body?.accounts) ? normalizeAccountCatalog(body.accounts) : null;
  for (const raw of list) {
    const ref = String(raw?.ref || '');
    const date = String(raw?.date || '');
    const amount = money(Number(raw?.amount));
    if (!REF_PATTERN.test(ref) || !isIsoDate(date) || date < from || !(amount > 0) || amount > 1e10) { skipped++; continue; }
    const branchKey = Number.parseInt(String(raw?.branchKey ?? ''), 10);
    const branchId = Number.isSafeInteger(branchKey) && branchKey > 0 && branchIds.has(branchKey) ? branchKey : null;
    const category = cleanText(raw?.category, 80);
    const kind = KINDS.has(raw?.kind) ? raw.kind : 'expense';
    // Sólo una comisión trae conciliación; un Bancos sin actualizar no la manda y queda vacía.
    const recon = kind === 'commission' ? normalizeReconInfo(raw?.recon) : null;
    const recordedAt = normalizeOptionalTimestamp(raw);
    const recordedTime = normalizeOptionalTime(raw?.time ?? raw?.recordedTime ?? raw?.createdTime);
    byRef.set(ref, {
      ref,
      date,
      branchId,
      branchName: branchId ? cleanText(raw?.branchName, 120) : '',
      concept: cleanText(raw?.concept, 160) || category || (kind === 'commission' ? 'Comisiones' : 'Gasto registrado en Bancos'),
      category,
      account: cleanText(raw?.account, 120),
      kind,
      origin: ORIGINS.has(raw?.origin) ? raw.origin : 'movement',
      amount,
      notes: cleanText(raw?.notes, 240),
      reconGroup: recon?.group ?? null,
      reconKind: recon?.kind ?? null,
      reconFlow: recon?.flow ?? null,
      periodFrom: recon?.from ?? null,
      periodTo: recon?.to ?? null,
      recordedAt,
      recordedTime,
    });
  }
  const rows = [...byRef.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return { from, rows, skipped, accounts };
}

/** Cuentas de Bancos tal como llegan → lista limpia sin repetidas (por nombre, sin mayúsculas ni espacios de más). */
function normalizeAccountCatalog(list) {
  const byKey = new Map();
  for (const raw of list.slice(0, MAX_CATALOG_ACCOUNTS)) {
    const name = cleanText(raw?.name, 120);
    if (!name) continue;
    const type = Object.hasOwn(ACCOUNT_TYPES, raw?.type) ? raw.type : '';
    byKey.set(accountKey(name), { name, type, active: raw?.active !== false });
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

/** Catálogo guardado → lista de `{ name, type, active }`. Un valor dañado se toma como "sin catálogo". */
function parseAccountCatalog(raw) {
  let parsed;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw; } catch { return []; }
  return normalizeAccountCatalog(Array.isArray(parsed?.accounts) ? parsed.accounts : []);
}

function accountCatalogJson(accounts) {
  return JSON.stringify({ version: 1, accounts });
}

function accountTypeLabel(type) {
  return ACCOUNT_TYPES[type] || '';
}

/** Huella de la foto: si Bancos manda lo mismo que la vez anterior no se reescribe nada. */
function snapshotHash(from, rows) {
  return crypto.createHash('sha256').update(JSON.stringify([from, rows])).digest('hex');
}

/** Reemplaza todos los gastos de Bancos por la foto recibida (dentro de la transacción `tx`). */
async function replaceBancosExpenses(tx, rows, syncedAtIso = new Date().toISOString()) {
  const previous = typeof tx.all === 'function'
    ? await tx.all(
      `SELECT source_ref, created_at, recorded_at, recorded_time, synced_at,
              to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
              amount::float AS amount, concept, category_name, account_name
       FROM {s}.external_expenses WHERE source = 'bancos'`
    )
    : [];
  const prevByRef = new Map((previous || []).map((item) => [item.source_ref, item]));
  await tx.run("DELETE FROM {s}.external_expenses WHERE source = 'bancos'");
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500).map((row) => {
      const prev = prevByRef.get(row.ref);
      const unchangedRow = Boolean(
        prev
        && prev.expense_date === row.date
        && money(prev.amount) === money(row.amount)
        && prev.concept === row.concept
        && (prev.category_name || '') === (row.category || '')
        && (prev.account_name || '') === (row.account || '')
      );
      const prevCreated = prev?.created_at ? new Date(prev.created_at).toISOString() : null;
      const prevRecorded = prev?.recorded_at ? new Date(prev.recorded_at).toISOString() : null;
      const prevSynced = prev?.synced_at ? new Date(prev.synced_at).toISOString() : prevCreated;
      return {
        ...row,
        createdAt: prevCreated || syncedAtIso,
        recordedAt: row.recordedAt || prevRecorded || null,
        recordedTime: row.recordedTime || prev?.recorded_time || '',
        syncedAt: (unchangedRow && prevSynced) ? prevSynced : syncedAtIso,
      };
    });
    const column = (key) => batch.map((row) => row[key]);
    await tx.run(
      `INSERT INTO {s}.external_expenses
         (source, source_ref, kind, origin, branch_id, branch_name, expense_date, concept, category_name,
          payment_method, account_name, amount, notes, created_by, recon_group, recon_kind, recon_flow,
          period_from, period_to, created_at, recorded_at, recorded_time, synced_at)
       SELECT 'bancos', ref, kind, origin, branch_id, branch_name, expense_date, concept, category,
              '', account, amount, notes, 'Bancos', recon_group, recon_kind, recon_flow,
              period_from, period_to, created_at, recorded_at, recorded_time, synced_at
       FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::text[], $6::date[], $7::text[], $8::text[],
                   $9::text[], $10::numeric[], $11::text[], $12::text[], $13::text[], $14::text[], $15::date[], $16::date[],
                   $17::timestamptz[], $18::timestamptz[], $19::text[], $20::timestamptz[])
         AS x(ref, kind, origin, branch_id, branch_name, expense_date, concept, category, account, amount, notes,
              recon_group, recon_kind, recon_flow, period_from, period_to, created_at, recorded_at, recorded_time, synced_at)`,
      [
        column('ref'), column('kind'), column('origin'), column('branchId'), column('branchName'), column('date'),
        column('concept'), column('category'), column('account'), column('amount'), column('notes'),
        column('reconGroup'), column('reconKind'), column('reconFlow'), column('periodFrom'), column('periodTo'),
        column('createdAt'), column('recordedAt'), column('recordedTime'), column('syncedAt'),
      ]
    );
  }
}

/* ── Cuentas de Bancos que cuentan en ChatbotPro ──
   La regla se guarda por nombre de cuenta (en Bancos el nombre es único por negocio). Los gastos
   foráneos y las partidas del estado de resultados no tienen cuenta: su "cuenta" es '' (Sin cuenta)
   y también se puede apagar. */
const NO_ACCOUNT_LABEL = 'Sin cuenta (foráneos y estado de resultados)';

/** Llave para comparar nombres de cuenta: sin espacios de más y sin distinguir mayúsculas. */
function accountKey(name) {
  return cleanText(name, 120).toLocaleUpperCase('es-MX');
}

function isBancosRef(ref) {
  return REF_PATTERN.test(String(ref || ''));
}

/** Configuración guardada → Map(llave → { name, counts }). Un valor dañado se toma como "sin reglas". */
function parseAccountRules(raw) {
  const rules = new Map();
  let parsed;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw; } catch { return rules; }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  for (const item of list.slice(0, MAX_ACCOUNT_RULES)) {
    if (!item || typeof item !== 'object' || typeof item.counts !== 'boolean') continue;
    const name = cleanText(item.name, 120);
    rules.set(accountKey(name), { name, counts: item.counts });
  }
  return rules;
}

/** Lo que manda el panel → `{ error }` o `{ rules, json }` listo para guardar. */
function normalizeAccountRules(body) {
  const list = Array.isArray(body?.accounts) ? body.accounts : null;
  if (!list) return { error: 'Falta la lista de cuentas' };
  if (list.length > MAX_ACCOUNT_RULES) return { error: `Máximo ${MAX_ACCOUNT_RULES} cuentas` };
  const rules = new Map();
  for (const item of list) {
    if (typeof item?.counts !== 'boolean') return { error: 'Indica para cada cuenta si sus gastos cuentan o no' };
    const name = cleanText(item.name, 120);
    rules.set(accountKey(name), { name, counts: item.counts });
  }
  const accounts = [...rules.values()].sort((a, b) => a.name.localeCompare(b.name, 'es'));
  return { rules, json: JSON.stringify({ version: 1, accounts }) };
}

/** ¿Los gastos de esta cuenta restan aquí? Una cuenta sin decisión cuenta (como siempre). */
function accountCounts(rules, name) {
  const rule = rules.get(accountKey(name));
  return rule ? rule.counts : true;
}

/** Nombres tal como están guardados cuyos gastos NO cuentan, para `account_name = ANY($n)`. */
function excludedAccountNames(rules, names) {
  return [...new Set(names.map((name) => String(name ?? '')))].filter((name) => !accountCounts(rules, name));
}

function accountLabel(name) {
  return cleanText(name, 120) || NO_ACCOUNT_LABEL;
}

const MAX_SPLIT_BRANCHES = 50;
const SPLIT_MODES = new Set(['equal', 'custom']);

/** Reparte `total` en `count` partes iguales al centavo; los centavos sobrantes van a las primeras. */
function splitEqually(total, count) {
  const cents = Math.round(Number(total) * 100);
  const base = Math.floor(cents / count);
  const extra = cents - base * count;
  return Array.from({ length: count }, (_, i) => (base + (i < extra ? 1 : 0)) / 100);
}

function parseBranchKey(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key || key === 'general') return { id: null };
  const id = Number.parseInt(key, 10);
  if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== key) return { error: true };
  return { id };
}

/**
 * Datos del formulario manual. Devuelve `{ error }` o el gasto limpio con su reparto:
 * `allocations` = [{ branchId (null = sin sucursal), amount }], que suman exactamente `amount`.
 * `branches` (lista) reparte el gasto entre varias sucursales; `branch` (uno) se sigue aceptando.
 * "Sin sucursal" es un gasto general: no se combina con sucursales.
 */
function parseManualExternalExpense(body = {}) {
  const date = String(body.date || '');
  if (!isIsoDate(date)) return { error: 'Selecciona una fecha válida' };
  const concept = cleanText(body.concept, 160);
  if (concept.length < 2) return { error: 'Escribe el concepto del gasto' };
  const amount = money(Number(body.amount));
  if (!(amount > 0) || amount > 1e10) return { error: 'El gasto debe ser mayor a cero' };

  const rawBranches = Array.isArray(body.branches) && body.branches.length ? body.branches : [body.branch ?? 'general'];
  if (rawBranches.length > MAX_SPLIT_BRANCHES) return { error: `Máximo ${MAX_SPLIT_BRANCHES} sucursales por gasto` };
  const branchIds = [];
  for (const raw of rawBranches) {
    const parsed = parseBranchKey(raw);
    if (parsed.error) return { error: 'La sucursal no es válida' };
    if (!branchIds.includes(parsed.id)) branchIds.push(parsed.id);
  }
  if (branchIds.length > 1 && branchIds.includes(null)) {
    return { error: 'Un gasto general (sin sucursal) no se reparte: elige sólo sucursales o sólo "Sin sucursal"' };
  }

  let splitMode = '';
  let allocations;
  if (branchIds.length === 1) {
    allocations = [{ branchId: branchIds[0], amount }];
  } else {
    splitMode = SPLIT_MODES.has(body.split) ? body.split : 'equal';
    if (splitMode === 'equal') {
      if (Math.round(amount * 100) < branchIds.length) return { error: 'El monto es muy chico para repartirlo entre esas sucursales' };
      const parts = splitEqually(amount, branchIds.length);
      allocations = branchIds.map((branchId, i) => ({ branchId, amount: parts[i] }));
    } else {
      const given = new Map();
      for (const item of Array.isArray(body.allocations) ? body.allocations : []) {
        const parsed = parseBranchKey(item?.branch);
        if (parsed.error || parsed.id === null) return { error: 'La sucursal de un monto repartido no es válida' };
        given.set(parsed.id, money(Number(item?.amount)));
      }
      allocations = branchIds.map((branchId) => ({ branchId, amount: given.get(branchId) ?? 0 }));
      if (allocations.some((item) => !(item.amount > 0))) return { error: 'Cada sucursal del reparto debe llevar un monto mayor a cero' };
      const sum = money(allocations.reduce((acc, item) => acc + item.amount, 0));
      if (Math.round(sum * 100) !== Math.round(amount * 100)) {
        return { error: `Los montos por sucursal suman ${sum.toFixed(2)} y el gasto es de ${amount.toFixed(2)}: deben coincidir` };
      }
    }
  }

  const rawTime = String(body.time ?? '').trim();
  const time = rawTime ? normalizeOptionalTime(rawTime) : '';
  if (rawTime && !time) return { error: 'Selecciona una hora válida (HH:MM)' };

  const paymentMethod = Object.hasOwn(PAYMENT_METHODS, body.paymentMethod) ? body.paymentMethod : 'transfer';
  return {
    date,
    time,
    concept,
    amount,
    branchId: allocations[0].branchId,
    allocations,
    splitMode,
    category: cleanText(body.category, 80),
    paymentMethod,
    notes: cleanText(body.notes, 240),
  };
}

module.exports = {
  MAX_BANCOS_ROWS,
  PAYMENT_METHODS,
  SETTINGS,
  ensureExternalExpensesSchema,
  normalizeBancosSnapshot,
  normalizeOptionalTime,
  normalizeOptionalTimestamp,
  normalizeAccountCatalog,
  parseAccountCatalog,
  accountCatalogJson,
  accountTypeLabel,
  snapshotHash,
  replaceBancosExpenses,
  parseManualExternalExpense,
  splitEqually,
  cleanText,
  isIsoDate,
  NO_ACCOUNT_LABEL,
  accountKey,
  accountLabel,
  isBancosRef,
  parseAccountRules,
  normalizeAccountRules,
  accountCounts,
  excludedAccountNames,
};
