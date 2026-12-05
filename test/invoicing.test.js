const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isMexicoIdentity,
  invoicingPortalUrl,
  isFiscalEmitterReady,
  validateFiscalProfile,
  validateReceiver,
  validateInvoiceEmail,
  maskInvoiceEmail,
  globalInformationForReceiver,
  resolveExpeditionPostalCode,
  roundMoney,
  paymentFormFromSale,
  paymentFormFromSales,
  buildFacturamaItems,
  buildGlobalFacturamaItems,
} = require('../src/utils/invoicing');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('Plataforma usa la forma SAT 31 y respeta una forma solicitada válida', () => {
  const sale = { payment_method: 'platform', payment_breakdown: { platform: 120 }, total: 120 };
  assert.equal(paymentFormFromSale(sale), '31');
  assert.equal(paymentFormFromSale(sale, '04', '03'), '03');
  assert.equal(paymentFormFromSales([sale]), '31');
  assert.equal(paymentFormFromSales([
    { payment_method: 'mixed', payment_breakdown: { cash: 20, platform: 80 }, total: 100 },
  ]), '31');
});

test('habilita facturación sólo para identidad México o lada +52', () => {
  assert.equal(isMexicoIdentity({ phone_country: 'MX' }), true);
  assert.equal(isMexicoIdentity({ phone_calling_code: '+52' }), true);
  assert.equal(isMexicoIdentity({ phoneCountry: 'US', phoneCallingCode: '1' }), false);
});

