const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { normalizeStoreConfig, availablePayments, whatsappForBranch, storeChecklist, salesPatterns, storeUpsell, suggestEmoji, welcomeContent, whatsappTexts } = require('../src/utils/webStore');
const { lookupProviderPayment, createProviderCheckout, publicSecrets, webhookReference, mercadoPagoCheckoutToken } = require('../src/utils/webStorePayments');
const { prepareCheckout, verifyCheckout, checkoutView } = require('../src/utils/webStoreCheckout');

const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const options = { slug: 'alitas', country: 'MX' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function withFetch(handler, run) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => { calls.push({ url: String(url), ...init }); return handler(String(url), init, calls.length); };
  try { await run(calls); } finally { global.fetch = original; }
}

test('la configuración se limpia: imágenes de otro negocio, ligas y temas inválidos no pasan', () => {
  const config = normalizeStoreConfig({
    enabled: true, theme: 'hack', color: 'red', layout: 'x',
    banners: [{ image: '/uploads/otro/a.webp' }, { image: '/uploads/alitas/../otro/a.webp' }, { image: 'https://x.com/a.png' }, { image: '/uploads/alitas/b.webp', link: 'javascript:alert(1)' }],
    contact: { instagram: '@alitas', facebook: 'https://facebook.com.evil.com/x', tiktok: 'javascript:alert(1)' },
    featured: [3, 3, -1, 'x'],
  }, options);
  assert.equal(config.theme, 'mercado');
  assert.equal(config.color, '');
  assert.deepEqual(config.banners.map((banner) => [banner.image, banner.link]), [['/uploads/alitas/b.webp', '']]);
  assert.equal(config.contact.instagram, 'https://www.instagram.com/alitas');
  assert.equal(config.contact.facebook, '');
  assert.equal(config.contact.tiktok, '');
  assert.deepEqual(config.featured, [3]);
});

test('normalizar dos veces da lo mismo y un WhatsApp inválido se rechaza sólo al guardar', () => {
  const once = normalizeStoreConfig({ whatsapp: { mode: 'branch', number: '+52 624 123 4567' }, branches: { 2: { whatsapp: '6241112233' } } }, options);
  assert.equal(once.whatsapp.number, '526241234567');
  assert.equal(once.branches[2].whatsapp, '526241112233');
  assert.deepEqual(normalizeStoreConfig(once, { ...options, strict: true }), once);
  assert.throws(() => normalizeStoreConfig({ whatsapp: { number: '12' } }, { ...options, strict: true }), /no es válido/);
  assert.equal(normalizeStoreConfig({ whatsapp: { number: '12' } }, options).whatsapp.number, '');
});

function context(overrides = {}) {
  return {
    config: normalizeStoreConfig({ payments: { cash: true, stripe: true, paypal: true }, delivery: { flatFee: 30 }, ...overrides.config }, options),
    secrets: { stripe: { secretKey: 'sk_test_0123456789abcdef' } },
    settings: { business_type: 'restaurant', business_hours_enabled: '0' }, currency: 'MXN', timezone: 'America/Mexico_City', businessName: 'Alitas',
    zones: [], feeRules: [], bankAccounts: [], customMethods: [], whatsapp: '526240000000',
    branches: [{ id: 1, name: 'Centro', whatsapp: '526241111111', pickup: true }, { id: 2, name: 'Playa', whatsapp: '', pickup: true }],
    ...overrides.context,
  };
}

test('sólo se ofrecen formas de pago activas y conectadas', () => {
  assert.deepEqual(availablePayments(context()).map((payment) => payment.id), ['stripe', 'cash']);
  const none = context({ config: { payments: { cash: false } } });
  assert.equal(storeChecklist(none, 3).find((item) => item.id === 'payments').ok, false);
});

test('el pedido va al WhatsApp de la sucursal y, si no tiene, al general', () => {
  const branch = context({ config: { whatsapp: { mode: 'branch' } } });
  assert.equal(whatsappForBranch(branch, 1), '526241111111');
  assert.equal(whatsappForBranch(branch, 2), '526240000000');
  assert.equal(whatsappForBranch(context(), 1), '526240000000');
});

