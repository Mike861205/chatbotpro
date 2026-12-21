// Control de impresiones: cada ticket, comanda o ronda sale impreso una sola vez.
// Las copias adicionales se permiten si el negocio las habilita (libres) o si pide
// el NIP para reimprimir (cada copia con el NIP), y quedan registradas en la
// bitácora de auditoría de ventas (kárdex de reimpresiones).
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { onDataWrite } = require('../db');

const DOC_TYPES = new Set(['sale', 'comanda', 'round']);
const SOURCES = new Set(['cobro', 'historial', 'credito', 'autoservicio', 'mesa', 'pedidos', 'pos', 'chatbot']);
const LIMIT_MESSAGE = 'Máximo una impresión por ticket';

const ensuredSchemas = new Set();
onDataWrite((change) => {
  for (const schema of change.droppedSchemas || []) ensuredSchemas.delete(schema);
});

// Se crea al primer uso (no en createTenantSchema) para no re-migrar todos los
// negocios durante un despliegue.
async function ensureTicketPrintSchema(t) {
  if (t?.schema && ensuredSchemas.has(t.schema)) return;
  await t.run(`
    CREATE TABLE IF NOT EXISTS {s}.ticket_prints (
      doc_type TEXT NOT NULL,
      ref_id INTEGER NOT NULL,
      version TEXT NOT NULL,
      print_count INTEGER NOT NULL DEFAULT 1,
      first_printed_by TEXT NOT NULL DEFAULT '',
      first_printed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_printed_by TEXT NOT NULL DEFAULT '',
      last_printed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (doc_type, ref_id, version)
    );
  `);
  if (t?.schema) ensuredSchemas.add(t.schema);
}

