const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  FIELD_SALES_MODULE,
  isFieldSalesModel,
  normalizeSellerInput,
  saleKey,
  soldAtFrom,
  resolvePeriod,
  saleClients,
  settleSeller,
} = require('../src/utils/fieldSales');
const { MODULE_KEYS } = require('../src/utils/modules');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const seller = { name: 'Juan', username: ' Juan.Ruta ', password: 'secreto1', branchId: 1, stockMode: 'assigned' };

test('vendedor externo sólo existe en abarrotes, mueblería y salud', () => {
  assert.equal(FIELD_SALES_MODULE, 'vendedores-externos');
  assert.ok([...MODULE_KEYS].includes(FIELD_SALES_MODULE));
  for (const model of ['grocery', 'furniture', 'health']) assert.equal(isFieldSalesModel(model), true, model);
  for (const model of ['restaurant', '', undefined]) assert.equal(isFieldSalesModel(model), false, String(model));
});

test('alta de vendedor: normaliza el usuario y exige contraseña, sucursal e inventario', () => {
  assert.equal(normalizeSellerInput(seller, { isNew: true }).username, 'juan.ruta');
  assert.throws(() => normalizeSellerInput({ ...seller, password: '' }, { isNew: true }), /contraseña/);
  assert.doesNotThrow(() => normalizeSellerInput({ ...seller, password: '' }));
  assert.throws(() => normalizeSellerInput({ ...seller, username: 'con espacios' }), /usuario/);
  assert.throws(() => normalizeSellerInput({ ...seller, branchId: 0 }), /sucursal/);
  assert.throws(() => normalizeSellerInput({ ...seller, stockMode: 'todo' }), /inventario/);
});

test('la clave de la venta se separa por vendedor y rechaza claves débiles', () => {
  assert.equal(saleKey(7, 'abcdefghijkl'), 'vs7_abcdefghijkl');
  assert.throws(() => saleKey(7, 'corta'), /seguridad/);
  assert.throws(() => saleKey(7, "abcdefghijk' OR 1=1"), /seguridad/);
});

test('la hora de una venta sin señal sólo se respeta hasta 72 horas atrás', () => {
  const now = Date.parse('2026-12-26T18:00:00Z');
  const hoursAgo = (hours) => new Date(now - hours * 3600e3).toISOString();
  assert.equal(soldAtFrom(hoursAgo(5), true, now).toISOString(), hoursAgo(5));
  assert.equal(soldAtFrom(hoursAgo(5), false, now), null);
  assert.equal(soldAtFrom(hoursAgo(80), true, now), null);
  assert.equal(soldAtFrom(hoursAgo(-1), true, now), null);
});

test('la semana empieza en lunes en la zona del negocio', () => {
  // Domingo 27 a las 02:00 UTC todavía es sábado 26 en Mazatlán.
  const range = resolvePeriod({ period: 'week' }, 'America/Mazatlan', new Date('2026-12-27T02:00:00Z'));
  assert.deepEqual(range, { period: 'week', startDate: '2026-12-21', endDate: '2026-12-26' });
});

test('Pedidos no consulta las tablas de ruta cuando no hay ventas de vendedor', async () => {
  const clients = await saleClients({ all: () => assert.fail('no debe consultar') }, []);
  assert.equal(clients.size, 0);
});

test('liquidación: no acepta efectivo negativo si el vendedor debe entregar', async () => {
  const t = {
    schema: null,
    get: async () => ({ id: 1, name: 'Juan' }),
    all: async () => [{ method: 'cash', amount: 100 }],
    run: async () => ({}),
    tx: async (work) => work(t),
  };
  await assert.rejects(() => settleSeller(t, 1, { receivedCash: -10 }, { actor: 'admin' }));
});

test('la caja no lista ni modifica las ventas en ruta', () => {
  const pos = read('src/routes/pos.js');
  assert.ok((pos.match(/source_channel[^\n]*'vendedor'/g) || []).length >= 3);
  assert.match(pos, /assertRegisterSale/);
});

test('la sesión del vendedor usa su propia cookie y audiencia', () => {
  const route = read('src/routes/vendorApp.js');
  assert.match(route, /cbp_vendor_token/);
  assert.match(route, /cbp:vendor/);
  assert.doesNotMatch(read('src/routes/fieldSales.js'), /cbp_vendor_token/);
});