test('las llaves nunca salen completas al panel', () => {
  const shown = publicSecrets('stripe', { secretKey: 'sk_test_0123456789abcdef', account: 'Cuenta' });
  assert.deepEqual(shown, { configured: true, test: true, ending: 'cdef', account: 'Cuenta' });
});

test('Mercado Pago: un pago de otra referencia no cuenta como pagado', async () => {
  const secrets = { accessToken: 'APP_USR-0123456789-abcdefghijkl' };
  await withFetch(() => json({ results: [{ id: 1, status: 'approved', external_reference: 'ajeno', transaction_amount: 10, currency_id: 'MXN' }] }), async () => {
    assert.equal((await lookupProviderPayment('mercadopago', secrets, { token: 'mio', ref: 'p' })).status, 'pending');
  });
});

test('Stripe: cobra en centavos y exige que la sesión sea de este pedido', async () => {
  const secrets = { secretKey: 'sk_test_0123456789abcdef' };
  await withFetch((url, init) => (init.method === 'POST' ? json({ id: 'cs_1', url: 'https://checkout.stripe.com/x' })
    : json({ client_reference_id: 'mio', payment_status: 'paid', amount_total: 16450, currency: 'mxn', payment_intent: 'pi_1' })), async (calls) => {
    await createProviderCheckout('stripe', secrets, { token: 'mio', amount: 164.5, currency: 'MXN', description: 'x', returnUrl: 'https://a.mx/r', cancelUrl: 'https://a.mx/c' });
    assert.equal(calls[0].body.get('line_items[0][price_data][unit_amount]'), '16450');
    assert.deepEqual(await lookupProviderPayment('stripe', secrets, { token: 'mio', ref: 'cs_1' }), { status: 'paid', amount: 164.5, currency: 'MXN', reference: 'pi_1' });
    assert.equal((await lookupProviderPayment('stripe', secrets, { token: 'otro', ref: 'cs_1' })).status, 'pending');
  });
});

test('PayPal: captura una orden aprobada y la de otro pedido no se captura', async () => {
  const secrets = { clientId: 'A'.repeat(30), clientSecret: 'E'.repeat(30), mode: 'sandbox' };
  const unit = { custom_id: 'mio' };
  await withFetch((url) => {
    if (url.endsWith('/token')) return json({ access_token: 't' });
    if (url.endsWith('/capture')) return json({ status: 'COMPLETED', purchase_units: [{ ...unit, payments: { captures: [{ id: 'C1', status: 'COMPLETED', amount: { value: '99.00', currency_code: 'MXN' } }] } }] });
    return json({ status: 'APPROVED', purchase_units: [unit] });
  }, async (calls) => {
    assert.equal((await lookupProviderPayment('paypal', secrets, { token: 'otro', ref: 'O1' })).status, 'pending');
    assert.equal(calls.some((call) => call.url.endsWith('/capture')), false);
    assert.deepEqual(await lookupProviderPayment('paypal', secrets, { token: 'mio', ref: 'O1' }), { status: 'paid', amount: 99, currency: 'MXN', reference: 'C1' });
  });
});

test('un aviso sólo aporta la referencia a revisar', () => {
  assert.equal(webhookReference('stripe', { data: { object: { id: 'cs_1' } } }), 'cs_1');
  assert.equal(webhookReference('paypal', { resource: { id: 'CAP', supplementary_data: { related_ids: { order_id: 'O1' } } } }), 'O1');
  assert.equal(webhookReference('mercadopago', { status: 'approved' }), '');
  // El webhook del panel de Mercado Pago llega sin nuestra clave: sólo el número de pago.
  assert.equal(webhookReference('mercadopago', { type: 'payment', data: { id: '1325' } }), '1325');
  assert.equal(webhookReference('mercadopago', {}, { topic: 'payment', id: '1325' }), '1325');
  assert.equal(webhookReference('mercadopago', { type: 'payment', data: { id: '../users/me' } }), '');
  assert.equal(webhookReference('mercadopago', { type: 'merchant_order', data: { id: '9' } }), '');
});

