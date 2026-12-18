const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeConfig, resolvePeriod, baselineRange, addDays, buildSemaphore, buildMirror, streakStats, judge, METRICS,
} = require('../src/utils/cashSemaphore');

const TODAY = '2026-12-17'; // jueves

test('normalizeConfig aplica valores seguros y recorta lo inválido', () => {
  const cfg = normalizeConfig({ compareMode: 'otro', baselineDays: 5000, sensitivity: 'alta', minTickets: 1, shortageTolerance: -3, nudges: { greeting: false } });
  assert.equal(cfg.compareMode, 'both');
  assert.equal(cfg.baselineDays, 90);
  assert.equal(cfg.sensitivity, 'normal');
  assert.equal(cfg.minTickets, 5);
  assert.equal(cfg.shortageTolerance, 10);
  assert.equal(cfg.nudges.greeting, false);
  assert.equal(cfg.nudges.saleConfirm, true);
  assert.deepEqual(normalizeConfig('{no es json'), normalizeConfig({}));
  assert.equal(normalizeConfig(JSON.stringify({ selfBaseline: 'weekday' })).selfBaseline, 'weekday');
});

test('resolvePeriod entiende los periodos y valida el rango personalizado', () => {
  assert.deepEqual(resolvePeriod({ period: 'today' }, TODAY), { key: 'today', start: TODAY, end: TODAY, days: 1 });
  assert.deepEqual(resolvePeriod({ period: 'yesterday' }, TODAY), { key: 'yesterday', start: '2026-12-16', end: '2026-12-16', days: 1 });
  assert.deepEqual(resolvePeriod({ period: '7d' }, TODAY), { key: '7d', start: '2026-12-11', end: TODAY, days: 7 });
  assert.deepEqual(resolvePeriod({ period: 'month' }, TODAY), { key: 'month', start: '2026-12-01', end: TODAY, days: 17 });
  assert.equal(resolvePeriod({ period: 'raro' }, TODAY).key, 'today');
  assert.throws(() => resolvePeriod({ period: 'custom', start: '2026-12-10' }, TODAY), /fecha/);
  assert.throws(() => resolvePeriod({ period: 'custom', start: '2026-12-10', end: '2026-12-01' }, TODAY), /mayor/);
  assert.throws(() => resolvePeriod({ period: 'custom', start: '2026-01-01', end: '2026-12-01' }, TODAY), /máximo/);
  assert.equal(resolvePeriod({ period: 'custom', start: '2026-12-10', end: '2027-01-30' }, TODAY).end, TODAY);
  assert.throws(() => resolvePeriod({ period: 'custom', start: '2026-02-31', end: '2026-03-01' }, TODAY), /fecha/);
});

test('baselineRange: periodo anterior, promedio móvil y mismo día de la semana', () => {
  const week = resolvePeriod({ period: '7d' }, TODAY);
  const previous = baselineRange(normalizeConfig({ selfBaseline: 'previous' }), week);
  assert.deepEqual([previous.start, previous.end], ['2026-12-04', '2026-12-10']);

  const rolling = baselineRange(normalizeConfig({ selfBaseline: 'rolling', baselineDays: 28 }), week);
  assert.deepEqual([rolling.start, rolling.end], ['2026-11-13', '2026-12-10']);
  assert.ok(rolling.matches('2026-12-10') && !rolling.matches('2026-12-11') && !rolling.matches('2026-11-12'));

  const day = resolvePeriod({ period: 'today' }, TODAY);
  const weekday = baselineRange(normalizeConfig({ selfBaseline: 'weekday', baselineDays: 28 }), day);
  assert.equal(weekday.mode, 'weekday');
  assert.ok(weekday.matches('2026-12-10') && weekday.matches('2026-12-03') && !weekday.matches('2026-12-09'));

  const fallback = baselineRange(normalizeConfig({ selfBaseline: 'weekday' }), week);
  assert.equal(fallback.mode, 'rolling');
  assert.equal(fallback.fallback, true);
});

// ── Escenario de tres cajas ──
const cajas = new Map([
  ['1:ana', { username: 'ana', name: 'Ana', role: 'cashier', branchId: 1, branchName: 'Centro' }],
  ['2:luis', { username: 'luis', name: 'Luis', role: 'cashier', branchId: 2, branchName: 'Norte' }],
  ['3:rosa', { username: 'rosa', name: 'Rosa', role: 'cashier', branchId: 3, branchName: 'Sur' }],
]);

