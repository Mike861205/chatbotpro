const PAID_MODULES = new Set(['empleados']);

const ALL_MODULES = Object.freeze([
  ['dashboard', 'Dashboard'], ['pedidos', 'Pedidos'], ['clientes', 'Clientes'], ['beneficios', 'Beneficios'],
  ['pos', 'Punto de venta'], ['gastos', 'Gastos'], ['ventas', 'Ventas'], ['ventas-productos', 'Ventas por producto'], ['ventas-hora', 'Ventas por hora'], ['canales-venta', 'Canales de venta'], ['plataformas', 'Plataformas'], ['vendedores-externos', 'Vendedor externo'], ['facturacion', 'Facturacion MX'],
  ['cfdi', 'CFDI emitidos'], ['cancelaciones', 'Cancelaciones'], ['cortes', 'Cortes'], ['semaforo', 'Semáforo de cajas'],
  ['kds', 'Pantallas KDS'], ['mensajes-caja', 'Mensajes en caja'], ['productos', 'Productos'], ['insumos', 'Insumos'], ['promociones', 'Promociones'], ['costos', 'Costo de ventas'],
  ['inventarios', 'Inventarios'], ['stock-sucursales', 'Stock por sucursal'],
  ['compras', 'Compras'], ['empleados', 'Productividad'], ['checador', 'Reloj checador'],
  ['chatbot', 'Mi chatbot'], ['tienda-web', 'Tienda web'], ['whatsapp', 'WhatsApp'], ['whatsapp-bot', 'WhatsApp Bot'],
  ['config', 'Mi negocio'], ['suscripciones', 'Suscripciones'], ['instrucciones', 'Instrucciones'],
]);

// Paid add-ons stay out of the standard module catalog until an entitlement
// flow is available. Existing module implementation and data remain intact.
const MODULES = Object.freeze(ALL_MODULES.filter(([key]) => !PAID_MODULES.has(key)));
const MODULE_KEYS = new Set(MODULES.map(([key]) => key));

function normalizeModules(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = []; }
  }
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item || '').trim()).filter((item) => MODULE_KEYS.has(item)))];
}

function hasModule(user, moduleKey) {
  return user?.role === 'owner' || normalizeModules(user?.permissions).includes(moduleKey);
}

// Lo que una caja (cajero) ve siempre.
const CASHIER_BASE_MODULES = Object.freeze(['pos', 'gastos', 'pedidos', 'cortes']);

// Lo que una caja ve mientras el dueño no configure su sucursal; el dueño lo puede quitar.
const CASHIER_DEFAULT_MODULES = Object.freeze(['cancelaciones', 'conteo-fisico']);

// Pantallas que sólo existen para las cajas (el administrador usa su módulo completo).
const CASHIER_ONLY_MODULES = Object.freeze(['conteo-fisico']);

// Encendidos aunque la sucursal ya tuviera una selección guardada de antes: sólo se apagan si el
// dueño los desmarca, y eso se recuerda como "-clave" en lo guardado.
const CASHIER_OPT_OUT_MODULES = Object.freeze(['conteo-fisico']);
const optOutMark = (key) => `-${key}`;