test('el checkout rechaza datos incompletos antes de tocar la base', async () => {
  const noDatabase = {};
  const tenant = { slug: 'alitas', phone_country: 'MX' };
  await assert.rejects(prepareCheckout(noDatabase, tenant, context(), {}), /cómo quieres recibir/);
  await assert.rejects(prepareCheckout(noDatabase, tenant, context(), { mode: 'pickup', name: 'A' }), /Escribe tu nombre/);
  await assert.rejects(prepareCheckout(noDatabase, tenant, context({ config: { delivery: { enabled: false } } }), { mode: 'delivery' }), /envíos/);
});

test('un cobro por otro monto queda en revisión y no crea pedido', async () => {
  const { encrypt } = require('../src/utils/crypto');
  const writes = [];
  const secrets = encrypt(JSON.stringify({ stripe: { secretKey: 'sk_test_0123456789abcdef' } }));
  const t = {
    schema: 't_prueba_monto', timezone: 'America/Mexico_City',
    get: async (sql, params) => (/web_checkouts/.test(sql) ? { id: 5, token: 'mio', payment: 'stripe', provider_ref: 'cs_1', status: 'pending', amount: 164, currency: 'MXN', order_id: null }
      : params?.[0] === 'web_store_secrets_enc' ? { value: secrets } : undefined),
    all: async () => [],
    run: async (sql, params) => { writes.push([sql, params]); return { rowCount: 1 }; },
    tx: async () => assert.fail('no debe crear el pedido'),
  };
  await withFetch(() => json({ client_reference_id: 'mio', payment_status: 'paid', amount_total: 100, currency: 'mxn', payment_intent: 'pi_1' }), async () => {
    const row = await verifyCheckout(t, { slug: 'alitas', phone_enc: '' }, 5, { force: true });
    assert.equal(row.status, 'review');
  });
  assert.equal(writes.length, 1);
  assert.match(writes[0][0], /status='review'/);
});

test('menú, categorías y venta sugerida: valores por defecto y sólo lo permitido', () => {
  const base = normalizeStoreConfig({}, options);
  assert.deepEqual(base.menu, { style: 'pills', palette: 'brand', emojis: true });
  assert.deepEqual(base.effects, { glow: false, background: 'plain', banner: 'crop' });
  assert.deepEqual({ enabled: base.upsell.enabled, mode: base.upsell.mode, limit: base.upsell.limit }, { enabled: true, mode: 'auto', limit: 6 });

  const config = normalizeStoreConfig({
    menu: { style: 'neon', palette: '"><script>', emojis: false },
    effects: { glow: true, background: 'url(x)', banner: 'full' },
    categories: { 3: { hidden: true }, 4: { emoji: '🍔' }, 5: { emoji: '<b>' }, x: { hidden: true } },
    categoryOrder: ['4', 4, 'a', -1, 3],
    upsell: { mode: 'both', limit: '9', products: [1, '2', 2], title: 'x'.repeat(200) },
  }, options);
  assert.deepEqual(config.menu, { style: 'neon', palette: 'brand', emojis: false });
  assert.deepEqual(config.effects, { glow: true, background: 'plain', banner: 'full' });
  assert.deepEqual(Object.keys(config.categories), ['3', '4']);
  assert.deepEqual(config.categoryOrder, [4, 3]);
  assert.deepEqual(config.upsell.products, [1, 2]);
  assert.equal(config.upsell.limit, 9);
  assert.equal(config.upsell.title.length, 60);
  assert.deepEqual(normalizeStoreConfig(config, options), config);
});

test('cada categoría recibe un icono según su nombre', () => {
  assert.equal(suggestEmoji('ALITAS'), '🍗');
  assert.equal(suggestEmoji('Hamburguesas'), '🍔');
  assert.equal(suggestEmoji('Refacciones'), '🛍️');
});