function day(key, date, patch = {}) {
  return {
    key, day: date, tickets: 40, cancelled: 1, cancelledAmount: 150, sales: 8000, cash: 4000, card: 3000, transfer: 800, platform: 200, other: 0,
    sessions: 1, closed: 1, hours: 8, diffSum: 0, shortSessions: 0, exactSessions: 1, outflow: 100, paymentEdits: 0, reprints: 1, ...patch,
  };
}

function history(key, from, to, patch = {}) {
  const rows = [];
  for (let d = from; d <= to; d = addDays(d, 1)) rows.push(day(key, d, patch));
  return rows;
}

test('detecta una caja que se desvía de su historial y de las demás sucursales', () => {
  const dayRows = [
    // Historial sano de las tres cajas
    ...history('1:ana', '2026-11-13', '2026-12-10'),
    ...history('2:luis', '2026-11-13', '2026-12-10'),
    ...history('3:rosa', '2026-11-13', '2026-12-10'),
    // Esta semana Ana cancela mucho, mueve efectivo a transferencia y deja faltantes constantes
    ...history('1:ana', '2026-12-11', TODAY, {
      cancelled: 7, tickets: 36, cash: 2200, transfer: 2600, card: 3000, platform: 200, diffSum: -35, shortSessions: 1, exactSessions: 0, paymentEdits: 3,
    }),
    ...history('2:luis', '2026-12-11', TODAY),
    ...history('3:rosa', '2026-12-11', TODAY),
  ];
  const period = resolvePeriod({ period: '7d' }, TODAY);
  const result = buildSemaphore({ dayRows, cajas, config: {}, period, today: TODAY });
  assert.equal(result.cajas.length, 3);
  assert.equal(result.cajas[0].key, '1:ana', 'la caja con problemas va primero');
  const ana = result.cajas[0];
  assert.equal(ana.status, 'red');
  const flagged = new Set(ana.flags.map((flag) => flag.metric));
  for (const id of ['cancel_rate', 'transfer_share', 'cash_share', 'payment_edit_rate', 'net_shortage', 'shortage_rate']) {
    assert.ok(flagged.has(id), `${id} debe marcarse`);
  }
  assert.ok(ana.flags.some((flag) => /su historial/.test(flag.text)));
  assert.ok(ana.flags.some((flag) => /otras sucursales/.test(flag.text)));
  assert.equal(ana.peerScope, 'other_branches');
  for (const other of result.cajas.slice(1)) {
    assert.equal(other.status, 'green', `${other.name} no debe marcarse`);
    assert.equal(other.flags.length, 0);
  }
  assert.deepEqual({ red: result.summary.red, green: result.summary.green, yellow: result.summary.yellow }, { red: 1, green: 2, yellow: 0 });
  assert.equal(result.branches.length, 3);
  assert.ok(ana.mix.own.transfer > ana.mix.self.transfer);
  assert.equal(ana.daily.length, 7);
});

test('con compareMode self sólo mira el historial propio y con branches sólo a los demás', () => {
  const dayRows = [
    ...history('1:ana', '2026-11-13', '2026-12-10', { cancelled: 7, tickets: 36 }),
    ...history('2:luis', '2026-11-13', '2026-12-10'),
    ...history('1:ana', '2026-12-11', TODAY, { cancelled: 7, tickets: 36 }),
    ...history('2:luis', '2026-12-11', TODAY),
  ];
  const period = resolvePeriod({ period: '7d' }, TODAY);
  // Ana siempre ha cancelado igual de mucho: contra sí misma está estable, contra otra sucursal destaca.
  const self = buildSemaphore({ dayRows, cajas, config: { compareMode: 'self' }, period, today: TODAY });
  const ana = self.cajas.find((c) => c.key === '1:ana');
  assert.equal(ana.flags.filter((f) => f.metric === 'cancel_rate').length, 0);
  assert.equal(ana.peerScope, 'none');
  const peers = buildSemaphore({ dayRows, cajas, config: { compareMode: 'branches' }, period, today: TODAY });
  const anaPeers = peers.cajas.find((c) => c.key === '1:ana');
  assert.ok(anaPeers.flags.some((f) => f.metric === 'cancel_rate'));
  assert.ok(anaPeers.flags.every((f) => !/su historial/.test(f.text)));
});

