const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDistanceConfig, parseDistancePlan, quoteByDistance, straightKm, withActiveBranches } = require('../src/utils/deliveryDistance');
const { resolveDeliveryFee, parseDeliveryZones } = require('../src/chatbot/engine');

// 1° de latitud ≈ 111.19 km: permite colocar clientes a una distancia exacta en línea recta.
const north = (km) => 22.9 + km / 111.1949;
const LNG = -109.9;
const base = (extra = {}) => ({
  measure: 'straight',
  tiers: [{ upTo: 3, fee: 50 }, { upTo: 4, fee: 60 }],
  branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG }, { id: 2, name: 'Lomas', lat: north(10), lng: LNG }],
  ...extra,
});
const plan = (extra) => normalizeDistanceConfig(base(extra));

test('el ejemplo del negocio: de 0 a 3 km cuesta 50, de 3 a 4 cuesta 60 y más lejos queda por confirmar', () => {
  assert.equal(quoteByDistance(plan(), 22.9, LNG).fee, 50);
  assert.equal(quoteByDistance(plan(), north(3), LNG).fee, 50, 'el límite pertenece al rango que termina ahí');
  assert.equal(quoteByDistance(plan(), north(3.2), LNG).fee, 60);
  const far = quoteByDistance(plan(), north(4.5), LNG);
  assert.deepEqual([far.fee, far.zoneName, far.branchId], [0, '', 1], 'sin costo, por validar, pero con sucursal que lo atienda');
});

test('va a la sucursal más cercana, salvo que caiga en la zona de otra', () => {
  assert.equal(quoteByDistance(plan(), north(9), LNG).branchName, 'Lomas');
  const square = [[22.89, LNG - 0.01], [22.89, LNG + 0.01], [22.91, LNG + 0.01], [22.91, LNG - 0.01]];
  const zoned = plan({ tiers: [{ upTo: 20, fee: 90 }], areas: [{ name: 'Centro', branchId: 2, points: square }] });
  const quote = quoteByDistance(zoned, 22.9, LNG);
  assert.deepEqual([quote.branchId, quote.km, quote.fee, quote.areaName], [2, 10, 90, 'Centro'], 'los km se miden desde la sucursal que atiende');
});

test('una sucursal puede tener su propia tabla y «por calles» suma 30 %', () => {
  const own = plan({ branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG, tiers: [{ upTo: 5, fee: 0 }] }] });
  assert.equal(quoteByDistance(own, north(4.5), LNG).fee, 0);
  assert.equal(quoteByDistance(own, north(4.5), LNG).zoneName, '4.5 km de distancia', 'envío gratis no se confunde con fuera de cobertura');
  assert.equal(quoteByDistance(plan({ measure: 'road' }), north(2), LNG).km, 2.6);
  assert.ok(Math.abs(straightKm([22.9, LNG], [north(10), LNG]) - 10) < 0.01);
});

test('un tabulador lo comparten las sucursales ligadas y las demás usan el general', () => {
  const branches = [1, 2, 3].map((id) => ({ id, name: `S${id}`, lat: north(id * 10), lng: LNG }));
  const shared = plan({ branches, tables: [{ id: 'cabos', name: 'Los Cabos', branchIds: [1, 2], tiers: [{ upTo: 5, fee: 35 }] }] });
  assert.deepEqual([1, 2, 3].map((id) => quoteByDistance(shared, north(id * 10 + 1), LNG).fee), [35, 35, 50]);
  const twice = plan({ branches, tables: [{ name: 'A', branchIds: [1], tiers: [{ upTo: 5, fee: 10 }] }, { name: 'B', branchIds: [1, 2], tiers: [{ upTo: 5, fee: 20 }] }] });
  assert.deepEqual(twice.tables.map((table) => table.branchIds), [[1], [2]], 'una sucursal pertenece a un solo tabulador');
  assert.deepEqual(normalizeDistanceConfig(JSON.stringify(shared)), shared, 'guardar y volver a leer no cambia nada');
  assert.throws(() => plan({ tables: [{ name: 'Centro', branchIds: [], tiers: [] }] }), /tabulador «Centro»/);
});

test('las tablas propias guardadas antes se convierten en tabuladores', () => {
  const old = plan({ branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG, tiers: [{ upTo: 5, fee: 25 }] }] });
  assert.deepEqual(old.tables, [{ id: 'branch-1', name: 'Auroras', branchIds: [1], tiers: [{ upTo: 5, fee: 25 }] }]);
  assert.equal(quoteByDistance(old, 22.9, LNG).fee, 25);
});

