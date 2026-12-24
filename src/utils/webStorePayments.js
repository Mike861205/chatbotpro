// Cobro en línea de la tienda web con la cuenta de CADA negocio (sus propias llaves).
//
// Los tres proveedores usan su página de pago alojada: el cliente escribe su tarjeta en Mercado Pago,
// Stripe o PayPal, nunca aquí. Un aviso (webhook) o el regreso del cliente sólo dicen "revisa": el
// estado y el monto SIEMPRE se consultan al proveedor con la llave del negocio antes de crear el pedido.
const TIMEOUT_MS = 15000;
const CHECKOUT_TTL_MS = 2 * 60 * 60 * 1000;

const ZERO_DECIMAL_STRIPE = new Set(['CLP', 'PYG']);
const MERCADO_PAGO_CURRENCIES = { MLM: 'MXN', MLA: 'ARS', MLB: 'BRL', MCO: 'COP', MLC: 'CLP', MPE: 'PEN', MLU: 'UYU' };
const PAYPAL_CURRENCIES = new Set(['MXN', 'USD', 'EUR', 'BRL']);
const STRIPE_UNSUPPORTED = new Set(['CUP', 'VES']);

const PROVIDERS = Object.freeze({
  mercadopago: {
    id: 'mercadopago', label: 'Mercado Pago', source: 'Mercado Pago', hint: 'Te llevamos a Mercado Pago para completar tu pago',
    // Lo que lee el cliente en la tienda: que sepa que puede pagar con sus tarjetas.
    storeLabel: 'Pago seguro con tarjeta de débito y crédito',
    fields: [{ key: 'accessToken', pattern: /^(APP_USR|TEST)-[\w-]{20,250}$/, error: 'El Access Token de Mercado Pago empieza con APP_USR- (o TEST- en pruebas).' }],
  },
  stripe: {
    id: 'stripe', label: 'Tarjeta en línea', source: 'Stripe', hint: 'Crédito o débito, pago seguro con Stripe',
    fields: [{ key: 'secretKey', pattern: /^(sk|rk)_(live|test)_\w{10,250}$/, error: 'La llave secreta de Stripe empieza con sk_live_ (o sk_test_ en pruebas).' }],
  },
  paypal: {
    id: 'paypal', label: 'PayPal', source: 'PayPal', hint: 'Con tu cuenta de PayPal o tarjeta',
    fields: [
      { key: 'clientId', pattern: /^[\w-]{20,200}$/, error: 'Revisa el Client ID de PayPal.' },
      { key: 'clientSecret', pattern: /^[\w-]{20,200}$/, error: 'Revisa el Secret de PayPal.' },
    ],
  },
});

const providerError = (message, statusCode = 502) => Object.assign(new Error(message), { status: statusCode >= 500 ? undefined : statusCode, statusCode, provider: true });

function secretsConfigured(providerId, secrets) {
  const provider = PROVIDERS[providerId];
  return Boolean(provider && secrets && provider.fields.every((field) => field.pattern.test(String(secrets[field.key] || ''))));
}

function providerSupportsCurrency(providerId, currency) {
  const code = String(currency || '').toUpperCase();
  if (providerId === 'mercadopago') return Object.values(MERCADO_PAGO_CURRENCIES).includes(code);
  if (providerId === 'paypal') return PAYPAL_CURRENCIES.has(code);
  return providerId === 'stripe' && !STRIPE_UNSUPPORTED.has(code);
}

function isTestSecret(providerId, secrets = {}) {
  if (providerId === 'mercadopago') return String(secrets.accessToken || '').startsWith('TEST-');
  if (providerId === 'stripe') return /_test_/.test(String(secrets.secretKey || ''));
  return secrets.mode === 'sandbox';
}

/** Lo que el panel puede mostrar: si está conectado y los últimos 4 caracteres, nunca la llave. */
function publicSecrets(providerId, secrets) {
  if (!secretsConfigured(providerId, secrets)) return { configured: false };
  const last = PROVIDERS[providerId].fields.at(-1).key;
  return { configured: true, test: isTestSecret(providerId, secrets), ending: String(secrets[last]).slice(-4), account: secrets.account || '' };
}

async function request(url, { method = 'GET', headers = {}, body } = {}, label = 'El proveedor') {
  let response;
  try {
    response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw providerError(`${label} no respondió. Intenta de nuevo en un momento.`, 502);
  }
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;
  if (response.status === 401 || response.status === 403) {
    throw Object.assign(providerError(`${label} rechazó las llaves del negocio. Revísalas en Tienda web.`, 409), { providerStatus: response.status });
  }
  const detail = String(payload?.error?.message || payload?.message || payload?.error_description || '').slice(0, 160);
  throw Object.assign(providerError(`${label} no pudo procesar la solicitud${detail ? `: ${detail}` : ''}`, response.status >= 500 ? 502 : 409), {
    providerStatus: response.status, providerPayload: payload,
  });
}

