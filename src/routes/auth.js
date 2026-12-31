const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const config = require('../config');
const { q, tdb, initTenantDefaults } = require('../db');
const { encrypt, decrypt, lookupHash } = require('../utils/crypto');
const { signToken, setAuthCookie, clearAuthCookie, requireAuth, requireOwner } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/security');
const { normalizeInternationalPhone, phoneCountries } = require('../utils/phone');
const { regionalDefaults, isSupportedTimeZone } = require('../utils/regional');
const { isMexicoIdentity, invoicingPortalUrl, isFiscalEmitterReady } = require('../utils/invoicing');
const { sendLeadNotification, sendRegistrationNotification } = require('../utils/mailer');
const { createConfiguredFacturamaClients } = require('../services/facturama');
const { MODULES, normalizeModules } = require('../utils/modules');
const { TRIAL_DAYS, trialState } = require('../utils/trialAccess');
const { isBusinessModel } = require('../utils/businessModels');

const router = express.Router();
const facturamaClients = createConfiguredFacturamaClients();

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])?$/;
const USERNAME_RE = /^[a-z0-9._-]{3,60}$/;
const RESERVED = new Set(['api', 'app', 'login', 'register', 'admin', 'superadmin', 'resellers', 'uploads', 'c', 'static']);
const SUPPORT_WHATSAPP = '526241370820';
const SUPPORT_MESSAGE = 'tengo suspendiedo mi servicio y quiero realizar mi pago para activarlo';
const TRIAL_SUPPORT_MESSAGE = 'Terminó mi prueba de ChatBotPro y quiero activar mi suscripción';
const authAttemptLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 12,
  message: 'Demasiados intentos de acceso. Espera 15 minutos.',
});

const TRACKABLE_MODULES = new Set([
  'dashboard',
  'pedidos',
  'clientes',
  'beneficios',
  'pos',
  'gastos',
  'cancelaciones',
  'cortes',
  'semaforo',
  'facturacion',
  'sar',
  'cfdi',
  'kds',
  'mensajes-caja',
  'ventas',
  'ventas-hora',
  'canales-venta',
  'productos',
  'promociones',
  'costos',
  'inventarios',
  'stock-sucursales',
  'compras',
  'empleados',
  'checador',
  'chatbot',
  'tienda-web',
  'whatsapp',
  'whatsapp-bot',
  'config',
  'suscripciones',
  'instrucciones',
]);

function supportWhatsappUrl() {
  return `https://wa.me/${SUPPORT_WHATSAPP}?text=${encodeURIComponent(SUPPORT_MESSAGE)}`;
}

function trialSupportWhatsappUrl() {
  return `https://wa.me/${SUPPORT_WHATSAPP}?text=${encodeURIComponent(TRIAL_SUPPORT_MESSAGE)}`;
}

