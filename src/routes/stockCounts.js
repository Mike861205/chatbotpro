// Conteo físico en cajas: la caja cuenta lo de su sucursal; el administrador revisa los conteos.
const express = require('express');
const { requireAuth, requireOwner, requireModules } = require('../middleware/auth');
const { emitOwnerActivity } = require('../notifications');
const counts = require('../utils/stockCounts');

const router = express.Router();
router.use(requireAuth);

const handle = (action) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await action(req, res);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
};
const actor = (req) => req.user?.username || 'system';

// ───────── Cajas: sólo su sucursal, que sale de su sesión y no de lo que mande la pantalla ─────────

const cashierOnly = (req, res, next) => {
  if (req.user.role !== 'cashier' || !(req.user.cashierModules || []).includes('conteo-fisico')) {
    return res.status(403).json({ error: 'No tienes permiso para hacer conteos de inventario' });
  }
  if (!req.user.branchId) return res.status(409).json({ error: 'Tu caja no tiene sucursal asignada. Avisa al administrador.' });
  next();
};

router.get('/sheet', cashierOnly, handle(async (req, res) => {
  await counts.prepareStockCounts(req.tdb, actor(req));
  const sheet = await counts.loadSheet(req.tdb, req.user.branchId);
  res.json({
    branch: sheet.branch,
    readAt: sheet.readAt,
    items: sheet.items.map(({ unitCost, categorySort, ...item }) => item),
  });
}));

router.get('/mine', cashierOnly, handle(async (req, res) => {
  await counts.ensureStockCountSchema(req.tdb);
  res.json(await counts.listReports(req.tdb, { branchId: req.user.branchId, limit: 10 }));
}));

router.get('/mine/:id', cashierOnly, handle(async (req, res) => {
  await counts.ensureStockCountSchema(req.tdb);
  res.json(await counts.getReport(req.tdb, req.params.id, { branchId: req.user.branchId }));
}));

router.post('/', cashierOnly, handle(async (req, res) => {
  await counts.prepareStockCounts(req.tdb, actor(req));
  const saved = await counts.saveCount(req.tdb, {
    branchId: req.user.branchId,
    username: req.user.username,
    displayName: req.user.displayName,
    items: req.body?.items,
    note: req.body?.note,
    requestId: req.body?.requestId,
  });
  const report = await counts.getReport(req.tdb, saved.id, { branchId: req.user.branchId });
  // El aviso no frena ni tumba el guardado.
  if (!saved.duplicate) {
    Promise.resolve(emitOwnerActivity(req.tenant.slug, counts.countActivity(report)))
      .catch((error) => console.error('[stock-count] aviso no enviado:', error?.message || error));
  }
  res.json({ ok: true, duplicate: saved.duplicate, report });
}));

// ───────── Dueño y personal con Inventarios ─────────

router.use(requireModules('inventarios'));
router.use(requireOwner);

router.get('/reports', handle(async (req, res) => {
  await counts.ensureStockCountSchema(req.tdb);
  res.json(await counts.listReports(req.tdb, { branchId: Number(req.query.branch) || 0, limit: 100, withMoney: true }));
}));

router.get('/reports/pending', handle(async (req, res) => {
  await counts.ensureStockCountSchema(req.tdb);
  const row = await req.tdb.get('SELECT COUNT(*)::int AS pending FROM {s}.stock_count_reports WHERE reviewed_at IS NULL');
  res.json({ pending: Number(row?.pending || 0) });
}));

router.get('/reports/:id', handle(async (req, res) => {
  await counts.ensureStockCountSchema(req.tdb);
  res.json(await counts.getReport(req.tdb, req.params.id, { withMoney: true }));
}));

router.post('/reports/:id/review', handle(async (req, res) => {
  await counts.ensureStockCountSchema(req.tdb);
  await req.tdb.run(
    'UPDATE {s}.stock_count_reports SET reviewed_at=now(), reviewed_by=$2 WHERE id=$1 AND reviewed_at IS NULL',
    [Number(req.params.id) || 0, actor(req)]
  );
  res.json({ ok: true });
}));

module.exports = router;