// ───────────── Mercado Pago (Checkout Pro) ─────────────
const MP = 'https://api.mercadopago.com';
const mpHeaders = (secrets) => ({ Authorization: `Bearer ${secrets.accessToken}`, 'Content-Type': 'application/json' });

const mercadopago = {
  async test(secrets, currency) {
    const user = await request(`${MP}/users/me`, { headers: mpHeaders(secrets) }, 'Mercado Pago');
    const accountCurrency = MERCADO_PAGO_CURRENCIES[user.site_id];
    if (accountCurrency && accountCurrency !== currency) {
      throw providerError(`Esa cuenta de Mercado Pago cobra en ${accountCurrency} y tu negocio usa ${currency}.`, 409);
    }
    return { account: String(user.nickname || user.email || user.id || '').slice(0, 80) };
  },
  async create(secrets, checkout) {
    const secure = checkout.returnUrl.startsWith('https://');
    const preference = await request(`${MP}/checkout/preferences`, {
      method: 'POST',
      headers: { ...mpHeaders(secrets), 'X-Idempotency-Key': checkout.token },
      body: JSON.stringify({
        items: [{ id: 'pedido', title: checkout.description, quantity: 1, currency_id: checkout.currency, unit_price: checkout.amount }],
        external_reference: checkout.token,
        back_urls: { success: checkout.returnUrl, pending: checkout.returnUrl, failure: checkout.cancelUrl },
        // Mercado Pago sólo acepta el regreso automático y los avisos hacia una dirección https pública.
        ...(secure ? { auto_return: 'approved', notification_url: checkout.webhookUrl } : {}),
        // Se aprueba o rechaza al momento: un pago en OXXO llegaría horas después con el pedido ya frío.
        binary_mode: true,
        payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }] },
        expires: true,
        expiration_date_to: new Date(Date.now() + CHECKOUT_TTL_MS).toISOString().replace('Z', '+00:00'),
      }),
    }, 'Mercado Pago');
    const url = isTestSecret('mercadopago', secrets) ? preference.sandbox_init_point || preference.init_point : preference.init_point;
    return { ref: String(preference.id || ''), url };
  },
  async lookup(secrets, checkout) {
    const found = await request(
      `${MP}/v1/payments/search?sort=date_created&criteria=desc&external_reference=${encodeURIComponent(checkout.token)}`,
      { headers: mpHeaders(secrets) }, 'Mercado Pago'
    );
    const payments = (Array.isArray(found.results) ? found.results : []).filter((payment) => payment.external_reference === checkout.token);
    const approved = payments.find((payment) => payment.status === 'approved');
    if (approved) {
      return { status: 'paid', amount: Number(approved.transaction_amount), currency: approved.currency_id, reference: String(approved.id) };
    }
    return { status: payments[0]?.status === 'rejected' ? 'rejected' : 'pending' };
  },
};