test('el área de cada sucursal se agranda en círculo y más allá de la tabla cobra el último costo', () => {
  const wide = plan({ branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG, coverage: { type: 'circle', km: 8 } }] });
  const quote = quoteByDistance(wide, north(7), LNG);
  assert.deepEqual([quote.fee, quote.zoneName, quote.beyondTable], [60, '7 km de distancia', true]);
  assert.equal(quoteByDistance(wide, north(8.5), LNG).zoneName, '');
  const small = plan({ branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG, coverage: { type: 'circle', km: 1 } }] });
  assert.equal(quoteByDistance(small, north(2), LNG).zoneName, '', 'un círculo menor que la tabla también limita');
});

test('la forma libre puede ser corta de un lado y larga del otro, y decide entre sucursales', () => {
  // Auroras cubre 1 km al sur y 8 km al norte; Lomas (a 10 km) sólo cubre 1 km.
  const shape = { type: 'shape', points: [[north(-1), LNG - 0.05], [north(-1), LNG + 0.05], [north(8), LNG + 0.05], [north(8), LNG - 0.05]] };
  const shaped = plan({ branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG, coverage: shape }, { id: 2, name: 'Lomas', lat: north(10), lng: LNG, coverage: { type: 'circle', km: 1 } }] });
  assert.equal(quoteByDistance(shaped, north(-2), LNG).zoneName, '', 'a 2 km pero del lado corto: fuera');
  const north7 = quoteByDistance(shaped, north(7), LNG);
  assert.deepEqual([north7.branchName, north7.fee], ['Auroras', 60], 'Lomas está más cerca, pero no llega hasta ahí');
  assert.throws(() => plan({ branches: [{ id: 1, name: 'Auroras', lat: 22.9, lng: LNG, coverage: { type: 'shape', points: [[1, 1]] } }] }), /al menos 3 puntos/);
});

test('las sucursales desactivadas no reciben pedidos ni conservan zonas', () => {
  const active = withActiveBranches(plan(), [{ id: 2, name: 'Lomas del Sol' }]);
  assert.deepEqual([quoteByDistance(active, 22.9, LNG).branchName, active.branches.length], ['Lomas del Sol', 1]);
  assert.equal(quoteByDistance(withActiveBranches(plan(), []), 22.9, LNG).branchId, null);
});

test('rechaza tablas incompletas o desordenadas y zonas sin sucursal ubicada', () => {
  assert.throws(() => plan({ tiers: [] }), /al menos un rango/);
  assert.throws(() => plan({ tiers: [{ upTo: 3, fee: '' }] }), /Escribe el costo/);
  assert.throws(() => plan({ tiers: [{ upTo: 4, fee: 60 }, { upTo: 3, fee: 50 }] }), /más lejos que el anterior/);
  assert.throws(() => plan({ areas: [{ name: 'X', branchId: 9, points: [[1, 1], [1, 2], [2, 2]] }] }), /Ubica en el mapa la sucursal/);
});

test('el método elegido manda y las zonas con costo fijo siguen igual cuando no se usa distancia', async () => {
  const zones = parseDeliveryZones(JSON.stringify([{ name: 'Centro', fee: 45, branchId: 7, points: [[22, -110], [22, -109], [23, -109], [23, -110]] }]));
  const raw = JSON.stringify(base());
  assert.equal(parseDistancePlan('zones', raw), null);
  assert.equal(parseDistancePlan('', raw), null);
  assert.equal((await resolveDeliveryFee({ lat: 22.9, lng: LNG }, '', [], zones, parseDistancePlan('zones', raw))).fee, 45);
  const quote = await resolveDeliveryFee({ lat: 22.9, lng: LNG }, '', [], zones, parseDistancePlan('distance', raw));
  assert.deepEqual(quote, { fee: 50, zoneName: '0 km de distancia', branchId: 1, branchName: 'Auroras', resolvedLabel: '0 km de distancia de Auroras' });
  assert.equal((await resolveDeliveryFee({ lat: 22.9, lng: LNG }, '', [], zones, parseDistancePlan('distance', '{roto'))).zoneName, '', 'una configuración dañada queda por validar, no cobra mal');
});
