const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const orders = read('src', 'routes', 'orders.js');
const pos = read('src', 'routes', 'pos.js');
const app = read('public', 'js', 'app.js');

test('el cajero tiene acceso a pedidos, cancelaciones y cortes con aislamiento de sucursal', () => {
  // Backend orders
  assert.match(orders, /req\.user\?\.role === 'cashier'/);
  assert.match(orders, /COALESCE\(service_branch_id, pickup_branch_id\) =/);
  assert.doesNotMatch(orders, /router\.use\(requireOwner\)/);

  // Backend audit-log and cuts
  assert.match(pos, /router\.get\('\/audit-log', async/);
  assert.match(pos, /router\.get\('\/cuts', async/);
  assert.match(pos, /const isCashier = req\.user\?\.role === 'cashier'/);

  // Frontend allowed views & scoping
  assert.match(app, /CASHIER_ALLOWED_VIEWS = new Set\(\['pos', 'gastos', 'pedidos', 'cortes'\]\)/);
  // Cancelaciones ahora la decide el dueño por sucursal (activa mientras no la quite).
  assert.match(pos, /if \(isCashier && !\(req\.user\.cashierModules \|\| \[\]\)\.includes\('cancelaciones'\)\)/);
  // (la vista permitida ahora también incluye los módulos extra que abre el dueño)
  assert.match(app, /if \(isCashierUser\(\)\) \{\s*return cashierViewAllowed\(view\) \? view : 'pos';\s*\}/);
  assert.match(app, /return CASHIER_ALLOWED_VIEWS\.has\(view\) \|\| cashierGrantedViews\(\)\.includes\(view\);/);
  assert.match(app, /AUDIT_BRANCH = ME\?\.branchId \? String\(ME\.branchId\) : 'general'/);
  assert.match(app, /CUTS_BRANCH = ME\?\.branchId \? String\(ME\.branchId\) : 'general'/);
});

// ── Módulos extra que el dueño abre a las cajas de una sucursal ──
const {
  CASHIER_BASE_MODULES, CASHIER_DEFAULT_MODULES, CASHIER_GRANTABLE_MODULES, CASHIER_ELEVATED_KEYS, CASHIER_SUB_PERMISSIONS, MODULE_KEYS,
  normalizeCashierModuleList, normalizeCashierModuleMap, cashierModulesForBranch, CASHIER_ONLY_MODULES,
} = require('../src/utils/modules');

test('los módulos de siempre de la caja no cambian y los extra salen de un catálogo cerrado', () => {
  assert.deepEqual([...CASHIER_BASE_MODULES], ['pos', 'gastos', 'pedidos', 'cortes']);
  assert.deepEqual([...CASHIER_DEFAULT_MODULES], ['cancelaciones', 'conteo-fisico']);
  const grantable = CASHIER_GRANTABLE_MODULES.map(([key]) => key);
  assert.deepEqual(grantable, [
    'cancelaciones', 'conteo-fisico', 'dashboard', 'ventas', 'ventas-productos', 'plataformas', 'stock-sucursales', 'compras', 'compras-recibir', 'checador',
  ]);
  assert.deepEqual({ ...CASHIER_SUB_PERMISSIONS }, { 'compras-recibir': 'compras' });
  assert.deepEqual([...CASHIER_ELEVATED_KEYS], grantable.filter((key) => !['cancelaciones', 'conteo-fisico', 'compras-recibir'].includes(key)));
  for (const key of grantable) {
    assert.ok(MODULE_KEYS.has(key) || CASHIER_ONLY_MODULES.includes(key) || MODULE_KEYS.has(CASHIER_SUB_PERMISSIONS[key]), key + ' debe ser un módulo real o afinar uno');
    assert.ok(!CASHIER_BASE_MODULES.includes(key), key + ' no repite uno de base');
  }
  // Nada que mezcle datos de todas las sucursales o toque la cuenta del negocio.
  for (const never of ['config', 'suscripciones', 'inventarios', 'productos', 'insumos', 'costos', 'clientes', 'facturacion', 'whatsapp', 'empleados']) {
    assert.ok(!grantable.includes(never), never + ' no se ofrece a las cajas');
  }
});

test('normalizeCashierModuleMap sólo conserva sucursales válidas y módulos permitidos', () => {
  assert.deepEqual(normalizeCashierModuleList(['ventas', 'ventas', 'config', ' dashboard ', 7, null]), ['ventas', 'dashboard']);
  assert.deepEqual(normalizeCashierModuleList('ventas'), []);
  // "Recibir compras" sin Compras no vale.
  assert.deepEqual(normalizeCashierModuleList(['compras-recibir', 'ventas']), ['ventas']);
  assert.deepEqual(normalizeCashierModuleList(['compras-recibir', 'compras']), ['compras-recibir', 'compras']);
  assert.deepEqual(
    normalizeCashierModuleMap({ 3: ['ventas', 'compras', 'config'], x: ['ventas'], 0: ['ventas'], '-1': ['dashboard'], 5: [], 6: 'ventas' }),
    { 3: ['ventas', 'compras'], 5: [] }
  );
  assert.deepEqual(normalizeCashierModuleMap('{"2":["plataformas"]}'), { 2: ['plataformas'] });
  for (const bad of ['', 'no es json', '[]', '"x"', null, undefined, 5, ['ventas']]) {
    assert.deepEqual(normalizeCashierModuleMap(bad), {}, 'entrada inválida: ' + JSON.stringify(bad));
  }
  assert.deepEqual(cashierModulesForBranch('{"2":["ventas"],"3":["dashboard"]}', 2), ['ventas', 'conteo-fisico']);
  // Sucursal nunca configurada: lo predeterminado. Configurada vacía: sólo lo que viene encendido hasta que lo apaguen.
  assert.deepEqual(cashierModulesForBranch('{"2":["ventas"]}', 9), ['cancelaciones', 'conteo-fisico']);
  assert.deepEqual(cashierModulesForBranch('{}', 9), ['cancelaciones', 'conteo-fisico']);
  assert.deepEqual(cashierModulesForBranch('{"9":[]}', 9), ['conteo-fisico']);
  assert.deepEqual(cashierModulesForBranch('{"2":["ventas"]}', null), []);
  assert.deepEqual(cashierModulesForBranch('{"2":["ventas"]}', 'abc'), []);
});

function runGuard(guard, user, extra = {}) {
  const req = { user, ...extra };
  const result = { next: false, status: null };
  const res = { status(code) { result.status = code; return { json() { return result; } }; } };
  guard(req, res, () => { result.next = true; });
  return { ...result, req };
}

// Los tres pasos de un router: allowCashierModules -> requireModules -> requireOwner.
function runChain(guards, user) {
  const req = { user };
  for (const guard of guards) {
    const step = runGuard(guard, user, req);
    Object.assign(req, step.req);
    if (!step.next) return { status: step.status, req };
  }
  return { next: true, req };
}

test('requireModules/requireOwner: la caja entra sólo al módulo que el dueño le abrió', () => {
  const { requireModules, requireOwner, allowCashierModules } = require('../src/middleware/auth');
  const sales = requireModules('ventas', 'ventas-productos', 'plataformas', 'cortes', 'cancelaciones', 'pos');
  const dashboard = requireModules('dashboard');
  const cashier = (cashierModules) => ({ role: 'cashier', branchId: 4, permissions: [], cashierModules });
  const salesChain = [allowCashierModules('ventas', 'ventas-productos', 'plataformas'), sales, requireOwner];
  const dashboardChain = [allowCashierModules('dashboard'), dashboard, requireOwner];

  // Con "ventas" abierto pasa los tres filtros del router de ventas.
  let step = runChain(salesChain, cashier(['ventas']));
  assert.equal(step.next, true);
  assert.deepEqual(step.req.cashierGranted, ['ventas']);

  // Sin nada abierto sigue como siempre: entra por sus módulos de base pero requireOwner la frena.
  step = runChain(salesChain, cashier([]));
  assert.equal(step.status, 403);
  assert.equal(step.req.cashierGranted, undefined);

  // Un permiso de otro módulo no abre éste.
  assert.equal(runChain(dashboardChain, cashier(['ventas'])).status, 403);
  assert.equal(runChain(dashboardChain, cashier([])).status, 403);
  assert.equal(runChain(dashboardChain, cashier(['dashboard'])).next, true);
  // Sin la declaración del router, ni el módulo abierto da acceso.
  assert.equal(runGuard(dashboard, cashier(['dashboard'])).status, 403);

  // Compras abierta no abre los otros routers que comparten la clave "compras".
  const comprasCashier = cashier(['compras', 'cancelaciones']);
  for (const keys of [
    ['productos', 'pos', 'costos', 'inventarios', 'compras', 'chatbot'],
    ['insumos', 'productos', 'costos', 'inventarios', 'compras'],
    ['costos', 'insumos', 'productos', 'inventarios', 'compras'],
    ['config', 'pos', 'compras'],
  ]) {
    const chain = runChain([requireModules(...keys), requireOwner], comprasCashier);
    assert.equal(chain.status, 403, keys.join(','));
  }
  assert.equal(runChain([allowCashierModules('stock-sucursales'), requireModules('stock-sucursales', 'compras', 'inventarios'), requireOwner], comprasCashier).status, 403);
  assert.equal(runChain([allowCashierModules('compras'), requireModules('compras'), requireOwner], comprasCashier).next, true);
  assert.equal(runChain([allowCashierModules('checador'), requireModules('checador'), requireOwner], comprasCashier).status, 403);
  assert.equal(runChain([allowCashierModules('checador'), requireModules('checador'), requireOwner], cashier(['checador'])).next, true);

  // Cancelaciones no es un módulo de administración: no se puede declarar para abrir routers.
  assert.equal(runChain([allowCashierModules('cancelaciones'), requireModules('cancelaciones'), requireOwner], cashier(['cancelaciones'])).status, 403);
  assert.equal(runGuard(requireModules('cancelaciones'), cashier(['cancelaciones'])).next, true);
  assert.equal(runGuard(requireModules('cancelaciones'), cashier([])).status, 403);

  // Lo que ya funcionaba: rutas de base abiertas, sin pasar por requireOwner.
  assert.equal(runGuard(requireModules('gastos'), cashier([])).next, true);
  assert.equal(runGuard(requireModules('productos'), cashier(['ventas', 'dashboard'])).status, 403);

  // Dueño y personal interno no cambian.
  assert.equal(runGuard(dashboard, { role: 'owner', permissions: [] }).next, true);
  assert.equal(runGuard(dashboard, { role: 'staff', permissions: ['dashboard'] }).next, true);
  assert.equal(runGuard(dashboard, { role: 'staff', permissions: ['ventas'] }).status, 403);
  assert.equal(runGuard(requireOwner, { role: 'owner' }).next, true);
  assert.equal(runGuard(requireOwner, { role: 'staff' }).next, true);
  // Una marca de concesión no vale para quien no es caja.
  assert.equal(runGuard(requireOwner, { role: 'cashier' }, { cashierGranted: [] }).status, 403);
});

test('la sucursal de la caja la fija el servidor en cada ruta que se le abre', () => {
  const salesJs = read('src', 'routes', 'sales.js');
  const dashboardJs = read('src', 'routes', 'dashboard.js');
  const stockJs = read('src', 'routes', 'branchStock.js');
  const cashiersJs = read('src', 'routes', 'cashiers.js');
  const authJs = read('src', 'routes', 'auth.js');
  const mwJs = read('src', 'middleware', 'auth.js');

  // ventas: las seis consultas (report, detail, range, by-product, by-category, platforms) leen la sucursal de scopedBranch, nunca directo de la URL
  assert.equal((salesJs.match(/branchSql\(scopedBranch\(req\), params\)/g) || []).length, 6);
  assert.equal((salesJs.match(/branchSql\(req\.query\.branch/g) || []).length, 0);
  assert.match(salesJs, /String\(Number\(req\.user\.branchId\)\) : req\.query\.branch/);
  // y las listas que no se filtran se recortan
  assert.equal((salesJs.match(/ownBranchOnly\(req, branches, \(row\) => row\.id\)/g) || []).length, 5);
  assert.match(salesJs, /ownBranchOnly\(req, \[\.\.\.map\.values\(\)\], \(row\) => row\.key\)/);
  // cada reporte pide su propio módulo; los gastos externos no se abren a cajas
  assert.match(salesJs, /'\/report': 'ventas', '\/detail': 'ventas', '\/range': 'ventas', '\/by-product': 'ventas-productos', '\/platforms': 'plataformas'/);
  // dashboard
  assert.match(dashboardJs, /parseDashboardBranch\(cashierBranchId \? String\(cashierBranchId\) : req\.query\.branch\)/);
  assert.match(dashboardJs, /subscription: cashierBranchId \? null/);
  // stock: sólo consulta de su sucursal
  assert.match(stockJs, /req\.method === 'GET' && req\.path === '\/'/);
  assert.match(stockJs, /Number\(branch\.id\) === Number\(req\.user\.branchId\)/);
  // configuración: sólo el dueño, antes de las rutas con :id
  assert.ok(cashiersJs.indexOf("router.get('/modules'") < cashiersJs.indexOf("router.put('/:id'"));
  assert.ok(cashiersJs.indexOf("router.put('/modules'") < cashiersJs.indexOf("router.put('/:id'"));
  assert.match(authJs, /cashierModules: req\.user\.role === 'cashier' \? req\.user\.cashierModules : \[\]/);
  assert.match(mwJs, /cashierModulesForBranch\(tenant\.cashier_modules_json, branchId\)/);
  // Cada router que acepta cajas lo declara con sus propios módulos.
  assert.match(dashboardJs, /router\.use\(allowCashierModules\('dashboard'\)\);\s*router\.use\(requireModules\('dashboard'\)\)/);
  assert.match(salesJs, /router\.use\(allowCashierModules\('ventas', 'ventas-productos', 'plataformas'\)\);/);
  assert.match(stockJs, /router\.use\(allowCashierModules\('stock-sucursales'\)\);/);
  const routesDir = path.join(root, 'src', 'routes');
  const declared = fs.readdirSync(routesDir).filter((file) => read('src', 'routes', file).includes('allowCashierModules(')).sort();
  assert.deepEqual(declared, ['branchStock.js', 'checador.js', 'dashboard.js', 'purchases.js', 'sales.js']);
});

test('compras y checador para una caja: sólo lo concedido y sólo de su sucursal', () => {
  const purchasesJs = read('src', 'routes', 'purchases.js');
  const checadorJs = read('src', 'routes', 'checador.js');
  const checadorUi = read('public', 'js', 'checador.js');
  // compras: alta y consulta de órdenes, nada más; la sucursal la fija el servidor
  assert.match(purchasesJs, /CASHIER_PURCHASE_ROUTES = new Set\(\['GET \/bootstrap', 'GET \/orders', 'POST \/orders'\]\)/);
  assert.match(purchasesJs, /const branchId = cashierBranchId\(req\) \|\| Number\(req\.body\?\.branchId\)/);
  assert.match(purchasesJs, /const orderBranch=cashierBranchId\(req\)\|\|Number\(req\.query\.branch\)/);
  assert.match(purchasesJs, /visibleBranches = ownBranch \? branches\.filter/);
  // la compuerta va antes de cualquier ruta
  assert.ok(purchasesJs.indexOf('CASHIER_PURCHASE_ROUTES.has') < purchasesJs.indexOf("router.get('/bootstrap'"));
  // recibir: sólo con "Recibir compras" y sólo órdenes de su sucursal
  assert.match(purchasesJs, /CASHIER_RECEIVE_ROUTE\.test\(req\.path\)\s*&& \(req\.user\.cashierModules \|\| \[\]\)\.includes\('compras-recibir'\)/);
  assert.match(purchasesJs, /if\(cashierBranchId\(req\)&&Number\(order\.branch_id\)!==cashierBranchId\(req\)\)throw/);
  // checador: asistencia básica por empleado de su sucursal, sin sueldos ni reglas
  // la caja sólo puede leer estas dos rutas (asistencia básica y avance de horas); todo lo demás es 403
  assert.match(checadorJs, /NON_OWNER_READ_PATHS = new Set\(\['\/reports\/attendance', '\/reports\/progress'\]\)/);
  assert.match(checadorJs, /req\.method !== 'GET' \|\| !NON_OWNER_READ_PATHS\.has\(req\.path\)/);
  // el avance de horas fija la sucursal con la de la caja, nunca con lo que mande la URL
  assert.match(checadorJs, /const branchId = isCashier \? Number\(req\.user\.branchId\) : positiveInt\(req\.query\?\.branch_id\)/);
  assert.match(checadorJs, /branchId: cashierBranch \|\| req\.query\?\.branch_id/);
  const view = checadorJs.slice(checadorJs.indexOf('function cashierAttendanceView'), checadorJs.indexOf('/* ─────────────── Configuración general'));
  for (const hidden of ['pay_rate', 'pay_type', 'buckets', 'photo_url', 'config', 'calculation', 'period_goal', 'tracking', 'schedule_name', 'rest_weekday']) {
    assert.doesNotMatch(view, new RegExp(`\\b${hidden}\\s*:`), 'la vista de la caja no lleva ' + hidden);
  }
  assert.match(view, /entry_minutes: record\.first_in \? record\.first_in_minutes : null/);
  assert.match(view, /exit_minutes: record\.last_out \? record\.last_out_minutes : null/);
  assert.match(checadorUi, /if \(cashierMode\(\)\) return loadCashierChecador\(\);/);
  assert.match(checadorUi, /if \(button && !cashierMode\(\)\) renderDetail/);
});

test('la columna del ajuste vive en la tabla maestra, fuera de lo que migra cada negocio', () => {
  const dbJs = read('src', 'db', 'index.js');
  const fnSource = (name) => {
    const start = dbJs.indexOf('async function ' + name + '(');
    assert.ok(start >= 0, name + ' existe');
    const next = dbJs.indexOf('\nasync function ', start + 10);
    return dbJs.slice(start, next < 0 ? undefined : next);
  };
  const column = 'cashier_modules_json';
  assert.ok(fnSource('initMaster').includes('ADD COLUMN IF NOT EXISTS ' + column + " TEXT NOT NULL DEFAULT '{}'"));
  // Esas funciones forman la huella de versión de cada esquema: tocarlas migra todos los negocios al desplegar.
  for (const name of ['createTenantSchema', 'ensureTenantDefaults', 'ensureTenantCourtesyStamps', 'migrateExistingTenant']) {
    assert.ok(!fnSource(name).includes(column), name + ' no debe mencionar ' + column);
  }
});

test('la pantalla de la caja abre sólo lo concedido y oculta los selectores de sucursal', () => {
  const html = read('public', 'app.html');
  const css = read('public', 'css', 'styles.css');
  // tarjeta de configuración en la pestaña de Punto de venta
  assert.match(html, /<form id="cashierModulesForm" data-cfg-tabs="pos" data-cfg-track="pos">/);
  assert.match(html, /<select id="cashierModulesBranch" data-cfg-skip>/);
  assert.match(app, /api\('\/api\/cashiers\/modules'/);
  assert.match(app, /\.filter\(\(field\) => !field\.hasAttribute\('data-cfg-skip'\)\)/);
  // los selectores de sucursal que el servidor ya fija
  for (const id of ['dashboardBranchWrap', 'dashboardBranchesCard', 'branchStockAuditBtn']) {
    assert.match(html, new RegExp('class="[^"]*cashier-hidden[^"]*" id="' + id + '"'));
  }
  for (const id of ['sbpBranchFilter', 'platBranchFilter']) {
    assert.match(html, new RegExp('cashier-hidden">\\s*<label for="' + id + '"'));
  }
  assert.match(html, /sales-report-branch-field cashier-hidden/);
  assert.match(html, /field cashier-hidden"><label>Sucursal<\/label><select id="branchStockBranch"/);
  assert.match(css, /body\.cashier-mode \.cashier-hidden \{ display: none !important; \}/);
  // el CSS del modo cajero ya no esconde lo concedido
  assert.match(css, /body\.cashier-mode #view-dashboard:not\(\[data-cashier-granted\]\)/);
  assert.match(css, /body\.cashier-mode #view-ventas:not\(\[data-cashier-granted\]\)/);
  assert.match(css, /body\.cashier-mode #view-stock-sucursales:not\(\[data-cashier-granted\]\)/);
  for (const view of ['compras', 'cancelaciones', 'checador']) {
    assert.match(css, new RegExp('body\\.cashier-mode #view-' + view + ':not\\(\\[data-cashier-granted\\]\\)'));
  }
  assert.doesNotMatch(css, /:not\(\[data-view="cancelaciones"\]\)/);
  // compras de la caja: sin editar, cancelar ni borrar; recibir sólo con "Recibir compras"
  assert.match(app, /\$\{isCashierUser\(\)\?\(order\.status==='ordered'&&cashierCanReceivePurchases\(\)\?`<button class="btn btn-primary btn-sm purchase-receive"/);
  assert.match(app, /if\(!isCashierUser\(\)\)await loadPurchaseReport\(\);/);
  // botón rápido en el punto de venta: sólo con Compras; recibir al momento sólo con "Recibir compras"
  assert.match(app, /if \(isCashierUser\(\)\) return cashierGrantedViews\(\)\.includes\('compras'\);/);
  assert.match(app, /\$\{canQuickPurchaseFromPos\(\) \? `<button type="button" class="pos-action-btn" id="posOpenQuickPurchase">/);
  assert.match(app, /if\(isCashierUser\(\)&&!cashierCanReceivePurchases\(\)\)return;/);
  // atajo "Gasto" del punto de venta: abre Operaciones de caja ya en Gasto
  assert.match(app, /\$\('#posOpenExpense'\)\?\.addEventListener\('click', \(\) => openPosMovementModal\('expense'\)\);/);
  assert.match(app, /\$\('#posOpenMovement'\)\?\.addEventListener\('click', \(\) => openPosMovementModal\('income'\)\);/);
  assert.match(app, /if \(isCashierUser\(\)\) PURCHASE_TAB = 'orders';/);
  // el ajuste de stock no se abre para una caja
  assert.match(app, /function openBranchStockAdjust\(productId,branchId\)\{if\(isCashierUser\(\)\)return;/);
});
