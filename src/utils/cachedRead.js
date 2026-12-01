const { createSingleFlight } = require('./singleFlight');

// Time-based, stale-while-revalidate cache for tenant-scoped reads that are
// expensive, deterministic and tolerant to a few minutes of staleness (e.g. the
// "most sold" ranking, which only orders the catalog).
//
//  - age < ttlMs             -> served from memory
//  - ttlMs <= age < maxStale -> stale value served immediately, ONE background refresh
//  - older / first time      -> the caller waits for ONE shared load
//
// Unlike a snapshot-versioned cache this is not invalidated by unrelated commits,
// so a busy database (every sale, every chat) does not defeat it.
function createCachedRead({ maxEntries = 100, ttlMs = 5 * 60 * 1000, maxStaleMs = 30 * 60 * 1000, now = Date.now } = {}) {
  const entries = new Map();
  const share = createSingleFlight();
  let epoch = 0;
  const keyOf = (schema, name) => `${schema}\u0000${name}`;

  function refresh(key, loader) {
    const startedIn = epoch;
    return share(`${startedIn}:${key}`, async () => {
      const result = await loader();
      if (startedIn === epoch) {
        entries.delete(key);
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
        entries.set(key, { value: structuredClone(result), at: now() });
      }
      return result;
    });
  }

  async function cachedRead(t, name, loader) {
    // A transaction may see its own uncommitted writes: never cache or reuse there.
    if (!t.schema || t.inTransaction) return loader();
    const key = keyOf(t.schema, name);
    const entry = entries.get(key);
    const age = entry ? now() - entry.at : Infinity;
    if (entry && age < ttlMs) return structuredClone(entry.value);
    if (entry && age < maxStaleMs) {
      refresh(key, loader).catch(() => {}); // keep serving the stale value if the refresh fails
      return structuredClone(entry.value);
    }
    return structuredClone(await refresh(key, loader));
  }

  cachedRead.invalidate = (schema) => {
    epoch += 1;
    const prefix = `${schema}\u0000`;
    for (const key of [...entries.keys()]) if (key.startsWith(prefix)) entries.delete(key);
  };

  return cachedRead;
}

module.exports = { createCachedRead };
