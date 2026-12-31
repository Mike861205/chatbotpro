const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const hs = require('../src/utils/hourlySales');
const { MODULES, MODULE_KEYS, CASHIER_GRANTABLE_KEYS } = require('../src/utils/modules');

const TODAY = '2026-12-18'; // viernes
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// Una semana de una sucursal: celdas con 7 unidades abiertas por hora.
const cell = (hour, units, sales, tickets, extra = {}) => ({ branchId: 1, dow: 1, hour, units, sales, tickets, ...extra });
const WEEK = hs.resolveRange({ period: '7d' }, TODAY);
const LUNCH_WEEK = [
  cell(10, 7, 700, 14),
  cell(11, 7, 3000, 20),
  cell(12, 7, 7000, 40),
  cell(13, 7, 9800, 50),
  cell(14, 7, 2800, 18),
  cell(15, 7, 350, 5),
];

test('resolveRange entiende los periodos y valida el rango personalizado', () => {
  assert.deepEqual(hs.resolveRange({ period: 'today' }, TODAY), { key: 'today', start: TODAY, end: TODAY, days: 1 });
  assert.deepEqual(hs.resolveRange({ period: 'yesterday' }, TODAY), { key: 'yesterday', start: '2026-12-17', end: '2026-12-17', days: 1 });
  assert.deepEqual(hs.resolveRange({ period: '7d' }, TODAY), { key: '7d', start: '2026-12-12', end: TODAY, days: 7 });
  assert.deepEqual(hs.resolveRange({ period: '30d' }, TODAY), { key: '30d', start: '2026-11-19', end: TODAY, days: 30 });
  assert.deepEqual(hs.resolveRange({ period: 'month' }, TODAY), { key: 'month', start: '2026-12-01', end: TODAY, days: 18 });
  assert.equal(hs.resolveRange({ period: 'raro' }, TODAY).key, 'today');
  assert.throws(() => hs.resolveRange({ period: 'custom', start: '2026-12-10' }, TODAY), /fecha/);
  assert.throws(() => hs.resolveRange({ period: 'custom', start: '2026-12-10', end: '2026-12-01' }, TODAY), /mayor/);
  assert.throws(() => hs.resolveRange({ period: 'custom', start: '2026-02-31', end: '2026-03-01' }, TODAY), /fecha/);
  assert.throws(() => hs.resolveRange({ period: 'custom', start: '2025-01-01', end: '2026-12-18' }, TODAY), /máximo/);
  assert.throws(() => hs.resolveRange({ period: 'custom', start: '2026-12-25', end: '2026-12-30' }, TODAY), /futuro/);
  // Un año completo sí cabe (más que en el semáforo de cajas).
  assert.equal(hs.resolveRange({ period: 'custom', start: '2026-01-01', end: '2026-12-18' }, TODAY).days, 352);
  assert.equal(hs.resolveRange({ period: 'custom', start: '2026-12-10', end: '2027-01-30' }, TODAY).end, TODAY);
});

test('compareRange: un día contra el mismo día de la semana pasada, varios días contra el tramo anterior', () => {
  const day = hs.compareRange(hs.resolveRange({ period: 'today' }, TODAY));
  assert.deepEqual([day.mode, day.start, day.end], ['weekday', '2026-12-11', '2026-12-11']);
  const week = hs.compareRange(WEEK);
  assert.deepEqual([week.mode, week.start, week.end, week.days], ['previous', '2026-12-05', '2026-12-11', 7]);
  const month = hs.compareRange(hs.resolveRange({ period: 'month' }, TODAY));
  assert.deepEqual([month.start, month.end], ['2026-11-13', '2026-11-30']);
});

test('formatos de hora', () => {
  assert.equal(hs.hourLabel(0), '12:00 a.m.');
  assert.equal(hs.hourLabel(12), '12:00 p.m.');
  assert.equal(hs.hourLabel(13), '1:00 p.m.');
  assert.equal(hs.hourLabel(23), '11:00 p.m.');
  assert.equal(hs.spanLabel(12, 15), '12:00 p.m. – 3:00 p.m.');
  assert.equal(hs.spanLabel(22, 24), '10:00 p.m. – 12:00 a.m.');
  assert.equal(hs.minutesLabel(605), '10:05 a.m.');
  assert.equal(hs.minutesLabel(1290), '9:30 p.m.');
  assert.equal(hs.minutesLabel(1560), '2:00 a.m.'); // cierre pasada la medianoche
  assert.equal(hs.minutesLabel(null), null);
});