// ───────────── Stripe (Checkout) ─────────────
const STRIPE = 'https://api.stripe.com/v1';
const stripeHeaders = (secrets) => ({ Authorization: `Bearer ${secrets.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' });
const stripeFactor = (currency) => (ZERO_DECIMAL_STRIPE.has(String(currency).toUpperCase()) ? 1 : 100);

const stripe = {
  async test(secrets) {
    const balance = await request(`${STRIPE}/balance`, { headers: stripeHeaders(secrets) }, 'Stripe');
    return { account: balance.livemode ? 'Cuenta en vivo' : 'Cuenta de prueba' };
  },
  async create(secrets, checkout) {
    const body = new URLSearchParams({
      mode: 'payment',
      'payment_method_types[0]': 'card',
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': checkout.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(Math.round(checkout.amount * stripeFactor(checkout.currency))),
      'line_items[0][price_data][product_data][name]': checkout.description,
      client_reference_id: checkout.token,
      success_url: checkout.returnUrl,
      cancel_url: checkout.cancelUrl,
      expires_at: String(Math.floor((Date.now() + CHECKOUT_TTL_MS) / 1000)),
    });
    const session = await request(`${STRIPE}/checkout/sessions`, {
      method: 'POST', headers: { ...stripeHeaders(secrets), 'Idempotency-Key': checkout.token }, body,
    }, 'Stripe');
    return { ref: session.id, url: session.url };
  },
  async lookup(secrets, checkout) {
    const session = await request(`${STRIPE}/checkout/sessions/${encodeURIComponent(checkout.ref)}`, { headers: stripeHeaders(secrets) }, 'Stripe');
    if (session.client_reference_id !== checkout.token) return { status: 'pending' };
    if (session.payment_status === 'paid') {
      const currency = String(session.currency || '').toUpperCase();
      return { status: 'paid', amount: Number(session.amount_total) / stripeFactor(currency), currency, reference: String(session.payment_intent || session.id) };
    }
    return { status: session.status === 'expired' ? 'rejected' : 'pending' };
  },
};

// ───────────── PayPal (Orders v2) ─────────────
const paypalBase = (secrets) => (secrets.mode === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com');

async function paypalHeaders(secrets) {
  const token = await request(`${paypalBase(secrets)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${secrets.clientId}:${secrets.clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  }, 'PayPal');
  return { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' };
}

function paypalPaid(order, checkout) {
  const unit = order?.purchase_units?.[0] || {};
  const capture = (unit.payments?.captures || []).find((item) => item.status === 'COMPLETED');
  if (!capture || (unit.custom_id || capture.custom_id) !== checkout.token) return null;
  return { status: 'paid', amount: Number(capture.amount?.value), currency: capture.amount?.currency_code, reference: String(capture.id) };
}

const paypal = {
  async test(secrets) {
    await paypalHeaders(secrets);
    return { account: secrets.mode === 'sandbox' ? 'Cuenta de prueba' : 'Cuenta en vivo' };
  },
  async create(secrets, checkout) {
    const order = await request(`${paypalBase(secrets)}/v2/checkout/orders`, {
      method: 'POST',
      headers: { ...(await paypalHeaders(secrets)), 'PayPal-Request-Id': checkout.token },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [{
          custom_id: checkout.token, description: checkout.description,
          amount: { currency_code: checkout.currency, value: checkout.amount.toFixed(2) },
        }],
        payment_source: { paypal: { experience_context: {
          return_url: checkout.returnUrl, cancel_url: checkout.cancelUrl, user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING',
        } } },
      }),
    }, 'PayPal');
    const link = (order.links || []).find((item) => item.rel === 'payer-action' || item.rel === 'approve');
    return { ref: order.id, url: link?.href };
  },
  async lookup(secrets, checkout) {
    const headers = await paypalHeaders(secrets);
    const url = `${paypalBase(secrets)}/v2/checkout/orders/${encodeURIComponent(checkout.ref)}`;
    const order = await request(url, { headers }, 'PayPal');
    const paid = paypalPaid(order, checkout);
    if (paid) return paid;
    if (order.status !== 'APPROVED') return { status: order.status === 'VOIDED' ? 'rejected' : 'pending' };
    if (order.purchase_units?.[0]?.custom_id !== checkout.token) return { status: 'pending' };
    // El cliente ya autorizó: falta cobrar. El Request-Id evita cobrar dos veces si dos avisos llegan juntos.
    try {
      const captured = await request(`${url}/capture`, {
        method: 'POST', headers: { ...headers, 'PayPal-Request-Id': `${checkout.token}-capture`, Prefer: 'return=representation' }, body: '{}',
      }, 'PayPal');
      return paypalPaid(captured, checkout) || { status: 'pending' };
    } catch (error) {
      if (error.providerStatus !== 422) throw error;
      return paypalPaid(await request(url, { headers }, 'PayPal'), checkout) || { status: 'rejected' };
    }
  },
};

const DRIVERS = { mercadopago, stripe, paypal };

async function createProviderCheckout(providerId, secrets, checkout) {
  const created = await DRIVERS[providerId].create(secrets, checkout);
  if (!created.ref || !/^https:\/\//.test(String(created.url || ''))) throw providerError(`${PROVIDERS[providerId].label} no devolvió la página de pago.`, 502);
  return created;
}

const lookupProviderPayment = (providerId, secrets, checkout) => DRIVERS[providerId].lookup(secrets, checkout);
const testProvider = (providerId, secrets, currency) => DRIVERS[providerId].test(secrets, currency);

/** Referencia del cobro dentro de un aviso. Sólo sirve para encontrar cuál revisar; no prueba nada. */
function webhookReference(providerId, body, query = {}) {
  if (providerId === 'mercadopago') {
    // El webhook dado de alta en el panel de Mercado Pago sólo trae el número de pago.
    const topic = String(body?.type || query.type || query.topic || '');
    const id = String(body?.data?.id || query['data.id'] || query.id || '');
    return topic === 'payment' && /^\d{1,20}$/.test(id) ? id : '';
  }
  if (providerId === 'stripe') return String(body?.data?.object?.id || '');
  if (providerId === 'paypal') return String(body?.resource?.supplementary_data?.related_ids?.order_id || body?.resource?.id || '');
  return '';
}

/** A qué cobro de la tienda pertenece un pago de Mercado Pago; vacío si la cuenta no lo reconoce. */
async function mercadoPagoCheckoutToken(secrets, paymentId) {
  try {
    const payment = await request(`${MP}/v1/payments/${encodeURIComponent(paymentId)}`, { headers: mpHeaders(secrets) }, 'Mercado Pago');
    return String(payment.external_reference || '');
  } catch (error) {
    if (error.providerStatus === 404) return '';
    throw error;
  }
}

module.exports = {
  PROVIDERS,
  mercadoPagoCheckoutToken,
  createProviderCheckout,
  isTestSecret,
  lookupProviderPayment,
  providerSupportsCurrency,
  publicSecrets,
  secretsConfigured,
  testProvider,
  webhookReference,
};