test('lo que se compra junto sale de los pedidos y sólo sugiere productos visibles', async () => {
  const order = (...ids) => ({ items: JSON.stringify(ids.map((productId) => ({ productId }))) });
  const t = { schema: 'prueba_combos', all: async () => [order(1, 2), order(1, 2), order(1, 2, 3), order(1, 3), { items: 'roto' }] };
  const patterns = await salesPatterns(t);
  assert.deepEqual(patterns.pairs[1], [2, 3]);
  assert.deepEqual(patterns.top[0], [1, 2, 3]);
  assert.equal(patterns.popular[0], 1);

  const visible = [{ id: 1 }, { id: 2 }];
  const config = normalizeStoreConfig({ upsell: { mode: 'both', products: [3, 2] } }, options);
  const upsell = await storeUpsell(t, config, visible);
  assert.deepEqual(upsell.manual, [2]);
  assert.deepEqual(upsell.popular, [1, 2]);
  assert.deepEqual(upsell.pairs, { 1: [2], 2: [1] });
  assert.equal(JSON.stringify(upsell).includes('top'), false);

  const manual = normalizeStoreConfig({ upsell: { mode: 'manual', products: [2] } }, options);
  const untouched = { schema: 'prueba_manual', all: async () => { throw new Error('no debe consultar ventas'); } };
  assert.equal((await storeUpsell(untouched, manual, visible)).auto, false);
  assert.equal(await storeUpsell(untouched, normalizeStoreConfig({ upsell: { enabled: false } }, options), visible), null);
});

test('tocar una categoría lleva a sus productos sin recargar la tienda', () => {
  const store = source('public/js/store.js');
  // El «#cat-6» de una categoría también dispara popstate: sólo recarga si cambia la página.
  assert.doesNotMatch(store, /addEventListener\('popstate', \(\) => location\.reload\(\)\)/);
  assert.match(store, /location\.pathname \+ location\.search !== page\) location\.reload\(\)/);
  assert.match(store, /hit\('#tabs a'\)/);
});

test('la transferencia enseña las cuentas al elegirla y el mensaje las deja listas para copiar', async () => {
  const bankAccounts = [{ fields: [{ label: 'Banco o institución', value: 'BBVA' }, { label: 'CLABE interbancaria', value: '012 345 678901234567' }] }];
  const list = availablePayments(context({ config: { payments: { transfer: true } }, context: { bankAccounts } }));
  assert.deepEqual(list.find((payment) => payment.id === 'transfer').accounts, bankAccounts);

  const { encrypt } = require('../src/utils/crypto');
  const payload = encrypt(JSON.stringify({
    items: [{ name: 'Alitas', qty: 1, price: 149, lineTotal: 149 }], subtotal: 149, total: 149, delivery: 'recoger', currency: 'MXN',
    businessName: 'Alitas', businessType: 'restaurant', whatsapp: '526240000000', accounts: bankAccounts,
    customer: { name: 'Ana', phone: '+526241112233', paymentMethod: 'transfer', paymentMethodLabel: 'Transferencia', branchName: 'Centro' },
  }));
  const fake = (payment) => ({
    schema: `t_prueba_cuentas_${payment}`, run: async () => ({}), all: async () => [],
    get: async () => ({ id: 1, payment, status: 'completed', amount: 149, currency: 'MXN', payload_enc: payload, order_id: 7 }),
  });
  const orderUrl = 'https://ejemplo.test/tienda/alitas?pedido=abc';
  const view = await checkoutView(fake('transfer'), 'abc', { orderUrl });
  const message = decodeURIComponent(view.whatsappUrl.split('text=')[1]);
  assert.match(message, /CLABE interbancaria:\n012345678901234567\n/);
  assert.ok(message.includes(orderUrl));
  const paid = decodeURIComponent((await checkoutView(fake('stripe'), 'abc', { orderUrl })).whatsappUrl.split('text=')[1]);
  assert.ok(!paid.includes('012345678901234567'), 'lo ya pagado en línea no pide transferir');
});

