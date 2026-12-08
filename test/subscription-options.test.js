const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const appHtml = fs.readFileSync(path.join(root, 'public', 'app.html'), 'utf8');
const stylesCss = fs.readFileSync(path.join(root, 'public', 'css', 'styles.css'), 'utf8');
const superAdminHtml = fs.readFileSync(path.join(root, 'public', 'superadmin.html'), 'utf8');
const superAdminRoute = fs.readFileSync(path.join(root, 'src', 'routes', 'superadmin.js'), 'utf8');
const subscriptionView = appHtml.split('id="view-suscripciones"')[1].split('id="view-instrucciones"')[0];

test('suscripciones muestra cuatro tarjetas responsivas: mensual, licencia de por vida, SAT y vitalicia + facturación', () => {
  assert.equal((subscriptionView.match(/class="plan-card /g) || []).length, 4);
  assert.match(subscriptionView, /class="plan-card plan-regular"/);
  assert.match(subscriptionView, /class="plan-card plan-annual"/);
  assert.match(subscriptionView, /class="plan-card plan-invoicing"/);
  assert.match(subscriptionView, /class="plan-card plan-lifetime-invoicing"/);
  assert.doesNotMatch(subscriptionView, /plan-promo|Promoción primer año|12 MSI|Ahorra 12%|\$7,500/);
  assert.match(stylesCss, /\.subs-plans\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(stylesCss, /@media\s*\(max-width:\s*1380px\)\s*\{[^}]*\.subs-plans\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(stylesCss, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.subs-plans\s*\{\s*grid-template-columns:\s*1fr;/);
});

test('el plan mensual cuesta $999 MXN y usa el enlace y producto proporcionados', () => {
  assert.match(subscriptionView, /<span class="amt">999<\/span><span class="per">\/ mes MXN<\/span>/);
  assert.equal((subscriptionView.match(/https:\/\/buy\.stripe\.com\/3cIfZgcrP6fTgoHc2i4c80n/g) || []).length, 2);
  assert.equal((subscriptionView.match(/data-stripe-product="prod_VSxemV6UWJXzea"/g) || []).length, 2);
});

test('la licencia distingue el pago único de $10,999 MXN de los USD $80 anuales de infraestructura', () => {
  assert.match(subscriptionView, /<span class="amt">10,999<\/span>/);
  assert.match(subscriptionView, /USD \$80 al año/);
  assert.match(subscriptionView, /servidores, memoria y almacenamiento/);
  assert.match(subscriptionView, /no se vuelve a cobrar cada año/);
  assert.equal((subscriptionView.match(/https:\/\/buy\.stripe\.com\/6oUeVccrP6fTb4n0jA4c80o/g) || []).length, 2);
  assert.equal((subscriptionView.match(/data-stripe-product="prod_VSxcoUjDuPIO5V"/g) || []).length, 2);
  assert.match(superAdminHtml, /value="lifetime"/);
  assert.match(superAdminRoute, /\['lifetime', 'lifetime_invoicing_sat', 'annual'\]\.includes\(planCode\) \? '1 year' : '1 month'/);
});

test('conserva la tarjeta de Facturación SAT de $1,499 MXN y sus beneficios', () => {
  assert.match(subscriptionView, /class="plan-card plan-invoicing"/);
  assert.match(subscriptionView, /<span class="amt">1,499<\/span>/);
  assert.match(subscriptionView, /href="https:\/\/buy\.stripe\.com\/bJe8wO77v6fT5K37M24c80m"/);
  assert.match(subscriptionView, /data-stripe-product="prod_V863lSz1ZCJG47"/);
  assert.match(subscriptionView, /100 timbres de bienvenida/);
  assert.match(subscriptionView, /CFDI 4\.0 y facturación global ante el SAT/);
});

test('incluye el 4to plan vitalicio con ChatBot + POS + Facturación Electrónica a $14,999 MXN + USD $150/año', () => {
  assert.match(subscriptionView, /class="plan-card plan-lifetime-invoicing"/);
  assert.match(subscriptionView, /<span class="amt">14,999<\/span>/);
  assert.match(subscriptionView, /Ahorro de 2 meses en pago anual/);
  assert.match(subscriptionView, /USD \$150 al año/);
  assert.equal((subscriptionView.match(/https:\/\/buy\.stripe\.com\/00waEWezX47L6O73vM4c80w/g) || []).length, 2);
  assert.equal((subscriptionView.match(/data-stripe-product="prod_Vm59JopAPQrYbS"/g) || []).length, 2);
  assert.equal((subscriptionView.match(/data-plan-code="lifetime_invoicing_sat"/g) || []).length, 2);
  assert.match(superAdminHtml, /value="lifetime_invoicing_sat"/);
});

test('las cuatro tarjetas conservan los beneficios operativos y el límite de sucursales', () => {
  for (const benefit of [
    'Chatbot y pedidos automatizados 24/7',
    'Punto de venta y caja por sucursal',
    'Pedidos en tiempo real y KDS para restaurantes',
    'Costo de ventas, utilidad y márgenes',
    'Inventarios y stock por sucursal',
    'Promociones, compras y gastos',
    'Incluye de 1 a 2 sucursales',
  ]) {
    assert.equal(subscriptionView.split(benefit).length - 1, 4, benefit);
  }
  for (const satBenefit of [
    'CFDI 4.0 y facturación global ante el SAT',
    'Facturación desde POS y portal web para clientes',
    'Multiemisor por RFC y sucursal',
    'PDF, XML, correo, historial y cancelaciones',
  ]) {
    assert.equal(subscriptionView.split(satBenefit).length - 1, 2, satBenefit);
  }
  assert.match(subscriptionView, /¿Tu negocio necesita 3 o más sucursales activas\?/);
});