test('classifyHours: fuerte ≥115% del promedio, crítica <60%, el resto media', () => {
  const rows = hs.aggregateHours([cell(10, 1, 115, 1), cell(11, 1, 85, 1)]);
  const exact = hs.classifyHours(rows, 'sales');
  assert.equal(exact.hours[10].status, 'green'); // 115/100 = 1.15 justo en el umbral
  assert.equal(exact.hours[11].status, 'yellow');

  const lowEdge = hs.classifyHours(hs.aggregateHours([cell(10, 1, 60, 1), cell(11, 1, 140, 1)]), 'sales');
  assert.equal(lowEdge.hours[10].status, 'yellow'); // 0.60 todavía no es crítica
  const lower = hs.classifyHours(hs.aggregateHours([cell(10, 1, 59, 1), cell(11, 1, 141, 1)]), 'sales');
  assert.equal(lower.hours[10].status, 'red');
  assert.equal(lower.hours[11].status, 'green');
});

test('classifyHours no juzga las horas sin operación, ocasionales o en curso', () => {
  const rows = hs.aggregateHours([...LUNCH_WEEK, cell(7, 1, 0, 0), cell(9, 7, 0, 0)]);
  const sales = hs.classifyHours(rows, 'sales');
  assert.equal(sales.hours[3].state, 'closed');
  assert.equal(sales.hours[3].status, 'gray');
  assert.equal(sales.hours[7].state, 'occasional'); // 1 de 7 días: una apertura aislada
  assert.equal(sales.hours[7].status, 'gray');
  assert.equal(sales.hours[9].state, 'open'); // abierta todos los días sin vender nada
  assert.equal(sales.hours[9].status, 'red');
  assert.equal(sales.openCount, 7);
  // Las horas ocasionales no mueven el promedio.
  const without = hs.classifyHours(hs.aggregateHours([...LUNCH_WEEK, cell(9, 7, 0, 0)]), 'sales');
  assert.equal(sales.mean, without.mean);

  const live = hs.classifyHours(hs.aggregateHours([cell(12, 1, 1000, 8), cell(13, 1, 90, 1)]), 'sales', { liveHour: 13 });
  assert.equal(live.hours[13].status, 'live');
  assert.equal(live.hours[12].status, 'yellow'); // sola contra sí misma: igual al promedio
});

test('classifyHours: sin ventas no hay con qué comparar', () => {
  const none = hs.classifyHours(hs.aggregateHours([cell(10, 3, 0, 0), cell(11, 3, 0, 0)]), 'sales');
  assert.deepEqual(none.hours.slice(10, 12).map((row) => row.status), ['gray', 'gray']);
  assert.equal(none.mean, 0);
  const empty = hs.classifyHours(hs.aggregateHours([]), 'sales');
  assert.equal(empty.openCount, 0);
});

