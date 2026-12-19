const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const route = read('src/routes/purchases.js');
const appJs = read('public/js/app.js');
const appHtml = read('public/app.html');

test('el listado de órdenes va de la más reciente a la más antigua por hora de captura', () => {
  assert.match(route, /ORDER BY po\.created_at DESC NULLS LAST,po\.id DESC/);
  assert.doesNotMatch(route, /ORDER BY po\.order_date DESC/);
});

test('el listado pagina de 10 en 10 sólo cuando se pide y conserva el arreglo anterior', () => {
  assert.match(route, /const paged=req\.query\.page!==undefined/);
  assert.match(route, /:10;/);
  assert.match(route, /res\.json\(paged\?\{rows:list,page,pages,total,limit\}:list\)/);
  assert.match(appJs, /const PURCHASE_ORDERS_PAGE_SIZE = 10;/);
});

test('las fechas de la orden salen como AAAA-MM-DD y no como objeto Date', () => {
  assert.match(route, /to_char\(po\.order_date,'YYYY-MM-DD'\) AS order_date/);
  assert.match(route, /to_char\(po\.expected_date,'YYYY-MM-DD'\) AS expected_date/);
});

test('la pestaña Órdenes filtra por estado, sucursal y fechas, y muestra el paginador', () => {
  for (const id of ['purchaseOrderStatus', 'purchaseOrderBranchFilter', 'purchaseOrderFrom', 'purchaseOrderTo', 'purchaseOrderClearFilters', 'purchaseOrdersPagination']) {
    assert.ok(appHtml.includes(`id="${id}"`), `falta #${id}`);
  }
  assert.match(appJs, /query\.set\('branch', f\.branch\)/);
  assert.match(appJs, /query\.set\('startDate', f\.from\)/);
  assert.match(appJs, /query\.set\('endDate', f\.to\)/);
  assert.match(appJs, /function renderPurchaseOrdersPager\(\)/);
});

test('cambiar un filtro vuelve a la página 1 y una caja no ve el filtro de sucursal', () => {
  assert.match(appJs, /\['#purchaseOrderStatus','#purchaseOrderBranchFilter','#purchaseOrderFrom','#purchaseOrderTo'\]\.forEach\(selector=>\$\(selector\)\?\.addEventListener\('change',\(\)=>loadPurchaseOrders\(1\)\)\)/);
  assert.match(appJs, /field\.hidden = isCashierUser\(\)/);
});
