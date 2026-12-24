const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildCoach, shiftPhase, typicalShiftHours, usualAtThisHour } = require('../src/utils/cashierCoach');

const session = (hoursOpen) => ({ id: 7, hoursOpen });
const clean = { tickets: 12, cancelled: 0, cash: 900, collected: 1500 };
const usual = { cash: 1000, cashShare: 60 };
const base = { session: session(3), own: clean, corrections: {}, branchToday: { tickets: 12, cash: 1000 }, usual, streak: { streak: 9, closes: 9, next: { label: 'Caja de oro', remaining: 6 } }, tolerance: 10 };
const tile = (result, id) => result.tiles.find((item) => item.id === id);

test('la etapa pasa de apertura a operación y a cierre, con un mensaje nuevo cada 2 horas', () => {
  assert.equal(shiftPhase({ session: null, closedToday: false, shiftHours: 8 }).phase, 'opening');
  assert.equal(shiftPhase({ session: null, closedToday: true, shiftHours: 8 }).phase, 'closed');
  assert.equal(shiftPhase({ session: session(0.2), shiftHours: 8 }).phase, 'opening');
  assert.equal(shiftPhase({ session: session(3), shiftHours: 8 }).phase, 'operation');
  assert.equal(shiftPhase({ session: session(7.2), shiftHours: 8 }).phase, 'closing');
  assert.equal(shiftPhase({ session: session(3), shiftHours: 8 }).nextChangeHours, 1);
  assert.notEqual(buildCoach(base).key, buildCoach({ ...base, session: session(4.1) }).key);
  assert.equal(typicalShiftHours([6, 6.5, 7]), 6.5);
  assert.equal(typicalShiftHours([6]), 8);
});

test('un turno limpio se felicita en cada punto', () => {
  const result = buildCoach(base);
  assert.equal(result.mood, 'good');
  assert.equal(result.warnings, 0);
  assert.deepEqual(result.tiles.map((item) => item.id), ['cash', 'cancellations', 'payments', 'products', 'reprints', 'closes']);
  assert.ok(result.tiles.every((item) => item.tone === 'good'));
  assert.match(tile(result, 'closes').text, /Te faltan 6 para ser Caja de oro/);
});

test('cancelaciones, cambios de pago, productos quitados y reimpresiones se señalan', () => {
  const result = buildCoach({ ...base, own: { ...clean, cancelled: 2 }, corrections: { paymentEdits: 1, productRemovals: 3, reprints: 4 } });
  assert.equal(result.mood, 'warn');
  assert.equal(result.warnings, 4);
  for (const [id, value] of [['cancellations', '2'], ['payments', '1'], ['products', '3'], ['reprints', '4']]) {
    assert.equal(tile(result, id).tone, 'warn');
    assert.equal(tile(result, id).value, value);
  }
});

test('el efectivo bajo se avisa por mezcla de pago y contra otros días a la misma hora', () => {
  const share = tile(buildCoach({ ...base, own: { ...clean, cash: 400 } }), 'cash');
  assert.equal(share.tone, 'warn');
  assert.match(share.text, /suele ser 60%/);
  const amount = tile(buildCoach({ ...base, branchToday: { tickets: 12, cash: 500 } }), 'cash');
  assert.equal(amount.tone, 'warn');
  assert.match(amount.text, /50% abajo/);
  // Con pocas ventas o sin historial no se compara: sería una alarma falsa.
  assert.equal(tile(buildCoach({ ...base, own: { ...clean, tickets: 2, cash: 0 }, branchToday: { tickets: 2, cash: 0 } }), 'cash').tone, 'info');
  assert.equal(tile(buildCoach({ ...base, usual: null }), 'cash').tone, 'info');
});

test('lo normal a esta hora prefiere el mismo día de la semana y no cuenta hoy', () => {
  const row = (day, weekday, cash) => ({ day, weekday, cash, collected: cash * 2, tickets: 10 });
  const days = [row('2026-12-02', 3, 100), row('2026-12-09', 3, 200), row('2026-12-16', 3, 300), row('2026-12-15', 2, 9000), row('2026-12-23', 3, 1)];
  const result = usualAtThisHour(days, '2026-12-23', 3);
  assert.equal(result.cash, 200);
  assert.equal(result.cashShare, 50);
  assert.equal(result.sameWeekday, true);
  assert.equal(usualAtThisHour(days.slice(0, 2), '2026-12-23', 3), null);
});

test('la lectura llega a la caja por /me y el POS la pinta y la renueva sola', () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
  const route = read('src', 'routes', 'semaphore.js');
  assert.match(route, /nudges\.greeting\s*\?\s*await loadDayReading/);
  assert.match(route, /COALESCE\(s\.branch_id, 0\) = \$4/);
  const client = read('public', 'js', 'cashier-nudges.js');
  assert.match(client, /if \(me\.day\) return renderDay\(host, me\);/);
  assert.match(client, /day\.refreshInSeconds \* 1000/);
  assert.match(read('public', 'css', 'cash-semaphore.css'), /\.cn-day\[data-mood="warn"\]/);
});