function failure(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function parseItems(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// La versión identifica el contenido del documento. Si la venta o la ronda se
// corrige (o un crédito se liquida) es un documento nuevo con derecho a un
// original. Cambiar el medio de pago NO cambia la versión.
function documentVersion(docType, doc) {
  const items = parseItems(doc.items).map((item) => {
    const line = [item.id ?? null, String(item.name || ''), Number(item.qty || 0)];
    if (docType === 'sale') line.push(Number(item.price || 0).toFixed(2));
    return line;
  });
  const parts = [new Date(doc.created_at || 0).toISOString(), items];
  if (docType === 'sale') {
    const pending = doc.status === 'pendiente_cobro' || doc.payment_status === 'pending';
    parts.push(Number(doc.total || 0).toFixed(2), pending ? 'pending' : 'final');
  }
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

async function loadDocument(t, docType, refId) {
  if (docType === 'round') {
    return t.get(
      `SELECT tr.items, tr.subtotal::float AS total, tr.round_number, tr.created_at, tr.account_id,
              NULLIF(ta.branch_id, 0) AS branch_id, ta.table_number
       FROM {s}.table_rounds tr JOIN {s}.table_accounts ta ON ta.id = tr.account_id
       WHERE tr.id = $1`,
      [refId]
    );
  }
  return t.get(
    `SELECT items, total::float AS total, status, payment_status, created_at, pos_session_id,
            COALESCE(service_branch_id, pickup_branch_id) AS branch_id
     FROM {s}.orders WHERE id = $1`,
    [refId]
  );
}

async function loadPrintPolicy(t) {
  const rows = await t.all('SELECT key, value FROM {s}.settings WHERE key = ANY($1::text[])', [
    ['pos_reprint_enabled', 'pos_reprint_require_pin', 'pos_authorization_pin_hash'],
  ]);
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  return {
    enabled: values.pos_reprint_enabled === '1',
    requirePin: values.pos_reprint_require_pin === '1',
    pinHash: values.pos_authorization_pin_hash || '',
  };
}

/**
 * ¿Se pueden sacar copias? Con "Permitir reimprimir" las copias son libres; con
 * "Solicitar NIP para reimprimir" cada copia sale sólo con el NIP del negocio,
 * aunque la opción principal esté apagada. Sin ninguna de las dos: una impresión.
 */
function reprintAllowed(policy) {
  return Boolean(policy.enabled || policy.requirePin);
}

/**
 * Autoriza y registra una impresión. Devuelve { reprint, copy } cuando puede
 * imprimirse; en cualquier otro caso lanza un error con statusCode (y `code`
 * PRINT_LIMIT o REPRINT_CONFIRM cuando el documento ya salió impreso).
 * `hooks.onReprint(detalle)` corre después de guardar una reimpresión (avisos al dueño).
 */
async function requestTicketPrint(db, user, input = {}, hooks = {}) {
  const docType = String(input.docType || '');
  const refId = Number(input.refId);
  if (!DOC_TYPES.has(docType) || !Number.isInteger(refId) || refId <= 0) {
    throw failure(400, 'Documento de impresión inválido');
  }
  const source = SOURCES.has(input.source) ? input.source : 'pos';
  const username = String(user?.username || '');
  await ensureTicketPrintSchema(db);

  let reprinted = null;
  const result = await db.tx(async (tx) => {
    const doc = await loadDocument(tx, docType, refId);
    if (!doc) throw failure(404, 'No se encontró el documento a imprimir');
    const key = [docType, refId, documentVersion(docType, doc)];

    // El índice único resuelve dos clics o dos cajas al mismo tiempo.
    const original = await tx.get(
      `INSERT INTO {s}.ticket_prints (doc_type, ref_id, version, first_printed_by, last_printed_by)
       VALUES ($1,$2,$3,$4,$4)
       ON CONFLICT (doc_type, ref_id, version) DO NOTHING
       RETURNING print_count`,
      [...key, username]
    );
    if (original) return { reprint: false, copy: 0 };

    const policy = await loadPrintPolicy(tx);
    if (!reprintAllowed(policy)) throw failure(409, LIMIT_MESSAGE, { code: 'PRINT_LIMIT' });

    const previous = await tx.get(
      `SELECT print_count, first_printed_by,
              to_char(first_printed_at AT TIME ZONE '${tx.timezone || 'America/Mexico_City'}', 'DD/MM/YYYY HH24:MI') AS first_printed_at
       FROM {s}.ticket_prints WHERE doc_type=$1 AND ref_id=$2 AND version=$3 FOR UPDATE`,
      key
    );
    if (input.confirmReprint !== true) {
      throw failure(409, 'Este ticket ya fue impreso', {
        code: 'REPRINT_CONFIRM',
        details: {
          requirePin: policy.requirePin,
          firstPrintedBy: previous.first_printed_by,
          firstPrintedAt: previous.first_printed_at,
          printCount: Number(previous.print_count),
        },
      });
    }

    let authorizedBy = '';
    if (policy.requirePin) {
      if (!policy.pinHash) throw failure(409, 'Configura primero el NIP de autorización en Mi negocio');
      if (!(await bcrypt.compare(String(input.pin || ''), policy.pinHash))) {
        throw failure(403, 'NIP de autorización incorrecto');
      }
      authorizedBy = 'NIP del negocio';
    }

    const updated = await tx.get(
      `UPDATE {s}.ticket_prints SET print_count=print_count+1, last_printed_by=$4, last_printed_at=now()
       WHERE doc_type=$1 AND ref_id=$2 AND version=$3 RETURNING print_count`,
      [...key, username]
    );
    const copy = Number(updated.print_count) - 1;
    const isRound = docType === 'round';
    const audit = await tx.run(
      `INSERT INTO {s}.sales_audit_log
       (event_type, order_id, table_account_id, table_round_id, session_id, branch_id, amount, reason,
        actor_username, actor_role, authorized_by, before_data, after_data)
       VALUES ('ticket_reprinted',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id`,
      [
        isRound ? null : refId,
        isRound ? doc.account_id : null,
        isRound ? refId : null,
        doc.pos_session_id || null,
        doc.branch_id || null,
        Number(doc.total || 0).toFixed(2),
        String(input.reason || '').trim().slice(0, 180),
        username,
        String(user?.role || ''),
        authorizedBy,
        JSON.stringify({ firstPrintedBy: previous.first_printed_by, firstPrintedAt: previous.first_printed_at }),
        JSON.stringify({ document: docType, copy, source }),
      ]
    );
    reprinted = {
      auditId: Number(audit?.rows?.[0]?.id) || null,
      docType,
      refId,
      orderId: isRound ? null : refId,
      tableNumber: isRound ? doc.table_number : null,
      roundNumber: isRound ? doc.round_number : null,
      branchId: doc.branch_id || null,
      total: Number(doc.total || 0),
      copy,
      source,
      reason: String(input.reason || '').trim().slice(0, 180),
      authorizedBy,
    };
    return { reprint: true, copy };
  });
  if (reprinted && typeof hooks.onReprint === 'function') {
    try { hooks.onReprint(reprinted); } catch (error) { console.error('[print][reprint-hook]', error?.message || error); }
  }
  return result;
}

module.exports = { LIMIT_MESSAGE, documentVersion, ensureTicketPrintSchema, reprintAllowed, requestTicketPrint };
