const { createSingleFlight } = require('./singleFlight');

// Short-lived in-process cache with request coalescing.
//
// `clear()` bumps a generation counter: loads that started before a clear
// neither get shared with later callers nor are stored, because they may have
// read data from before the write that triggered the clear.
function createTtlCache({ ttlMs = 15000, maxEntries = 500, now = Date.now } = {}) {
  const entries = new Map();
  const share = createSingleFlight();
  let generation = 0;

  async function load(key, loader, shouldCache = (value) => value != null) {
    const hit = entries.get(key);
    if (hit && hit.expiresAt > now()) return hit.value;
    if (hit) entries.delete(key);
    const startedIn = generation;
    const value = await share(`${startedIn}:${key}`, loader);
    if (startedIn === generation && shouldCache(value)) {
      if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
      entries.set(key, { value, expiresAt: now() + ttlMs });
    }
    return value;
  }

  function clear() {
    generation += 1;
    entries.clear();
  }

  return { load, clear, get size() { return entries.size; } };
}

module.exports = { createTtlCache };