function normalizeLeadText(raw, maxLength = 120) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function slugifyBusinessName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function availableDemoTenantSlug(businessName, leadId) {
  const base = slugifyBusinessName(businessName).slice(0, 30) || 'negocio';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const suffix = attempt ? `-${leadId}-${attempt}` : `-${leadId}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (RESERVED.has(candidate)) continue;
    const conflict = await q(
      `SELECT (
         EXISTS (SELECT 1 FROM tenants WHERE slug = $1)
         OR EXISTS (SELECT 1 FROM resellers WHERE slug = $1)
       ) AS exists`,
      [candidate]
    );
    if (!conflict.rows[0]?.exists) return candidate;
  }
  throw Object.assign(new Error('No se pudo generar la liga del negocio. Intenta nuevamente.'), { status: 409 });
}

async function resolveActiveResellerId(rawSlug) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) return null;
  const found = await q('SELECT id FROM resellers WHERE slug = $1 AND active = 1 LIMIT 1', [slug]);
  return found.rows[0]?.id || null;
}

async function saveDemoLead({ contactName, phone, phoneCountry, businessGiro, sourcePage, tenantSlug, resellerSlug }) {
  const cleanName = normalizeLeadText(contactName, 120);
  const normalizedPhone = normalizeInternationalPhone(phone, phoneCountry);
  const cleanGiro = normalizeLeadText(businessGiro, 120);
  const cleanSource = ['landing', 'login'].includes(String(sourcePage || '').trim().toLowerCase())
    ? String(sourcePage).trim().toLowerCase()
    : 'landing';

  if (!cleanName || !cleanGiro) {
    const err = new Error('Nombre, teléfono y giro del negocio son obligatorios');
    err.status = 400;
    throw err;
  }

  const phoneHash = lookupHash(normalizedPhone.digits);
  const phoneEnc = encrypt(normalizedPhone.e164);
  const resellerId = await resolveActiveResellerId(resellerSlug);
  const legacyHashes = [...new Set([
    phoneHash,
    lookupHash(normalizedPhone.nationalNumber),
    lookupHash(String(phone || '').replace(/\D/g, '')),
  ])];
  const existing = await q(
    `SELECT id, demo_count, first_seen_at
     FROM demo_leads
     WHERE phone_hash = ANY($1::text[])
     ORDER BY CASE WHEN phone_hash = $2 THEN 0 ELSE 1 END, id ASC
     LIMIT 1`,
    [legacyHashes, phoneHash]
  );
  const row = existing.rows[0];

  if (row) {
    await q(
      `UPDATE demo_leads
       SET contact_name = $1,
           phone_enc = $2,
           phone_hash = $3,
           phone_country = $4,
           phone_calling_code = $5,
           business_giro = $6,
           source_page = $7,
           demo_count = COALESCE(demo_count, 0) + 1,
           last_seen_at = now(),
           last_demo_tenant_slug = $8,
           reseller_id = COALESCE(reseller_id, $9)
       WHERE id = $10`,
      [cleanName, phoneEnc, phoneHash, normalizedPhone.country, normalizedPhone.callingCode, cleanGiro, cleanSource, tenantSlug || '', resellerId, row.id]
    );
    return { id: row.id, demo_count: Number(row.demo_count || 1) + 1 };
  }

  const inserted = await q(
    `INSERT INTO demo_leads (contact_name, phone_enc, phone_hash, phone_country, phone_calling_code, business_giro, source_page, demo_count, first_seen_at, last_seen_at, last_demo_tenant_slug, reseller_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, now(), now(), $8, $9)
     RETURNING id, demo_count`,
    [cleanName, phoneEnc, phoneHash, normalizedPhone.country, normalizedPhone.callingCode, cleanGiro, cleanSource, tenantSlug || '', resellerId]
  );
  return inserted.rows[0] || { id: null, demo_count: 1 };
}

function getDemoCredentials() {
  return {
    username: String(config.DEMO_USERNAME || 'demo').trim().toLowerCase() || 'demo',
    password: String(config.DEMO_PASSWORD || ''),
    tenantSlug: String(config.DEMO_TENANT_SLUG || '').trim().toLowerCase(),
  };
}

function isSecureDemoConfigured() {
  const { password, tenantSlug } = getDemoCredentials();
  const optionalPasswordIsSafe = !password || (password.length >= 12 && password.toLowerCase() !== 'demo');
  return Boolean(config.DEMO_LOGIN_ENABLED && SLUG_RE.test(tenantSlug) && optionalPasswordIsSafe);
}

async function resolveDemoTenant(preferredSlug) {
  const slug = String(preferredSlug || '').trim().toLowerCase();
  if (!slug || !SLUG_RE.test(slug)) return null;
  const bySlug = await q('SELECT * FROM tenants WHERE slug = $1 LIMIT 1', [slug]);
  return bySlug.rows[0] || null;
}

async function ensureDemoUser(username, password, tenant) {
  const found = await q('SELECT * FROM users WHERE tenant_id = $1 AND lower(username) = $2 LIMIT 1', [tenant.id, username]);
  const existing = found.rows[0];
  if (existing) return existing;
  // La contraseña es interna: el visitante entra sólo mediante el formulario
  // público de leads. Si no se configura una, se genera una aleatoria que no
  // se muestra ni habilita un acceso convencional predecible.
  const internalPassword = password || crypto.randomBytes(32).toString('base64url');
  const hash = await bcrypt.hash(internalPassword, 12);
  const created = await q(
    `INSERT INTO users (tenant_id, username, password_hash, role, display_name, active)
     VALUES ($1, $2, $3, 'owner', $4, 1)
     RETURNING *`,
    [tenant.id, username, hash, 'Demo']
  );
  return created.rows[0];
}

// Registro de un nuevo negocio (tenant) + usuario dueño
router.get('/phone-countries', (req, res) => {
  res.json({ countries: phoneCountries(), defaultCountry: 'MX' });
});

// Despierta la conexión serverless mientras el usuario completa el formulario.
router.get('/register-ready', async (req, res, next) => {
  try {
    await q('SELECT 1');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

async function availableRegistrationSlug(requestedSlug) {
  for (let number = 1; number <= 30; number += 1) {
    const suffix = number === 1 ? '' : `-${number}`;
    const candidate = `${requestedSlug.slice(0, 40 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (RESERVED.has(candidate)) continue;
    const found = await q(
      `SELECT EXISTS (SELECT 1 FROM tenants WHERE slug = $1)
         OR EXISTS (SELECT 1 FROM resellers WHERE slug = $1) AS occupied`,
      [candidate]
    );
    if (!found.rows[0]?.occupied) return candidate;
  }
  throw Object.assign(new Error('No se pudo reservar una liga para el negocio. Inténtalo de nuevo.'), { status: 409 });
}

router.post('/register', authAttemptLimiter, async (req, res, next) => {
  try {
    const { ownerName, phone, phoneCountry, businessName, businessType, slug, username, password, timezone, reseller, productCode } = req.body || {};
    if (!ownerName || !phone || !phoneCountry || !businessName || !slug || !username || !password) {
      return res.status(400).json({ error: 'Todos los campos marcados son obligatorios' });
    }
    const normalizedPhone = normalizeInternationalPhone(phone, phoneCountry);
    const cleanProductCode = productCode === 'invoicing' ? 'invoicing' : 'chatbotpro';
    if (cleanProductCode === 'invoicing' && normalizedPhone.country !== 'MX') {
      return res.status(400).json({ error: 'La facturación electrónica CFDI está disponible para negocios de México' });
    }
    const regional = regionalDefaults(normalizedPhone.country);
    if (isSupportedTimeZone(timezone)) regional.timezone = String(timezone).trim();
    const cleanSlug = String(slug).trim().toLowerCase();
    const cleanUser = String(username).trim().toLowerCase();
    const cleanOwnerName = normalizeLeadText(ownerName, 120);
    const cleanBusinessName = normalizeLeadText(businessName, 160);
    const cleanBusinessType = String(businessType || 'restaurant').trim().toLowerCase();
    if (!isBusinessModel(cleanBusinessType)) {
      return res.status(400).json({ error: 'Selecciona un modelo de negocio válido' });
    }
    const cleanPassword = String(password || '');
    if (!cleanOwnerName || !cleanBusinessName || !USERNAME_RE.test(cleanUser)) {
      return res.status(400).json({ error: 'Revisa nombre, negocio y usuario (3 a 60 caracteres)' });
    }
    if (!SLUG_RE.test(cleanSlug) || RESERVED.has(cleanSlug)) {
      return res.status(400).json({ error: 'El slug debe tener 3-40 caracteres: letras minúsculas, números y guiones' });
    }
    if (cleanPassword.length < 8 || cleanPassword.length > 128) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 8 y 128 caracteres' });
    }
    const [conflictResult, passwordHash] = await Promise.all([
      q(
        `SELECT
           (EXISTS (SELECT 1 FROM tenants WHERE slug = $1)
             OR EXISTS (SELECT 1 FROM resellers WHERE slug = $1)) AS slug_exists,
           (SELECT id FROM resellers WHERE slug = $2 AND active = 1 LIMIT 1) AS reseller_id`,
        [cleanSlug, String(reseller || '').trim().toLowerCase()]
      ),
      bcrypt.hash(cleanPassword, 12),
    ]);
    const conflicts = conflictResult.rows[0] || {};
    const resellerId = conflicts.reseller_id || null;
    if (conflicts.slug_exists) {
      // Un reenvío después de perder la respuesta HTTP debe recuperar la misma
      // cuenta (incluso si recibió un sufijo), nunca crear otro tenant.
      const prior = await q(
        `SELECT row_to_json(t) AS tenant, row_to_json(u) AS owner
         FROM tenants t JOIN users u ON u.tenant_id = t.id
         WHERE (t.slug = $1 OR t.slug LIKE $2)
           AND lower(t.business_name) = lower($3)
           AND lower(u.username) = $4
           AND u.role = 'owner' AND t.product_code = $5
         ORDER BY t.id DESC LIMIT 30`,
        [cleanSlug, `${cleanSlug.slice(0, 36)}%`, cleanBusinessName, cleanUser, cleanProductCode]
      );
      for (const row of prior.rows) {
        const previousTenant = row.tenant;
        const previousOwner = row.owner;
        if (decrypt(previousTenant.phone_enc) !== normalizedPhone.e164) continue;
        if (!(await bcrypt.compare(cleanPassword, previousOwner.password_hash))) {
          return res.status(409).json({ error: 'Este negocio ya tiene una cuenta con ese usuario y teléfono. Inicia sesión con la contraseña original.' });
        }
        if (previousTenant.account_status !== 'active' || previousTenant.billing_status === 'suspended') {
          return res.status(403).json({ error: 'La cuenta del negocio no está activa. Contacta al administrador.' });
        }
        await initTenantDefaults(previousTenant.slug, previousTenant.business_name, { ...regional, businessType: previousTenant.business_type }, previousTenant.id);
        setAuthCookie(res, signToken(previousOwner, previousTenant), 'owner');
        return res.json({ ok: true, slug: previousTenant.slug, resumed: true });
      }
    }
    const availableSlug = await availableRegistrationSlug(cleanSlug);

    // Tenant y propietario se crean de forma atómica y en un solo viaje a Neon.
    const created = await q(
      `WITH new_tenant AS (
         INSERT INTO tenants (slug, business_name, owner_name, phone_enc, phone_country, phone_calling_code, timezone, reseller_id, invoicing_environment, trial_started_on, trial_ends_on, trial_status, sales_stage, product_code, invoicing_enabled, invoicing_activated_at, invoicing_activated_by, business_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $10, $11, (now() AT TIME ZONE $7)::date, (now() AT TIME ZONE $7)::date + $12::int, 'active', 'potential', $13, $14, CASE WHEN $14=1 THEN now() END, CASE WHEN $14=1 THEN 'system:invoicing-registration' ELSE '' END, $15)
         RETURNING *
       ), new_user AS (
         INSERT INTO users (tenant_id, username, password_hash, onboarding_completed, identity_completed)
         SELECT id, $8, $9, 0, 0 FROM new_tenant
         RETURNING *
       )
       SELECT row_to_json(new_tenant) AS tenant, row_to_json(new_user) AS owner
       FROM new_tenant CROSS JOIN new_user`,
      [
        availableSlug,
        cleanBusinessName,
        cleanOwnerName,
        encrypt(normalizedPhone.e164),
        normalizedPhone.country,
        normalizedPhone.callingCode,
        regional.timezone,
        cleanUser,
        passwordHash,
        resellerId,
        normalizedPhone.country === 'MX' || String(normalizedPhone.callingCode || '').replace(/\D/g, '') === '52' ? 'production' : 'sandbox',
        TRIAL_DAYS,
        cleanProductCode,
        cleanProductCode === 'invoicing' ? 1 : 0,
        cleanBusinessType,
      ]
    );
    const tenant = created.rows[0].tenant;
    const owner = created.rows[0].owner;

    // Crea el SCHEMA AISLADO del tenant en Neon con valores por defecto
    await initTenantDefaults(availableSlug, cleanBusinessName, { ...regional, businessType: cleanBusinessType }, tenant.id);

    // El seguimiento comercial es secundario: si falla, no invalida un alta
    // cuyo negocio, propietario y catálogo inicial ya fueron creados.
    try {
      const registrationPhoneHashes = [...new Set([
        lookupHash(normalizedPhone.digits),
        lookupHash(normalizedPhone.nationalNumber),
        lookupHash(String(phone || '').replace(/\D/g, '')),
      ])];
      const sourceLead = await q(
        `UPDATE demo_leads
         SET sales_stage = 'potential', sales_updated_at = now(), last_seen_at = now(), converted_tenant_id = $2
         WHERE phone_hash = ANY($1::text[])
         RETURNING id`,
        [registrationPhoneHashes, tenant.id]
      );
      if (sourceLead.rows[0]) {
        await q(
          `INSERT INTO sales_followup_activities (demo_lead_id, activity_type, note, stage_from, stage_to, created_by)
           VALUES ($1, 'stage_change', 'El lead creó su entorno propio de prueba real por 5 días.', 'interested', 'potential', 'system:trial-registration')`,
          [sourceLead.rows[0].id]
        );
      }
    } catch (leadError) {
      console.error('[register] seguimiento comercial pendiente:', leadError.message);
    }

    // Notificación por email del nuevo registro
    sendRegistrationNotification({
      ownerName: cleanOwnerName,
      phone: normalizedPhone.e164,
      phoneCountry: normalizedPhone.country,
      callingCode: normalizedPhone.callingCode,
      businessName: cleanBusinessName,
      slug: availableSlug,
      username: cleanUser,
      timezone: regional.timezone,
      productCode: cleanProductCode,
    }).catch(err => console.error('[mailer] fire-and-forget register error:', err.message));

    setAuthCookie(res, signToken(owner, tenant), 'owner');
    res.json({ ok: true, slug: availableSlug });
  } catch (e) {
    if (e?.code === '23505' && (e.constraint === 'tenants_slug_key' || e.constraint === 'idx_users_tenant_username_unique')) {
      return res.status(409).json({ error: 'La liga del negocio se ocupó al mismo tiempo. Vuelve a intentar.' });
    }
    next(e);
  }
});

