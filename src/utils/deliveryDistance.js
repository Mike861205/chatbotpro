/**
 * Envío a domicilio por distancia: cada sucursal tiene un punto en el mapa y un tabulador de costos por km.
 * Un tabulador (`tables`) se comparte entre las sucursales que se le liguen; las que no están en ninguno usan el general.
 *
 * Cada sucursal tiene un área (`coverage`): automática (hasta el último rango), un círculo de N km o una forma libre.
 *
 * 1. Se decide qué sucursal atiende: la de la zona extra donde cae el cliente; si no, la más cercana de las que lo cubren.
 * 2. Se miden los km de esa sucursal al cliente y se busca el costo en su tabla. Dentro del área pero más lejos que
 *    el último rango se cobra el último costo. Fuera de todas las áreas el costo queda por confirmar.
 *
 * Es una alternativa a las zonas con costo fijo (`delivery_zones_geojson`): `delivery_mode` dice cuál está en uso.
 * La distancia se calcula aquí, sin servicios externos: no cuesta, no falla y no comparte la ubicación del cliente.
 */
const MODE_KEY = 'delivery_mode';
const CONFIG_KEY = 'delivery_distance_json';
const MODES = ['zones', 'distance'];
// «Por calles» = línea recta + 30 %, el rodeo típico dentro de una ciudad.
const MEASURES = { road: 1.3, straight: 1 };
const LIMITS = { tiers: 20, tables: 50, branches: 200, areas: 100, points: 200, km: 500, fee: 100000 };
const COLOR = /^#[0-9a-f]{6}$/i;

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][1];
    const yi = polygon[i][0];
    const xj = polygon[j][1];
    const yj = polygon[j][0];
    const intersects =
      yi > point[0] !== yj > point[0] &&
      point[1] < ((xj - xi) * (point[0] - yi)) / ((yj - yi) || Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function straightKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad;
  const dLng = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const isBlank = (value) => value === null || value === undefined || value === '';

function toPoint(lat, lng) {
  if (isBlank(lat) || isBlank(lng)) return null;
  const point = [Number(lat), Number(lng)];
  return Number.isFinite(point[0]) && Number.isFinite(point[1]) && Math.abs(point[0]) <= 90 && Math.abs(point[1]) <= 180 ? point : null;
}

function normalizeTiers(raw, where) {
  if (!Array.isArray(raw) || !raw.length) throw new Error(`Agrega al menos un rango de kilómetros en ${where}`);
  if (raw.length > LIMITS.tiers) throw new Error(`Puedes usar hasta ${LIMITS.tiers} rangos de kilómetros`);
  let previous = 0;
  return raw.map((tier) => {
    const upTo = isBlank(tier?.upTo) ? NaN : Math.round(Number(tier.upTo) * 10) / 10;
    const fee = isBlank(tier?.fee) ? NaN : Math.round(Number(tier.fee) * 100) / 100;
    if (!Number.isFinite(upTo) || upTo <= 0 || upTo > LIMITS.km) throw new Error(`Escribe hasta qué kilómetro llega cada rango en ${where}`);
    if (upTo <= previous) throw new Error(`En ${where} cada rango debe llegar más lejos que el anterior (revisa el de ${upTo} km)`);
    if (!Number.isFinite(fee) || fee < 0 || fee > LIMITS.fee) throw new Error(`Escribe el costo del rango hasta ${upTo} km en ${where}`);
    previous = upTo;
    return { upTo, fee };
  });
}

function normalizePoints(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, LIMITS.points).map((point) => toPoint(point?.[0], point?.[1])).filter(Boolean);
}

function normalizeCoverage(raw, name) {
  if (raw?.type === 'circle') {
    const km = Math.round(Number(raw.km) * 10) / 10;
    if (!(km > 0) || km > LIMITS.km) throw new Error(`Revisa el tamaño del área de ${name || 'la sucursal'}`);
    return { type: 'circle', km };
  }
  if (raw?.type === 'shape') {
    const points = normalizePoints(raw.points);
    if (points.length < 3) throw new Error(`El área de ${name || 'la sucursal'} necesita al menos 3 puntos en el mapa`);
    return { type: 'shape', points };
  }
  return null;
}

/** Tabuladores compartidos. Una sucursal pertenece a uno solo: si viene repetida, gana el primero. */
function normalizeTables(input) {
  // Lo guardado antes de los tabuladores: cada «tabla propia» de una sucursal pasa a ser su tabulador.
  const raw = Array.isArray(input.tables) ? input.tables : (Array.isArray(input.branches) ? input.branches : [])
    .filter((item) => Array.isArray(item?.tiers))
    .map((item) => ({ id: `branch-${item.id}`, name: item.name, branchIds: [item.id], tiers: item.tiers }));
  const taken = new Set();
  return raw.slice(0, LIMITS.tables).map((table, index) => {
    const name = String(table?.name || '').trim().slice(0, 60) || `Tabulador ${index + 2}`;
    const branchIds = [];
    for (const value of Array.isArray(table?.branchIds) ? table.branchIds.slice(0, LIMITS.branches) : []) {
      const id = Number(value);
      if (!Number.isInteger(id) || id <= 0 || taken.has(id)) continue;
      taken.add(id);
      branchIds.push(id);
    }
    return { id: String(table?.id || `tab-${index + 1}`).slice(0, 60), name, branchIds, tiers: normalizeTiers(table?.tiers, `el tabulador «${name}»`) };
  });
}

