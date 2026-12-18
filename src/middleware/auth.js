const jwt = require('jsonwebtoken');
const config = require('../config');
const { q, tdb, onDataWrite } = require('../db');
const { normalizeTimeZone } = require('../utils/regional');
const {
  normalizeModules, PAID_MODULES, CASHIER_BASE_MODULES, CASHIER_DEFAULT_MODULES, CASHIER_ELEVATED_KEYS, cashierModulesForBranch,
} = require('../utils/modules');
const { trialState } = require('../utils/trialAccess');
const { createTtlCache } = require('../utils/ttlCache');

// requireAuth used to run 1-2 queries on EVERY request. The SPA fires bursts of
// parallel requests, so the user/tenant context is shared for a few seconds. The
// JWT is still verified on every request. Any committed write to users, tenants or
// branches (suspension, deactivation, permissions, settings...) clears the cache at
// once (see utils/writeEvents), so the TTL only bounds writes made by another process.
const AUTH_CACHE_TTL_MS = 15 * 1000;
const authCache = createTtlCache({ ttlMs: AUTH_CACHE_TTL_MS, maxEntries: 500 });
onDataWrite((change) => {
  if (change.auth || (change.droppedSchemas && change.droppedSchemas.length)) authCache.clear();
});

async function loadAuthContext(uid, tid) {
  const authResult = await q(
    `SELECT row_to_json(u) AS auth_user, row_to_json(t) AS tenant
     FROM users u
     LEFT JOIN tenants t ON t.id = u.tenant_id AND t.id = $2
     WHERE u.id = $1
     LIMIT 1`,
    [uid, tid]
  );
  const authUser = authResult.rows[0]?.auth_user;
  const tenant = authResult.rows[0]?.tenant;
  let branchName = '';
  const branchId = Number.isInteger(Number(authUser?.branch_id)) && Number(authUser.branch_id) > 0 ? Number(authUser.branch_id) : null;
  if (authUser && tenant && branchId) {
    const branchRow = await tdb(tenant.slug).get('SELECT id, name FROM {s}.branches WHERE id = $1 LIMIT 1', [branchId]);
    branchName = branchRow?.name || '';
  }
  return { authUser, tenant, branchName };
}

const COOKIE_NAME = 'cbp_token';
const OWNER_COOKIE_NAME = 'cbp_owner_token';
const CASHIER_COOKIE_NAME = 'cbp_cashier_token';
const AUTH_SCOPE_HEADER = 'x-cbp-auth-scope';
const SUPPORT_WHATSAPP = '526241370820';
const SUPPORT_MESSAGE = 'tengo suspendiedo mi servicio y quiero realizar mi pago para activarlo';

function supportWhatsappUrl() {
  return `https://wa.me/${SUPPORT_WHATSAPP}?text=${encodeURIComponent(SUPPORT_MESSAGE)}`;
}

function signToken(user, tenant, scope = 'owner', context = {}) {
  const normalizedScope = normalizeScope(scope) || 'owner';
  const demoLeadId = Number(context.demoLeadId || 0);
  const extraClaims = {};
  if (Number.isInteger(demoLeadId) && demoLeadId > 0) extraClaims.dlid = demoLeadId;
  if (context.impersonated) extraClaims.imp = true;
  return jwt.sign(
    { uid: user.id, tid: tenant.id, slug: tenant.slug, username: user.username, typ: normalizedScope, ...extraClaims },
    config.JWT_SECRET,
    { expiresIn: '7d', issuer: 'chatbotpro', audience: `cbp:${normalizedScope}` }
  );
}

function normalizeScope(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'owner' || val === 'cashier') return val;
  return '';
}