router.post('/login', authAttemptLimiter, async (req, res, next) => {
  try {
    const { username, password, productCode, businessSlug } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
    const requestedProductCode = productCode === 'invoicing' ? 'invoicing' : productCode === 'chatbotpro' ? 'chatbotpro' : '';
    if (!requestedProductCode) return res.status(400).json({ error: 'Selecciona el acceso correspondiente a tu producto' });
    const cleanUsername = String(username).trim().toLowerCase();
    const cleanPassword = String(password);
    if (!USERNAME_RE.test(cleanUsername) || cleanPassword.length > 128) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    }
    const cleanBusinessSlug = String(businessSlug || '').trim().toLowerCase();
    if (cleanBusinessSlug && !SLUG_RE.test(cleanBusinessSlug)) {
      return res.status(400).json({ error: 'Revisa la liga de tu negocio' });
    }
    const u = await q(
      `SELECT users.*, tenants.slug AS business_slug, tenants.product_code AS business_product_code
       FROM users JOIN tenants ON tenants.id = users.tenant_id
       WHERE lower(users.username) = $1 AND ($2 = '' OR tenants.slug = $2)`,
      [cleanUsername, cleanBusinessSlug]
    );
    const candidates = u.rows.filter((row) => !requestedProductCode || row.business_product_code === requestedProductCode);
    const matching = candidates.length ? candidates : u.rows;
    if (matching.length > 1) {
      return res.status(409).json({
        error: 'Ese usuario existe en más de un negocio. Escribe la liga de tu negocio para entrar.',
        errorCode: 'BUSINESS_SLUG_REQUIRED',
      });
    }
    const user = matching[0];
    if (!user || !(await bcrypt.compare(cleanPassword, user.password_hash))) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    }
    if (!Number(user.active)) {
      return res.status(403).json({ error: 'Este usuario está inactivo' });
    }
    const t = await q('SELECT * FROM tenants WHERE id = $1', [user.tenant_id]);
    const tenant = t.rows[0];
    if (!tenant) return res.status(401).json({ error: 'Tenant no encontrado' });
    const tenantProductCode = tenant.product_code === 'invoicing' ? 'invoicing' : 'chatbotpro';
    if (tenantProductCode !== requestedProductCode) {
      const error = tenantProductCode === 'invoicing'
        ? 'Esta cuenta es exclusiva de Facturación. Ingresa desde el acceso de Facturación.'
        : 'Esta cuenta pertenece a ChatBotPro. Ingresa desde el acceso principal.';
      return res.status(403).json({ error, errorCode: 'WRONG_PRODUCT', productCode: tenantProductCode });
    }
    const loginTrial = trialState(tenant);
    if (loginTrial.isExpired) {
      await q("UPDATE tenants SET trial_status = 'expired' WHERE id = $1 AND trial_status = 'active'", [tenant.id]);
      tenant.trial_status = 'expired';
    }
    if (tenant.account_status !== 'active') {
      return res.status(403).json({ error: 'La cuenta del negocio está inactiva. Contacta al administrador.' });
    }
    if (tenant.billing_status === 'suspended') {
      return res.status(403).json({
        error: 'Suspendido por falta de pago. Ponte en contacto con tu asesor.',
        errorCode: 'BILLING_SUSPENDED',
        supportPhone: SUPPORT_WHATSAPP,
        whatsappUrl: supportWhatsappUrl(),
      });
    }
    setAuthCookie(res, signToken(user, tenant), 'owner');
    res.json({ ok: true, slug: tenant.slug });
  } catch (e) {
    next(e);
  }
});