test('sin datos suficientes la caja queda en gris y no se acusa a nadie', () => {
  const dayRows = [day('1:ana', TODAY, { tickets: 3, cancelled: 2, closed: 0, sessions: 1, cash: 100, card: 0, transfer: 0, platform: 0, sales: 100 })];
  const result = buildSemaphore({ dayRows, cajas, config: {}, period: resolvePeriod({ period: 'today' }, TODAY), today: TODAY });
  assert.equal(result.cajas[0].status, 'gray');
  assert.equal(result.cajas[0].score, null);
  assert.equal(result.cajas[0].comparable, false);
});

test('una caja sola en su sucursal se compara con las otras cajas de su sucursal', () => {
  const dayRows = [
    ...history('1:ana', '2026-12-11', TODAY, { cancelled: 8 }),
    ...history('1:ana', '2026-11-13', '2026-12-10'),
  ];
  const sameBranch = new Map([...cajas, ['1:beto', { username: 'beto', name: 'Beto', role: 'cashier', branchId: 1, branchName: 'Centro' }]]);
  const withBeto = [...dayRows, ...history('1:beto', '2026-12-11', TODAY), ...history('1:beto', '2026-11-13', '2026-12-10')];
  const result = buildSemaphore({ dayRows: withBeto, cajas: sameBranch, config: {}, period: resolvePeriod({ period: '7d' }, TODAY), today: TODAY });
  const ana = result.cajas.find((c) => c.key === '1:ana');
  assert.equal(ana.peerScope, 'same_branch');
  assert.ok(ana.flags.some((f) => /otras cajas de su sucursal/.test(f.text)));
});

test('la sensibilidad cambia qué tan pronto salta una alerta', () => {
  const metric = METRICS.find((m) => m.id === 'cancel_rate');
  // 4.5% contra 2%: diferencia de 2.5 puntos y 2.25 veces
  assert.equal(judge(metric, 4.5, 2, 'normal').status, 'watch');
  assert.equal(judge(metric, 4.5, 2, 'high').status, 'watch');
  assert.equal(judge(metric, 4.5, 2, 'low').status, 'ok');
  // 5.6% contra 2%: sólo una sensibilidad alta lo vuelve alerta
  assert.equal(judge(metric, 5.6, 2, 'normal').status, 'watch');
  assert.equal(judge(metric, 5.6, 2, 'high').status, 'alert');
  assert.equal(judge(metric, 8, 2, 'normal').status, 'alert');
  assert.equal(judge(metric, 1.2, 1, 'high').status, 'ok');
  assert.equal(judge(metric, null, 2, 'normal').status, 'na');
  assert.equal(judge(metric, 4.5, null, 'normal').status, 'na');
});

test('reimpresiones nunca pasan de vigilar y los cortes exactos sólo cuentan frente a los demás', () => {
  const reprint = METRICS.find((m) => m.id === 'reprint_rate');
  assert.equal(judge(reprint, 90, 2, 'normal').status, 'watch');
  const exact = METRICS.find((m) => m.id === 'exact_close');
  assert.equal(judge(exact, 100, 40, 'normal').status, 'watch');
  assert.equal(judge(exact, 100, 90, 'normal').status, 'ok');
  assert.equal(judge(exact, 100, null, 'normal').status, 'na');
});

test('el faltante hormiga se detecta por la suma aunque cada corte parezca un error menor', () => {
  const rows = history('1:ana', '2026-12-11', TODAY, { diffSum: -12, shortSessions: 1, exactSessions: 0, cash: 3000 });
  const result = buildSemaphore({
    dayRows: [...rows, ...history('2:luis', '2026-12-11', TODAY)], cajas, config: { compareMode: 'branches' },
    period: resolvePeriod({ period: '7d' }, TODAY), today: TODAY,
  });
  const ana = result.cajas.find((c) => c.key === '1:ana');
  // -84 sobre 21,000 en efectivo = 0.4%, pero 7 de 7 cortes faltan
  assert.ok(ana.flags.some((f) => f.metric === 'shortage_rate' && f.status === 'alert'));
  assert.ok(!ana.flags.some((f) => f.metric === 'net_shortage'));
});

test('streakStats cuenta cierres seguidos sin faltante y el nivel de la caja', () => {
  const closes = [0, 0, -3, 5, 0, -50, 0, 0, 0].map((difference) => ({ difference }));
  const stats = streakStats(closes, 10);
  assert.equal(stats.streak, 5);
  assert.equal(stats.best, 5);
  assert.equal(stats.level.key, 'steady');
  assert.equal(stats.next.label, 'Caja confiable');
  assert.equal(stats.next.remaining, 2);
  assert.equal(stats.lastExact, true);
  assert.equal(streakStats([{ difference: -80 }, { difference: 0 }], 10).streak, 0);
  assert.equal(streakStats([], 10).level, null);
  assert.equal(streakStats([{ difference: null }, { difference: 0 }], 10).closes, 1);
});