test('lo cobrado en línea es una transferencia que dice de qué proveedor vino', () => {
  const { paymentLabel } = require('../src/utils/posActivity');
  const { paymentFormFromSale } = require('../src/utils/invoicing');
  const { PROVIDERS } = require('../src/utils/webStorePayments');
  assert.deepEqual(Object.values(PROVIDERS).map((provider) => provider.source), ['Mercado Pago', 'Stripe', 'PayPal']);
  const breakdown = { cash: 0, card: 0, transfer: 164, online: true, transferSource: 'Stripe' };
  assert.equal(paymentLabel('transfer', breakdown), 'Transferencia · Stripe');
  assert.equal(paymentLabel('transfer', { transfer: 164 }), 'Transferencia');
  assert.equal(paymentFormFromSale({ payment_method: 'transfer', payment_breakdown: breakdown }), '03');
});

test('el módulo está conectado de punta a punta', () => {
  const app = source('public/js/app.js');
  const html = source('public/app.html');
  assert.match(source('src/utils/modules.js'), /\['tienda-web', 'Tienda web'\]/);
  assert.match(source('src/routes/auth.js'), /'tienda-web'/);
  assert.match(source('src/routes/webStore.js'), /requireModules\('tienda-web'\)/);
  assert.match(source('server.js'), /app\.get\('\/tienda\/:slug', validSlug/);
  assert.match(html, /data-view="tienda-web"/);
  assert.match(html, /id="webStoreRoot"/);
  assert.match(app, /'tienda-web': \(\) => window\.loadWebStore/);
  assert.match(app, /label: order\?\.channel === 'pos' \? 'Tienda web → Punto de venta' : 'Tienda web'/);
  assert.match(source('public/css/styles.css'), /body\.cashier-mode #view-tienda-web/);
  assert.match(source('src/utils/storageHygiene.js'), /web_store_config_json/);
});

test('un aviso de pago de Mercado Pago se relaciona con su cobro y uno ajeno se ignora', async () => {
  const secrets = { accessToken: `APP_USR-${'a'.repeat(30)}` };
  await withFetch((url) => (url.endsWith('/v1/payments/1325')
    ? { ok: true, status: 200, json: async () => ({ external_reference: 'abc' }) }
    : { ok: false, status: 404, json: async () => ({ message: 'not found' }) }), async (calls) => {
    assert.equal(await mercadoPagoCheckoutToken(secrets, '1325'), 'abc');
    assert.equal(await mercadoPagoCheckoutToken(secrets, '123456'), '');
    assert.equal(calls.length, 2);
  });
});

test('el aviso de bienvenida viene encendido, se puede cambiar o apagar y no promete WhatsApp si no hay', () => {
  const fresh = welcomeContent(context());
  assert.equal(fresh.steps.length, 3);
  assert.match(fresh.steps[1], /ubicación/);
  assert.match(fresh.steps[2], /WhatsApp/);
  const custom = welcomeContent(context({ config: { welcome: { title: 'Pide fácil', step2: 'Deja tu ubicación', button: 'Vamos' } } }));
  assert.deepEqual(custom, { title: 'Pide fácil', steps: [fresh.steps[0], 'Deja tu ubicación', fresh.steps[2]], button: 'Vamos' });
  assert.equal(welcomeContent(context({ config: { welcome: { enabled: false } } })), null);
  assert.doesNotMatch(welcomeContent(context({ context: { whatsapp: '' } })).steps[2], /WhatsApp/);
  assert.doesNotMatch(welcomeContent(context({ config: { delivery: { enabled: false } } })).steps[1], /ubicación/);
});

test('el botón de WhatsApp siempre lleva saludo y mensaje, y el dueño puede cambiarlos', () => {
  const auto = whatsappTexts(context({ context: { businessName: 'Mi Pollo' } }));
  assert.match(auto.greeting, /bienvenida a la tienda virtual de Mi Pollo\. ¿Cómo te podemos ayudar\?/);
  assert.match(auto.message, /tienda virtual de Mi Pollo/);
  const own = whatsappTexts(context({ config: { whatsapp: { greeting: ' Dinos qué se te antoja ', message: '' } } }));
  assert.equal(own.greeting, 'Dinos qué se te antoja');
  assert.ok(own.message);
  assert.equal(normalizeStoreConfig({ whatsapp: { greeting: 'x'.repeat(500) } }, options).whatsapp.greeting.length, 200);
});

test('un pedido a domicilio sin calle llega a WhatsApp con la ubicación y no pinta texto inventado al cliente', async () => {
  const { encrypt } = require('../src/utils/crypto');
  const payload = encrypt(JSON.stringify({
    businessName: 'Alitas', businessType: 'restaurant', delivery: 'domicilio', currency: 'MXN', whatsapp: '526240000000', subtotal: 100, total: 130,
    items: [{ name: 'Alitas', qty: 1, price: 100, lineTotal: 100 }],
    customer: { name: 'Ana', phone: '526241112233', address: '', neighborhood: '', reference: '', receivingModeBehavior: 'delivery', paymentMethod: 'cash', paymentMethodLabel: 'Efectivo', deliveryFee: 30, locationLat: 23.06, locationLng: -109.7 },
  }));
  const t = { schema: 't_prueba_ubicacion', exec: async () => {}, run: async () => ({ rowCount: 0 }), all: async () => [], get: async () => ({ id: 1, payment: 'cash', status: 'completed', amount: 130, currency: 'MXN', order_id: 9, payload_enc: payload }) };
  const view = await checkoutView(t, 'mio');
  assert.equal(view.address, '');
  const message = decodeURIComponent(view.whatsappUrl);
  assert.match(message, /Entrega a domicilio: Ubicación marcada en el mapa/);
  assert.match(message, /maps\?q=23\.06,-109\.7/);
});

test('a domicilio la ubicación es obligatoria y calle, colonia y referencias son opcionales', () => {
  const server = source('src/utils/webStoreCheckout.js');
  assert.match(server, /if \(!coordinates\) throw fail\('Marca tu ubicación/);
  assert.doesNotMatch(server, /address\.length < 5/);
  const page = source('public/js/store.js');
  assert.match(page, /activeMode\(\) === 'delivery' && FORM\.lat === null\) return \['location'/);
  assert.doesNotMatch(page, /FORM\.address\.trim\(\)\.length/);
  for (const label of ['Calle y número', 'Colonia o barrio', 'Referencias']) assert.ok(page.includes(`<span>${label} <em>(opcional)</em></span>`), label);
});

test('el cartel del QR lleva logo, nombre y el teléfono correcto del negocio', () => {
  const { posterData } = require('../src/utils/webStore');
  const { contacts, formatPhone } = require('../public/js/web-store-poster');
  assert.equal(formatPhone('526241310357'), '624 131 0357');
  assert.equal(formatPhone('+52 1 624 131 0357'), '624 131 0357');
  assert.equal(formatPhone('Local 3, preguntar por Ana'), 'Local 3, preguntar por Ana');

  const branches = [{ id: 1, name: 'Centro', whatsapp: '526241310357' }, { id: 2, name: 'Lomas', whatsapp: '526242474279' }];
  const tenant = { slug: 'mio', logo: '/uploads/mio/logo.png', primary_color: '#d97706' };
  const general = posterData(context({ context: { businessName: 'Mi Pollo', branches, whatsapp: '526240000000' } }), tenant);
  assert.equal(general.name, 'Mi Pollo');
  assert.equal(general.logo, '/uploads/mio/logo.png');
  assert.deepEqual(contacts(general), [{ label: 'Pedidos por WhatsApp', value: '624 000 0000' }]);

  const byBranch = posterData(context({ config: { whatsapp: { mode: 'branch' } }, context: { branches, whatsapp: '526240000000' } }), tenant);
  assert.deepEqual(contacts(byBranch), [{ label: 'Centro', value: '624 131 0357' }, { label: 'Lomas', value: '624 247 4279' }]);
  assert.deepEqual(contacts({ whatsapp: '', phone: '' }), []);
  assert.match(source('public/app.html'), /web-store-poster\.js[^]*web-store\.js/);
});
