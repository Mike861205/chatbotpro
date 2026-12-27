const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  businessDateKey, businessStatusAt, closedEntry, normalizeClosedDays, scheduleSlots, validateScheduledDate,
} = require('../src/utils/businessHours');
const { normalizeStoreConfig, storeStatus, availabilityFrom, availabilitySettings } = require('../src/utils/webStore');
const { prepareCheckout } = require('../src/utils/webStoreCheckout');

const zone = 'America/Mexico_City';
const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const week = (open = '12:00', close = '21:00') => Array.from({ length: 7 }, (_, day) => ({ day, enabled: true, open, close }));
const christmas = { date: '2026-12-25', label: 'Navidad', yearly: true, branchId: 0 };

test('los días cerrados se limpian, se repiten cada año y pueden ser de una sola sucursal', () => {
  const days = normalizeClosedDays(JSON.stringify([christmas, { date: '2026-02-30', label: 'no existe' }, { date: 'ayer' }, { date: '2026-12-31', label: 'Inventario', branchId: 2 }]));
  assert.deepEqual(days.map((day) => day.date), ['2026-12-25', '2026-12-31']);
  assert.equal(closedEntry(days, '2027-12-25')?.label, 'Navidad');
  assert.equal(closedEntry(days, '2025-12-25'), null, 'no aplica antes de la fecha registrada');
  assert.equal(closedEntry(days, '2026-12-31'), null, 'el negocio completo sí abre');
  assert.equal(closedEntry(days, '2026-12-31', 1), null);
  assert.equal(closedEntry(days, '2026-12-31', 2)?.label, 'Inventario');
  assert.deepEqual(normalizeClosedDays('no es json'), []);
});

test('un día cerrado cancela ese turno, pero no el que viene de la noche anterior', () => {
  const night = week('18:00', '02:00');
  const open = (iso) => businessStatusAt(night, new Date(iso), zone, [christmas]).open;
  assert.equal(open('2026-12-25T07:00:00Z'), true, '1:00 del 25: sigue el turno del 24');
  assert.equal(open('2026-12-26T01:00:00Z'), false, '19:00 del 25: cerrado');
  assert.equal(open('2026-12-26T07:00:00Z'), false, '1:00 del 26: el turno del 25 no existió');
  const rejected = validateScheduledDate(week(), new Date('2026-12-25T20:00:00Z'), zone, [christmas]);
  assert.equal(rejected.valid, false);
  assert.match(rejected.error, /no atiende.*Navidad/);
});

test('los horarios para programar respetan la anticipación, los días cerrados y el límite de días', () => {
  const now = new Date('2026-12-24T20:10:00Z'); // jueves 24, 14:10
  const days = scheduleSlots(week(), now, zone, { closedDays: [christmas], leadMinutes: 60, daysAhead: 2 });
  assert.deepEqual(days.map((day) => day.date), ['2026-12-24', '2026-12-26']);
  assert.match(days[0].label, /^Hoy, /);
  assert.equal(days[0].times[0], '15:30');
  assert.equal(days[0].times.at(-1), '20:30');
  assert.equal(days[1].times[0], '12:00');
});

function context(settings = {}, extra = {}) {
  return {
    config: normalizeStoreConfig({ payments: { cash: true } }, { slug: 'alitas', country: 'MX' }),
    settings: { business_hours_enabled: '1', chatbot_preorders_enabled: '1', business_hours_json: JSON.stringify(week()), ...settings },
    timezone: zone, currency: 'MXN', branches: [{ id: 1, name: 'Centro' }, { id: 2, name: 'Playa' }],
    ...extra,
  };
}

test('en un festivo la tienda avisa que está cerrada y ofrece programar a partir del día siguiente', () => {
  const closed = [christmas, { date: '2026-12-26', label: 'Inventario', branchId: 2 }];
  const status = storeStatus(context({ business_closed_days_json: JSON.stringify(closed) }), new Date('2026-12-25T20:00:00Z'));
  assert.equal(status.open, false);
  assert.equal(status.closedToday, true);
  assert.equal(status.closedReason, 'Navidad');
  assert.equal(status.slots[0].date, '2026-12-26');
  assert.deepEqual(status.closures.map((item) => [item.date, item.branchName]), [['2026-12-25', ''], ['2026-12-26', 'Playa']]);
});

