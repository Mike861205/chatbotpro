const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MODULES, MODULE_KEYS } = require('../src/utils/modules');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('registra el módulo ventas-productos en permisos, sidebar y navegación', () => {
  assert.ok(MODULE_KEYS.has('ventas-productos'));
  assert.ok(MODULES.some(([key, label]) => key === 'ventas-productos' && label === 'Ventas por producto'));

  const appHtml = read('public', 'app.html');
  const appJs = read('public', 'js', 'app.js');
  const salesRoute = read('src', 'routes', 'sales.js');

  assert.match(appHtml, /href="#ventas-productos" data-view="ventas-productos" data-color="violet"/);
  assert.match(appHtml, /id="view-ventas-productos"/);
  assert.match(appHtml, /\/static\/js\/sales-products\.js/);
  assert.match(appJs, /'ventas-productos':\s*\['Ventas por producto'/);
  assert.match(appJs, /'ventas-productos':\s*\(\)\s*=>\s*window\.loadSalesByProduct\?\.\(\)/);
  assert.match(salesRoute, /requireModules\([^)]*'ventas-productos'/);
});

test('endpoint /api/sales/by-product inicia por defecto en ventas del día y soporta semana, mes, rango y sucursal', () => {
  const salesRoute = read('src', 'routes', 'sales.js');
  assert.match(salesRoute, /router\.get\('\/by-product'/);
  assert.match(salesRoute, /String\(query\.period \|\| 'day'\)/);
  assert.match(salesRoute, /\['day', 'week', 'month', 'custom'\]\.includes\(rawPeriod\)/);
  // la sucursal sale de scopedBranch: el filtro de la pantalla para dueño/personal, la sucursal propia para una caja
  assert.match(salesRoute, /branchSql\(scopedBranch\(req\), params\)/);
  assert.match(salesRoute, /branchTotals/);
  assert.match(salesRoute, /grossProfit/);
  assert.match(salesRoute, /salesSharePercent/);
});

test('interfaz de Ventas por producto ofrece Hoy por defecto, Semana, Mes, Rango, Sucursal, PDF e impresión', () => {
  const appHtml = read('public', 'app.html');
  const sbpJs = read('public', 'js', 'sales-products.js');

  assert.match(appHtml, /id="sbpPeriodFilter"/);
  assert.match(appHtml, /class="on" data-sbp-period="day">Hoy<\/button>/);
  assert.match(appHtml, /data-sbp-period="week">Semana<\/button>/);
  assert.match(appHtml, /data-sbp-period="month">Mes<\/button>/);
  assert.match(appHtml, /data-sbp-period="custom">Rango<\/button>/);
  assert.match(appHtml, /id="sbpBranchFilter"/);
  assert.match(appHtml, /id="sbpPdfBtn"/);
  assert.match(appHtml, /id="sbpPrintBtn"/);
  assert.match(appHtml, /id="sbpExcelBtn"/);

  assert.match(sbpJs, /let SBP_PERIOD = 'day';/);
  assert.match(sbpJs, /function exportSalesByProductPdf\(\)/);
  assert.match(sbpJs, /globalThis\.jspdf\?\.jsPDF/);
  assert.match(sbpJs, /function printSalesByProduct\(\)/);
  assert.match(sbpJs, /function exportSalesByProductExcel\(\)/);
});