function cookieNameForScope(scope) {
  if (scope === 'cashier') return CASHIER_COOKIE_NAME;
  return OWNER_COOKIE_NAME;
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
    priority: 'high',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

function setAuthCookie(res, token, scope = 'owner') {
  const normalized = normalizeScope(scope) || 'owner';
  res.cookie(cookieNameForScope(normalized), token, cookieOptions());
}

function clearAuthCookie(res, scope = 'all') {
  const normalized = normalizeScope(scope);
  const clearOpts = {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
  };
  if (!normalized || scope === 'all') {
    res.clearCookie(OWNER_COOKIE_NAME, clearOpts);
    res.clearCookie(CASHIER_COOKIE_NAME, clearOpts);
    // Compatibilidad con sesiones antiguas
    res.clearCookie(COOKIE_NAME, clearOpts);
    return;
  }
  res.clearCookie(cookieNameForScope(normalized), clearOpts);
}

async function requireAuth(req, res, next) {
  const requestedScope = normalizeScope(req.get(AUTH_SCOPE_HEADER));
  let token = '';
  let tokenScope = requestedScope;
  if (requestedScope === 'owner') {
    token = req.cookies[OWNER_COOKIE_NAME] || '';
  } else if (requestedScope === 'cashier') {
    token = req.cookies[CASHIER_COOKIE_NAME] || '';
  } else {
    if (req.cookies[OWNER_COOKIE_NAME]) {
      token = req.cookies[OWNER_COOKIE_NAME];
      tokenScope = 'owner';
    } else if (req.cookies[CASHIER_COOKIE_NAME]) {
      token = req.cookies[CASHIER_COOKIE_NAME];
      tokenScope = 'cashier';
    }
  }
  if (!token) return res.status(401).json({ error: 'No autenticado' });
  try {
    const payload = jwt.verify(token, config.JWT_SECRET, {
      issuer: 'chatbotpro',
      audience: `cbp:${tokenScope}`,
    });
    if (payload.typ !== tokenScope) return res.status(401).json({ error: 'Sesión inválida o expirada' });
    // A private copy per request: routes may mutate req.tenant / req.user freely.
    const { authUser, tenant, branchName } = structuredClone(await authCache.load(
      `${payload.uid}:${payload.tid}`,
      () => loadAuthContext(payload.uid, payload.tid),
      (context) => Boolean(context.authUser && context.tenant)
    ));
    if (!authUser || !Number(authUser.active)) {
      return res.status(401).json({ error: 'Usuario inactivo o no encontrado' });
    }
    if (!tenant) return res.status(401).json({ error: 'Tenant no encontrado' });
    const trial = trialState(tenant);
    if (trial.isExpired && !payload.imp) {
      if (tenant.trial_status !== 'expired') {
        await q("UPDATE tenants SET trial_status = 'expired' WHERE id = $1 AND trial_status = 'active'", [tenant.id]);
        tenant.trial_status = 'expired';
      }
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
    req.tenant = tenant;
    req.tdb = tdb(tenant.slug); // schema aislado del tenant autenticado
    req.timezone = normalizeTimeZone(tenant.timezone);
    req.tdb.timezone = req.timezone;
    const branchId = Number.isInteger(Number(authUser.branch_id)) && Number(authUser.branch_id) > 0 ? Number(authUser.branch_id) : null;
    req.user = {
      uid: authUser.id,
      tid: tenant.id,
      slug: tenant.slug,
      username: authUser.username,
      role: authUser.role || 'owner',
      jobTitle: authUser.job_title || '',
      permissions: normalizeModules(authUser.permissions_json),
      // Módulos extra que el dueño abrió a las cajas de esta sucursal (la caja sólo ve su sucursal).
      cashierModules: authUser.role === 'cashier' ? cashierModulesForBranch(tenant.cashier_modules_json, branchId) : [],
      displayName: authUser.display_name || authUser.username,
      branchId,
      branchName,
      cashierSlug: authUser.cashier_slug || '',
      active: Number(authUser.active || 0),
      onboardingCompleted: Number(authUser.onboarding_completed || 0) === 1,
      identityCompleted: Number(authUser.identity_completed || 0) === 1,
      demoLeadId: Number.isInteger(Number(payload.dlid)) && Number(payload.dlid) > 0 ? Number(payload.dlid) : null,
      impersonated: payload.imp === true,
    };
    next();
  } catch (e) {
    if (e.name === 'JsonWebTokenError' || e.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Sesión inválida o expirada' });
    }
    next(e);
  }
}

function requireOwner(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'No autenticado' });
  // Una caja entra sólo a un router que la aceptó con allowCashierModules y con un módulo que el dueño le abrió.
  if (req.user.role === 'cashier' && req.cashierGranted?.length) return next();
  if (req.user.role !== 'owner' && req.user.role !== 'staff') {
    return res.status(403).json({ error: 'No tienes permiso para acceder a este módulo' });
  }
  next();
}

function requireModules(...moduleKeys) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autenticado' });
    const availableModuleKeys = moduleKeys.filter((key) => !PAID_MODULES.has(key));
    if (!availableModuleKeys.length) return res.status(403).json({ error: 'Este módulo requiere una licencia de pago activa' });
    if (req.user.role === 'cashier') {
      if ((req.cashierGranted || []).some((key) => availableModuleKeys.includes(key))) return next();
      const own = req.user.cashierModules || [];
      const baseAllowed = availableModuleKeys.some((key) => CASHIER_BASE_MODULES.includes(key)
        || (CASHIER_DEFAULT_MODULES.includes(key) && own.includes(key)));
      if (baseAllowed) return next();
      return res.status(403).json({ error: 'No tienes permiso para acceder a este modulo' });
    }
    if (req.user.role === 'owner' || (req.user.role === 'staff' && availableModuleKeys.some((key) => req.user.permissions.includes(key)))) return next();
    return res.status(403).json({ error: 'No tienes permiso para acceder a este modulo' });
  };
}

// Un router que sabe limitarse a la sucursal de la caja declara aquí qué módulos de caja acepta
// (va después de requireAuth y antes de requireModules). Sin esta declaración, que el dueño le
// abra un módulo a la caja no le da acceso a otros routers que comparten esa clave
// (p. ej. "compras" también abre productos, insumos o costos para el personal).
function allowCashierModules(...moduleKeys) {
  return (req, res, next) => {
    if (req.user?.role === 'cashier') {
      const own = req.user.cashierModules || [];
      const granted = moduleKeys.filter((key) => CASHIER_ELEVATED_KEYS.has(key) && own.includes(key));
      if (granted.length) req.cashierGranted = granted;
      else delete req.cashierGranted;
    }
    next();
  };
}

module.exports = {
  signToken, setAuthCookie, clearAuthCookie, requireAuth, requireOwner, requireModules, allowCashierModules, COOKIE_NAME, authCache,
};
