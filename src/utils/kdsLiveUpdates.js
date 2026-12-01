// Turns "a committed write touched this tenant's orders / rounds / kitchen states /
// catalog" into ONE `kds_update` socket event per tenant. KDS screens reload on that
// event, so they no longer need to poll the database (which kept Neon awake) and a
// ticket shows up right after the sale instead of up to a minute later.
//
// Writes that belong to the same sale arrive in a burst; the trailing debounce
// collapses them into a single event emitted after the data is durable.
function startKdsLiveUpdates({ onDataWrite, slugForSchema, emit, debounceMs = 250 }) {
  const timers = new Map();
  const stop = onDataWrite((change) => {
    for (const schema of change?.kdsSchemas || []) {
      const slug = slugForSchema(schema);
      if (!slug || timers.has(slug)) continue;
      const timer = setTimeout(() => {
        timers.delete(slug);
        try { emit(slug, { reason: 'data_change' }); } catch (error) { console.error('[kds] no se pudo emitir kds_update:', error.message); }
      }, debounceMs);
      timer.unref?.();
      timers.set(slug, timer);
    }
  });
  return () => {
    stop();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
}

module.exports = { startKdsLiveUpdates };
