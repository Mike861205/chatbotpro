const { createCachedRead } = require('./cachedRead');
const { onDataWrite } = require('../db');

// Shared by the POS catalog and the chatbot menu. The "most sold" ranking only
// orders products, so a few minutes of staleness is harmless, while recomputing it
// scans every order a tenant ever made (cost grows with history).
const salesRankingRead = createCachedRead({ ttlMs: 5 * 60 * 1000, maxStaleMs: 30 * 60 * 1000 });

// A dropped tenant schema must never serve its old ranking to a re-created slug.
onDataWrite((change) => {
  for (const schema of change.droppedSchemas || []) salesRankingRead.invalidate(schema);
});

module.exports = { salesRankingRead };
