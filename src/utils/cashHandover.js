'use strict';

/**
 * Entrega de caja: quien abre ve con cuánto se cerró el turno anterior y firma con su nombre si recibe
 * esa cantidad o declara otra. No bloquea la apertura: la diferencia queda registrada en Cortes.
 */
const { onDataWrite } = require('../db');
const { emptyShiftSql } = require('./cutsKardex');

const badRequest = (message, status = 400, errorCode) => Object.assign(new Error(message), { statusCode: status, errorCode });

// La tabla se crea al primer uso (no en createTenantSchema) para no re-migrar todos los negocios al desplegar.
const ready = new Set();
onDataWrite((change) => { for (const schema of change.droppedSchemas || []) ready.delete(schema); });

async function ensureHandoverSchema(t) {
  if (ready.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.pos_handovers (
      session_id INTEGER PRIMARY KEY REFERENCES {s}.pos_sessions(id) ON DELETE CASCADE,
      received_by TEXT NOT NULL,
      prev_session_id INTEGER NOT NULL,
      prev_amount NUMERIC(12,2) NOT NULL,
      accepted BOOLEAN NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  ready.add(t.schema);
}

/** Lo que se contó al cerrar el turno anterior de la sucursal (0 = caja general), o null si no hay con qué comparar. */
async function loadHandoverReference(t, branchId, timeZone) {
  const row = await t.get(
    `SELECT s.id, s.status, s.closing_amount::float AS closing_amount, s.closed_by, s.branch_name,
            to_char(s.closed_at AT TIME ZONE '${timeZone}', 'DD Mon YYYY, HH24:MI') AS closed_at
     FROM {s}.pos_sessions s
     WHERE COALESCE(s.branch_id, 0) = $1 AND NOT ${emptyShiftSql('s')}
     ORDER BY s.opened_at DESC, s.id DESC LIMIT 1`,
    [Number(branchId) || 0]
  );
  if (!row || row.status !== 'closed' || row.closing_amount == null) return null;
  return {
    sessionId: Number(row.id),
    amount: Number(row.closing_amount),
    closedBy: row.closed_by || '',
    closedAt: row.closed_at || '',
    branchName: row.branch_name || '',
  };
}

/** Valida la firma de quien recibe. El importe anterior sale del servidor, nunca de lo que mande la pantalla. */
function readHandover(body, reference, maxAmount) {
  const receivedBy = String(body?.receivedBy || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const prevSessionId = Number(body?.prevSessionId || 0);
  if (!prevSessionId) throw badRequest('Antes de abrir hay que recibir la caja. Si no ves esa ventana, recarga la página (Ctrl+F5).');
  if (prevSessionId !== reference.sessionId) throw badRequest('El cierre anterior cambió. Revisa de nuevo la cantidad.', 409, 'HANDOVER_CHANGED');
  if ((receivedBy.match(/\p{L}/gu) || []).length < 3) throw badRequest('Escribe tu nombre para recibir la caja');
  const raw = body?.openingAmount;
  const openingAmount = Math.round(Number(raw) * 100) / 100;
  if (raw === '' || raw === null || raw === undefined || !Number.isFinite(openingAmount) || openingAmount < 0 || openingAmount > maxAmount) {
    throw badRequest('Escribe cuánto efectivo hay en la caja');
  }
  return {
    receivedBy,
    openingAmount,
    accepted: Math.abs(openingAmount - reference.amount) < 0.01,
    note: String(body?.handoverNote || '').replace(/\s+/g, ' ').trim().slice(0, 240),
  };
}

async function saveHandover(t, sessionId, reference, handover) {
  await t.run(
    `INSERT INTO {s}.pos_handovers (session_id, received_by, prev_session_id, prev_amount, accepted, note)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [sessionId, handover.receivedBy, reference.sessionId, reference.amount, handover.accepted, handover.accepted ? '' : handover.note]
  );
}

module.exports = { ensureHandoverSchema, loadHandoverReference, readHandover, saveHandover };