test('buildMirror compara a la cajera con su sucursal y nunca expone a una sola compañera', () => {
  const dayRows = [
    ...history('1:ana', '2026-12-11', TODAY, { cancelled: 1 }),
    ...history('2:luis', '2026-12-11', TODAY, { cancelled: 3 }),
    ...history('3:rosa', '2026-12-11', TODAY, { cancelled: 5 }),
  ];
  const period = resolvePeriod({ period: '7d' }, TODAY);
  const mirror = buildMirror({ dayRows, key: '1:ana', branchId: 1, cajas, config: {}, period });
  assert.equal(mirror.scope, 'all');
  assert.ok(mirror.cancelRate.value < mirror.cancelRate.ref);
  // Con una sola caja de referencia el promedio sería el dato de una persona: no se muestra.
  const alone = buildMirror({ dayRows: dayRows.filter((r) => r.key !== '3:rosa'), key: '1:ana', branchId: 1, cajas, config: {}, period });
  assert.equal(alone.scope, 'none');
  assert.equal(alone.cancelRate.ref, null);
  assert.ok(alone.cancelRate.value !== null);
});

// ---- Cableado: que el módulo siga conectado a permisos, menú, API y POS ----
const fs = require('node:fs');
const path = require('node:path');
const { MODULE_KEYS } = require('../src/utils/modules');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('el semáforo está registrado como módulo, con menú, vista, modales y assets', () => {
  assert.ok(MODULE_KEYS.has('semaforo'));
  assert.match(read('src', 'routes', 'auth.js'), /TRACKABLE_MODULES[\s\S]{0,400}'semaforo'/);

  const html = read('public', 'app.html');
  assert.match(html, /href="#semaforo" data-view="semaforo"/);
  assert.match(html, /id="view-semaforo"/);
  assert.match(html, /id="semDetailModal"/);
  assert.match(html, /id="semConfigModal"/);
  assert.match(html, /\/static\/css\/cash-semaphore\.css/);
  assert.match(html, /\/static\/js\/cash-semaphore\.js/);
  assert.match(html, /\/static\/js\/cashier-nudges\.js/);

  const appJs = read('public', 'js', 'app.js');
  assert.match(appJs, /semaforo:\s*\['Semáforo de cajas'/);
  assert.match(appJs, /semaforo:\s*\(\) => window\.loadCashSemaphore\?\.\(\)/);
});

test('la API del semáforo exige sesión, deja /me a las cajeras y protege la configuración', () => {
  const src = read('src', 'routes', 'semaphore.js');
  assert.match(read('server.js'), /app\.use\('\/api\/semaphore', require\('\.\/src\/routes\/semaphore'\)\)/);
  assert.match(src, /router\.use\(requireAuth\)/);
  // /me se define antes del filtro por módulo (las cajeras no tienen el permiso); el resto va detrás.
  const me = src.indexOf("router.get('/me'");
  const gate = src.indexOf("router.use(requireModules('semaforo'))");
  const cfgPut = src.indexOf("router.put('/config'");
  assert.ok(me > -1 && gate > me && cfgPut > gate, 'orden: /me → filtro del módulo → /config');
  assert.match(src.slice(cfgPut), /owner/);
});

test('el POS invoca los gestos psicológicos sin acoplarse: todo con encadenamiento opcional', () => {
  const appJs = read('public', 'js', 'app.js');
  for (const hook of ['onPosLoaded', 'onActions', 'syncDisplay', 'afterSale', 'onCloseOpen']) {
    assert.match(appJs, new RegExp(`window\\.CbpNudges\\?\\.${hook}\\?\\.\\(`), `falta el gancho ${hook}`);
  }
  const nudges = read('public', 'js', 'cashier-nudges.js');
  for (const api of ['onActions', 'onPosLoaded', 'afterSale', 'onCloseOpen', 'syncDisplay']) {
    assert.match(nudges, new RegExp(`\\b${api}\\b`), `cashier-nudges no expone ${api}`);
  }
  // La pantalla del cliente lee del mismo canal que publica el POS.
  assert.match(nudges, /cbp_customer_display_v1/);
  assert.match(read('public', 'js', 'customer-display.js'), /cbp_customer_display_v1/);
});