router.get('/demo-status', (req, res) => {
  const enabled = isSecureDemoConfigured();
  res.json({
    enabled,
    chatbotPreviewUrl: enabled ? `/c/${encodeURIComponent(config.DEMO_TENANT_SLUG)}?preview=1&embed=1` : '',
  });
});

router.post('/demo-login', authAttemptLimiter, async (req, res, next) => {
  try {
    if (!isSecureDemoConfigured()) {
      return res.status(404).json({ error: 'Acceso demo no disponible' });
    }

    const body = req.body || {};
    const contactName = body.contactName ?? body.name ?? body.ownerName;
    const phone = body.phone ?? body.contactPhone;
    const phoneCountry = body.phoneCountry ?? body.country;
    const businessGiro = body.businessGiro ?? body.giro ?? body.businessType;
    const sourcePage = body.sourcePage ?? body.source ?? 'landing';

    let demoLead;
    try {
      demoLead = await saveDemoLead({
        contactName,
        phone,
        phoneCountry,
        businessGiro,
        sourcePage,
        tenantSlug: String(config.DEMO_TENANT_SLUG || '').trim().toLowerCase(),
        resellerSlug: body.reseller ?? body.referrer ?? '',
      });
    } catch (e) {
      if (e?.status === 400) {
        return res.status(400).json({ error: e.message });
      }
      throw e;
    }

    // Notificación por email solo para leads NUEVOS (primera vez)
    if (demoLead && demoLead.demo_count === 1) {
      const normalized = normalizeInternationalPhone(phone, phoneCountry);
      sendLeadNotification({
        contactName: normalizeLeadText(contactName, 120),
        phone: normalized.e164,
        phoneCountry: normalized.country,
        callingCode: normalized.callingCode,
        businessGiro: normalizeLeadText(businessGiro, 120),
        sourcePage: sourcePage || 'landing',
      }).catch(err => console.error('[mailer] fire-and-forget lead error:', err.message));
    }

    const { username: demoUsername, password: demoPassword, tenantSlug: demoTenantSlug } = getDemoCredentials();
    if (!demoTenantSlug || (demoPassword && (demoPassword.length < 12 || demoPassword.toLowerCase() === 'demo'))) {
      return res.status(503).json({ error: 'El acceso demo no está configurado de forma segura' });
    }

    const targetTenant = await resolveDemoTenant(demoTenantSlug);
    if (!targetTenant) {
      return res.status(503).json({ error: 'No hay un tenant activo disponible para demo' });
    }
    if (targetTenant.account_status !== 'active') {
      return res.status(403).json({ error: 'La cuenta demo está inactiva. Contacta al administrador.' });
    }
    if (targetTenant.billing_status === 'suspended') {
      return res.status(403).json({
        error: 'Suspendido por falta de pago. Ponte en contacto con tu asesor.',
        errorCode: 'BILLING_SUSPENDED',
        supportPhone: SUPPORT_WHATSAPP,
        whatsappUrl: supportWhatsappUrl(),
      });
    }

    let user = await ensureDemoUser(
      demoUsername,
      demoPassword,
      targetTenant
    );

    if (demoPassword && !(await bcrypt.compare(demoPassword, user.password_hash))) {
      return res.status(503).json({ error: 'Las credenciales del usuario demo no coinciden con la configuración' });
    }

    if (!Number(user.active)) {
      return res.status(403).json({ error: 'La cuenta demo está inactiva' });
    }

    const t = await q('SELECT * FROM tenants WHERE id = $1', [user.tenant_id]);
    const tenant = t.rows[0];
    if (!tenant) return res.status(503).json({ error: 'Tenant demo no encontrado' });
    if (demoTenantSlug && tenant.slug !== demoTenantSlug) {
      return res.status(503).json({ error: 'El tenant demo configurado no coincide con el usuario demo' });
    }
    if (tenant.account_status !== 'active') {
      return res.status(403).json({ error: 'La cuenta demo está inactiva. Contacta al administrador.' });
    }
    if (tenant.billing_status === 'suspended') {
      return res.status(403).json({
        error: 'Suspendido por falta de pago. Ponte en contacto con tu asesor.',
        errorCode: 'BILLING_SUSPENDED',
        supportPhone: SUPPORT_WHATSAPP,
        whatsappUrl: supportWhatsappUrl(),
      });
    }

    setAuthCookie(res, signToken(user, tenant, 'owner', { demoLeadId: demoLead?.id }), 'owner');
    res.json({ ok: true, slug: tenant.slug, demo: true });
  } catch (e) {
    next(e);
  }
});