test('buildHourly arma semáforo, franjas, ventana y hallazgos', () => {
  const out = hs.buildHourly({
    cells: [...LUNCH_WEEK, cell(9, 7, 0, 0), cell(7, 1, 0, 0)],
    range: WEEK, compare: hs.compareRange(WEEK), scope: { branch: 'all' }, now: { date: TODAY, hour: 16 },
  });
  const status = (hour) => out.hours[hour].status.sales;
  assert.deepEqual([9, 10, 11, 12, 13, 14, 15].map(status), ['red', 'red', 'yellow', 'green', 'green', 'yellow', 'red']);
  assert.equal(out.kpis.totalSales, 23650);
  assert.equal(out.kpis.totalTickets, 147);
  assert.equal(out.kpis.avgTicket, 160.88);
  assert.deepEqual(out.kpis.counts, { green: 2, yellow: 2, red: 3 });
  assert.equal(out.kpis.peak.hour, 13);
  assert.equal(out.kpis.weak.hour, 9);
  assert.deepEqual(out.window, { from: 9, to: 15 }); // la apertura ocasional de las 7 no estira la gráfica
  assert.equal(out.hours[13].share, 41.4);
  assert.equal(out.liveHour, null);
  assert.equal(out.hasData, true);

  const strongBand = out.bands.find((band) => band.status === 'green');
  assert.equal(strongBand.label, '12:00 p.m. – 2:00 p.m.');
  assert.equal(strongBand.hours, 2);
  assert.equal(strongBand.share, 71);

  const titles = out.insights.map((item) => item.title);
  assert.ok(titles.includes('Franja fuerte: 12:00 p.m. – 2:00 p.m.'));
  assert.ok(titles.some((title) => title.startsWith('Franja crítica')));
  assert.ok(titles.includes('Caja abierta sin ventas'));
  assert.ok(titles.includes('Sin datos en el periodo anterior'));
  const critical = out.insights.find((item) => item.title.startsWith('Franja crítica'));
  assert.match(critical.text, /promoción/);
  assert.doesNotMatch(critical.text, /\.\./); // sin dobles puntos al cerrar "p.m."
  // Los montos viajan como marca para pintarlos con la moneda del negocio.
  assert.ok(out.insights.every((item) => !/\$\d/.test(item.text)));
});

test('buildHourly por tickets califica distinto que por ventas', () => {
  const out = hs.buildHourly({
    cells: [cell(10, 5, 5000, 10), cell(11, 5, 500, 40), cell(12, 5, 1000, 20)],
    range: WEEK, compare: null, scope: {}, now: {},
  });
  assert.equal(out.hours[10].status.sales, 'green');
  assert.equal(out.hours[10].status.tickets, 'red');
  assert.equal(out.hours[11].status.tickets, 'green');
  assert.equal(out.compare, null);
});

test('buildHourly marca la hora en curso sólo al ver hoy', () => {
  const today = hs.resolveRange({ period: 'today' }, TODAY);
  const cells = [cell(12, 1, 900, 6), cell(13, 1, 400, 3), cell(14, 1, 50, 1)];
  const live = hs.buildHourly({ cells, range: today, compare: null, scope: {}, now: { date: TODAY, hour: 14 } });
  assert.equal(live.liveHour, 14);
  assert.equal(live.hours[14].status.sales, 'live');
  const yesterday = hs.resolveRange({ period: 'yesterday' }, TODAY);
  const past = hs.buildHourly({ cells, range: yesterday, compare: null, scope: {}, now: { date: TODAY, hour: 14 } });
  assert.equal(past.liveHour, null);
  assert.notEqual(past.hours[14].status.sales, 'live');
  const week = hs.buildHourly({ cells, range: WEEK, compare: null, scope: {}, now: { date: TODAY, hour: 14 } });
  assert.equal(week.liveHour, null);
});

test('buildHourly compara cada hora contra el periodo anterior por unidad abierta', () => {
  const prevCells = LUNCH_WEEK.map((row) => (row.hour === 12 ? { ...row, sales: 3500 } : row));
  const out = hs.buildHourly({ cells: LUNCH_WEEK, prevCells, range: WEEK, compare: hs.compareRange(WEEK), scope: {}, now: {} });
  assert.equal(out.compare.available, true);
  assert.equal(out.hours[12].delta.sales, 100); // 1000 por día contra 500 por día
  assert.equal(out.hours[13].delta.sales, 0);
  assert.equal(out.hours[12].prev.avgSales, 500);
  assert.ok(out.kpis.meanDelta > 0);
  const compareInsight = out.insights.find((item) => item.title === 'Frente al periodo anterior');
  assert.ok(compareInsight);
  assert.match(compareInsight.text, /Mayor mejora: 12:00 p\.m\. \(\+100%\)/);

  // El mismo tramo con distinto número de días abiertos no se compara por total sino por promedio.
  const fewerDays = hs.buildHourly({
    cells: LUNCH_WEEK,
    prevCells: LUNCH_WEEK.map((row) => ({ ...row, units: 3, sales: row.sales / 7 * 3, tickets: Math.round(row.tickets / 7 * 3) })),
    range: WEEK, compare: hs.compareRange(WEEK), scope: {}, now: {},
  });
  assert.equal(fewerDays.hours[13].delta.sales, 0);

  const single = hs.buildHourly({ cells: LUNCH_WEEK, prevCells: [], range: WEEK, compare: hs.compareRange(WEEK), scope: {}, now: {} });
  assert.equal(single.compare.available, false);
  assert.equal(single.kpis.meanDelta, null);
});

