// Classifies SQL text so caches and live screens can react to COMMITTED writes
// instead of polling the database. Pure functions: no I/O, no state.
//
// A false positive only costs an extra cache refresh / screen refresh; a false
// negative would leave something stale, so the matcher is deliberately broad.

// Master tables that requireAuth caches (user + tenant row).
const MASTER_AUTH_TABLES = new Set(['users', 'tenants']);
// Tenant tables that requireAuth caches (cashier branch name).
const TENANT_AUTH_TABLES = new Set(['branches']);
// Everything that can change what a KDS screen renders.
const KDS_TABLES = new Set([
  'orders',
  'table_rounds',
  'table_accounts',
  'kds_ticket_states',
  'kds_areas',
  'kds_area_categories',
  'kds_area_products',
  'products',
  'categories',
]);

const WRITE_TARGET = /\b(?:insert\s+into|update|delete\s+from)\s+(?:only\s+)?(?:(?:"([A-Za-z0-9_]+)"|([A-Za-z0-9_]+))\s*\.\s*)?"?([A-Za-z0-9_]+)"?/gi;
const DROP_SCHEMA = /\bdrop\s+schema\s+(?:if\s+exists\s+)?"?(t_[A-Za-z0-9_]+)"?/gi;
const MAYBE_WRITE = /\b(?:insert|update|delete|drop)\b/i;
const TENANT_SCHEMA = /^t_[a-z0-9_]+$/;

function classifyWrite(sql) {
  const text = String(sql || '');
  if (!MAYBE_WRITE.test(text)) return null;
  let auth = false;
  const kdsSchemas = new Set();
  const droppedSchemas = new Set();
  for (const match of text.matchAll(WRITE_TARGET)) {
    const schema = String(match[1] || match[2] || '').toLowerCase();
    const table = String(match[3] || '').toLowerCase();
    if (!schema || schema === 'public') {
      if (MASTER_AUTH_TABLES.has(table)) auth = true;
      continue;
    }
    if (!TENANT_SCHEMA.test(schema)) continue;
    if (TENANT_AUTH_TABLES.has(table)) auth = true;
    if (KDS_TABLES.has(table)) kdsSchemas.add(schema);
  }
  for (const match of text.matchAll(DROP_SCHEMA)) droppedSchemas.add(String(match[1]).toLowerCase());
  if (!auth && !kdsSchemas.size && !droppedSchemas.size) return null;
  return { auth, kdsSchemas: [...kdsSchemas], droppedSchemas: [...droppedSchemas] };
}

function mergeChanges(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return {
    auth: a.auth || b.auth,
    kdsSchemas: [...new Set([...a.kdsSchemas, ...b.kdsSchemas])],
    droppedSchemas: [...new Set([...a.droppedSchemas, ...b.droppedSchemas])],
  };
}

// Wraps a pg client so every successful write is reported once it is durable:
// immediately for autocommit statements, at COMMIT for explicit transactions,
// and never for rolled-back work. Works for promise and callback call styles
// (pg's Pool#query uses callbacks internally).
function instrumentClient(client, notify) {
  if (!client || client.__writeEventsPatched) return client;
  client.__writeEventsPatched = true;
  const original = client.query;
  const state = { inTx: false, pending: null };

  const settle = (text, error) => {
    const head = text.slice(0, 32);
    if (/^\s*(?:begin|start\s+transaction)\b/i.test(head)) { if (!error) { state.inTx = true; state.pending = null; } return; }
    if (/^\s*(?:commit|end)\b/i.test(head)) {
      const pending = state.pending;
      state.inTx = false; state.pending = null;
      if (!error && pending) notify(pending);
      return;
    }
    if (/^\s*rollback\s+to\b/i.test(head)) return;
    if (/^\s*(?:rollback|abort)\b/i.test(head)) { state.inTx = false; state.pending = null; return; }
    if (error) return;
    const change = classifyWrite(text);
    if (!change) return;
    if (state.inTx) state.pending = mergeChanges(state.pending, change);
    else notify(change);
  };

  client.query = function patchedQuery(...args) {
    const first = args[0];
    const text = typeof first === 'string' ? first : (first && typeof first.text === 'string' ? first.text : '');
    if (!text) return original.apply(this, args);
    const after = (error) => { try { settle(text, error); } catch { /* never break a query because of bookkeeping */ } };
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      const callback = args[last];
      args[last] = function wrapped(error, ...rest) { after(error); return callback.call(this, error, ...rest); };
      return original.apply(this, args);
    }
    const result = original.apply(this, args);
    if (result && typeof result.then === 'function') result.then(() => after(null), (error) => after(error || true));
    return result;
  };
  return client;
}

module.exports = { classifyWrite, mergeChanges, instrumentClient, KDS_TABLES };