router.post('/module-usage', requireAuth, async (req, res, next) => {
  try {
    const moduleKey = String(req.body?.module || '').trim().toLowerCase();
    const eventType = String(req.body?.eventType || '').trim().toLowerCase();
    if (!TRACKABLE_MODULES.has(moduleKey)) {
      return res.status(400).json({ error: 'Módulo no válido' });
    }
    if (!['view', 'action'].includes(eventType)) {
      return res.status(400).json({ error: 'La visita debe corresponder a una vista activa o una acción guardada' });
    }

    // Las sesiones abiertas desde SuperAdmin son soporte técnico y no deben
    // contaminar las métricas reales de uso del tenant.
    if (req.user.impersonated) return res.json({ ok: true, tracked: false });

    const tenantId = Number(req.tenant.id);
    const demoLeadId = Number(req.user.demoLeadId || 0);
    let result;

    if (Number.isInteger(demoLeadId) && demoLeadId > 0) {
      result = await q(
        `INSERT INTO module_usage (tenant_id, demo_lead_id, module_key, view_count, first_seen_at, last_seen_at, qualified, qualified_at)
         SELECT $1, dl.id, $3, 1, now(), now(), TRUE, now()
         FROM demo_leads dl
         WHERE dl.id = $2
         ON CONFLICT (demo_lead_id, module_key) WHERE demo_lead_id IS NOT NULL
         DO UPDATE SET view_count = CASE WHEN module_usage.qualified THEN module_usage.view_count + 1 ELSE 1 END,
                       first_seen_at = CASE WHEN module_usage.qualified THEN module_usage.first_seen_at ELSE now() END,
                       last_seen_at = now(), qualified = TRUE, qualified_at = now()
         RETURNING view_count`,
        [tenantId, demoLeadId, moduleKey]
      );
      await q('UPDATE demo_leads SET last_seen_at = now() WHERE id = $1', [demoLeadId]);
    } else {
      result = await q(
        `INSERT INTO module_usage (tenant_id, demo_lead_id, module_key, view_count, first_seen_at, last_seen_at, qualified, qualified_at)
         VALUES ($1, NULL, $2, 1, now(), now(), TRUE, now())
         ON CONFLICT (tenant_id, module_key) WHERE demo_lead_id IS NULL
         DO UPDATE SET view_count = CASE WHEN module_usage.qualified THEN module_usage.view_count + 1 ELSE 1 END,
                       first_seen_at = CASE WHEN module_usage.qualified THEN module_usage.first_seen_at ELSE now() END,
                       last_seen_at = now(), qualified = TRUE, qualified_at = now()
         RETURNING view_count`,
        [tenantId, moduleKey]
      );
    }

    res.json({ ok: true, tracked: Boolean(result.rowCount), count: Number(result.rows[0]?.view_count || 0) });
  } catch (e) {
    next(e);
  }
});