test('el mapa de calor sólo aparece desde 7 días y respeta los días cerrados', () => {
  const cells = [
    cell(12, 4, 4000, 20, { dow: 1 }), cell(12, 4, 800, 4, { dow: 2 }), cell(13, 4, 4400, 22, { dow: 1 }), cell(13, 4, 1200, 6, { dow: 2 }),
  ];
  const week = hs.buildHourly({ cells, range: WEEK, compare: null, scope: {}, now: {} });
  assert.equal(week.heatmap.show, true);
  const monday = week.heatmap.rows[0];
  const sunday = week.heatmap.rows[6];
  assert.equal(monday.label, 'Lunes');
  assert.equal(monday.hours[12].avgSales, 1000);
  assert.equal(monday.hours[12].status.sales, 'green');
  assert.equal(week.heatmap.rows[1].hours[12].status.sales, 'red');
  assert.equal(sunday.hours[12], null); // domingo cerrado: sin celda, no "crítica"
  const short = hs.buildHourly({ cells, range: hs.resolveRange({ period: 'yesterday' }, TODAY), compare: null, scope: {}, now: {} });
  assert.equal(short.heatmap.show, false);
  assert.ok(week.insights.some((item) => item.title === 'Cómo se reparte en la semana') || week.insights.length > 0);
});

test('buildHourly arma la productividad por sucursal con su horario de caja', () => {
  const cells = [
    cell(10, 7, 700, 14, { branchId: 1 }), cell(12, 7, 7000, 40, { branchId: 1 }), cell(13, 7, 9800, 50, { branchId: 1 }),
    cell(12, 7, 1400, 14, { branchId: 2 }), cell(13, 7, 700, 7, { branchId: 2 }),
  ];
  const sessionRows = [
    { branchId: 1, days: 7, closedDays: 7, openHours: 77, avgOpenMin: 600, avgCloseMin: 1290 },
    { branchId: 2, days: 6, closedDays: 5, openHours: 36, avgOpenMin: 660, avgCloseMin: 1200 },
  ];
  const out = hs.buildHourly({
    cells, sessionRows, branches: [{ id: 1, name: 'Centro' }, { id: 2, name: 'Playa' }],
    range: WEEK, compare: null, scope: { branch: 'all' }, now: {},
  });
  assert.deepEqual(out.branchRows.map((row) => row.name), ['Centro', 'Playa']); // por ventas
  const centro = out.branchRows[0];
  assert.equal(centro.sales, 17500);
  assert.equal(centro.openHours, 77);
  assert.equal(centro.salesPerOpenHour, 227.27);
  assert.equal(centro.opensAt, '10:00 a.m.');
  assert.equal(centro.closesAt, '9:30 p.m.');
  assert.equal(centro.peak.hour, 13);
  assert.equal(centro.weak.hour, 10);
  assert.equal(centro.strip.sales.length, 24);
  assert.equal(out.kpis.cashOpenHours, 113);
  assert.equal(out.kpis.opensAt, '10:28 a.m.'); // (600×7 + 660×6) / 13 días con caja
  assert.equal(out.kpis.closesAt, '8:53 p.m.'); // (1290×7 + 1200×5) / 12 días cerrados
  // Una venta sin sucursal no desaparece.
  const orphan = hs.buildHourly({ cells: [cell(12, 1, 100, 1, { branchId: 0 })], range: WEEK, compare: null, scope: {}, now: {} });
  assert.equal(orphan.branchRows[0].name, 'Sin sucursal asignada');
});

// Turno en minutos locales: de la hora `from` a la hora `to` de ese día (to puede pasar de 24).
const shift = (day, from, to, branchId = 1) => {
  const base = Date.parse(`${day}T00:00:00Z`) / 60000;
  return { branchId, start: base + from * 60, end: base + to * 60 };
};
const dayRow = (day, tickets, hours = [12], branchId = 1) => ({ branchId, day, tickets, hours });