test('sin horario semanal un festivo también cierra la tienda y dice cuándo vuelve', () => {
  const settings = { business_hours_enabled: '0', business_closed_days_json: JSON.stringify([christmas]) };
  const status = storeStatus(context(settings), new Date('2026-12-25T20:00:00Z'));
  assert.equal(status.open, false);
  assert.equal(status.preorders, false);
  assert.match(status.nextOpening, /26 de diciembre/);
  assert.deepEqual(status.slots, []);
  assert.equal(storeStatus(context(settings), new Date('2026-12-26T20:00:00Z')).open, true);
});

test('el panel guarda el horario en los ajustes del negocio y valida lo que no tiene sentido', () => {
  const input = { hoursEnabled: true, preorders: true, schedule: week(), closedDays: [christmas] };
  const saved = availabilitySettings(input, { strict: true });
  assert.equal(saved.business_hours_enabled, '1');
  assert.equal(saved.chatbot_preorders_enabled, '1');
  assert.deepEqual(availabilityFrom(saved), { hoursEnabled: true, preorders: true, schedule: week(), closedDays: [christmas] });
  assert.equal(availabilitySettings(undefined), null);
  assert.throws(() => availabilitySettings({ ...input, schedule: week().map((day) => ({ ...day, enabled: false })) }, { strict: true }), /al menos un día/);
  assert.throws(() => availabilitySettings({ ...input, schedule: week('10:00', '10:00') }, { strict: true }), /no pueden ser iguales/);
  assert.match(source('src/routes/settings.js'), /\{ normalizeBusinessHours, normalizeClosedDays \} = require\('\.\.\/utils\/businessHours'\)/);
});

test('el servidor no acepta un pedido para ahora en un día cerrado, ni programado para un día cerrado o muy lejano', async () => {
  const day = (offset) => businessDateKey(new Date(Date.now() + offset * 86400000), zone);
  const tenant = { slug: 'alitas', phone_country: 'MX' };
  const body = { mode: 'pickup', name: 'Ana', phone: '6241234567', branchId: 1 };
  const today = context({ business_hours_enabled: '0', business_closed_days_json: JSON.stringify([{ date: day(0), label: 'Inventario' }]) });
  await assert.rejects(prepareCheckout(null, tenant, today, body), (error) => error.status === 409 && error.errorCode === 'STORE_CLOSED' && /Hoy estamos cerrados \(Inventario\)/.test(error.message));

  const later = context({ business_hours_json: JSON.stringify(week('00:00', '23:59')), business_closed_days_json: JSON.stringify([{ date: day(2), label: 'Feriado' }]) });
  await assert.rejects(prepareCheckout(null, tenant, later, { ...body, scheduledFor: `${day(2)}T13:00` }), /no atiende.*Feriado/);
  await assert.rejects(prepareCheckout(null, tenant, later, { ...body, scheduledFor: `${day(30)}T13:00` }), /próximos 14 días/);
});

test('la tienda avisa que está cerrada antes de pedir datos y deja programar con día y hora', () => {
  const page = source('public/js/store.js');
  assert.match(page, /if \(STEP === 1\) \{\n      if \(showClosed\(\)\) return;/);
  for (const piece of ['name="scheduleDay"', 'name="scheduleTime"', 'data-schedule', 'data-keep-browsing', 'function statusStripHtml']) assert.ok(page.includes(piece), piece);
  assert.doesNotMatch(page, /datetime-local/);
  assert.match(source('public/store.html'), /id="closedDialog"/);
  const panel = source('public/js/web-store.js');
  assert.match(panel, /\['horario', 'Horario'/);
  assert.match(panel, /availability: HOURS/);
});