test('separa el acceso al módulo México de la autorización para consumir timbres', () => {
  const auth = read('src/routes/auth.js');
  const routes = read('src/routes/invoicing.js');
  const superadmin = read('src/routes/superadmin.js');
  assert.match(auth, /invoicingEligible = isDemoTenant \|\| Boolean\(Number\(req\.tenant\.invoicing_enabled\)\) \|\| isMexicoIdentity\(req\.tenant\)/);
  assert.match(auth, /const invoicingActivated = Boolean\(Number\(req\.tenant\.invoicing_enabled\)\)/);
  assert.match(routes, /function requireInvoicingActivated/);
  assert.match(routes, /post\('\/sales\/:id\/issue', requireInvoicingActivated/);
  assert.match(routes, /post\('\/global\/issue', requireInvoicingActivated/);
  assert.match(routes, /if \(Number\(req\.tenant\?\.invoicing_enabled\)\) return true/);
  assert.match(routes, /!isDemoTenant && !Number\(tenant\.invoicing_enabled\)/);
  assert.match(superadmin, /describeStoredPhone\(decrypt\(tenant\.phone_enc\)/);
  assert.match(superadmin, /phone_country=CASE WHEN \$1=1 AND \$4='MX' THEN 'MX'/);
  assert.match(read('public/css/styles.css'), /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
});

test('el portal usa localhost durante pruebas y el subdominio configurado en producción', () => {
  const localReq = { hostname: 'localhost', protocol: 'http', get: (name) => name === 'host' ? 'localhost:3000' : '' };
  const productionReq = { hostname: 'chatbotpro.systemdem.online', protocol: 'https', get: () => 'chatbotpro.systemdem.online' };
  const origin = 'https://facturacion.systemdem.online';
  assert.equal(invoicingPortalUrl(localReq, origin, 'daddypollo'), 'http://localhost:3000/facturacion/daddypollo');
  assert.equal(invoicingPortalUrl(productionReq, origin, 'daddypollo'), `${origin}/daddypollo`);
});

test('valida datos fiscales CFDI 4.0 de emisor y receptor', () => {
  const issuer = validateFiscalProfile({
    rfc: 'EKU9003173C9', legalName: 'ESCUELA KEMPER URGATE', fiscalRegime: '601',
    postalCode: '78240', series: 'TEST', defaultProductCode: '01010101',
    defaultUnitCode: 'E48', defaultUnitName: 'Unidad de servicio', defaultTaxObject: '02',
    defaultIvaRate: 0.16, defaultIsrRate: 0, defaultCardPaymentForm: '04',
  });
  assert.equal(issuer.rfc, 'EKU9003173C9');
  assert.equal(validateReceiver({ rfc: 'XAXX010101000', name: 'PUBLICO EN GENERAL', fiscalRegime: '616', postalCode: '78240', cfdiUse: 'S01' }).cfdiUse, 'S01');
  const generic = validateReceiver(
    { rfc: 'XAXX010101000', name: 'Nombre incorrecto', fiscalRegime: '625', postalCode: '23477', cfdiUse: 'G03' },
    { issuerPostalCode: '78240' }
  );
  assert.deepEqual(
    { name: generic.name, fiscalRegime: generic.fiscalRegime, postalCode: generic.postalCode, cfdiUse: generic.cfdiUse },
    { name: 'PUBLICO EN GENERAL', fiscalRegime: '616', postalCode: '78240', cfdiUse: 'S01' }
  );
  const branchGeneric = validateReceiver(
    { rfc: 'XAXX010101000', name: 'Otro', fiscalRegime: '625', postalCode: '78240', cfdiUse: 'G03' },
    { expeditionPostalCode: '23477', issuerPostalCode: '78240' }
  );
  assert.equal(branchGeneric.postalCode, '23477');
  assert.deepEqual(globalInformationForReceiver(branchGeneric, '2026-08-23T15:51:00-06:00'), {
    Periodicity: '01', Months: '08', Year: 2026,
  });
  assert.equal(globalInformationForReceiver({ rfc: 'EKU9003173C9' }), null);
  assert.equal(resolveExpeditionPostalCode({ environment: 'sandbox', sandbox_shared: true, postal_code: '78240' }, '23456'), '78240');
  assert.equal(resolveExpeditionPostalCode({ environment: 'production', sandbox_shared: false, postal_code: '78240' }, '23456'), '23456');
  assert.throws(() => validateReceiver({ rfc: 'INVALIDO' }), /RFC/);
});

test('valida y protege el correo usado para entregar CFDI', () => {
  assert.equal(validateInvoiceEmail(' Cliente@Ejemplo.MX '), 'cliente@ejemplo.mx');
  assert.equal(maskInvoiceEmail('cliente@ejemplo.mx'), 'c***@ejemplo.mx');
  assert.throws(() => validateInvoiceEmail('correo-invalido'), /correo electrónico válido/);
});

test('convierte precios POS con IVA incluido a conceptos Facturama sin alterar el total', () => {
  const profile = {
    default_product_code: '01010101', default_unit_code: 'E48', default_unit_name: 'Unidad de servicio',
    default_tax_object: '02', default_iva_rate: 0.16, delivery_product_code: '78101800',
  };
  const items = buildFacturamaItems(
    { items: [{ id: 7, name: 'Consumo', qty: 2, price: 58 }], delivery_fee: 20, total: 136 },
    new Map(),
    profile
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].Subtotal, 100);
  assert.equal(items[0].Taxes[0].Total, 16);
  assert.equal(items.reduce((sum, item) => sum + item.Total, 0), 136);
});

test('omite complementos gratuitos al facturar un ticket con entrega', () => {
  const profile = {
    default_product_code: '50192703', default_unit_code: 'H87', default_unit_name: 'Pieza',
    default_tax_object: '02', default_iva_rate: 0.16, default_isr_rate: 0,
  };
  const sale = {
    items: [
      { name: 'Hamburguesa', qty: 3, price: 174, taxEnabled: true, taxRate: 0.16 },
      { name: 'Complemento gratis', qty: 3, price: 0, taxEnabled: true, taxRate: 0.16 },
      { name: 'Refresco', qty: 1, price: 87, taxEnabled: true, taxRate: 0.16 },
    ],
    delivery_fee: 60,
    total: 669,
  };
  for (const conceptMode of ['detailed', 'total']) {
    const items = buildFacturamaItems(sale, new Map(), profile, { conceptMode });
    assert.deepEqual(items.map((item) => item.Description), ['Hamburguesa', 'Refresco', 'Servicio de entrega']);
    assert.equal(roundMoney(items.reduce((sum, item) => sum + item.Total, 0)), 669);
    assert.ok(items.every((item) => item.Subtotal > 0.000001 && item.Taxes.every((tax) => tax.Base > 0.000001)));
  }
});

test('IVA operativo congela la tasa cobrada para Facturama sin duplicar el impuesto', () => {
  const profile = {
    default_product_code: '01010101', default_unit_code: 'E48', default_unit_name: 'Unidad de servicio',
    default_tax_object: '01', default_iva_rate: 0, default_isr_rate: 0,
  };
  const sale = {
    items: [{ id: 7, name: 'Consumo', qty: 1, price: 116, taxEnabled: true, taxMode: 'added', taxRate: 0.16 }],
    delivery_fee: 0,
    total: 116,
  };
  const detailed = buildFacturamaItems(sale, new Map(), profile);
  assert.equal(detailed[0].Subtotal, 100);
  assert.equal(detailed[0].Taxes[0].Rate, 0.16);
  assert.equal(detailed[0].Taxes[0].Total, 16);
  assert.equal(detailed[0].Total, 116);
  const total = buildFacturamaItems(sale, new Map(), profile, { conceptMode: 'total' });
  assert.equal(total[0].Subtotal, 100);
  assert.equal(total[0].Taxes[0].Total, 16);
  assert.equal(total[0].Total, 116);
});

test('IVA operativo no hereda ISR y conserva tasas mixtas o entrega como conceptos separados', () => {
  const profile = {
    default_product_code: '90101501', default_unit_code: 'E48', default_unit_name: 'Unidad de servicio',
    default_tax_object: '02', default_iva_rate: 0.16, default_isr_rate: 0.1,
    delivery_product_code: '78102203',
  };
  const mixedSale = {
    total: 224,
    items: [
      { id: 1, name: 'Tasa 16', qty: 1, price: 116, taxEnabled: true, taxRate: 0.16 },
      { id: 2, name: 'Tasa 8', qty: 1, price: 108, taxEnabled: true, taxRate: 0.08 },
    ],
  };
  const mixed = buildFacturamaItems(mixedSale, new Map(), profile, { conceptMode: 'total' });
  assert.equal(mixed.length, 2);
  assert.deepEqual(mixed.map((item) => item.Taxes[0].Rate), [0.16, 0.08]);
  assert.ok(mixed.every((item) => item.Taxes.length === 1));

  const deliverySale = {
    total: 136, delivery_fee: 20,
    items: [{ id: 1, name: 'Consumo', qty: 1, price: 116, taxEnabled: true, taxRate: 0.16 }],
  };
  const delivery = buildFacturamaItems(deliverySale, new Map(), profile, { conceptMode: 'total' });
  assert.equal(delivery.length, 2);
  assert.equal(delivery[0].Taxes.length, 1);
  assert.equal(delivery[0].Taxes[0].Rate, 0.16);
  assert.equal(roundMoney(delivery.reduce((sum, item) => sum + item.Total, 0)), 136);
});

test('conserva seis decimales fiscales y permite consumo total o desglosado', () => {
  const profile = {
    default_product_code: '01010101', default_unit_code: 'E48', default_unit_name: 'Unidad de servicio',
    default_tax_object: '02', default_iva_rate: 0.16, default_isr_rate: 0,
  };
  const sale = { items: [{ id: 1, name: 'Aros', qty: 1, price: 80 }, { id: 2, name: 'Alitas', qty: 1, price: 199 }], delivery_fee: 0, total: 279 };
  const detailed = buildFacturamaItems(sale, new Map(), profile, { conceptMode: 'detailed' });
  assert.equal(detailed[0].Subtotal, 68.965517);
  assert.equal(detailed[0].Taxes[0].Total, 11.034483);
  assert.equal(detailed[0].Total, 80);
  const total = buildFacturamaItems(sale, new Map(), profile, { conceptMode: 'total' });
  assert.equal(total.length, 1);
  assert.equal(total[0].Description, 'Consumo');
  assert.equal(total[0].Total, 279);
});

test('la factura global conserva cada ticket y cuadra el total seleccionado', () => {
  const profile = {
    default_product_code: '01010101', default_unit_code: 'E48', default_unit_name: 'Unidad de servicio',
    default_tax_object: '02', default_iva_rate: 0.16, default_isr_rate: 0,
  };
  const sales = [
    { id: 67, items: [{ name: 'Aros', qty: 1, price: 80 }], delivery_fee: 0, total: 80 },
    { id: 68, items: [{ name: 'Combo', qty: 1, price: 199 }], delivery_fee: 0, total: 199 },
  ];
  const concepts = buildGlobalFacturamaItems(sales, new Map(), profile, { conceptMode: 'detailed' });
  assert.equal(concepts.length, 2);
  assert.match(concepts[0].Description, /^Ticket #67/);
  assert.match(concepts[1].Description, /^Ticket #68/);
  assert.equal(concepts.reduce((sum, item) => sum + item.Total, 0), 279);
  const totalConcept = buildGlobalFacturamaItems(sales, new Map(), profile, { conceptMode: 'total' });
  assert.equal(totalConcept.length, 1);
  assert.equal(totalConcept[0].Description, 'Consumo');
  assert.equal(totalConcept[0].Total, 279);
});

test('calcula IVA e ISR retenido por producto conservando el total cobrado', () => {
  const profile = {
    default_product_code: '01010101', default_unit_code: 'E48', default_unit_name: 'Unidad de servicio',
    default_tax_object: '02', default_iva_rate: 0.16, default_isr_rate: 0.10,
  };
  const items = buildFacturamaItems(
    { items: [{ id: 7, name: 'Servicio profesional', qty: 1, price: 106 }], delivery_fee: 0, total: 106 },
    new Map(),
    profile
  );
  assert.equal(items[0].Subtotal, 100);
  assert.deepEqual(items[0].Taxes.map((tax) => [tax.Name, tax.Total, tax.IsRetention]), [
    ['IVA', 16, false],
    ['ISR', 10, true],
  ]);
  assert.equal(items[0].Total, 106);
});

test('los datos SAT por producto viven en Productos y Facturación conserva sólo valores globales', () => {
  const app = read('public/app.html');
  const client = read('public/js/app.js');
  const productsRoute = read('src/routes/products.js');
  assert.match(app, /id="prodTabFiscal"/);
  assert.match(app, /id="pIsrRate"/);
  assert.match(app, /id="fiscalIsrRate"/);
  assert.doesNotMatch(app, /id="fiscalProductsTable"/);
  assert.match(client, /fd\.append\('satProductCode'/);
  assert.match(productsRoute, /isr_rate::float AS isr_rate/);
  assert.match(app, /<select id="fiscalProductCode" required>/);
  assert.match(app, /<select id="fiscalUnitCode" required>/);
  assert.match(app, /<select id="fiscalUnitName" required>/);
  assert.match(client, /SAT_PRODUCT_SERVICE_CATALOG/);
  assert.match(client, /SAT_UNIT_CATALOG/);
  assert.match(client, /bindSatUnitCatalog\('#fiscalUnitCode', '#fiscalUnitName'\)/);
  assert.match(client, /defaultUnitName: \$\('#fiscalEmitterUnitName'\)\.value/);
  assert.match(client, /\['A', 'TEST'\]\.includes\(series\) \? 'FAC'/);
  assert.match(read('src/routes/invoicing.js'), /series: 'FAC'/);
});

test('el POS muestra errores de timbrado dentro del modal y prepara público general en sandbox', () => {
  const app = read('public/app.html');
  const client = read('public/js/app.js');
  const css = read('public/css/styles.css');
  assert.match(app, /id="posInvoiceError"/);
  assert.match(app, /id="posInvoiceGeneric"/);
  assert.match(client, /function showPosInvoiceError/);
  assert.match(client, /function setPosGenericReceiver/);
  assert.match(client, /environment === 'sandbox'/);
  assert.match(client, /const form = event\.currentTarget;/);
  assert.match(client, /form\.hidden = true/);
  assert.doesNotMatch(client, /event\.currentTarget\.hidden = true/);
  assert.match(read('public/invoice.html'), /name="conceptMode" value="total"/);
  assert.match(css, /\.pos-invoice-error/);
  assert.match(css, /z-index: 2500/);
});

test('mapea el medio de pago POS al catálogo SAT', () => {
  assert.equal(paymentFormFromSale({ payment_method: 'cash' }), '01');
  assert.equal(paymentFormFromSale({ payment_method: 'card' }, '04'), '04');
  assert.equal(paymentFormFromSale({ payment_method: 'card', payment_breakdown: { cardType: 'debit' } }), '28');
  assert.equal(paymentFormFromSale({ payment_method: 'card', payment_breakdown: { cardType: 'credit' } }), '04');
  assert.equal(paymentFormFromSale({ payment_method: 'card' }, '04', '28'), '28');
  assert.equal(paymentFormFromSale({ payment_method: 'transfer' }), '03');
  assert.equal(paymentFormFromSale({ payment_method: 'mixed', payment_breakdown: { cash: 20, card: 80 } }), '04');
  assert.equal(paymentFormFromSales([
    { payment_method: 'cash', total: 100 },
    { payment_method: 'card', total: 250, payment_breakdown: { card: 250, cardType: 'debit' } },
    { payment_method: 'transfer', total: 75 },
  ]), '28');
  const app = read('public/app.html');
  const client = read('public/js/app.js');
  const pos = read('src/routes/pos.js');
  assert.match(app, /id="fiscalEmitterRegime" required><option/);
  assert.match(app, /id="posPaymentEditCardType"/);
  assert.match(app, /id="posInvoicePaymentForm"/);
  assert.match(app, /id="posInvoicePaymentMethod"/);
  assert.match(app, /value="D10"/);
  assert.doesNotMatch(app, /value="CN01"/);
  assert.doesNotMatch(app, /value="CP01"/);
  assert.match(client, /id="posCardType"/);
  assert.match(client, /paymentMethod: \$\('#posInvoicePaymentMethod'\)\.value/);
  assert.match(pos, /Selecciona si la tarjeta es de débito o crédito/);
  const portalHtml = read('public/invoice.html');
  const portalClient = read('public/js/invoice.js');
  assert.match(portalHtml, /id="receiverPaymentForm"/);
  assert.match(portalHtml, /value="I08"/);
  assert.doesNotMatch(portalHtml, /value="CP01"/);
  assert.match(portalClient, /function configureTicketPayment/);
  assert.match(read('src/routes/invoicing.js'), /Selecciona si el ticket se pagó con tarjeta de débito o crédito/);
});

test('cubre el ciclo fiscal PPD, REP 2.0, notas de crédito y cancelación unificada', () => {
  const route = read('src/routes/invoicing.js');
  const database = read('src/db/index.js');
  const provider = read('src/services/facturama.js');
  assert.match(database, /CREATE TABLE IF NOT EXISTS "\$\{s\}"\.payment_complements/);
  assert.match(database, /CREATE TABLE IF NOT EXISTS "\$\{s\}"\.payment_complement_documents/);
  assert.match(database, /payment_method TEXT NOT NULL DEFAULT 'PUE'/);
  assert.match(route, /CfdiType:'P'/);
  assert.match(route, /NameId:14/);
  assert.match(route, /CfdiUse:'CP01'/);
  assert.match(route, /PreviousBalanceAmount:item\.previousBalance/);
  assert.match(route, /ImpSaldoInsoluto:item\.outstandingBalance/);
  assert.match(route, /CfdiType:'E'/);
  assert.match(route, /Relations:\{Type:'01'/);
  assert.match(route, /post\('\/documents\/:type\/:id\/cancel'/);
  assert.match(route, /post\('\/documents\/:type\/:id\/reconcile'/);
  assert.match(provider, /validateReceiver\(\{ rfc, name, postalCode, fiscalRegime \}\)/);
  assert.match(provider, /downloadCancellationReceipt/);
  assert.match(provider, /listIssuedCfdis/);
});

test('ambos paneles exponen controles del ciclo fiscal y el independiente incluye global manual', () => {
  const integratedHtml = read('public/app.html');
  const integratedJs = read('public/js/app.js');
  const standaloneHtml = read('public/invoicing-app.html');
  const standaloneJs = read('public/js/invoicing-app.js');
  assert.match(integratedHtml, /id="posInvoicePaymentMethod"/);
  assert.match(integratedHtml, /value="PPD"/);
  assert.match(integratedHtml, /value="payment">Complementos de pago/);
  assert.match(integratedJs, /\/api\/invoicing\/payment-complements/);
  assert.match(integratedJs, /\/api\/invoicing\/credit-notes/);
  assert.match(standaloneHtml, /id="manualGlobalForm"/);
  assert.match(standaloneHtml, /id="paymentComplementForm"/);
  assert.match(standaloneHtml, /id="creditNoteForm"/);
  assert.match(standaloneJs, /\/api\/invoicing\/manual-global-invoices/);
  assert.match(standaloneJs, /\/api\/invoicing\/documents\/\$\{type\}\/\$\{id\}\/email/);
  assert.match(standaloneJs, /\/api\/invoicing\/documents\/\$\{type\}\/\$\{id\}\/cancel/);
});

test('la integración está montada, aislada por México y expone POS y portal público', () => {
  const server = read('server.js');
  const database = read('src/db/index.js');
  const auth = read('src/routes/auth.js');
  const route = read('src/routes/invoicing.js');
  const app = read('public/app.html');
  const client = read('public/js/app.js');
  assert.match(server, /app\.use\('\/api\/invoicing'/);
  assert.match(server, /hostname\.startsWith\('facturacion\.'/);
  assert.match(auth, /invoicingEligible/);
  assert.match(route, /router\.use\(requireMexico\)/);
  assert.match(route, /\/public\/:slug\/issue/);
  assert.match(route, /\/sales\/:id\/issue/);
  assert.match(route, /invoiceAccessMatches/);
  assert.match(database, /invoice_code TEXT/);
  assert.match(database, /orders_invoice_code/);
  assert.match(app, /data-mexico-only="true"/);
  assert.match(app, /id="view-facturacion"/);
  assert.match(client, /C&Oacute;DIGO DE FACTURACI&Oacute;N/);
  assert.match(client, /friendlyInvoiceCode/);
});

test('el envío de facturas por Facturama está disponible en POS y portal público', () => {
  const service = read('src/services/facturama.js');
  const route = read('src/routes/invoicing.js');
  const app = read('public/js/app.js');
  const portal = read('public/js/invoice.js');
  const html = read('public/invoice.html');
  assert.match(service, /sendCfdiEmail/);
  assert.match(service, /issuedLite/);
  assert.match(route, /public\/:slug\/invoices\/:id\/email/);
  assert.match(route, /router\.post\('\/invoices\/:id\/email'/);
  assert.match(route, /event_type,detail,actor/);
  assert.match(route, /'email_sent'/);
  assert.match(app, /data-pos-invoice-email-form/);
  assert.match(portal, /invoiceEmailForm/);
  assert.match(html, /id="invoiceEmail"/);
});

test('la factura global enlaza tickets, bloquea duplicados y se opera desde el historial POS', () => {
  const database = read('src/db/index.js');
  const invoicing = read('src/routes/invoicing.js');
  const pos = read('src/routes/pos.js');
  const app = read('public/app.html');
  const client = read('public/js/app.js');
  assert.match(database, /CREATE TABLE IF NOT EXISTS "\$\{s\}"\.global_invoices/);
  assert.match(database, /global_invoice_orders_live/);
  assert.match(database, /concept_mode TEXT NOT NULL DEFAULT 'detailed'/);
  assert.match(invoicing, /router\.post\('\/global\/issue'/);
  assert.match(invoicing, /router\.get\('\/global\/eligible'/);
  assert.match(invoicing, /buildGlobalFacturamaItems/);
  assert.match(invoicing, /Este ticket ya está incluido en la factura global/);
  assert.match(invoicing, /Sólo puedes facturar ventas de tu sucursal asignada/);
  assert.match(invoicing, /req\.user\.role === 'cashier'/);
  assert.match(pos, /global_invoice_status/);
  assert.match(app, /id="posGlobalIssue"/);
  assert.match(app, /id="posGlobalConceptMode"/);
  assert.match(app, /id="posInvoiceClose"/);
  assert.match(client, /POS_GLOBAL_INVOICE_SELECTION/);
  assert.match(client, /data-global-ticket/);
  assert.match(client, /data-pos-invoice-return/);
  assert.match(client, /conceptMode: selectedConceptMode/);
});

test('la facturación admite varios emisores por sucursal y controla el saldo de timbres', () => {
  const database = read('src/db/index.js');
  const invoicing = read('src/routes/invoicing.js');
  const superadmin = read('src/routes/superadmin.js');
  const app = read('public/app.html');
  const client = read('public/js/app.js');
  const superadminClient = read('public/js/superadmin.js');
  assert.match(database, /CREATE TABLE IF NOT EXISTS "\$\{s\}"\.fiscal_emitters/);
  assert.match(database, /fiscal_emitter_id BIGINT/);
  assert.match(database, /CREATE TABLE IF NOT EXISTS "\$\{s\}"\.stamp_wallet/);
  assert.match(database, /CREATE TABLE IF NOT EXISTS "\$\{s\}"\.stamp_ledger/);
  assert.match(invoicing, /async function getEmitter/);
  assert.match(invoicing, /async function reserveStamp/);
  assert.match(invoicing, /async function finalizeStamp/);
  assert.match(invoicing, /router\.post\('\/emitters'/);
  assert.match(invoicing, /router\.put\('\/emitters\/:id'/);
  assert.match(invoicing, /router\.put\('\/branches\/:id'/);
  assert.match(superadmin, /router\.post\('\/tenants\/:id\/stamps'/);
  assert.match(superadmin, /router\.post\('\/tenants\/:id\/invoicing'/);
  assert.match(superadmin, /trialGrant = enabled && !lockedTenant\.invoicing_trial_granted_at \? 2 : 0/);
  assert.match(database, /ensureTenantCourtesyStamps/);
  assert.match(database, /ensureTenantSubscriptionStampBonus/);
  assert.match(database, /invoicing_plan_bonus_granted_at/);
  assert.match(database, /VALUES\('subscription_bonus'/);
  assert.match(superadmin, /stampBonusGranted/);
  assert.match(database, /invoicing_enabled INTEGER NOT NULL DEFAULT 0/);
  assert.match(database, /unlimited INTEGER NOT NULL DEFAULT 0/);
  assert.match(app, /id="fiscalEmitterModal"/);
  assert.match(app, /id="invoiceStampBalance"/);
  assert.match(client, /openFiscalEmitterModal/);
  assert.match(client, /data-branch-emitter/);
  assert.match(superadminClient, /data-sa-stamps/);
  assert.match(superadminClient, /toggleTenantInvoicing/);
  assert.match(superadminClient, /fmtDateTime\(movement\.created_at\)/);
  assert.doesNotMatch(superadminClient, /formatDateTime\(/);
  assert.match(superadmin, /client\.stamp_available = serializedWallet\.available/);
  assert.match(superadmin, /client\.stamp_consumed = Number\(totals\?\.consumed \|\| 0\)/);
  assert.match(superadminClient, /<th>Timbres<\/th>/);
  assert.match(superadminClient, /gastados/);
});

test('ChatBotPro administra el expediente Multiemisor con filtros, paginación y cancelaciones persistentes', () => {
  const database = read('src/db/index.js');
  const route = read('src/routes/invoicing.js');
  const html = read('public/app.html');
  const client = read('public/js/app.js');
  const css = read('public/css/styles.css');
  assert.match(route, /router\.get\('\/documents'/);
  assert.match(route, /\[10, 20, 50\]/);
  assert.match(route, /refresh-cancellation/);
  assert.match(route, /cancellation-receipt/);
  assert.match(route, /router\.post\('\/global-invoices\/:id\/cancel'/);
  assert.match(database, /global_invoices ADD COLUMN IF NOT EXISTS cancellation_status/);
  assert.match(html, /data-view="cfdi"/);
  assert.match(html, /id="view-cfdi"/);
  assert.match(html, /id="cfdiCancelModal"/);
  assert.match(client, /function renderCfdiDocuments/);
  assert.match(client, /Solicitar cancelación/);
  assert.match(css, /\.cfdi-document-card/);
  assert.match(css, /@media\(max-width:480px\)/);
  assert.doesNotMatch(route, /DELETE FROM \{s\}\.invoices/);
});

test('el portal público es responsivo y presenta la identidad completa del tenant', () => {
  const route = read('src/routes/invoicing.js');
  const html = read('public/invoice.html');
  const css = read('public/css/invoice.css');
  const client = read('public/js/invoice.js');
  assert.match(route, /settings\.business_name \|\| tenant\.business_name/);
  assert.match(route, /legalName: profile\.legal_name/);
  assert.match(route, /branches: branches\.map/);
  assert.match(html, /id="businessLogo"/);
  assert.match(html, /class="mobile-business-header"/);
  assert.match(html, /data-progress-step="receiver"/);
  assert.match(html, /id="portalUnavailable"/);
  assert.match(css, /@media \(max-width: 680px\)/);
  assert.match(css, /grid-template-columns: minmax\(340px, 410px\)/);
  assert.match(client, /function applyBusiness\(portal\)/);
  assert.match(client, /function renderTicketSummary\(ticket\)/);
  assert.match(client, /applyGenericReceiverDefaults/);
  assert.match(client, /params\.get\('code'\) \|\| params\.get\('token'\)/);
  assert.doesNotMatch(client, /ticketSummary'\)\.innerHTML/);
});

test('no hay credenciales Facturama embebidas en archivos versionados', () => {
  const combined = [
    '.env.example', 'src/config.js', 'src/services/facturama.js', 'src/routes/invoicing.js',
  ].map(read).join('\n');
  assert.doesNotMatch(combined, /pamm861205/i);
  assert.match(read('.env.example'), /FACTURAMA_PASSWORD=\s*(?:\r?\n|$)/);
});

test('separa Sandbox y Producción por tenant y conserva el origen de cada CFDI', () => {
  const configFile = read('src/config.js');
  const service = read('src/services/facturama.js');
  const database = read('src/db/index.js');
  const auth = read('src/routes/auth.js');
  const routes = read('src/routes/invoicing.js');
  const superadmin = read('src/routes/superadmin.js');
  assert.match(configFile, /FACTURAMA_SANDBOX_USERNAME/);
  assert.match(configFile, /FACTURAMA_PRODUCTION_USERNAME/);
  assert.match(service, /createConfiguredFacturamaClients/);
  assert.match(database, /invoicing_environment TEXT NOT NULL DEFAULT 'sandbox'/);
  assert.match(database, /api_mode TEXT NOT NULL DEFAULT 'multi'/);
  assert.match(auth, /invoicing_environment/);
  assert.match(routes, /tenant\?\.slug === config\.DEMO_TENANT_SLUG/);
  assert.doesNotMatch(routes, /config\.NODE_ENV !== 'production' \|\| tenant\?\.slug/);
  assert.match(routes, /tenant\?\.slug === config\.DEMO_TENANT_SLUG/);
  assert.match(routes, /facturamaFor\(invoice\.environment \|\| profile\)/);
  assert.match(superadmin, /invoicing-environment/);
  assert.match(superadmin, /El tenant demo siempre debe permanecer en Sandbox/);
});

test('producción usa API Web para el RFC dueño de la cuenta y Multiemisor para RFC adicionales', () => {
  const routes = read('src/routes/invoicing.js');
  const superadmin = read('src/routes/superadmin.js');
  const database = read('src/db/index.js');
  const client = read('public/js/app.js');
  assert.match(routes, /function issuerApiMode/);
  assert.match(routes, /FACTURAMA_PRODUCTION_RFC/);
  assert.match(routes, /profile\.api_mode === 'web'/);
  assert.match(routes, /CSD se administran directamente en el perfil de Facturama/);
  assert.match(superadmin, /request\('\/api\/BranchOffice'\)/);
  assert.match(superadmin, /request\('\/api-lite\/csds'\)/);
  assert.match(database, /upper\(rfc\)=\$1 THEN 'web'/);
  assert.match(client, /Gestionado en Facturama/);
});

test('la carga de CSD valida identidad, vigencia, llave privada y pareja criptográfica', () => {
  const route = fs.readFileSync(path.join(__dirname, '../src/routes/invoicing.js'), 'utf8');
  assert.match(route, /new X509Certificate\(buffer\)/);
  assert.match(route, /uniqueIdentifier\.match\(\/\[A-ZÑ&\]/);
  assert.match(route, /certificateIdentity\.rfc !== profile\.rfc/);
  assert.match(route, /El CSD pertenece al RFC/);
  assert.match(route, /createPrivateKey/);
  assert.match(route, /certificateKey\.equals\(privatePublicKey\)/);
  assert.match(route, /no pertenecen al mismo CSD/);
  assert.match(route, /SET legal_name=\$1,csd_uploaded=1/);
  assert.match(route, /El certificado CSD está vencido/);
});

test('el ticket exige activación del tenant y un emisor listo para timbrar', () => {
  assert.equal(isFiscalEmitterReady({
    enabled: 1,
    environment: 'production',
    api_mode: 'multi',
    sandbox_shared: 0,
    rfc: 'EKU9003173C9',
    legal_name: 'ESCUELA KEMPER URGATE',
    fiscal_regime: '601',
    postal_code: '78240',
    default_product_code: '01010101',
    csd_uploaded: 1,
  }, true), true);
  assert.equal(isFiscalEmitterReady({ enabled: 0 }, true), false);
  assert.equal(isFiscalEmitterReady({ enabled: 1, rfc: 'EKU9003173C9' }, true), false);
  assert.equal(isFiscalEmitterReady({
    enabled: 1, environment: 'production', api_mode: 'multi', csd_uploaded: 0,
    rfc: 'EKU9003173C9', legal_name: 'ESCUELA KEMPER URGATE', fiscal_regime: '601',
    postal_code: '78240', default_product_code: '01010101',
  }, true), false);
  assert.match(read('src/routes/auth.js'), /invoicingReadyByBranch/);
  assert.match(read('public/js/app.js'), /ME\?\.tenant\?\.invoicingActivated === true && issuerReady && ticket\.id && rawInvoiceCode/);
});