// Módulos extra que el dueño puede abrir a las cajas de una sucursal. Sólo entran los
// que el servidor sabe limitar a la sucursal de la caja (consulta filtrada o recortada
// en su ruta); el resto de los módulos mezcla datos de todas las sucursales y no se
// ofrece hasta que tenga su propio filtro.
const CASHIER_GRANTABLE_MODULES = Object.freeze([
  ['cancelaciones', 'Cancelaciones', 'Cancelaciones, cambios de pago y reimpresiones de su sucursal'],
  ['conteo-fisico', 'Conteo físico', 'Contar el inventario de su sucursal. Al guardar ajusta las existencias, deja el reporte y te avisa'],
  ['dashboard', 'Dashboard', 'Ventas, pedidos y productos más vendidos de su sucursal'],
  ['ventas', 'Ventas', 'Reporte de ventas, gastos y utilidad de su sucursal'],
  ['ventas-productos', 'Ventas por producto', 'Qué se vende más en su sucursal'],
  ['plataformas', 'Plataformas', 'Ventas de Uber, Didi y Rappi de su sucursal'],
  ['stock-sucursales', 'Stock por sucursal', 'Existencias de su sucursal (solo consulta)'],
  ['compras', 'Compras', 'Crear órdenes de compra para su sucursal'],
  ['compras-recibir', 'Recibir compras', 'Recibir en inventario las órdenes de su sucursal (mueve existencias y costos)'],
  ['checador', 'Reloj checador', 'Checar entrada y salida en su sucursal y ver el avance de horas del personal'],
]);
const CASHIER_GRANTABLE_KEYS = new Set(CASHIER_GRANTABLE_MODULES.map(([key]) => key));
// Permisos de caja que afinan un módulo (no son módulos del panel): sólo valen junto con él.
const CASHIER_SUB_PERMISSIONS = Object.freeze({ 'compras-recibir': 'compras' });
// Módulos que abren rutas de administración: sólo entran a los routers que se declaran
// capaces de limitarse a la sucursal de la caja (allowCashierModules).
const CASHIER_ELEVATED_KEYS = new Set([...CASHIER_GRANTABLE_KEYS].filter((key) => !CASHIER_DEFAULT_MODULES.includes(key) && !CASHIER_SUB_PERMISSIONS[key]));

function normalizeCashierModuleList(raw) {
  if (!Array.isArray(raw)) return [];
  const list = [...new Set(raw.map((item) => String(item || '').trim()).filter((item) => CASHIER_GRANTABLE_KEYS.has(item)))];
  return list.filter((item) => !CASHIER_SUB_PERMISSIONS[item] || list.includes(CASHIER_SUB_PERMISSIONS[item]));
}

// Lo que el dueño dejó marcado en pantalla -> lo que se guarda (recordando lo que apagó).
function cashierSelectionToStored(raw) {
  const list = normalizeCashierModuleList(raw);
  return [...list, ...CASHIER_OPT_OUT_MODULES.filter((key) => !list.includes(key)).map(optOutMark)];
}

// { "<sucursal>": ["ventas", ...] } -> mismo mapa, sólo con sucursales válidas y módulos permitidos.
// Una lista vacía se conserva: significa "configurada sin módulos" (distinto de no configurada).
function normalizeCashierModuleMap(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = {}; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [branchId, list] of Object.entries(value)) {
    const id = Number(branchId);
    if (!Number.isInteger(id) || id <= 0) continue;
    if (!Array.isArray(list)) continue;
    out[String(id)] = [
      ...normalizeCashierModuleList(list),
      ...CASHIER_OPT_OUT_MODULES.map(optOutMark).filter((mark) => list.includes(mark)),
    ];
  }
  return out;
}

function cashierModulesForBranch(raw, branchId) {
  const id = Number(branchId);
  if (!Number.isInteger(id) || id <= 0) return [];
  const map = normalizeCashierModuleMap(raw);
  if (!Object.prototype.hasOwnProperty.call(map, String(id))) return [...CASHIER_DEFAULT_MODULES];
  const stored = map[String(id)];
  const list = normalizeCashierModuleList(stored);
  const defaults = CASHIER_OPT_OUT_MODULES.filter((key) => !list.includes(key) && !stored.includes(optOutMark(key)));
  return [...list, ...defaults];
}

module.exports = {
  MODULES, MODULE_KEYS, PAID_MODULES, normalizeModules, hasModule,
  CASHIER_BASE_MODULES, CASHIER_DEFAULT_MODULES, CASHIER_GRANTABLE_MODULES, CASHIER_GRANTABLE_KEYS, CASHIER_ELEVATED_KEYS, CASHIER_SUB_PERMISSIONS,
  CASHIER_ONLY_MODULES, CASHIER_OPT_OUT_MODULES,
  normalizeCashierModuleList, normalizeCashierModuleMap, cashierModulesForBranch, cashierSelectionToStored,
};