test('ritmo de tickets: por hora real de operación y por día trabajado', () => {
  const pace = hs.buildPace({
    days: [dayRow('2026-12-14', 40), dayRow('2026-12-15', 20)],
    sessions: [shift('2026-12-14', 11.5, 20), shift('2026-12-15', 11.5, 15), shift('2026-12-15', 15, 20)],
    range: WEEK, today: TODAY,
  });
  assert.equal(pace.hours, 17); // media hora es media hora, no una completa
  assert.equal(pace.perHour, 3.53);
  assert.equal(pace.perDay, 30);
  assert.equal(pace.days, 2); // los días cerrados no bajan el promedio
  assert.deepEqual(pace.best, { date: '2026-12-14', tickets: 40 });
  assert.deepEqual(pace.low, { date: '2026-12-15', tickets: 20 });
});

test('ritmo de tickets: cajas encimadas cuentan una vez y la caja abierta sin vender sí es día trabajado', () => {
  const pace = hs.buildPace({
    days: [dayRow('2026-12-14', 30, [12], 1), dayRow('2026-12-14', 10, [12], 2)],
    sessions: [shift('2026-12-14', 10, 20, 1), shift('2026-12-14', 12, 18, 2), shift('2026-12-15', 10, 20, 1)],
    range: WEEK, today: TODAY,
  });
  assert.equal(pace.hours, 20);
  assert.equal(pace.perHour, 2);
  assert.equal(pace.perDay, 20);
});

test('ritmo de tickets: hoy a medias no baja el promedio diario, pero sí se ve si es lo único', () => {
  const days = [dayRow('2026-12-17', 40), dayRow(TODAY, 4)];
  const sessions = [shift('2026-12-17', 10, 20), shift(TODAY, 10, 12)];
  const week = hs.buildPace({ days, sessions, range: WEEK, today: TODAY });
  assert.equal(week.excludesToday, true);
  assert.equal(week.perDay, 40);
  assert.equal(week.dayTickets, 40);
  assert.equal(week.perHour, 3.67); // 44 tickets en 12 horas
  const only = hs.buildPace({ days: [days[1]], sessions: [sessions[1]], range: hs.resolveRange({ period: 'today' }, TODAY), today: TODAY });
  assert.equal(only.onlyToday, true);
  assert.equal(only.perDay, 4);
  assert.equal(only.perHour, 2);
});

test('ritmo de tickets: turno que pasa de medianoche, días sin caja y periodo vacío', () => {
  // El sábado cierra a las 2 a.m.; el domingo no abrió: su madrugada no es otro día trabajado.
  const night = hs.buildPace({
    days: [dayRow('2026-12-12', 30, [20, 21]), dayRow('2026-12-13', 6, [0, 1])],
    sessions: [shift('2026-12-12', 18, 26)], range: WEEK, today: TODAY,
  });
  assert.equal(night.hours, 8);
  assert.equal(night.days, 1);
  assert.equal(night.perDay, 36);
  // Sin turnos de caja se usan las horas en que hubo ventas, sin repetirlas entre sucursales.
  const noTill = hs.buildPace({ days: [dayRow('2026-12-14', 6, [12, 13], 1), dayRow('2026-12-14', 3, [13, 14], 2)], sessions: [], range: WEEK, today: TODAY });
  assert.equal(noTill.hours, 3);
  assert.equal(noTill.perHour, 3);
  // Un turno que empezó antes del periodo sólo aporta las horas que caen dentro.
  const clipped = hs.buildPace({ days: [], sessions: [shift('2026-12-11', 20, 26)], range: WEEK, today: TODAY });
  assert.equal(clipped.hours, 2);
  assert.equal(clipped.perDay, null);
  const justOpened = hs.buildPace({ days: [dayRow(TODAY, 1)], sessions: [shift(TODAY, 10, 10.1)], range: WEEK, today: TODAY });
  assert.equal(justOpened.perHour, null); // un ticket en 6 minutos no son 10 por hora
  const empty = hs.buildPace({ range: WEEK, today: TODAY });
  assert.deepEqual([empty.perHour, empty.perDay], [null, null]);
});