/** Valida lo que manda el panel. Lanza un error que se puede mostrar tal cual. */
function normalizeDistanceConfig(raw) {
  let input = raw;
  if (typeof raw === 'string') {
    try { input = JSON.parse(raw || '{}'); } catch { throw new Error('La configuración de envío por distancia no es válida'); }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('La configuración de envío por distancia no es válida');

  const tables = normalizeTables(input);
  const branches = [];
  for (const item of Array.isArray(input.branches) ? input.branches.slice(0, LIMITS.branches) : []) {
    const id = Number(item?.id);
    const point = toPoint(item?.lat, item?.lng);
    if (!Number.isInteger(id) || id <= 0 || !point || branches.some((branch) => branch.id === id)) continue;
    const name = String(item.name || '').trim().slice(0, 100);
    branches.push({
      id, name, lat: point[0], lng: point[1],
      tiers: tables.find((table) => table.branchIds.includes(id))?.tiers || null,
      coverage: normalizeCoverage(item.coverage, name),
    });
  }

  const areas = (Array.isArray(input.areas) ? input.areas : []).slice(0, LIMITS.areas).map((area, index) => {
    const points = normalizePoints(area?.points);
    const name = String(area?.name || '').trim().slice(0, 60) || `Zona ${index + 1}`;
    if (points.length < 3) throw new Error(`«${name}» necesita al menos 3 puntos en el mapa`);
    const branchId = Number(area?.branchId);
    if (!branches.some((branch) => branch.id === branchId)) throw new Error(`Ubica en el mapa la sucursal que atiende «${name}»`);
    return { id: String(area?.id || `area-${index + 1}`).slice(0, 60), name, branchId, color: COLOR.test(area?.color) ? area.color : '#0ea5e9', points };
  });

  return { measure: MEASURES[input.measure] ? input.measure : 'road', tiers: normalizeTiers(input.tiers, 'la tabla general'), tables, branches, areas };
}

/** Lo que usa el pedido: `null` si el negocio cobra por zonas. Una configuración dañada queda sin sucursales → «por validar». */
function parseDistancePlan(mode, raw) {
  if (mode !== 'distance') return null;
  try {
    return normalizeDistanceConfig(raw);
  } catch {
    return { measure: 'road', tiers: [], branches: [], areas: [] };
  }
}

/** Quita sucursales desactivadas o borradas para que nunca reciban pedidos, y usa su nombre actual. */
function withActiveBranches(plan, activeBranches) {
  if (!plan) return null;
  const names = new Map(activeBranches.map((branch) => [Number(branch.id), branch.name]));
  const branches = plan.branches.filter((branch) => names.has(branch.id)).map((branch) => ({ ...branch, name: names.get(branch.id) || branch.name }));
  return { ...plan, branches, areas: plan.areas.filter((area) => names.has(area.branchId)) };
}

function covers(branch, tiers, km, point) {
  if (branch.coverage?.type === 'shape') return pointInPolygon(point, branch.coverage.points);
  return km <= (branch.coverage?.type === 'circle' ? branch.coverage.km : tiers[tiers.length - 1].upTo);
}

/** Misma forma que devuelve una zona con costo fijo. Sin `zoneName` = fuera de cobertura (el negocio valida el costo). */
function quoteByDistance(plan, lat, lng) {
  const point = [Number(lat), Number(lng)];
  const kmTo = (branch) => Math.round(straightKm([branch.lat, branch.lng], point) * MEASURES[plan.measure] * 10) / 10;
  const area = plan.areas.find((item) => pointInPolygon(point, item.points)) || null;
  let branch = area ? plan.branches.find((item) => item.id === area.branchId) : null;
  let covered = Boolean(branch);
  if (!branch) {
    const byDistance = plan.branches.map((item) => ({ item, km: straightKm([item.lat, item.lng], point) })).sort((a, b) => a.km - b.km).map(({ item }) => item);
    branch = byDistance.find((item) => covers(item, item.tiers || plan.tiers, kmTo(item), point)) || null;
    covered = Boolean(branch);
    branch ||= byDistance[0] || null;
  }
  if (!branch) return { fee: 0, zoneName: '', branchId: null, branchName: '', resolvedLabel: '', km: null, areaName: '' };
  // Se cobra sobre el mismo número redondeado que se muestra: «3.0 km» nunca paga el rango siguiente.
  const km = kmTo(branch);
  const tiers = branch.tiers || plan.tiers;
  const inTable = tiers.find((item) => km <= item.upTo) || null;
  const tier = covered ? inTable || tiers[tiers.length - 1] : null;
  const label = `${km} km de distancia`;
  return {
    fee: tier ? tier.fee : 0,
    zoneName: tier ? label : '',
    // Aunque quede fuera del área se asigna la sucursal, para que alguien vea el pedido y confirme el costo.
    branchId: branch.id,
    branchName: branch.name,
    resolvedLabel: `${label} de ${branch.name}`,
    km,
    areaName: area?.name || '',
    beyondTable: Boolean(tier && !inTable),
  };
}

module.exports = {
  CONFIG_KEY, MODE_KEY, MODES,
  normalizeDistanceConfig, parseDistancePlan, pointInPolygon, quoteByDistance, straightKm, withActiveBranches,
};