router.get('/demo-registration-profile', requireAuth, async (req, res, next) => {
  try {
    const demoLeadId = Number(req.user.demoLeadId || 0);
    if (!demoLeadId) return res.status(404).json({ error: 'No hay un lead demo asociado a esta sesión' });
    const found = await q('SELECT * FROM demo_leads WHERE id = $1 LIMIT 1', [demoLeadId]);
    const lead = found.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead demo no encontrado' });
    res.json({
      contactName: lead.contact_name || '',
      phone: decrypt(lead.phone_enc) || '',
      phoneCountry: lead.phone_country || '',
      businessGiro: lead.business_giro || '',
    });
  } catch (error) {
    next(error);
  }
});

router.post('/demo-interest', requireAuth, async (req, res, next) => {
  try {
    const demoLeadId = Number(req.user.demoLeadId || 0);
    if (!demoLeadId) return res.status(403).json({ error: 'Esta sesión no corresponde a un lead demo' });
    const updated = await q(
      `UPDATE demo_leads
       SET sales_stage = 'interested', sales_updated_at = now(), last_seen_at = now()
       WHERE id = $1
       RETURNING id`,
      [demoLeadId]
    );
    if (!updated.rows[0]) return res.status(404).json({ error: 'Lead demo no encontrado' });
    await q(
      `INSERT INTO sales_followup_activities (demo_lead_id, activity_type, note, stage_from, stage_to, created_by)
       VALUES ($1, 'stage_change', 'Solicitó probar el sistema con sus propios productos, ventas y pedidos.', 'new', 'interested', 'lead:self-service')`,
      [demoLeadId]
    );
    res.json({ ok: true, redirectTo: '/register?source=demo' });
  } catch (error) {
    next(error);
  }
});