test('buildHourly entrega el ritmo general, por sucursal y contra el periodo anterior', () => {
  const compare = hs.compareRange(WEEK);
  const out = hs.buildHourly({
    cells: LUNCH_WEEK, prevCells: LUNCH_WEEK, range: WEEK, compare, scope: { branch: 'all' }, now: { date: TODAY, hour: 10 },
    branches: [{ id: 1, name: 'Centro' }],
    operation: { days: [dayRow('2026-12-14', 40)], sessions: [shift('2026-12-14', 10, 20)] },
    prevOperation: { days: [dayRow('2026-12-07', 20)], sessions: [shift('2026-12-07', 10, 20)] },
  });
  assert.equal(out.pace.perHour, 4);
  assert.equal(out.pace.perHourDelta, 100);
  assert.equal(out.pace.perDayDelta, 100);
  assert.equal(out.branchRows[0].ticketsPerHour, 4);
  assert.equal(out.branchRows[0].ticketsPerDay, 40);
});

test('sin datos devuelve un resultado vacío usable', () => {
  const out = hs.buildHourly({ cells: [], range: WEEK, compare: hs.compareRange(WEEK), scope: { branch: 'all' }, now: {} });
  assert.equal(out.hasData, false);
  assert.equal(out.window, null);
  assert.deepEqual(out.insights, []);
  assert.equal(out.kpis.totalSales, 0);
  assert.equal(out.kpis.salesPerOpenHour, null);
});

// ───────────────────────── Cableado del módulo ─────────────────────────

test('el módulo está registrado para dueño y personal, y no se abre a las cajas', () => {
  assert.ok(MODULE_KEYS.has('ventas-hora'));
  assert.ok(MODULES.some(([key, label]) => key === 'ventas-hora' && label === 'Ventas por hora'));
  assert.ok(!CASHIER_GRANTABLE_KEYS.has('ventas-hora'), 'compara sucursales: no se ofrece a las cajas');
  assert.match(read('src/routes/auth.js'), /'ventas-hora',/);
  assert.match(read('server.js'), /app\.use\('\/api\/hourly-sales', require\('\.\/src\/routes\/hourlySales'\)\);/);
});

test('la ruta exige sesión, módulo y propietario/personal, y nunca declara módulos de caja', () => {
  const route = read('src/routes/hourlySales.js');
  assert.match(route, /router\.use\(requireAuth\);\s*router\.use\(requireModules\('ventas-hora'\)\);\s*router\.use\(requireOwner\);/);
  assert.doesNotMatch(route, /allowCashierModules/);
  // Sólo lectura y la zona horaria viaja como parámetro, no pegada al SQL.
  assert.doesNotMatch(route, /\b(INSERT|UPDATE|DELETE)\b/);
  assert.doesNotMatch(route, /AT TIME ZONE '\$\{/);
  assert.match(route, /status != 'cancelado'/);
  assert.match(route, /channel <> 'table_account'/);
  assert.match(route, /COALESCE\(o\.payment_status, 'paid'\) = 'paid'/);
});

test('la pantalla está conectada en menú, vista, cargador y recursos', () => {
  const html = read('public/app.html');
  assert.match(html, /<a href="#ventas-hora" data-view="ventas-hora"/);
  assert.match(html, /<section class="section" id="view-ventas-hora">/);
  assert.match(html, /\/static\/css\/hourly-sales\.css\?v=/);
  assert.match(html, /\/static\/js\/hourly-sales\.js\?v=/);
  const app = read('public/js/app.js');
  assert.match(app, /'ventas-hora': \['Ventas por hora'/);
  assert.match(app, /'ventas-hora': \(\) => window\.loadHourlySales\?\.\(\)/);
  // Todo id que usa el script existe en la vista.
  const script = read('public/js/hourly-sales.js');
  const ids = [...new Set([...script.matchAll(/el\('(vh[A-Za-z]+)'\)/g)].map((match) => match[1]))];
  assert.ok(ids.length > 20);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `falta #${id} en app.html`);
  assert.match(read('public/css/styles.css'), /body\.cashier-mode #view-ventas-hora,/);
});