router.post('/demo-convert', authAttemptLimiter, requireAuth, async (req, res, next) => {
  try {
    const demoLeadId = Number(req.user.demoLeadId || 0);
    if (!Number.isInteger(demoLeadId) || demoLeadId <= 0) {
      return res.status(403).json({ error: 'Esta sesión no corresponde a un lead demo' });
    }

    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const businessType = String(req.body?.businessType || 'restaurant').trim().toLowerCase();
    if (!isBusinessModel(businessType)) {
      return res.status(400).json({ error: 'Selecciona un modelo de negocio válido' });
    }
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'El usuario debe tener de 3 a 60 caracteres: letras, números, punto, guion o guion bajo' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 8 y 128 caracteres' });
    }

    const found = await q(
      `SELECT id, contact_name, phone_enc, phone_country, phone_calling_code,
              business_giro, reseller_id, sales_stage, converted_tenant_id
       FROM demo_leads
       WHERE id = $1
       LIMIT 1`,
      [demoLeadId]
    );
    const lead = found.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead demo no encontrado' });
    if (lead.converted_tenant_id) {
      return res.status(409).json({ error: 'Este lead ya fue convertido a prospecto. Inicia sesión con su usuario.' });
    }

    const phone = decrypt(lead.phone_enc) || '';
    const normalizedPhone = normalizeInternationalPhone(phone, lead.phone_country);
    const regional = regionalDefaults(normalizedPhone.country);
    const ownerName = normalizeLeadText(lead.contact_name, 120);
    const businessName = normalizeLeadText(lead.business_giro, 160);
    const slug = await availableDemoTenantSlug(businessName, demoLeadId);
    const passwordHash = await bcrypt.hash(password, 12);

    const created = await q(
      `WITH new_tenant AS (
         INSERT INTO tenants (slug, business_name, owner_name, phone_enc, phone_country, phone_calling_code, timezone, reseller_id, invoicing_environment, trial_started_on, trial_ends_on, trial_status, sales_stage, business_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $10, $11, (now() AT TIME ZONE $7)::date, (now() AT TIME ZONE $7)::date + $12::int, 'active', 'potential', $13)
         RETURNING *
       ), new_user AS (
         INSERT INTO users (tenant_id, username, password_hash, onboarding_completed, identity_completed)
         SELECT id, $8, $9, 1, 0 FROM new_tenant
         RETURNING *
       )
       SELECT row_to_json(new_tenant) AS tenant, row_to_json(new_user) AS owner
       FROM new_tenant CROSS JOIN new_user`,
      [
        slug,
        businessName,
        ownerName,
        encrypt(normalizedPhone.e164),
        normalizedPhone.country,
        normalizedPhone.callingCode,
        regional.timezone,
        username,
        passwordHash,
        lead.reseller_id || null,
        normalizedPhone.country === 'MX' || String(normalizedPhone.callingCode || '').replace(/\D/g, '') === '52' ? 'production' : 'sandbox',
        TRIAL_DAYS,
        businessType,
      ]
    );
    const tenant = created.rows[0]?.tenant;
    const owner = created.rows[0]?.owner;
    if (!tenant || !owner) throw new Error('No se pudo crear el espacio del negocio');

    await q(
      `UPDATE demo_leads
       SET sales_stage = 'potential', sales_updated_at = now(), last_seen_at = now(), converted_tenant_id = $2
       WHERE id = $1 AND converted_tenant_id IS NULL`,
      [demoLeadId, tenant.id]
    );
    await q(
      `INSERT INTO sales_followup_activities (demo_lead_id, activity_type, note, stage_from, stage_to, created_by)
       VALUES ($1, 'stage_change', 'Convirtió el demo en un entorno propio de prueba real por 5 días.', $2, 'potential', 'lead:self-service')`,
      [demoLeadId, lead.sales_stage || 'new']
    );

    await initTenantDefaults(slug, businessName, { ...regional, businessType }, tenant.id);
    sendRegistrationNotification({
      ownerName,
      phone: normalizedPhone.e164,
      phoneCountry: normalizedPhone.country,
      callingCode: normalizedPhone.callingCode,
      businessName,
      slug,
      username,
      timezone: regional.timezone,
      productCode: 'chatbotpro',
    }).catch(err => console.error('[mailer] fire-and-forget demo conversion error:', err.message));

    setAuthCookie(res, signToken(owner, tenant), 'owner');
    res.json({ ok: true, slug, redirectTo: '/app' });
  } catch (error) {
    next(error);
  }
});

router.get('/cashier-info/:slug', async (req, res, next) => {
  try {
    const cashierSlug = String(req.params.slug || '').trim().toLowerCase();
    const found = await q(
      `SELECT u.id AS uid, u.username, u.display_name, u.branch_id, u.cashier_slug, u.active,
              t.id AS tid, t.slug AS tenant_slug, t.business_name, t.logo, t.primary_color,
              t.account_status, t.billing_status
       FROM users u
       JOIN tenants t ON t.id = u.tenant_id
       WHERE u.cashier_slug = $1 AND u.role = 'cashier'
       LIMIT 1`,
      [cashierSlug]
    );
    const cashier = found.rows[0];
    if (!cashier || !Number(cashier.active)) return res.status(404).json({ error: 'Caja no encontrada' });
    if (cashier.account_status !== 'active' || cashier.billing_status === 'suspended') {
      return res.status(403).json({ error: 'Esta caja no está disponible actualmente' });
    }
    const tenantDb = tdb(cashier.tenant_slug);
    const branch = cashier.branch_id ? await tenantDb.get('SELECT id, name FROM {s}.branches WHERE id = $1 LIMIT 1', [Number(cashier.branch_id)]) : null;
    res.json({
      cashierSlug: cashier.cashier_slug,
      username: cashier.username,
      displayName: cashier.display_name || cashier.username,
      branchId: branch?.id || null,
      branchName: branch?.name || '',
      tenant: {
        slug: cashier.tenant_slug,
        businessName: cashier.business_name,
        logo: cashier.logo,
        primaryColor: cashier.primary_color,
      },
    });
  } catch (e) {
    next(e);
  }
});

router.post('/cashier-login', authAttemptLimiter, async (req, res, next) => {
  try {
    const cashierSlug = String(req.body?.cashierSlug || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!cashierSlug || !password) return res.status(400).json({ error: 'La clave de acceso es obligatoria' });
    const found = await q(
      `SELECT u.id AS uid, u.username, u.password_hash, u.active, u.role, u.cashier_slug,
              t.id AS tid, t.slug AS tenant_slug, t.business_name, t.account_status, t.billing_status
       FROM users u
       JOIN tenants t ON t.id = u.tenant_id
       WHERE u.cashier_slug = $1 AND u.role = 'cashier'
       LIMIT 1`,
      [cashierSlug]
    );
    const row = found.rows[0];
    if (!row || !Number(row.active) || !(await bcrypt.compare(password, row.password_hash))) {
      return res.status(401).json({ error: 'Acceso incorrecto' });
    }
    if (row.account_status !== 'active') {
      return res.status(403).json({ error: 'La cuenta del negocio está inactiva. Contacta al administrador.' });
    }
    if (row.billing_status === 'suspended') {
      return res.status(403).json({
        error: 'Suspendido por falta de pago. Ponte en contacto con tu asesor.',
        errorCode: 'BILLING_SUSPENDED',
        supportPhone: SUPPORT_WHATSAPP,
        whatsappUrl: supportWhatsappUrl(),
      });
    }
    // Usamos ids correctos: uid del usuario y tid del tenant (evita conflicto de columna id en join)
    setAuthCookie(res, signToken(
      { id: row.uid, username: row.username },
      { id: row.tid, slug: row.tenant_slug },
      'cashier'
    ), 'cashier');
    res.json({ ok: true, redirectTo: '/app#pos' });
  } catch (e) {
    next(e);
  }
});

router.post('/logout', (req, res) => {
  const scope = String(req.get('x-cbp-auth-scope') || 'all').trim().toLowerCase();
  clearAuthCookie(res, scope || 'all');
  res.json({ ok: true });
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    let phoneCountry = req.tenant.phone_country || '';
    let phoneCallingCode = req.tenant.phone_calling_code || '';
    const isDemoTenant = req.tenant.slug === config.DEMO_TENANT_SLUG;
    // La activación explícita de SuperAdmin también cubre tenants históricos
    // que todavía no tienen país o lada normalizados.
    let invoicingEligible = isDemoTenant || Boolean(Number(req.tenant.invoicing_enabled)) || isMexicoIdentity(req.tenant);
    const demoLeadId = Number(req.user.demoLeadId || 0);
    if (!invoicingEligible && Number.isInteger(demoLeadId) && demoLeadId > 0) {
      const lead = await q('SELECT phone_country, phone_calling_code FROM demo_leads WHERE id = $1 LIMIT 1', [demoLeadId]);
      if (isMexicoIdentity(lead.rows[0])) {
        invoicingEligible = true;
        phoneCountry = lead.rows[0].phone_country || phoneCountry;
        phoneCallingCode = lead.rows[0].phone_calling_code || phoneCallingCode;
      }
    }
    const invoicingActivated = Boolean(Number(req.tenant.invoicing_enabled));
    let invoicingReady = false;
    const invoicingReadyByBranch = {};
    if (invoicingActivated) {
      const environment = isDemoTenant
        ? 'sandbox'
        : (String(req.tenant.invoicing_environment || '').toLowerCase() === 'production' ? 'production' : 'sandbox');
      const [emitters, branches] = await Promise.all([
        req.tdb.all('SELECT * FROM {s}.fiscal_emitters ORDER BY id'),
        req.tdb.all('SELECT id, fiscal_emitter_id FROM {s}.branches WHERE active=1 ORDER BY id'),
      ]);
      const providerConfigured = facturamaClients[environment].isConfigured();
      const readinessByEmitter = new Map(emitters.map((emitter) => [
        Number(emitter.id),
        isFiscalEmitterReady({ ...emitter, environment }, providerConfigured),
      ]));
      const primaryReady = readinessByEmitter.get(1) === true;
      branches.forEach((branch) => {
        const emitterId = Number(branch.fiscal_emitter_id || 1);
        invoicingReadyByBranch[String(branch.id)] = readinessByEmitter.has(emitterId)
          ? readinessByEmitter.get(emitterId) === true
          : primaryReady;
      });
      invoicingReady = req.user.branchId
        ? invoicingReadyByBranch[String(req.user.branchId)] === true
        : Array.from(readinessByEmitter.values()).some(Boolean);
    }
    res.json({
    username: req.user.username,
    role: req.user.role,
    impersonated: Boolean(req.user.impersonated),
    jobTitle: req.user.jobTitle,
    permissions: req.user.role === 'owner' ? MODULES.map(([key]) => key) : req.user.permissions,
    displayName: req.user.displayName,
    branchId: req.user.branchId,
    branchName: req.user.branchName,
    cashierSlug: req.user.cashierSlug,
    cashierModules: req.user.role === 'cashier' ? req.user.cashierModules : [],
    onboardingCompleted: req.user.onboardingCompleted,
    onboardingRequired: req.user.role === 'owner'
      && (!req.user.onboardingCompleted || !req.user.identityCompleted)
      && !req.user.impersonated,
    identityCompleted: req.user.identityCompleted,
    identityRequired: req.user.role === 'owner' && !req.user.identityCompleted && !req.user.impersonated,
    demoSession: Boolean(req.user.demoLeadId),
    trial: {
      ...trialState(req.tenant),
      supportName: 'Super Admin ChatBotPro',
      supportPhone: SUPPORT_WHATSAPP,
      whatsappUrl: trialSupportWhatsappUrl(),
    },
    tenant: {
      slug: req.tenant.slug,
      businessName: req.tenant.business_name,
      ownerName: req.tenant.owner_name,
      phone: decrypt(req.tenant.phone_enc) || '',
      logo: req.tenant.logo,
      primaryColor: req.tenant.primary_color,
      phoneCountry,
      phoneCallingCode,
      productCode: req.tenant.product_code || 'chatbotpro',
      invoicingEligible,
      invoicingActivated,
      invoicingReady,
      invoicingReadyByBranch,
      invoicingPortalUrl: invoicingPortalUrl(req, config.INVOICING_PORTAL_ORIGIN, req.tenant.slug),
      hiddenModules: req.user.role === 'owner' ? normalizeModules(req.tenant.hidden_modules_json).filter((key) => key !== 'config') : [],
    },
  });
  } catch (error) {
    next(error);
  }
});

router.post('/onboarding/complete', requireAuth, requireOwner, async (req, res, next) => {
  try {
    await q('UPDATE users SET onboarding_completed = 1 WHERE id = $1', [req.user.uid]);
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

router.post('/identity/complete', requireAuth, requireOwner, async (req, res, next) => {
  try {
    // ChatBotPro ya recibe nombre y región al registrarse. El resto de la
    // personalización (logo, color y datos fiscales) es opcional y no debe
    // impedir explorar el panel, tampoco en facturación independiente.
    await q('UPDATE users SET identity_completed = 1 WHERE id = $1', [req.user.uid]);
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
