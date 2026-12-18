// Capa de datos sobre Neon (PostgreSQL serverless).
// Aislamiento multi-tenant: cada negocio tiene su PROPIO SCHEMA en Postgres
// (t_<slug>). La capa pública (public) solo guarda tenants y usuarios.
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const config = require('../config');
const { decrypt, lookupHash } = require('../utils/crypto');
const { migrateTenantSchemas } = require('../utils/schemaMigrations');
const { ensurePerformanceIndexes } = require('../utils/performanceIndexes');
const { measuredQuery } = require('../utils/performanceMetrics');
const { instrumentClient } = require('../utils/writeEvents');

const pool = new Pool({
  connectionString: config.DATABASE_URL,
  ssl: { rejectUnauthorized: config.PG_SSL_REJECT_UNAUTHORIZED },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => console.error('[pg] error de pool:', err.message));

// Committed-write notifications (see utils/writeEvents). They let caches and live
// screens react to changes instead of polling Neon, which would keep it awake.
const dataWriteListeners = new Set();
function onDataWrite(listener) {
  dataWriteListeners.add(listener);
  return () => dataWriteListeners.delete(listener);
}
function emitDataWrite(change) {
  for (const listener of dataWriteListeners) {
    try { listener(change); } catch (err) { console.error('[db] listener de escritura falló:', err.message); }
  }
}
// Every physical connection (q(), tx() and raw pool.connect() users alike) is instrumented once.
pool.on('connect', (client) => instrumentClient(client, emitDataWrite));

// Reverse lookup used to address socket rooms: schema "t_el_pollo_loco" -> slug "el-pollo-loco".
const schemaSlugs = new Map();
function slugForSchema(schema) {
  return schemaSlugs.get(String(schema || '').toLowerCase()) || '';
}

// Reintenta la consulta hasta 3 veces con espera exponencial.
// Necesario porque Neon (serverless) pausa la BD tras inactividad
// y la primera conexión al despertar puede fallar o tardar demasiado.
async function q(sql, params = [], retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await measuredQuery(pool, sql, params);
    } catch (err) {
      const isRetryable =
        err.code === 'ECONNRESET' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'ETIMEDOUT' ||
        err.code === '57P01' || // admin_shutdown (Neon pausa)
        err.message?.includes('Connection terminated') ||
        err.message?.includes('connect ETIMEDOUT') ||
        err.message?.includes('timeout');
      if (isRetryable && attempt < retries) {
        const wait = attempt * 800;
        console.warn(`[pg] intento ${attempt} fallido (${err.code || err.message}), reintentando en ${wait}ms…`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw err;
    }
  }
}

function schemaName(slug) {
  return 't_' + String(slug).toLowerCase().replace(/[^a-z0-9]/g, '_');
}

// Acceso a la BD aislada de un tenant: las consultas usan {s} como
// marcador del schema, que se sustituye por el identificador citado.
function tdb(slug) {
  const s = schemaName(slug);
  if (!schemaSlugs.has(s)) schemaSlugs.set(s, String(slug).toLowerCase());
  const fix = (sql) => sql.split('{s}').join(`"${s}"`);
  const tenantDb = {
    schema: s,
    all: async (sql, p = []) => (await q(fix(sql), p)).rows,
    get: async (sql, p = []) => (await q(fix(sql), p)).rows[0],
    run: async (sql, p = []) => q(fix(sql), p),
    tx: async (callback) => {
      const client = await pool.connect();
      const scoped = {
        schema: s,
        inTransaction: true,
        timezone: tenantDb.timezone,
        all: async (sql, p = []) => (await measuredQuery(client, fix(sql), p)).rows,
        get: async (sql, p = []) => (await measuredQuery(client, fix(sql), p)).rows[0],
        run: async (sql, p = []) => measuredQuery(client, fix(sql), p),
      };
      try {
        await client.query('BEGIN');
        const result = await callback(scoped);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
  return tenantDb;
}

async function initMaster(options = {}) {
  await q(`
    CREATE TABLE IF NOT EXISTS tenants (
      id SERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      business_name TEXT NOT NULL,
      business_type TEXT NOT NULL DEFAULT 'restaurant',
      owner_name TEXT NOT NULL,
      phone_enc TEXT,
      phone_country TEXT DEFAULT '',
      phone_calling_code TEXT DEFAULT '',
      timezone TEXT NOT NULL DEFAULT 'America/Mexico_City',
      logo TEXT,
      primary_color TEXT DEFAULT '#ff6b35',
      account_status TEXT DEFAULT 'active',
      billing_status TEXT DEFAULT 'active',
      plan_name TEXT DEFAULT 'starter',
      billing_due_date DATE,
      customer_since TIMESTAMPTZ,
      non_renewal_at TIMESTAMPTZ,
      non_renewal_reason TEXT NOT NULL DEFAULT '',
      non_renewal_by TEXT NOT NULL DEFAULT '',
      license_count INTEGER NOT NULL DEFAULT 1,
      branch_limit INTEGER NOT NULL DEFAULT 2,
      invoicing_enabled INTEGER NOT NULL DEFAULT 0,
      invoicing_environment TEXT NOT NULL DEFAULT 'sandbox',
      invoicing_activated_at TIMESTAMPTZ,
      invoicing_trial_granted_at TIMESTAMPTZ,
      invoicing_plan_bonus_granted_at TIMESTAMPTZ,
      invoicing_activated_by TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      trial_started_on DATE,
      trial_ends_on DATE,
      trial_status TEXT NOT NULL DEFAULT 'not_applicable',
      product_code TEXT NOT NULL DEFAULT 'chatbotpro',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS demo_leads (
      id SERIAL PRIMARY KEY,
      contact_name TEXT NOT NULL,
      phone_enc TEXT NOT NULL,
      phone_hash TEXT UNIQUE NOT NULL,
      phone_country TEXT DEFAULT '',
      phone_calling_code TEXT DEFAULT '',
      business_giro TEXT NOT NULL,
      source_page TEXT DEFAULT 'landing',
      demo_count INTEGER DEFAULT 1,
      first_seen_at TIMESTAMPTZ DEFAULT now(),
      last_seen_at TIMESTAMPTZ DEFAULT now(),
      last_demo_tenant_slug TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'owner',
      display_name TEXT DEFAULT '',
      branch_id INTEGER,
      cashier_slug TEXT,
      active INTEGER DEFAULT 1,
      onboarding_completed INTEGER NOT NULL DEFAULT 1,
      identity_completed INTEGER NOT NULL DEFAULT 1,
      job_title TEXT DEFAULT '',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS superadmin_users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS superadmin_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS tenant_payments (
      id SERIAL PRIMARY KEY,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      method TEXT DEFAULT 'manual',
      note TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      paid_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS tenant_operation_resets (
      id BIGSERIAL PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      tenant_slug TEXT NOT NULL,
      business_name TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'sales_purchases_inventory',
      summary_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_tenant_operation_resets_tenant
      ON tenant_operation_resets(tenant_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS storage_cleanup_jobs (
      id BIGSERIAL PRIMARY KEY,
      subject_type TEXT NOT NULL,
      tenant_id INTEGER,
      tenant_slug TEXT NOT NULL DEFAULT '',
      business_name TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'preparing',
      file_count INTEGER NOT NULL DEFAULT 0,
      total_bytes BIGINT NOT NULL DEFAULT 0,
      orphan_file_count INTEGER NOT NULL DEFAULT 0,
      orphan_bytes BIGINT NOT NULL DEFAULT 0,
      manifest_json TEXT NOT NULL DEFAULT '{}',
      quarantine_key TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      quarantined_at TIMESTAMPTZ,
      purge_after TIMESTAMPTZ,
      purged_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_storage_cleanup_jobs_status
      ON storage_cleanup_jobs(status, purge_after, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_storage_cleanup_jobs_tenant
      ON storage_cleanup_jobs(tenant_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS resellers (
      id SERIAL PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      contact_name TEXT DEFAULT '',
      contact_phone TEXT DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS module_usage (
      id SERIAL PRIMARY KEY,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      demo_lead_id INTEGER REFERENCES demo_leads(id) ON DELETE CASCADE,
      module_key TEXT NOT NULL,
      view_count INTEGER NOT NULL DEFAULT 1,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      qualified BOOLEAN NOT NULL DEFAULT TRUE,
      qualified_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS sales_followup_activities (
      id SERIAL PRIMARY KEY,
      tenant_id INTEGER REFERENCES tenants(id) ON DELETE CASCADE,
      demo_lead_id INTEGER REFERENCES demo_leads(id) ON DELETE CASCADE,
      activity_type TEXT NOT NULL DEFAULT 'note',
      note TEXT NOT NULL DEFAULT '',
      stage_from TEXT,
      stage_to TEXT,
      follow_up_at TIMESTAMPTZ,
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT sales_followup_single_subject CHECK (
        (tenant_id IS NOT NULL AND demo_lead_id IS NULL)
        OR (tenant_id IS NULL AND demo_lead_id IS NOT NULL)
      )
    );
    CREATE TABLE IF NOT EXISTS whatsapp_webhook_tokens (
      token_hash TEXT PRIMARY KEY,
      tenant_slug TEXT NOT NULL,
      connection_id BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      revoked_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_webhook_tokens_tenant
      ON whatsapp_webhook_tokens(tenant_slug, connection_id);
    CREATE TABLE IF NOT EXISTS whatsapp_bot_registry (
      session_id UUID PRIMARY KEY,
      tenant_slug TEXT NOT NULL UNIQUE REFERENCES tenants(slug) ON DELETE CASCADE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS account_status TEXT DEFAULT 'active'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS billing_status TEXT DEFAULT 'active'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plan_name TEXT DEFAULT 'starter'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS billing_due_date DATE`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS customer_since TIMESTAMPTZ`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS non_renewal_at TIMESTAMPTZ`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS non_renewal_reason TEXT NOT NULL DEFAULT ''`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS non_renewal_by TEXT NOT NULL DEFAULT ''`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS license_count INTEGER NOT NULL DEFAULT 1`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS branch_limit INTEGER NOT NULL DEFAULT 2`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoicing_enabled INTEGER`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoicing_environment TEXT NOT NULL DEFAULT 'sandbox'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoicing_activated_at TIMESTAMPTZ`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoicing_trial_granted_at TIMESTAMPTZ`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoicing_plan_bonus_granted_at TIMESTAMPTZ`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoicing_activated_by TEXT DEFAULT ''`);
  await q(`
    UPDATE tenants
    SET invoicing_enabled = CASE
      WHEN upper(COALESCE(phone_country, '')) = 'MX'
        OR regexp_replace(COALESCE(phone_calling_code, ''), '[^0-9]', '', 'g') = '52'
        OR slug = $1
      THEN 1 ELSE 0 END
    WHERE invoicing_enabled IS NULL
  `, [config.DEMO_TENANT_SLUG]);
  await q(`ALTER TABLE tenants ALTER COLUMN invoicing_enabled SET DEFAULT 0`);
  await q(`ALTER TABLE tenants ALTER COLUMN invoicing_enabled SET NOT NULL`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT ''`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_started_on DATE`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_ends_on DATE`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_status TEXT NOT NULL DEFAULT 'not_applicable'`);
  // Migración única: versiones anteriores confundían el fin de la prueba con
  // una suspensión operativa. Recupera esas cuentas sin tocar suspensiones de pago.
  await q(`
    WITH migration AS (
      INSERT INTO superadmin_settings (key, value, updated_at)
      VALUES ('migration_trial_expiration_is_advisory_v1', 'done', now())
      ON CONFLICT (key) DO NOTHING
      RETURNING key
    )
    UPDATE tenants
    SET account_status = 'active'
    WHERE EXISTS (SELECT 1 FROM migration)
      AND trial_status = 'expired'
      AND customer_since IS NULL
      AND account_status = 'inactive'
      AND billing_status <> 'suspended'
  `);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS hidden_modules_json TEXT NOT NULL DEFAULT '[]'`);
  // Módulos extra que ve cada caja, por sucursal: { "<sucursal>": ["ventas", ...] }.
  // Vive en la tabla maestra (como hidden_modules_json) para que viaje con la sesión
  // sin consultar el esquema del negocio, y fuera de las funciones que migran tenants.
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cashier_modules_json TEXT NOT NULL DEFAULT '{}'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS reseller_id INTEGER REFERENCES resellers(id) ON DELETE SET NULL`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS phone_country TEXT DEFAULT ''`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS business_type TEXT NOT NULL DEFAULT 'restaurant'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS phone_calling_code TEXT DEFAULT ''`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS timezone TEXT`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions_json TEXT NOT NULL DEFAULT '[]'`);
  await q(`
    UPDATE tenants SET timezone = CASE phone_country
      WHEN 'GT' THEN 'America/Guatemala' WHEN 'BZ' THEN 'America/Belize'
      WHEN 'SV' THEN 'America/El_Salvador' WHEN 'HN' THEN 'America/Tegucigalpa'
      WHEN 'NI' THEN 'America/Managua' WHEN 'CR' THEN 'America/Costa_Rica'
      WHEN 'PA' THEN 'America/Panama' WHEN 'CU' THEN 'America/Havana'
      WHEN 'DO' THEN 'America/Santo_Domingo' WHEN 'PR' THEN 'America/Puerto_Rico'
      WHEN 'HT' THEN 'America/Port-au-Prince' WHEN 'CO' THEN 'America/Bogota'
      WHEN 'VE' THEN 'America/Caracas' WHEN 'EC' THEN 'America/Guayaquil'
      WHEN 'PE' THEN 'America/Lima' WHEN 'BO' THEN 'America/La_Paz'
      WHEN 'PY' THEN 'America/Asuncion' WHEN 'CL' THEN 'America/Santiago'
      WHEN 'AR' THEN 'America/Argentina/Buenos_Aires' WHEN 'UY' THEN 'America/Montevideo'
      WHEN 'BR' THEN 'America/Sao_Paulo' WHEN 'ES' THEN 'Europe/Madrid'
      WHEN 'US' THEN 'America/New_York' ELSE 'America/Mexico_City' END
    WHERE timezone IS NULL OR timezone = ''
  `);
  await q(`ALTER TABLE tenants ALTER COLUMN timezone SET DEFAULT 'America/Mexico_City'`);
  await q(`ALTER TABLE tenants ALTER COLUMN timezone SET NOT NULL`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS sales_stage TEXT NOT NULL DEFAULT 'new'`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS next_follow_up_at TIMESTAMPTZ`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS sales_updated_at TIMESTAMPTZ DEFAULT now()`);
  await q(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS product_code TEXT NOT NULL DEFAULT 'chatbotpro'`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS contact_name TEXT NOT NULL DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS phone_enc TEXT NOT NULL DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS phone_hash TEXT`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS phone_country TEXT DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS phone_calling_code TEXT DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS business_giro TEXT NOT NULL DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS source_page TEXT DEFAULT 'landing'`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS demo_count INTEGER DEFAULT 1`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ DEFAULT now()`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT now()`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS last_demo_tenant_slug TEXT DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT ''`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now()`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS sales_stage TEXT NOT NULL DEFAULT 'new'`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS next_follow_up_at TIMESTAMPTZ`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS sales_updated_at TIMESTAMPTZ DEFAULT now()`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS reseller_id INTEGER REFERENCES resellers(id) ON DELETE SET NULL`);
  await q(`ALTER TABLE demo_leads ADD COLUMN IF NOT EXISTS converted_tenant_id INTEGER REFERENCES tenants(id) ON DELETE CASCADE`);
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_demo_leads_phone_hash_unique ON demo_leads (phone_hash)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_demo_leads_unconverted ON demo_leads (last_seen_at DESC) WHERE converted_tenant_id IS NULL`);

  // Vincula registros históricos que primero solicitaron la demo y después
  // crearon su tenant. La marca evita que se muestren en ambos módulos.
  const pendingDemoLeads = await q(`SELECT id, phone_hash FROM demo_leads WHERE converted_tenant_id IS NULL AND phone_hash IS NOT NULL`);
  if (pendingDemoLeads.rows.length) {
    const pendingByPhone = new Map(pendingDemoLeads.rows.map((lead) => [lead.phone_hash, lead.id]));
    const registeredTenants = await q(`SELECT id, phone_enc, phone_calling_code FROM tenants WHERE phone_enc IS NOT NULL ORDER BY created_at DESC, id DESC`);
    for (const tenant of registeredTenants.rows) {
      const digits = String(decrypt(tenant.phone_enc) || '').replace(/\D/g, '');
      if (!digits) continue;
      const callingCode = String(tenant.phone_calling_code || '').replace(/\D/g, '');
      const nationalDigits = callingCode && digits.startsWith(callingCode) ? digits.slice(callingCode.length) : '';
      const matchingHash = [lookupHash(digits), nationalDigits ? lookupHash(nationalDigits) : '']
        .find((hash) => hash && pendingByPhone.has(hash));
      const leadId = matchingHash ? pendingByPhone.get(matchingHash) : null;
      if (!leadId) continue;
      await q(`UPDATE demo_leads SET converted_tenant_id = $1 WHERE id = $2 AND converted_tenant_id IS NULL`, [tenant.id, leadId]);
      pendingByPhone.delete(matchingHash);
    }
  }
  await q(`ALTER TABLE tenant_payments ADD COLUMN IF NOT EXISTS amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
  await q(`ALTER TABLE tenant_payments ADD COLUMN IF NOT EXISTS method TEXT DEFAULT 'manual'`);
  await q(`ALTER TABLE tenant_payments ADD COLUMN IF NOT EXISTS note TEXT DEFAULT ''`);
  await q(`ALTER TABLE tenant_payments ADD COLUMN IF NOT EXISTS created_by TEXT DEFAULT ''`);
  await q(`ALTER TABLE tenant_payments ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ DEFAULT now()`);
  await q(`
    UPDATE tenants t
    SET customer_since = first_payment.first_paid_at
    FROM (
      SELECT tenant_id, MIN(paid_at) AS first_paid_at
      FROM tenant_payments
      GROUP BY tenant_id
    ) first_payment
    WHERE t.id = first_payment.tenant_id
      AND t.customer_since IS NULL
  `);
  await q(`CREATE INDEX IF NOT EXISTS idx_tenants_customer_since ON tenants (customer_since)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_tenants_non_renewal_at ON tenants (non_renewal_at DESC) WHERE non_renewal_at IS NOT NULL`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT DEFAULT ''`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_id INTEGER`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cashier_slug TEXT`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS active INTEGER DEFAULT 1`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_completed INTEGER NOT NULL DEFAULT 1`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_completed INTEGER NOT NULL DEFAULT 1`);
  await q(`ALTER TABLE module_usage ADD COLUMN IF NOT EXISTS qualified BOOLEAN NOT NULL DEFAULT TRUE`);
  await q(`ALTER TABLE module_usage ADD COLUMN IF NOT EXISTS qualified_at TIMESTAMPTZ`);
  // Dashboard y Productos se abrían automáticamente antes de verificar
  // actividad real. Oculta esas visitas antiguas sin borrar el historial.
  await q(`UPDATE module_usage mu
           SET qualified = FALSE
           FROM tenants t
           WHERE mu.tenant_id = t.id
             AND mu.demo_lead_id IS NULL
             AND mu.module_key IN ('dashboard', 'productos')
             AND mu.qualified_at IS NULL`);
  // Los nombres de usuario pertenecen a cada negocio, no a toda la plataforma.
  // Crear primero el índice nuevo: si hay conflictos históricos, no se retira
  // la protección anterior y el arranque informa el problema.
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_username_unique ON users (tenant_id, lower(username))`);
  await q(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_username_key`);
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_cashier_slug_unique ON users (cashier_slug) WHERE cashier_slug IS NOT NULL AND cashier_slug <> ''`);
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_module_usage_tenant_module ON module_usage (tenant_id, module_key) WHERE demo_lead_id IS NULL`);
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_module_usage_lead_module ON module_usage (demo_lead_id, module_key) WHERE demo_lead_id IS NOT NULL`);
  await q(`CREATE INDEX IF NOT EXISTS idx_module_usage_tenant_last_seen ON module_usage (tenant_id, last_seen_at DESC)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_module_usage_lead_last_seen ON module_usage (demo_lead_id, last_seen_at DESC) WHERE demo_lead_id IS NOT NULL`);
  await q(`CREATE INDEX IF NOT EXISTS idx_tenants_sales_stage ON tenants (sales_stage, next_follow_up_at) WHERE customer_since IS NULL`);
  await q(`CREATE INDEX IF NOT EXISTS idx_demo_leads_sales_stage ON demo_leads (sales_stage, next_follow_up_at)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_tenants_reseller ON tenants (reseller_id, created_at DESC)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_demo_leads_reseller ON demo_leads (reseller_id, last_seen_at DESC)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_sales_followup_tenant ON sales_followup_activities (tenant_id, created_at DESC) WHERE tenant_id IS NOT NULL`);
  await q(`CREATE INDEX IF NOT EXISTS idx_sales_followup_demo_lead ON sales_followup_activities (demo_lead_id, created_at DESC) WHERE demo_lead_id IS NOT NULL`);

  await ensureSuperAdminSeed();

  // En desarrollo permite habilitar el login una vez que las tablas maestras
  // están listas, sin esperar la migración idempotente de todos los tenants.
  if (typeof options.onMasterReady === 'function') await options.onMasterReady();

  // El producto fiscal independiente nace activo y opera contra SAT real.
  await q(
    `UPDATE tenants SET invoicing_enabled=1,invoicing_environment='production',
       invoicing_activated_at=COALESCE(invoicing_activated_at,now()),
       invoicing_activated_by=CASE WHEN invoicing_activated_by='' THEN 'system:standalone-migration' ELSE invoicing_activated_by END
     WHERE product_code='invoicing' AND slug<>$1`,
    [config.DEMO_TENANT_SLUG || '__no_demo_tenant__']
  );

  // Migra/asegura el esquema aislado de tenants existentes.
  const existing = await q('SELECT id, slug, business_name, business_type, product_code FROM tenants');
  const baseVersion = crypto.createHash('sha256').update([
    createTenantSchema.toString(), ensureTenantDefaults.toString(),
    ensureTenantCourtesyStamps.toString(), migrateExistingTenant.toString(),
    config.FACTURAMA_PRODUCTION_RFC || '', config.DEMO_TENANT_SLUG || '',
  ].join('\n')).digest('hex');
  const migrations = await migrateTenantSchemas(q, existing.rows, (tenant) => ({
    schema: schemaName(tenant.slug),
    version: crypto.createHash('sha256').update(JSON.stringify([
      baseVersion, tenant.id, tenant.business_name, tenant.business_type, tenant.product_code,
    ])).digest('hex'),
  }), migrateExistingTenant);
  console.log(`[db] Schemas: ${migrations.migrated} migrados, ${migrations.skipped} sin cambios`);

  console.log('[db] Neon conectado — schema maestro listo');
}

async function migrateExistingTenant(t) {
  await createTenantSchema(t.slug);
  await ensureTenantDefaults(t.slug, t.business_name, { businessType: t.business_type });
  const savedModel = await getSetting(tdb(t.slug), 'business_type', t.business_type || 'restaurant');
  if (savedModel !== t.business_type) {
    await q('UPDATE tenants SET business_type = $1 WHERE id = $2', [savedModel, t.id]);
  }
  await ensureTenantCourtesyStamps(t.slug, t.id, 'system:migration');
  if (t.product_code === 'invoicing' && t.slug !== config.DEMO_TENANT_SLUG) {
    const tenantDb = tdb(t.slug);
    await tenantDb.run(
      `UPDATE {s}.fiscal_profiles SET environment='production',
       api_mode=CASE WHEN upper(rfc)=$1 THEN 'web' ELSE 'multi' END,
       sandbox_shared=0,csd_uploaded=CASE WHEN environment='production' THEN csd_uploaded ELSE 0 END,updated_at=now()`,
      [config.FACTURAMA_PRODUCTION_RFC]
    );
    await tenantDb.run(
      `UPDATE {s}.fiscal_emitters SET environment='production',
       api_mode=CASE WHEN upper(rfc)=$1 THEN 'web' ELSE 'multi' END,
       sandbox_shared=0,csd_uploaded=CASE WHEN environment='production' THEN csd_uploaded ELSE 0 END,updated_at=now()`,
      [config.FACTURAMA_PRODUCTION_RFC]
    );
  }
}

async function ensureSuperAdminSeed() {
  const username = String(process.env.SUPERADMIN_USERNAME || 'superadmin').trim().toLowerCase();
  const envPassword = String(process.env.SUPERADMIN_PASSWORD || '').trim();
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) {
    throw new Error('SUPERADMIN_USERNAME debe tener de 3 a 60 caracteres seguros');
  }
  if (envPassword) {
    if (envPassword.length < 12 || envPassword.length > 128) {
      throw new Error('SUPERADMIN_PASSWORD debe tener entre 12 y 128 caracteres');
    }
    const hash = await bcrypt.hash(envPassword, 12);
    await q(
      `INSERT INTO superadmin_users (username, password_hash, active)
       VALUES ($1, $2, 1)
       ON CONFLICT (username)
       DO UPDATE SET password_hash = EXCLUDED.password_hash, active = 1`,
      [username, hash]
    );
    // Retira la cuenta heredada que versiones anteriores recreaban con una clave fija.
    await q(`UPDATE superadmin_users SET active = 0 WHERE username = 'mike' AND username <> $1`, [username]);
    console.log(`[superadmin] Credenciales administradas por entorno para ${username}`);
    return;
  }

  const existing = await q('SELECT id FROM superadmin_users LIMIT 1');
  if (existing.rows.length) {
    // Compatibilidad segura con instalaciones existentes: la credencial ya está
    // almacenada como hash bcrypt en Neon y no debe reemplazarse en cada deploy.
    console.log('[superadmin] Se conserva la cuenta administrativa existente');
    return;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('SUPERADMIN_PASSWORD debe configurarse con al menos 12 caracteres para crear la cuenta inicial');
  }

  const generated = crypto.randomBytes(9).toString('base64url');
  const password = generated;
  const hash = await bcrypt.hash(password, 12);

  await q('INSERT INTO superadmin_users (username, password_hash, active) VALUES ($1, $2, 1)', [username, hash]);

  console.log('[superadmin] Usuario inicial creado');
  console.log(`[superadmin] Login: ${username}`);
  if (!envPassword) {
    console.log(`[superadmin] Password temporal generado: ${password}`);
    console.log('[superadmin] Define SUPERADMIN_PASSWORD en .env para fijar una contraseña permanente.');
  }
}

// Crea el schema aislado del tenant con todas sus tablas
async function createTenantSchema(slug) {
  const s = schemaName(slug);
  await q(`
    CREATE SCHEMA IF NOT EXISTS "${s}";
    CREATE TABLE IF NOT EXISTS "${s}".settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS "${s}".categories (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      sort INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS "${s}".products (
      id SERIAL PRIMARY KEY,
      category_id INTEGER,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      price NUMERIC(12,2) NOT NULL DEFAULT 0,
      image TEXT,
      active INTEGER DEFAULT 1,
      sale_days TEXT NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".promotions (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      type TEXT NOT NULL,
      value NUMERIC(12,2) NOT NULL DEFAULT 0,
      buy_qty INTEGER NOT NULL DEFAULT 0,
      pay_qty INTEGER NOT NULL DEFAULT 0,
      buy_pay_rule TEXT NOT NULL DEFAULT 'same_product',
      all_products INTEGER NOT NULL DEFAULT 0,
      days_of_week TEXT NOT NULL DEFAULT '[]',
      starts_on DATE,
      ends_on DATE,
      start_time TIME NOT NULL DEFAULT '00:00',
      end_time TIME NOT NULL DEFAULT '23:59',
      pos_enabled INTEGER NOT NULL DEFAULT 1,
      chatbot_enabled INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 0,
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".promotion_products (
      promotion_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      PRIMARY KEY (promotion_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS "${s}".promotion_categories (
      promotion_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (promotion_id, category_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_promotions_active ON "${s}".promotions(active, starts_on, ends_on);
    CREATE INDEX IF NOT EXISTS idx_${s}_promotion_products_product ON "${s}".promotion_products(product_id);
    CREATE INDEX IF NOT EXISTS idx_${s}_promotion_categories_category ON "${s}".promotion_categories(category_id);
    ALTER TABLE "${s}".promotions ADD COLUMN IF NOT EXISTS buy_pay_rule TEXT NOT NULL DEFAULT 'same_product';
    CREATE TABLE IF NOT EXISTS "${s}".customers (
      id SERIAL PRIMARY KEY,
      name_enc TEXT,
      phone_enc TEXT,
      phone_hash TEXT,
      address_enc TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_cust_phone ON "${s}".customers(phone_hash);
    CREATE TABLE IF NOT EXISTS "${s}".orders (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER,
      items TEXT NOT NULL,
      subtotal NUMERIC(12,2) DEFAULT 0,
      total NUMERIC(12,2) DEFAULT 0,
      status TEXT DEFAULT 'pendiente',
      channel TEXT DEFAULT 'chatbot',
      source_channel TEXT DEFAULT '',
      delivery TEXT DEFAULT '',
      receiving_mode_label TEXT DEFAULT '',
      receiving_mode_behavior TEXT DEFAULT '',
      delivery_address TEXT DEFAULT '',
      delivery_neighborhood TEXT DEFAULT '',
      delivery_reference TEXT DEFAULT '',
      scheduled_for TIMESTAMPTZ,
      notes TEXT DEFAULT '',
      order_notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".pos_sessions (
      id SERIAL PRIMARY KEY,
      status TEXT DEFAULT 'open',
      opening_amount NUMERIC(12,2) DEFAULT 0,
      closing_amount NUMERIC(12,2),
      expected_amount NUMERIC(12,2),
      difference_amount NUMERIC(12,2),
      branch_id INTEGER,
      branch_name TEXT,
      notes TEXT DEFAULT '',
      opened_by TEXT DEFAULT '',
      closed_by TEXT DEFAULT '',
      opened_at TIMESTAMPTZ DEFAULT now(),
      closed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS "${s}".pos_cash_movements (
      id SERIAL PRIMARY KEY,
      session_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      note TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".pos_close_approvals (
      id SERIAL PRIMARY KEY,
      session_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      snapshot_json TEXT NOT NULL,
      closing_amount NUMERIC(12,2) NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      requested_by TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      approved_at TIMESTAMPTZ,
      used_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_pos_close_approvals_session
      ON "${s}".pos_close_approvals(session_id, id DESC);
    CREATE TABLE IF NOT EXISTS "${s}".branches (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      reference TEXT DEFAULT '',
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12,4) DEFAULT 0;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS item_type TEXT NOT NULL DEFAULT 'product';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS supply_category TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS stock_unit TEXT NOT NULL DEFAULT 'pcs';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS min_stock NUMERIC(14,4) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS supply_active INTEGER NOT NULL DEFAULT 1;
    CREATE INDEX IF NOT EXISTS idx_${s}_products_item_type
      ON "${s}".products(item_type, supply_active);
    CREATE TABLE IF NOT EXISTS "${s}".product_recipe_items (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      component_id INTEGER NOT NULL,
      quantity NUMERIC(14,4) NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (product_id, component_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_product_recipe_product
      ON "${s}".product_recipe_items(product_id);
    CREATE INDEX IF NOT EXISTS idx_${s}_product_recipe_component
      ON "${s}".product_recipe_items(component_id);
    CREATE TABLE IF NOT EXISTS "${s}".product_cost_ledger (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      source_type TEXT NOT NULL,
      reference_id INTEGER,
      reference_label TEXT NOT NULL DEFAULT '',
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      previous_stock NUMERIC(14,4) NOT NULL DEFAULT 0,
      previous_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      entry_quantity NUMERIC(14,4) NOT NULL DEFAULT 0,
      entry_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      new_stock NUMERIC(14,4) NOT NULL DEFAULT 0,
      new_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT 'weighted_average',
      notes TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_product_cost_ledger_product
      ON "${s}".product_cost_ledger(product_id, id DESC);
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS sale_days TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS barcode TEXT;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS grocery_brand TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS grocery_presentation TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS grocery_unit TEXT NOT NULL DEFAULT 'piece';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS sar_tax_category TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS pos_active INTEGER;
    UPDATE "${s}".products SET pos_active = COALESCE(active, 1) WHERE pos_active IS NULL;
    ALTER TABLE "${s}".products ALTER COLUMN pos_active SET DEFAULT 1;
    ALTER TABLE "${s}".products ALTER COLUMN pos_active SET NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_products_barcode
      ON "${s}".products(barcode) WHERE barcode IS NOT NULL AND barcode <> '';
    CREATE TABLE IF NOT EXISTS "${s}".restaurant_tables (
      id SERIAL PRIMARY KEY,
      table_number INTEGER NOT NULL,
      label TEXT DEFAULT '',
      branch_id INTEGER NOT NULL DEFAULT 0,
      position_x INTEGER NOT NULL DEFAULT 50,
      position_y INTEGER NOT NULL DEFAULT 50,
      shape TEXT NOT NULL DEFAULT 'round',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_restaurant_tables_number
      ON "${s}".restaurant_tables(branch_id, table_number);
    CREATE TABLE IF NOT EXISTS "${s}".table_accounts (
      id SERIAL PRIMARY KEY,
      table_id INTEGER NOT NULL,
      table_number INTEGER NOT NULL,
      table_label TEXT DEFAULT '',
      branch_id INTEGER NOT NULL DEFAULT 0,
      waiter_name TEXT NOT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
      total NUMERIC(12,2) NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      opened_session_id INTEGER,
      closed_session_id INTEGER,
      order_id INTEGER,
      customer_name TEXT DEFAULT '',
      customer_phone TEXT DEFAULT '',
      source_channel TEXT DEFAULT '',
      opened_by TEXT DEFAULT '',
      closed_by TEXT DEFAULT '',
      opened_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now(),
      closed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS "${s}".table_rounds (
      id SERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL,
      round_number INTEGER NOT NULL,
      items TEXT NOT NULL DEFAULT '[]',
      subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE(account_id, round_number)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_table_rounds_account
      ON "${s}".table_rounds(account_id, round_number);
    DROP INDEX IF EXISTS "${s}".idx_${s}_table_accounts_one_open;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_table_accounts_one_open_branch
      ON "${s}".table_accounts(table_id, branch_id) WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS idx_${s}_table_accounts_session
      ON "${s}".table_accounts(closed_session_id, status, closed_at DESC);
    CREATE TABLE IF NOT EXISTS "${s}".sales_audit_log (
      id SERIAL PRIMARY KEY,
      event_type TEXT NOT NULL,
      order_id INTEGER,
      table_account_id INTEGER,
      table_round_id INTEGER,
      session_id INTEGER,
      branch_id INTEGER,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      actor_username TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL DEFAULT '',
      authorized_by TEXT NOT NULL DEFAULT '',
      before_data TEXT NOT NULL DEFAULT '{}',
      after_data TEXT NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_sales_audit_created
      ON "${s}".sales_audit_log(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_${s}_sales_audit_order
      ON "${s}".sales_audit_log(order_id, table_account_id);
    ALTER TABLE "${s}".table_accounts ADD COLUMN IF NOT EXISTS customer_name TEXT DEFAULT '';
    ALTER TABLE "${s}".table_accounts ADD COLUMN IF NOT EXISTS customer_phone TEXT DEFAULT '';
    ALTER TABLE "${s}".table_accounts ADD COLUMN IF NOT EXISTS source_channel TEXT DEFAULT '';
    INSERT INTO "${s}".table_rounds (account_id, round_number, items, subtotal, notes, created_by, created_at)
    SELECT ta.id, 1, ta.items, ta.subtotal, 'Ronda inicial migrada', ta.opened_by, COALESCE(ta.updated_at, ta.opened_at)
    FROM "${s}".table_accounts ta
    WHERE ta.status = 'open'
      AND COALESCE(ta.items, '[]') <> '[]'
      AND NOT EXISTS (SELECT 1 FROM "${s}".table_rounds tr WHERE tr.account_id = ta.id);
    CREATE TABLE IF NOT EXISTS "${s}".kds_areas (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      area_type TEXT NOT NULL DEFAULT 'preparation',
      branch_id INTEGER,
      color TEXT DEFAULT '#ff6b35',
      access_token TEXT UNIQUE NOT NULL,
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".kds_areas ADD COLUMN IF NOT EXISTS area_type TEXT NOT NULL DEFAULT 'preparation';
    CREATE TABLE IF NOT EXISTS "${s}".kds_area_categories (
      area_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (area_id, category_id)
    );
    CREATE TABLE IF NOT EXISTS "${s}".kds_area_products (
      area_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      PRIMARY KEY (area_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS "${s}".kds_ticket_states (
      area_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at TIMESTAMPTZ,
      ready_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (area_id, order_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_kds_areas_token ON "${s}".kds_areas(access_token);
    CREATE INDEX IF NOT EXISTS idx_${s}_kds_ticket_status ON "${s}".kds_ticket_states(area_id, status, updated_at DESC);
    CREATE TABLE IF NOT EXISTS "${s}".self_service_devices (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'Tableta de autoservicio',
      branch_id INTEGER NOT NULL,
      access_token TEXT UNIQUE NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_self_service_devices_branch
      ON "${s}".self_service_devices(branch_id, active);
    ALTER TABLE "${s}".self_service_devices ADD COLUMN IF NOT EXISTS mercado_pago_terminal_id TEXT DEFAULT '';
    CREATE TABLE IF NOT EXISTS "${s}".self_service_payments (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL,
      pos_session_id INTEGER,
      provider TEXT NOT NULL DEFAULT 'mercado_pago_point',
      provider_order_id TEXT UNIQUE,
      external_reference TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      amount NUMERIC(12,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'creating',
      status_detail TEXT NOT NULL DEFAULT '',
      payment_method_type TEXT NOT NULL DEFAULT '',
      payment_method_id TEXT NOT NULL DEFAULT '',
      payment_reference TEXT NOT NULL DEFAULT '',
      terminal_id TEXT NOT NULL DEFAULT '',
      raw_response TEXT NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".self_service_payments ADD COLUMN IF NOT EXISTS pos_session_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_${s}_self_service_payments_order
      ON "${s}".self_service_payments(order_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_self_service_payments_one_active
      ON "${s}".self_service_payments(order_id)
      WHERE status IN ('creating','created','at_terminal','action_required');
    CREATE TABLE IF NOT EXISTS "${s}".chat_sessions (
      id TEXT PRIMARY KEY,
      state TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_connections (
      id BIGSERIAL PRIMARY KEY,
      profile_id TEXT NOT NULL DEFAULT '',
      zernio_account_id TEXT NOT NULL DEFAULT '',
      waba_id TEXT NOT NULL DEFAULT '',
      phone_number_id TEXT NOT NULL DEFAULT '',
      phone_number TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'business_app',
      status TEXT NOT NULL DEFAULT 'pending',
      enabled INTEGER NOT NULL DEFAULT 0,
      api_key_enc TEXT NOT NULL DEFAULT '',
      meta_access_token_enc TEXT NOT NULL DEFAULT '',
      webhook_secret_enc TEXT NOT NULL DEFAULT '',
      webhook_token_enc TEXT NOT NULL DEFAULT '',
      webhook_token_hash TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      last_error TEXT NOT NULL DEFAULT '',
      last_health_check TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS profile_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS zernio_account_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS waba_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS phone_number_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS phone_number TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS display_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'business_app';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS api_key_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS meta_access_token_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS webhook_secret_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS webhook_token_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS webhook_token_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS metadata_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS last_error TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS last_health_check TIMESTAMPTZ;
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
    ALTER TABLE "${s}".whatsapp_connections ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_whatsapp_connection_account
      ON "${s}".whatsapp_connections(zernio_account_id) WHERE zernio_account_id <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_whatsapp_connection_phone
      ON "${s}".whatsapp_connections(phone_number) WHERE phone_number <> '';
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_conversations (
      id BIGSERIAL PRIMARY KEY,
      connection_id BIGINT NOT NULL,
      external_id TEXT NOT NULL,
      customer_phone_enc TEXT NOT NULL DEFAULT '',
      customer_phone_hash TEXT NOT NULL DEFAULT '',
      customer_name_enc TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      bot_enabled INTEGER NOT NULL DEFAULT 1,
      assigned_user_id INTEGER,
      context_json TEXT NOT NULL DEFAULT '{}',
      last_message_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(connection_id, external_id)
    );
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS connection_id BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS external_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS customer_phone_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS customer_phone_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS customer_name_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS bot_enabled INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS assigned_user_id INTEGER;
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS context_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ;
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
    ALTER TABLE "${s}".whatsapp_conversations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
    CREATE INDEX IF NOT EXISTS idx_${s}_whatsapp_conversations_updated
      ON "${s}".whatsapp_conversations(status, updated_at DESC);
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_messages (
      id BIGSERIAL PRIMARY KEY,
      conversation_id BIGINT NOT NULL,
      external_message_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      body TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'received',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(external_message_id)
    );
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS conversation_id BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS external_message_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'inbound';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS message_type TEXT NOT NULL DEFAULT 'text';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS body TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'received';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS payload_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE "${s}".whatsapp_messages ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
    CREATE INDEX IF NOT EXISTS idx_${s}_whatsapp_messages_conversation
      ON "${s}".whatsapp_messages(conversation_id, created_at ASC);
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_events (
      id BIGSERIAL PRIMARY KEY,
      connection_id BIGINT NOT NULL,
      external_event_id TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      processed INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(external_event_id)
    );
    ALTER TABLE "${s}".whatsapp_events ADD COLUMN IF NOT EXISTS connection_id BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".whatsapp_events ADD COLUMN IF NOT EXISTS external_event_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_events ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_events ADD COLUMN IF NOT EXISTS payload_json TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE "${s}".whatsapp_events ADD COLUMN IF NOT EXISTS processed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".whatsapp_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
    CREATE INDEX IF NOT EXISTS idx_${s}_whatsapp_events_connection
      ON "${s}".whatsapp_events(connection_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_bot_templates (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      preset_key TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".whatsapp_bot_templates ADD COLUMN IF NOT EXISTS preset_key TEXT NOT NULL DEFAULT '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_whatsapp_bot_templates_preset
      ON "${s}".whatsapp_bot_templates(preset_key) WHERE preset_key <> '';
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_bot_messages (
      id BIGSERIAL PRIMARY KEY,
      session_id UUID NOT NULL,
      external_message_id TEXT NOT NULL,
      contact_jid_enc TEXT NOT NULL DEFAULT '',
      contact_jid_hash TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      body TEXT NOT NULL DEFAULT '',
      media_path TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(session_id, external_message_id)
    );
    ALTER TABLE "${s}".whatsapp_bot_messages ADD COLUMN IF NOT EXISTS contact_jid_enc TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_bot_messages ADD COLUMN IF NOT EXISTS contact_jid_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".whatsapp_bot_messages ADD COLUMN IF NOT EXISTS media_path TEXT NOT NULL DEFAULT '';
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema='${s}' AND table_name='whatsapp_bot_messages' AND column_name='contact_jid') THEN
        ALTER TABLE "${s}".whatsapp_bot_messages ALTER COLUMN contact_jid DROP NOT NULL;
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS idx_${s}_whatsapp_bot_messages_contact
      ON "${s}".whatsapp_bot_messages(contact_jid_hash, created_at DESC);
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_bot_choices (
      session_id UUID NOT NULL,
      contact_jid_hash TEXT NOT NULL,
      choices_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(session_id, contact_jid_hash)
    );
    CREATE TABLE IF NOT EXISTS "${s}".whatsapp_bot_contacts (
      session_id UUID NOT NULL,
      contact_jid_hash TEXT NOT NULL,
      opted_in BOOLEAN NOT NULL DEFAULT FALSE,
      active_until TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(session_id, contact_jid_hash)
    );
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema='${s}' AND table_name='whatsapp_bot_choices' AND column_name='contact_jid') THEN
        TRUNCATE TABLE "${s}".whatsapp_bot_choices;
        ALTER TABLE "${s}".whatsapp_bot_choices DROP CONSTRAINT IF EXISTS whatsapp_bot_choices_pkey;
        ALTER TABLE "${s}".whatsapp_bot_choices DROP COLUMN contact_jid;
        ALTER TABLE "${s}".whatsapp_bot_choices ADD COLUMN IF NOT EXISTS contact_jid_hash TEXT NOT NULL DEFAULT '';
        ALTER TABLE "${s}".whatsapp_bot_choices ADD CONSTRAINT whatsapp_bot_choices_pkey PRIMARY KEY(session_id, contact_jid_hash);
      END IF;
    END $$;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS pickup_branch_id INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS pickup_branch_name TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS customer_location_lat NUMERIC(10,7);
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS customer_location_lng NUMERIC(10,7);
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS customer_location_text TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS customer_location_resolved TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2) DEFAULT 0;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS delivery_zone_name TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS receiving_mode_label TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS receiving_mode_behavior TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS delivery_address TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS delivery_neighborhood TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS delivery_reference TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS cancel_note TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS order_notes TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS payment_breakdown TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS cash_received NUMERIC(12,2);
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS cash_change NUMERIC(12,2);
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS pos_session_id INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS service_branch_id INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS service_branch_name TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS table_account_id INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS table_number INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS waiter_name TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS cogs_total NUMERIC(14,4);
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS self_service_device_id INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS self_service_folio TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS payment_provider TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS payment_reference TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS source_channel TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS pos_idempotency_key TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS whatsapp_conversation_id BIGINT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS whatsapp_external_id TEXT DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'paid';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS credit_paid_session_id INTEGER;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS credit_paid_at TIMESTAMPTZ;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS credit_paid_by TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_${s}_orders_credit_status
      ON "${s}".orders(payment_status, service_branch_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_${s}_orders_credit_paid_session
      ON "${s}".orders(credit_paid_session_id) WHERE credit_paid_session_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_orders_pos_idempotency
      ON "${s}".orders(pos_idempotency_key) WHERE COALESCE(pos_idempotency_key, '') <> '';
    UPDATE "${s}".orders
       SET source_channel = CASE
         WHEN self_service_device_id IS NOT NULL OR COALESCE(self_service_folio, '') <> '' THEN 'kiosk'
         WHEN channel = 'chatbot' THEN 'chatbot'
         WHEN channel = 'pos' AND COALESCE(notes, '') ILIKE '%Pedido chatbot #%' THEN 'chatbot'
         ELSE channel
       END
     WHERE COALESCE(source_channel, '') = '';
    ALTER TABLE "${s}".pos_sessions ADD COLUMN IF NOT EXISTS branch_id INTEGER;
    ALTER TABLE "${s}".pos_sessions ADD COLUMN IF NOT EXISTS branch_name TEXT;
    CREATE TABLE IF NOT EXISTS "${s}".product_variants (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      price NUMERIC(12,2) NOT NULL DEFAULT 0,
      sort INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS "${s}".modifier_groups (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      min_selections INTEGER DEFAULT 0,
      max_selections INTEGER DEFAULT 1,
      sort INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS "${s}".modifier_options (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      extra_price NUMERIC(12,2) DEFAULT 0,
      sort INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS "${s}".push_subscriptions (
      id SERIAL PRIMARY KEY,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".push_subscriptions ADD COLUMN IF NOT EXISTS topic TEXT NOT NULL DEFAULT 'orders';
    CREATE TABLE IF NOT EXISTS "${s}".inventory_items (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL UNIQUE,
      initial_stock NUMERIC(12,2) DEFAULT 0,
      unit TEXT DEFAULT 'pcs',
      notes TEXT DEFAULT '',
      baseline_started_at TIMESTAMPTZ DEFAULT now(),
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".inventory_movements (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      quantity NUMERIC(12,2) NOT NULL,
      notes TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".inventory_movements ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12,4);
    ALTER TABLE "${s}".inventory_movements ADD COLUMN IF NOT EXISTS total_cost NUMERIC(14,4);
    CREATE TABLE IF NOT EXISTS "${s}".business_expenses (
      id SERIAL PRIMARY KEY,
      branch_id INTEGER,
      branch_name TEXT DEFAULT '',
      expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
      concept TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      notes TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_business_expenses_date ON "${s}".business_expenses(expense_date);
    CREATE INDEX IF NOT EXISTS idx_${s}_business_expenses_branch ON "${s}".business_expenses(branch_id);
    CREATE TABLE IF NOT EXISTS "${s}".deleted_expenses (
      id BIGSERIAL PRIMARY KEY,
      source TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      session_id INTEGER,
      expense_date DATE NOT NULL,
      concept TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      original_created_at TIMESTAMPTZ,
      deleted_by TEXT NOT NULL,
      deleted_role TEXT NOT NULL,
      authorized_by TEXT NOT NULL DEFAULT '',
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (source, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_deleted_expenses_date ON "${s}".deleted_expenses(expense_date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_${s}_deleted_expenses_branch ON "${s}".deleted_expenses(branch_id);
    CREATE TABLE IF NOT EXISTS "${s}".suppliers (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, tax_id TEXT DEFAULT '', contact_name TEXT DEFAULT '',
      phone TEXT DEFAULT '', email TEXT DEFAULT '', address TEXT DEFAULT '', notes TEXT DEFAULT '', active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".purchase_orders (
      id SERIAL PRIMARY KEY, order_number TEXT UNIQUE, supplier_id INTEGER, supplier_name TEXT NOT NULL,
      branch_id INTEGER, branch_name TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'draft',
      order_date DATE NOT NULL DEFAULT CURRENT_DATE, expected_date DATE, subtotal NUMERIC(14,2) DEFAULT 0,
      total NUMERIC(14,2) DEFAULT 0, notes TEXT DEFAULT '', created_by TEXT DEFAULT '', received_by TEXT DEFAULT '',
      cancelled_by TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(),
      received_at TIMESTAMPTZ, cancelled_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS "${s}".purchase_order_items (
      id SERIAL PRIMARY KEY, purchase_order_id INTEGER NOT NULL, product_id INTEGER NOT NULL, product_name TEXT NOT NULL,
      quantity NUMERIC(14,4) NOT NULL, unit_cost NUMERIC(14,4) NOT NULL, line_total NUMERIC(14,2) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "${s}".branch_inventory (
      id SERIAL PRIMARY KEY, branch_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      quantity NUMERIC(14,4) NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT now(), UNIQUE(branch_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS "${s}".inventory_transfers (
      id SERIAL PRIMARY KEY, transfer_number TEXT UNIQUE, from_branch_id INTEGER NOT NULL, from_branch_name TEXT NOT NULL,
      to_branch_id INTEGER NOT NULL, to_branch_name TEXT NOT NULL, status TEXT DEFAULT 'completed', notes TEXT DEFAULT '',
      created_by TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT now(), completed_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".inventory_transfer_items (
      id SERIAL PRIMARY KEY, transfer_id INTEGER NOT NULL, product_id INTEGER NOT NULL, product_name TEXT NOT NULL,
      quantity NUMERIC(14,4) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS "${s}".purchase_audit_log (
      id SERIAL PRIMARY KEY, entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, action TEXT NOT NULL,
      payload TEXT DEFAULT '{}', actor TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".inventory_movements ADD COLUMN IF NOT EXISTS branch_id INTEGER;
    ALTER TABLE "${s}".inventory_movements ADD COLUMN IF NOT EXISTS purchase_order_id INTEGER;
    ALTER TABLE "${s}".inventory_movements ADD COLUMN IF NOT EXISTS transfer_id INTEGER;
    ALTER TABLE "${s}".inventory_movements ADD COLUMN IF NOT EXISTS source_type TEXT DEFAULT 'manual';
    ALTER TABLE "${s}".branch_inventory ADD COLUMN IF NOT EXISTS initial_quantity NUMERIC(14,4) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".branch_inventory ADD COLUMN IF NOT EXISTS baseline_started_at TIMESTAMPTZ;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS branch_stock_applied INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS "${s}".inventory_counts (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      physical_qty NUMERIC(12,2) NOT NULL,
      notes TEXT DEFAULT '',
      counted_by TEXT DEFAULT '',
      counted_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".inventory_counts ADD COLUMN IF NOT EXISTS branch_id INTEGER;
    CREATE TABLE IF NOT EXISTS "${s}".inventory_closure_logs (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      previous_initial_stock NUMERIC(12,2) NOT NULL,
      applied_physical_qty NUMERIC(12,2) NOT NULL,
      delta_qty NUMERIC(12,2) NOT NULL,
      period_key TEXT DEFAULT 'all',
      period_start_date TEXT DEFAULT '',
      period_end_date TEXT DEFAULT '',
      closure_note TEXT DEFAULT '',
      applied_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".inventory_items ADD COLUMN IF NOT EXISTS baseline_started_at TIMESTAMPTZ DEFAULT now();

    -- ═══════ Módulo: Productividad Empleados ═══════
    CREATE TABLE IF NOT EXISTS "${s}".employees (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      position TEXT DEFAULT '',
      department TEXT DEFAULT '',
      hire_date DATE,
      salary_base NUMERIC(12,2) DEFAULT 0,
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      branch_id INTEGER,
      avatar_color TEXT DEFAULT '#6c47ff',
      notes TEXT DEFAULT '',
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS branch_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_${s}_employees_branch ON "${s}".employees(branch_id);
    -- La sucursal principal es implícita; aquí sólo se agregan las de rotación.
    CREATE TABLE IF NOT EXISTS "${s}".employee_branches (
      employee_id INTEGER NOT NULL REFERENCES "${s}".employees(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES "${s}".branches(id) ON DELETE CASCADE,
      PRIMARY KEY (employee_id, branch_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_employee_branches_branch ON "${s}".employee_branches(branch_id, employee_id);
    CREATE TABLE IF NOT EXISTS "${s}".emp_metric_types (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      key TEXT NOT NULL,
      source TEXT DEFAULT 'manual',
      unit TEXT DEFAULT '',
      target NUMERIC(12,2) DEFAULT 100,
      weight NUMERIC(5,2) DEFAULT 1,
      higher_is_better INTEGER DEFAULT 1,
      active INTEGER DEFAULT 1,
      sort INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_emp_metric_key ON "${s}".emp_metric_types(key);
    CREATE TABLE IF NOT EXISTS "${s}".emp_productivity_records (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      metric_id INTEGER NOT NULL,
      period_year INTEGER NOT NULL,
      period_month INTEGER NOT NULL,
      record_date DATE,
      value NUMERIC(12,2) DEFAULT 0,
      notes TEXT DEFAULT '',
      recorded_by TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE "${s}".emp_productivity_records ADD COLUMN IF NOT EXISTS record_date DATE;
    ALTER TABLE "${s}".emp_productivity_records ADD COLUMN IF NOT EXISTS input_source TEXT DEFAULT 'manual';
    ALTER TABLE "${s}".emp_metric_types ADD COLUMN IF NOT EXISTS period_type TEXT DEFAULT 'monthly';
    ALTER TABLE "${s}".emp_metric_types ADD COLUMN IF NOT EXISTS aggregation TEXT DEFAULT 'sum';
    DROP INDEX IF EXISTS "${s}".idx_${s}_emp_prod_uq;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_emp_prod_monthly ON "${s}".emp_productivity_records(employee_id, metric_id, period_year, period_month) WHERE record_date IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_emp_prod_date ON "${s}".emp_productivity_records(employee_id, metric_id, record_date) WHERE record_date IS NOT NULL;
    CREATE TABLE IF NOT EXISTS "${s}".emp_productivity_history (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      metric_id INTEGER NOT NULL,
      period_year INTEGER NOT NULL,
      period_month INTEGER NOT NULL,
      record_date DATE,
      value NUMERIC(12,2) DEFAULT 0,
      notes TEXT DEFAULT '',
      recorded_by TEXT DEFAULT '',
      input_source TEXT DEFAULT 'manual',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_emp_prod_hist_lookup ON "${s}".emp_productivity_history(employee_id, metric_id, period_year, period_month, created_at DESC);
    CREATE TABLE IF NOT EXISTS "${s}".emp_commission_schemes (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT DEFAULT 'percentage',
      config_json TEXT DEFAULT '{}',
      description TEXT DEFAULT '',
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".emp_commission_assignments (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      scheme_id INTEGER NOT NULL,
      metric_id INTEGER,
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".emp_commission_records (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      scheme_id INTEGER,
      period_year INTEGER NOT NULL,
      period_month INTEGER NOT NULL,
      base_value NUMERIC(12,2) DEFAULT 0,
      commission_amount NUMERIC(12,2) DEFAULT 0,
      productivity_index NUMERIC(5,2) DEFAULT 0,
      status TEXT DEFAULT 'pending',
      notes TEXT DEFAULT '',
      calculated_by TEXT DEFAULT '',
      calculated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_emp_comm_rec_uq ON "${s}".emp_commission_records(employee_id, COALESCE(scheme_id,-1), period_year, period_month);

    -- ═══════ Módulo: Reloj checador (asistencia y nómina) ═══════
    -- Credenciales y datos de nómina viven sobre la tabla de empleados ya existente.
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS emp_code TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS pin_hash TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS qr_token TEXT;
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS photo_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS external_biometric_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS schedule_id INTEGER;
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS rest_weekday INTEGER CHECK (rest_weekday BETWEEN 0 AND 6);
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS pay_type TEXT NOT NULL DEFAULT 'monthly';
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS pay_rate NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".employees ADD COLUMN IF NOT EXISTS clock_enabled INTEGER NOT NULL DEFAULT 1;
    UPDATE "${s}".employees
       SET qr_token = substr(replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 1, 36)
     WHERE qr_token IS NULL;
    UPDATE "${s}".employees SET emp_code = lpad(id::text, 4, '0') WHERE emp_code = '';
    UPDATE "${s}".employees SET pay_rate = salary_base WHERE pay_rate = 0 AND COALESCE(salary_base,0) > 0;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_employees_qr ON "${s}".employees(qr_token) WHERE qr_token IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_employees_code ON "${s}".employees(lower(emp_code)) WHERE emp_code <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_employees_external_biometric ON "${s}".employees(lower(external_biometric_id)) WHERE external_biometric_id <> '';

    -- Horarios / turnos asignables a cada empleado
    CREATE TABLE IF NOT EXISTS "${s}".work_schedules (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      branch_id INTEGER,
      color TEXT NOT NULL DEFAULT '#6c47ff',
      notes TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".work_schedule_days (
      schedule_id INTEGER NOT NULL,
      weekday INTEGER NOT NULL,
      is_rest INTEGER NOT NULL DEFAULT 0,
      start_time TEXT NOT NULL DEFAULT '09:00',
      end_time TEXT NOT NULL DEFAULT '18:00',
      break_minutes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (schedule_id, weekday)
    );

    -- Dispositivos / ligas externas del checador
    CREATE TABLE IF NOT EXISTS "${s}".time_clock_devices (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'Reloj checador',
      branch_id INTEGER,
      access_token TEXT UNIQUE NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      methods_json TEXT NOT NULL DEFAULT '["pin","qr"]',
      require_photo INTEGER NOT NULL DEFAULT 0,
      require_geo INTEGER NOT NULL DEFAULT 0,
      geo_lat NUMERIC(10,6),
      geo_lng NUMERIC(10,6),
      geo_radius_m INTEGER NOT NULL DEFAULT 150,
      lock_to_branch INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
    UPDATE "${s}".time_clock_devices
       SET api_key = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
     WHERE api_key = '';
    CREATE INDEX IF NOT EXISTS idx_${s}_tc_devices_token ON "${s}".time_clock_devices(access_token);

    -- Credenciales biométricas (WebAuthn) y lectores externos por empleado
    CREATE TABLE IF NOT EXISTS "${s}".time_clock_credentials (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      device_id INTEGER,
      kind TEXT NOT NULL DEFAULT 'webauthn',
      credential_id TEXT NOT NULL,
      public_key TEXT NOT NULL DEFAULT '',
      algorithm INTEGER NOT NULL DEFAULT -7,
      sign_count BIGINT NOT NULL DEFAULT 0,
      label TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_tc_cred_uq ON "${s}".time_clock_credentials(credential_id);
    CREATE INDEX IF NOT EXISTS idx_${s}_tc_cred_emp ON "${s}".time_clock_credentials(employee_id, active);

    -- Checadas
    CREATE TABLE IF NOT EXISTS "${s}".time_clock_punches (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      device_id INTEGER,
      branch_id INTEGER,
      punch_type TEXT NOT NULL DEFAULT 'in',
      punched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      business_date DATE NOT NULL,
      method TEXT NOT NULL DEFAULT 'pin',
      photo_url TEXT NOT NULL DEFAULT '',
      latitude NUMERIC(10,6),
      longitude NUMERIC(10,6),
      accuracy_m INTEGER,
      distance_m INTEGER,
      ip TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'valid',
      source TEXT NOT NULL DEFAULT 'kiosk',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_tc_punch_emp_date ON "${s}".time_clock_punches(employee_id, business_date, punched_at);
    CREATE INDEX IF NOT EXISTS idx_${s}_tc_punch_date ON "${s}".time_clock_punches(business_date, punched_at DESC);

    -- Incidencias (faltas, permisos, vacaciones, incapacidades, festivos)
    CREATE TABLE IF NOT EXISTS "${s}".attendance_incidences (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER,
      incidence_type TEXT NOT NULL DEFAULT 'falta',
      date_from DATE NOT NULL,
      date_to DATE NOT NULL,
      paid INTEGER NOT NULL DEFAULT 0,
      pay_factor NUMERIC(5,2) NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_tc_incidence ON "${s}".attendance_incidences(employee_id, date_from, date_to);

    -- Nómina
    CREATE TABLE IF NOT EXISTS "${s}".payroll_periods (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      period_type TEXT NOT NULL DEFAULT 'biweekly',
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      branch_id INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      total_gross NUMERIC(12,2) NOT NULL DEFAULT 0,
      total_deductions NUMERIC(12,2) NOT NULL DEFAULT 0,
      total_net NUMERIC(12,2) NOT NULL DEFAULT 0,
      config_json TEXT NOT NULL DEFAULT '{}',
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(),
      approved_at TIMESTAMPTZ,
      paid_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_payroll_periods_range ON "${s}".payroll_periods(start_date, end_date);
    CREATE TABLE IF NOT EXISTS "${s}".payroll_items (
      id SERIAL PRIMARY KEY,
      period_id INTEGER NOT NULL,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL DEFAULT '',
      pay_type TEXT NOT NULL DEFAULT 'monthly',
      pay_rate NUMERIC(12,2) NOT NULL DEFAULT 0,
      daily_rate NUMERIC(12,2) NOT NULL DEFAULT 0,
      hourly_rate NUMERIC(12,2) NOT NULL DEFAULT 0,
      worked_minutes INTEGER NOT NULL DEFAULT 0,
      expected_minutes INTEGER NOT NULL DEFAULT 0,
      overtime_minutes INTEGER NOT NULL DEFAULT 0,
      double_overtime_minutes INTEGER NOT NULL DEFAULT 0,
      triple_overtime_minutes INTEGER NOT NULL DEFAULT 0,
      late_minutes INTEGER NOT NULL DEFAULT 0,
      late_count INTEGER NOT NULL DEFAULT 0,
      worked_days INTEGER NOT NULL DEFAULT 0,
      absent_days NUMERIC(6,2) NOT NULL DEFAULT 0,
      paid_leave_days NUMERIC(6,2) NOT NULL DEFAULT 0,
      rest_days INTEGER NOT NULL DEFAULT 0,
      base_pay NUMERIC(12,2) NOT NULL DEFAULT 0,
      overtime_pay NUMERIC(12,2) NOT NULL DEFAULT 0,
      premium_pay NUMERIC(12,2) NOT NULL DEFAULT 0,
      other_earnings NUMERIC(12,2) NOT NULL DEFAULT 0,
      absence_deduction NUMERIC(12,2) NOT NULL DEFAULT 0,
      late_deduction NUMERIC(12,2) NOT NULL DEFAULT 0,
      other_deductions NUMERIC(12,2) NOT NULL DEFAULT 0,
      gross_pay NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_pay NUMERIC(12,2) NOT NULL DEFAULT 0,
      detail_json TEXT NOT NULL DEFAULT '{}',
      notes TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_payroll_items_uq ON "${s}".payroll_items(period_id, employee_id);
    CREATE TABLE IF NOT EXISTS "${s}".payroll_adjustments (
      id SERIAL PRIMARY KEY,
      period_id INTEGER NOT NULL,
      employee_id INTEGER NOT NULL,
      concept TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'deduction',
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_payroll_adj ON "${s}".payroll_adjustments(period_id, employee_id);

    -- Adelantos de nómina: gastos de categoría NOMINA (POS o manuales) ligados a un empleado.
    -- period_id queda vacío hasta que un periodo de nómina los descuente.
    CREATE TABLE IF NOT EXISTS "${s}".payroll_advances (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL DEFAULT '',
      amount NUMERIC(12,2) NOT NULL,
      advance_date DATE NOT NULL,
      branch_id INTEGER,
      branch_name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(),
      period_id INTEGER,
      adjustment_id INTEGER,
      UNIQUE (source, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_payroll_adv_emp ON "${s}".payroll_advances(employee_id, period_id);

    -- FacturaciÃ³n electrÃ³nica MÃ©xico (CFDI 4.0)
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS sat_product_code TEXT;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS sat_unit_code TEXT;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS sat_unit_name TEXT;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS tax_object TEXT;
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS iva_rate NUMERIC(8,6);
    ALTER TABLE "${s}".products ADD COLUMN IF NOT EXISTS isr_rate NUMERIC(8,6);
    ALTER TABLE "${s}".branches ADD COLUMN IF NOT EXISTS fiscal_postal_code TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS invoice_token UUID DEFAULT gen_random_uuid();
    UPDATE "${s}".orders SET invoice_token = gen_random_uuid() WHERE invoice_token IS NULL;
    ALTER TABLE "${s}".orders ALTER COLUMN invoice_token SET NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_orders_invoice_token ON "${s}".orders(invoice_token);
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS invoice_code TEXT;
    UPDATE "${s}".orders
       SET invoice_code = upper(substr(md5(invoice_token::text || ':' || id::text), 1, 8))
     WHERE invoice_code IS NULL OR invoice_code = '';
    ALTER TABLE "${s}".orders ALTER COLUMN invoice_code SET DEFAULT upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
    ALTER TABLE "${s}".orders ALTER COLUMN invoice_code SET NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_orders_invoice_code ON "${s}".orders(invoice_code);

    CREATE TABLE IF NOT EXISTS "${s}".fiscal_profiles (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'facturama',
      environment TEXT NOT NULL DEFAULT 'sandbox',
      api_mode TEXT NOT NULL DEFAULT 'multi',
      sandbox_shared INTEGER NOT NULL DEFAULT 0,
      rfc TEXT NOT NULL DEFAULT '',
      legal_name TEXT NOT NULL DEFAULT '',
      fiscal_regime TEXT NOT NULL DEFAULT '',
      postal_code TEXT NOT NULL DEFAULT '',
      series TEXT NOT NULL DEFAULT 'FAC',
      next_folio BIGINT NOT NULL DEFAULT 1,
      default_product_code TEXT NOT NULL DEFAULT '01010101',
      default_unit_code TEXT NOT NULL DEFAULT 'E48',
      default_unit_name TEXT NOT NULL DEFAULT 'Unidad de servicio',
      default_tax_object TEXT NOT NULL DEFAULT '02',
      default_iva_rate NUMERIC(8,6) NOT NULL DEFAULT 0.160000,
      default_isr_rate NUMERIC(8,6) NOT NULL DEFAULT 0,
      delivery_product_code TEXT NOT NULL DEFAULT '',
      prices_include_tax INTEGER NOT NULL DEFAULT 1,
      default_card_payment_form TEXT NOT NULL DEFAULT '04',
      csd_uploaded INTEGER NOT NULL DEFAULT 0,
      csd_updated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS api_mode TEXT NOT NULL DEFAULT 'multi';
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS sandbox_shared INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS delivery_product_code TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS default_card_payment_form TEXT NOT NULL DEFAULT '04';
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS csd_uploaded INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS csd_updated_at TIMESTAMPTZ;
    ALTER TABLE "${s}".fiscal_profiles ADD COLUMN IF NOT EXISTS default_isr_rate NUMERIC(8,6) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".fiscal_profiles ALTER COLUMN series SET DEFAULT 'FAC';
    ALTER TABLE "${s}".fiscal_profiles ALTER COLUMN default_product_code SET DEFAULT '01010101';

    CREATE TABLE IF NOT EXISTS "${s}".fiscal_emitters (
      id BIGSERIAL PRIMARY KEY,
      label TEXT NOT NULL DEFAULT 'Emisor principal',
      enabled INTEGER NOT NULL DEFAULT 1,
      environment TEXT NOT NULL DEFAULT 'sandbox',
      api_mode TEXT NOT NULL DEFAULT 'multi',
      sandbox_shared INTEGER NOT NULL DEFAULT 0,
      rfc TEXT NOT NULL,
      legal_name TEXT NOT NULL,
      fiscal_regime TEXT NOT NULL,
      postal_code TEXT NOT NULL,
      series TEXT NOT NULL DEFAULT 'FAC',
      next_folio BIGINT NOT NULL DEFAULT 1,
      default_product_code TEXT NOT NULL DEFAULT '01010101',
      default_unit_code TEXT NOT NULL DEFAULT 'E48',
      default_unit_name TEXT NOT NULL DEFAULT 'Unidad de servicio',
      default_tax_object TEXT NOT NULL DEFAULT '02',
      default_iva_rate NUMERIC(8,6) NOT NULL DEFAULT 0.16,
      default_isr_rate NUMERIC(8,6) NOT NULL DEFAULT 0,
      delivery_product_code TEXT NOT NULL DEFAULT '',
      prices_include_tax INTEGER NOT NULL DEFAULT 1,
      default_card_payment_form TEXT NOT NULL DEFAULT '04',
      csd_uploaded INTEGER NOT NULL DEFAULT 0,
      csd_updated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".fiscal_emitters ALTER COLUMN series SET DEFAULT 'FAC';
    ALTER TABLE "${s}".fiscal_emitters ADD COLUMN IF NOT EXISTS api_mode TEXT NOT NULL DEFAULT 'multi';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_fiscal_emitters_rfc ON "${s}".fiscal_emitters(rfc);
    INSERT INTO "${s}".fiscal_emitters
      (id,label,enabled,environment,api_mode,sandbox_shared,rfc,legal_name,fiscal_regime,postal_code,series,next_folio,
       default_product_code,default_unit_code,default_unit_name,default_tax_object,default_iva_rate,default_isr_rate,
       delivery_product_code,prices_include_tax,default_card_payment_form,csd_uploaded,csd_updated_at)
    SELECT 1,'Emisor principal',enabled,environment,api_mode,sandbox_shared,rfc,legal_name,fiscal_regime,postal_code,series,next_folio,
       default_product_code,default_unit_code,default_unit_name,default_tax_object,default_iva_rate,default_isr_rate,
       delivery_product_code,prices_include_tax,default_card_payment_form,csd_uploaded,csd_updated_at
      FROM "${s}".fiscal_profiles WHERE id=1
    ON CONFLICT (id) DO NOTHING;
    SELECT setval(pg_get_serial_sequence('"${s}".fiscal_emitters','id'),GREATEST(COALESCE((SELECT max(id) FROM "${s}".fiscal_emitters),1),1));

    ALTER TABLE "${s}".branches ADD COLUMN IF NOT EXISTS fiscal_emitter_id BIGINT;
    UPDATE "${s}".branches SET fiscal_emitter_id=1 WHERE fiscal_emitter_id IS NULL AND EXISTS (SELECT 1 FROM "${s}".fiscal_emitters WHERE id=1);

    CREATE TABLE IF NOT EXISTS "${s}".stamp_wallet (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id=1),
      unlimited INTEGER NOT NULL DEFAULT 0,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance>=0),
      reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved>=0),
      low_balance_threshold INTEGER NOT NULL DEFAULT 20,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO "${s}".stamp_wallet(id,unlimited,balance,reserved) VALUES(1,0,0,0) ON CONFLICT(id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS "${s}".stamp_ledger (
      id BIGSERIAL PRIMARY KEY,
      movement_type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      balance_after INTEGER,
      invoice_type TEXT,
      invoice_id BIGINT,
      fiscal_emitter_id BIGINT,
      detail TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_stamp_ledger_invoice_reservation ON "${s}".stamp_ledger(invoice_type,invoice_id) WHERE movement_type='reserved';
    CREATE INDEX IF NOT EXISTS idx_${s}_stamp_ledger_created ON "${s}".stamp_ledger(created_at DESC,id DESC);

    CREATE TABLE IF NOT EXISTS "${s}".fiscal_customers (
      id BIGSERIAL PRIMARY KEY,
      rfc_hash TEXT NOT NULL UNIQUE,
      fiscal_data_enc TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS "${s}".invoices (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES "${s}".orders(id),
      request_key UUID NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'facturama',
      environment TEXT NOT NULL DEFAULT 'sandbox',
      provider_id TEXT,
      uuid TEXT,
      series TEXT NOT NULL DEFAULT '',
      folio TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      receiver_data_enc TEXT NOT NULL,
      fiscal_snapshot_enc TEXT NOT NULL,
      provider_response_enc TEXT,
      xml_enc TEXT,
      pdf_enc TEXT,
      certificate_number TEXT,
      error_message TEXT NOT NULL DEFAULT '',
      cancellation_motive TEXT,
      replacement_uuid TEXT,
      cancellation_status TEXT,
      cancellation_message TEXT,
      cancellation_receipt_enc TEXT,
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TIMESTAMPTZ,
      cancel_requested_at TIMESTAMPTZ,
      canceled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS fiscal_emitter_id BIGINT;
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS issuer_rfc TEXT;
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS api_mode TEXT;
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'PUE';
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS payment_form TEXT NOT NULL DEFAULT '01';
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS relation_type TEXT;
    ALTER TABLE "${s}".invoices ADD COLUMN IF NOT EXISTS related_uuids_enc TEXT;
    UPDATE "${s}".invoices i SET api_mode=COALESCE((SELECT e.api_mode FROM "${s}".fiscal_emitters e WHERE e.id=i.fiscal_emitter_id),'multi') WHERE i.api_mode IS NULL;
    ALTER TABLE "${s}".invoices ALTER COLUMN api_mode SET DEFAULT 'multi';
    ALTER TABLE "${s}".invoices ALTER COLUMN api_mode SET NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_invoices_uuid ON "${s}".invoices(uuid) WHERE uuid IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_invoices_order_live ON "${s}".invoices(order_id) WHERE status IN ('pending','unknown','active','cancel_pending');
    CREATE INDEX IF NOT EXISTS idx_${s}_invoices_created ON "${s}".invoices(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS "${s}".invoice_events (
      id BIGSERIAL PRIMARY KEY,
      invoice_id BIGINT NOT NULL REFERENCES "${s}".invoices(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_invoice_events_invoice ON "${s}".invoice_events(invoice_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS "${s}".direct_invoices (
      id BIGSERIAL PRIMARY KEY,
      external_reference TEXT NOT NULL,
      sale_date DATE NOT NULL DEFAULT CURRENT_DATE,
      description TEXT NOT NULL,
      total NUMERIC(12,2) NOT NULL,
      payment_form TEXT NOT NULL DEFAULT '01',
      payment_method TEXT NOT NULL DEFAULT 'PUE',
      document_kind TEXT NOT NULL DEFAULT 'invoice',
      relation_type TEXT,
      related_uuids_enc TEXT,
      source_document_type TEXT,
      source_document_id BIGINT,
      request_key UUID NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'facturama',
      environment TEXT NOT NULL DEFAULT 'production',
      api_mode TEXT NOT NULL DEFAULT 'multi',
      provider_id TEXT,
      uuid TEXT,
      series TEXT NOT NULL DEFAULT '',
      folio TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      receiver_data_enc TEXT NOT NULL,
      fiscal_snapshot_enc TEXT NOT NULL,
      provider_response_enc TEXT,
      xml_enc TEXT,
      pdf_enc TEXT,
      certificate_number TEXT,
      error_message TEXT NOT NULL DEFAULT '',
      cancellation_motive TEXT,
      replacement_uuid TEXT,
      cancellation_status TEXT,
      cancellation_message TEXT,
      cancellation_receipt_enc TEXT,
      fiscal_emitter_id BIGINT,
      issuer_rfc TEXT,
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TIMESTAMPTZ,
      cancel_requested_at TIMESTAMPTZ,
      canceled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_direct_invoices_uuid ON "${s}".direct_invoices(uuid) WHERE uuid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_${s}_direct_invoices_reference ON "${s}".direct_invoices(external_reference, created_at DESC);
    ALTER TABLE "${s}".direct_invoices ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'PUE';
    ALTER TABLE "${s}".direct_invoices ADD COLUMN IF NOT EXISTS document_kind TEXT NOT NULL DEFAULT 'invoice';
    ALTER TABLE "${s}".direct_invoices ADD COLUMN IF NOT EXISTS relation_type TEXT;
    ALTER TABLE "${s}".direct_invoices ADD COLUMN IF NOT EXISTS related_uuids_enc TEXT;
    ALTER TABLE "${s}".direct_invoices ADD COLUMN IF NOT EXISTS source_document_type TEXT;
    ALTER TABLE "${s}".direct_invoices ADD COLUMN IF NOT EXISTS source_document_id BIGINT;
    CREATE INDEX IF NOT EXISTS idx_${s}_direct_invoices_kind ON "${s}".direct_invoices(document_kind, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_${s}_direct_invoices_source ON "${s}".direct_invoices(source_document_type,source_document_id,document_kind,status);

    CREATE TABLE IF NOT EXISTS "${s}".global_invoices (
      id BIGSERIAL PRIMARY KEY,
      request_key UUID NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'facturama',
      environment TEXT NOT NULL DEFAULT 'sandbox',
      api_mode TEXT NOT NULL DEFAULT 'multi',
      provider_id TEXT,
      uuid TEXT,
      series TEXT NOT NULL DEFAULT '',
      folio TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      service_branch_id INTEGER,
      business_date DATE NOT NULL,
      periodicity TEXT NOT NULL DEFAULT '01',
      concept_mode TEXT NOT NULL DEFAULT 'detailed',
      order_count INTEGER NOT NULL DEFAULT 0,
      total NUMERIC(12,2) NOT NULL DEFAULT 0,
      payment_form TEXT NOT NULL DEFAULT '01',
      receiver_data_enc TEXT NOT NULL,
      fiscal_snapshot_enc TEXT NOT NULL,
      provider_response_enc TEXT,
      xml_enc TEXT,
      pdf_enc TEXT,
      certificate_number TEXT,
      error_message TEXT NOT NULL DEFAULT '',
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS fiscal_emitter_id BIGINT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS issuer_rfc TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS api_mode TEXT;
    UPDATE "${s}".global_invoices gi SET api_mode=COALESCE((SELECT e.api_mode FROM "${s}".fiscal_emitters e WHERE e.id=gi.fiscal_emitter_id),'multi') WHERE gi.api_mode IS NULL;
    ALTER TABLE "${s}".global_invoices ALTER COLUMN api_mode SET DEFAULT 'multi';
    ALTER TABLE "${s}".global_invoices ALTER COLUMN api_mode SET NOT NULL;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS cancellation_motive TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS replacement_uuid TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS cancellation_status TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS cancellation_message TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS cancellation_receipt_enc TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS canceled_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_global_invoices_uuid ON "${s}".global_invoices(uuid) WHERE uuid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_${s}_global_invoices_date ON "${s}".global_invoices(business_date DESC, service_branch_id, id DESC);
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS concept_mode TEXT NOT NULL DEFAULT 'detailed';
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'PUE';
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS relation_type TEXT;
    ALTER TABLE "${s}".global_invoices ADD COLUMN IF NOT EXISTS related_uuids_enc TEXT;

    CREATE TABLE IF NOT EXISTS "${s}".global_invoice_orders (
      global_invoice_id BIGINT NOT NULL REFERENCES "${s}".global_invoices(id) ON DELETE CASCADE,
      order_id INTEGER NOT NULL REFERENCES "${s}".orders(id),
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (global_invoice_id, order_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_global_invoice_orders_live ON "${s}".global_invoice_orders(order_id) WHERE active=1;
    CREATE INDEX IF NOT EXISTS idx_${s}_global_invoice_orders_batch ON "${s}".global_invoice_orders(global_invoice_id, order_id);

    CREATE TABLE IF NOT EXISTS "${s}".payment_complements (
      id BIGSERIAL PRIMARY KEY,
      request_key UUID NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'facturama',
      environment TEXT NOT NULL DEFAULT 'production',
      api_mode TEXT NOT NULL DEFAULT 'multi',
      provider_id TEXT,
      uuid TEXT,
      series TEXT NOT NULL DEFAULT '',
      folio TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      payment_date TIMESTAMPTZ NOT NULL,
      payment_form TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'MXN',
      exchange_rate NUMERIC(18,10) NOT NULL DEFAULT 1,
      amount NUMERIC(14,2) NOT NULL,
      receiver_data_enc TEXT NOT NULL,
      fiscal_snapshot_enc TEXT NOT NULL,
      provider_response_enc TEXT,
      xml_enc TEXT,
      pdf_enc TEXT,
      certificate_number TEXT,
      error_message TEXT NOT NULL DEFAULT '',
      cancellation_motive TEXT,
      replacement_uuid TEXT,
      cancellation_status TEXT,
      cancellation_message TEXT,
      cancellation_receipt_enc TEXT,
      fiscal_emitter_id BIGINT,
      issuer_rfc TEXT,
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TIMESTAMPTZ,
      cancel_requested_at TIMESTAMPTZ,
      canceled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_payment_complements_uuid ON "${s}".payment_complements(uuid) WHERE uuid IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_${s}_payment_complements_created ON "${s}".payment_complements(created_at DESC,id DESC);

    CREATE TABLE IF NOT EXISTS "${s}".payment_complement_documents (
      payment_complement_id BIGINT NOT NULL REFERENCES "${s}".payment_complements(id) ON DELETE CASCADE,
      source_type TEXT NOT NULL,
      source_id BIGINT NOT NULL,
      source_uuid TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'MXN',
      equivalence NUMERIC(18,10) NOT NULL DEFAULT 1,
      partiality_number INTEGER NOT NULL,
      previous_balance NUMERIC(14,2) NOT NULL,
      amount_paid NUMERIC(14,2) NOT NULL,
      outstanding_balance NUMERIC(14,2) NOT NULL,
      tax_object TEXT NOT NULL DEFAULT '01',
      taxes_enc TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(payment_complement_id,source_type,source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_payment_complement_source ON "${s}".payment_complement_documents(source_type,source_id,active);

    CREATE TABLE IF NOT EXISTS "${s}".fiscal_document_events (
      id BIGSERIAL PRIMARY KEY,
      document_type TEXT NOT NULL,
      document_id BIGINT NOT NULL,
      event_type TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_fiscal_document_events_document ON "${s}".fiscal_document_events(document_type,document_id,created_at DESC);

    CREATE TABLE IF NOT EXISTS "${s}".global_invoice_events (
      id BIGSERIAL PRIMARY KEY,
      global_invoice_id BIGINT NOT NULL REFERENCES "${s}".global_invoices(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_global_invoice_events_invoice ON "${s}".global_invoice_events(global_invoice_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS "${s}".sar_profiles (
      id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id=1),
      rtn TEXT NOT NULL DEFAULT '', legal_name TEXT NOT NULL DEFAULT '', trade_name TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
      delivery_tax_category TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_exoneration_enc TEXT;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_exoneration_proof_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_exoneration_proof_pdf BYTEA;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_delivery_exonerated BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_credit_adjustment_total NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_credit_adjusted_at TIMESTAMPTZ;
    ALTER TABLE "${s}".orders ADD COLUMN IF NOT EXISTS sar_credit_adjusted_by TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS "${s}".sar_authorizations (
      id BIGSERIAL PRIMARY KEY,
      branch_id INTEGER,
      cai TEXT NOT NULL, establishment TEXT NOT NULL, emission_point TEXT NOT NULL,
      emitter_signature TEXT NOT NULL DEFAULT '',
      document_type TEXT NOT NULL DEFAULT '01', range_start INTEGER NOT NULL,
      range_end INTEGER NOT NULL, next_number INTEGER NOT NULL,
      expires_on DATE NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      source_name TEXT NOT NULL DEFAULT '', source_pdf BYTEA,
      created_by TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (range_start > 0 AND range_end >= range_start AND next_number >= range_start AND next_number <= range_end + 1),
      CHECK (status IN ('active','suspended','invalid'))
    );
    ALTER TABLE "${s}".sar_authorizations ADD COLUMN IF NOT EXISTS branch_id INTEGER;
    ALTER TABLE "${s}".sar_authorizations ADD COLUMN IF NOT EXISTS emitter_signature TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".sar_authorizations DROP CONSTRAINT IF EXISTS sar_authorizations_status_check;
    ALTER TABLE "${s}".sar_authorizations ADD CONSTRAINT sar_authorizations_status_check CHECK (status IN ('active','suspended','invalid'));
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_auth_lookup ON "${s}".sar_authorizations(establishment,emission_point,document_type,status,range_start);
    CREATE TABLE IF NOT EXISTS "${s}".sar_documents (
      id BIGSERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES "${s}".orders(id),
      authorization_id BIGINT NOT NULL REFERENCES "${s}".sar_authorizations(id),
      document_number TEXT NOT NULL, sequential INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','annulled')),
      receiver_enc TEXT NOT NULL, snapshot_enc TEXT NOT NULL,
      issued_by TEXT NOT NULL DEFAULT '', issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      annul_reason TEXT NOT NULL DEFAULT '', annulled_by TEXT NOT NULL DEFAULT '', annulled_at TIMESTAMPTZ,
      UNIQUE(document_number)
    );
    ALTER TABLE "${s}".sar_documents DROP CONSTRAINT IF EXISTS sar_documents_order_id_key;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_sar_one_issued_per_order ON "${s}".sar_documents(order_id) WHERE status='issued';
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_docs_issued ON "${s}".sar_documents(issued_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS "${s}".sar_credit_notes (
      id BIGSERIAL PRIMARY KEY, original_document_id BIGINT NOT NULL REFERENCES "${s}".sar_documents(id),
      authorization_id BIGINT NOT NULL REFERENCES "${s}".sar_authorizations(id),
      document_number TEXT NOT NULL UNIQUE, sequential INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','annulled')),
      reason TEXT NOT NULL, snapshot_enc TEXT NOT NULL,
      refund_method TEXT NOT NULL DEFAULT '', refund_reference TEXT NOT NULL DEFAULT '',
      refund_status TEXT NOT NULL DEFAULT 'pending' CHECK (refund_status IN ('pending','completed')),
      refund_at TIMESTAMPTZ, cash_movement_id INTEGER, restocked BOOLEAN NOT NULL DEFAULT FALSE,
      issued_by TEXT NOT NULL DEFAULT '', issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      annul_reason TEXT NOT NULL DEFAULT '', annulled_by TEXT NOT NULL DEFAULT '', annulled_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_credit_original ON "${s}".sar_credit_notes(original_document_id,issued_at);
    CREATE TABLE IF NOT EXISTS "${s}".sar_purchase_documents (
      id BIGSERIAL PRIMARY KEY, purchase_order_id INTEGER REFERENCES "${s}".purchase_orders(id) ON DELETE SET NULL,
      supplier_name TEXT NOT NULL, supplier_rtn TEXT NOT NULL DEFAULT '',
      cai TEXT NOT NULL DEFAULT '', document_number TEXT NOT NULL,
      issued_on DATE NOT NULL, exempt_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      taxable_15 NUMERIC(14,2) NOT NULL DEFAULT 0, isv_15 NUMERIC(14,2) NOT NULL DEFAULT 0,
      taxable_18 NUMERIC(14,2) NOT NULL DEFAULT 0, isv_18 NUMERIC(14,2) NOT NULL DEFAULT 0,
      total NUMERIC(14,2) NOT NULL, notes TEXT NOT NULL DEFAULT '',
      source_name TEXT NOT NULL DEFAULT '', source_pdf BYTEA,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')),
      void_reason TEXT NOT NULL DEFAULT '', voided_at TIMESTAMPTZ, voided_by TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (total >= 0)
    );
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS source_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS source_pdf BYTEA;
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS void_reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS voided_by TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS accounted_on DATE;
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS document_type TEXT NOT NULL DEFAULT '01';
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS original_purchase_id BIGINT REFERENCES "${s}".sar_purchase_documents(id);
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS exonerated_amount NUMERIC(14,2) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS creditable_isv_15 NUMERIC(14,2) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS creditable_isv_18 NUMERIC(14,2) NOT NULL DEFAULT 0;
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS oce_number TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".sar_purchase_documents ADD COLUMN IF NOT EXISTS exemption_resolution TEXT NOT NULL DEFAULT '';
    ALTER TABLE "${s}".sar_purchase_documents DROP CONSTRAINT IF EXISTS sar_purchase_documents_supplier_rtn_document_number_key;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_sar_purchase_active_unique ON "${s}".sar_purchase_documents(supplier_rtn,document_number) WHERE status='active';
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_purchase_original ON "${s}".sar_purchase_documents(original_purchase_id,status);
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_purchase_date ON "${s}".sar_purchase_documents(issued_on DESC,id DESC);
    CREATE TABLE IF NOT EXISTS "${s}".sar_events (
      id BIGSERIAL PRIMARY KEY, subject_type TEXT NOT NULL, subject_id BIGINT NOT NULL,
      event_type TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS "${s}".sar_filings (
      id BIGSERIAL PRIMARY KEY, period CHAR(7) NOT NULL, filing_type TEXT NOT NULL CHECK (filing_type IN ('ISV201','DMC')),
      status TEXT NOT NULL DEFAULT 'filed' CHECK (status IN ('filed','superseded')),
      source_hash TEXT NOT NULL, receipt_number TEXT NOT NULL, filed_on DATE NOT NULL,
      receipt_name TEXT NOT NULL, receipt_pdf BYTEA NOT NULL,
      notes TEXT NOT NULL DEFAULT '', filed_by TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_filings_period ON "${s}".sar_filings(period,filing_type,created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${s}_sar_filings_current ON "${s}".sar_filings(period,filing_type) WHERE status='filed';
    CREATE TABLE IF NOT EXISTS "${s}".sar_period_adjustments (
      id BIGSERIAL PRIMARY KEY, period CHAR(7) NOT NULL,
      adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('prior_excess','period_payment','compensation','credit_transfer','retained_state','retained_agreement','retained_card')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount>0), reference TEXT NOT NULL,
      proof_name TEXT NOT NULL, proof_pdf BYTEA NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')),
      void_reason TEXT NOT NULL DEFAULT '', voided_by TEXT NOT NULL DEFAULT '', voided_at TIMESTAMPTZ,
      created_by TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_${s}_sar_adjustments_period ON "${s}".sar_period_adjustments(period,status);
  `);
  if (config.FACTURAMA_PRODUCTION_RFC) {
    await q(
      `UPDATE "${s}".fiscal_profiles
          SET api_mode=CASE WHEN environment='production' AND upper(rfc)=$1 THEN 'web' WHEN environment='production' THEN 'multi' ELSE api_mode END`,
      [config.FACTURAMA_PRODUCTION_RFC]
    );
    await q(
      `UPDATE "${s}".fiscal_emitters
          SET api_mode=CASE WHEN environment='production' AND upper(rfc)=$1 THEN 'web' WHEN environment='production' THEN 'multi' ELSE api_mode END`,
      [config.FACTURAMA_PRODUCTION_RFC]
    );
  }
}

async function ensureTenantDefaults(slug, businessName = slug, regional = {}) {
  const t = tdb(slug);
  const businessType = regional.businessType || 'restaurant';
  const defaults = {
    business_name: businessName,
    business_type: businessType,
    welcome_message: businessType === 'restaurant'
      ? `¡Hola! 👋 Bienvenido a ${businessName}. Soy tu asistente virtual y estoy aquí para tomar tu pedido.`
      : businessType === 'grocery'
        ? `¡Hola! 👋 Bienvenido a ${businessName}. Puedo ayudarte a encontrar productos y hacer tu compra.`
        : `¡Hola! 👋 Bienvenido a ${businessName}. Puedo ayudarte a conocer nuestros productos y servicios.`,
    whatsapp: '',
    currency: regional.currency || 'MXN',
    currency_conversion_enabled: '0',
    currency_conversion_target: (regional.currency || 'MXN') === 'USD' ? 'VES' : 'USD',
    currency_conversion_mode: 'manual',
    currency_conversion_rate: '1',
    currency_conversion_updated_at: '',
    currency_conversion_chatbot_enabled: '1',
    currency_conversion_pos_enabled: '1',
    product_tax_enabled: '0',
    product_tax_mode: 'included',
    product_tax_rate: '0.16',
    timezone: regional.timezone || 'America/Mexico_City',
    address: '',
    hours: '',
    business_hours_enabled: '0',
    business_hours_json: '[{"day":0,"enabled":false,"open":"09:00","close":"18:00"},{"day":1,"enabled":true,"open":"09:00","close":"18:00"},{"day":2,"enabled":true,"open":"09:00","close":"18:00"},{"day":3,"enabled":true,"open":"09:00","close":"18:00"},{"day":4,"enabled":true,"open":"09:00","close":"18:00"},{"day":5,"enabled":true,"open":"09:00","close":"18:00"},{"day":6,"enabled":false,"open":"09:00","close":"18:00"}]',
    chatbot_preorders_enabled: '0',
    delivery_enabled: '1',
    pickup_enabled: '1',
    dine_in_enabled: '1',
    chatbot_receiving_modes_json: '[]',
    location_enabled: '1',
    chatbot_payment_delivery_cash: '1',
    chatbot_payment_delivery_transfer: '0',
    chatbot_payment_delivery_card: '0',
    chatbot_payment_pickup_cash: '1',
    chatbot_payment_pickup_transfer: '0',
    chatbot_payment_pickup_card: '0',
    chatbot_payment_pickup_platform: '0',
    custom_payment_methods_json: '[]',
    chatbot_upsell_enabled: '0',
    chatbot_upsell_question: '¿Deseas agregar alguno de estos productos a tu pedido?',
    chatbot_upsell_product_ids: '[]',
    chatbot_upsell_offers_json: '[]',
    chatbot_extra_options_json: '[]',
    chatbot_full_menu_enabled: '0',
    chatbot_pos_integration_enabled: '0',
    chatbot_pos_global_orders_enabled: '0',
    product_qr_enabled: '0',
    self_service_enabled: '0',
    self_service_auto_print: '0',
    self_service_payment_cash: '1',
    self_service_payment_debit: '0',
    self_service_payment_credit: '0',
    self_service_payment_transfer: '0',
    delivery_zones_geojson: '[]',
    delivery_fee_rules: '',
    pos_enabled: '1',
    ticket_width_mm: '80',
    ticket_font_size_px: '14',
    ticket_line_height: '1.45',
    ticket_show_logo: '1',
    ticket_print_mode: 'thermal',
    ticket_mobile_zoom_percent: '100',
    pos_catalog_sort_mode: 'top_sold',
  };
  const entries = Object.entries(defaults);
  await t.run(
    `INSERT INTO {s}.settings (key, value)
     SELECT default_key, default_value
     FROM unnest($1::text[], $2::text[]) AS defaults(default_key, default_value)
     ON CONFLICT (key) DO NOTHING`,
    [entries.map(([key]) => key), entries.map(([, value]) => value)]
  );
}

async function ensureTenantCourtesyStamps(slug, tenantId = null, actor = 'system:registration') {
  const tenantDb = tdb(slug);
  const resolvedTenantId = Number(tenantId || 0) || Number((await q('SELECT id FROM tenants WHERE slug=$1 LIMIT 1', [slug])).rows[0]?.id || 0);
  if (!resolvedTenantId) throw new Error('No se encontró el tenant para asignar sus timbres de cortesía');
  return tenantDb.tx(async (tx) => {
    const tenant = await tx.get('SELECT invoicing_trial_granted_at FROM public.tenants WHERE id=$1 FOR UPDATE', [resolvedTenantId]);
    if (!tenant) throw new Error('Tenant no encontrado');
    await tx.run(`INSERT INTO {s}.stamp_wallet(id,unlimited,balance,reserved) VALUES(1,0,0,0) ON CONFLICT(id) DO NOTHING`);
    const wallet = await tx.get('SELECT * FROM {s}.stamp_wallet WHERE id=1 FOR UPDATE');
    if (tenant.invoicing_trial_granted_at) {
      const priorTrial = await tx.get("SELECT COALESCE(SUM(quantity),0)::int AS quantity FROM {s}.stamp_ledger WHERE movement_type IN ('trial_grant','courtesy_grant')");
      const priorAdjustment = await tx.get("SELECT id FROM {s}.stamp_ledger WHERE movement_type='courtesy_policy_adjustment' LIMIT 1");
      if (Number(priorTrial?.quantity || 0) > 2 && !priorAdjustment) {
        const reduction = Number(priorTrial.quantity) - 2;
        const nextBalance = Math.max(Number(wallet.reserved || 0), Number(wallet.balance || 0) - reduction);
        const quantity = nextBalance - Number(wallet.balance || 0);
        const updated = await tx.get('UPDATE {s}.stamp_wallet SET unlimited=0,balance=$1,updated_at=now() WHERE id=1 RETURNING *', [nextBalance]);
        if (quantity) {
          await tx.run(
            `INSERT INTO {s}.stamp_ledger(movement_type,quantity,balance_after,detail,actor)
             VALUES('courtesy_policy_adjustment',$1,$2,'Ajuste de cortesía inicial a 2 timbres',$3)`,
            [quantity, nextBalance, actor]
          );
        }
        return updated;
      }
      if (Number(wallet.unlimited)) {
        return tx.get('UPDATE {s}.stamp_wallet SET unlimited=0,updated_at=now() WHERE id=1 RETURNING *');
      }
      return wallet;
    }
    const courtesy = 2;
    const nextBalance = (Number(wallet.unlimited) ? 0 : Number(wallet.balance || 0)) + courtesy;
    const updated = await tx.get(
      'UPDATE {s}.stamp_wallet SET unlimited=0,balance=$1,updated_at=now() WHERE id=1 RETURNING *',
      [nextBalance]
    );
    await tx.run(
      `INSERT INTO {s}.stamp_ledger(movement_type,quantity,balance_after,detail,actor)
       VALUES('courtesy_grant',$1,$2,'2 timbres de cortesía para pruebas de Facturación MX',$3)`,
      [courtesy, nextBalance, actor]
    );
    await tx.run(
      'UPDATE public.tenants SET invoicing_trial_granted_at=COALESCE(invoicing_trial_granted_at,now()) WHERE id=$1',
      [resolvedTenantId]
    );
    return updated;
  });
}

async function ensureTenantSubscriptionStampBonus(slug, tenantId, planCode, actor = 'system:subscription') {
  if (String(planCode || '').toLowerCase() !== 'invoicing_sat') return { granted: false, quantity: 0 };
  const tenantDb = tdb(slug);
  return tenantDb.tx(async (tx) => {
    const tenant = await tx.get(
      'SELECT invoicing_plan_bonus_granted_at FROM public.tenants WHERE id=$1 FOR UPDATE',
      [Number(tenantId)]
    );
    if (!tenant) throw new Error('Tenant no encontrado para acreditar timbres');
    if (tenant.invoicing_plan_bonus_granted_at) return { granted: false, quantity: 0 };

    await tx.run(`INSERT INTO {s}.stamp_wallet(id,unlimited,balance,reserved) VALUES(1,0,0,0) ON CONFLICT(id) DO NOTHING`);
    const wallet = await tx.get('SELECT * FROM {s}.stamp_wallet WHERE id=1 FOR UPDATE');
    const quantity = 100;
    const nextBalance = (Number(wallet.unlimited) ? 0 : Number(wallet.balance || 0)) + quantity;
    const updated = await tx.get(
      'UPDATE {s}.stamp_wallet SET unlimited=0,balance=$1,updated_at=now() WHERE id=1 RETURNING *',
      [nextBalance]
    );
    await tx.run(
      `INSERT INTO {s}.stamp_ledger(movement_type,quantity,balance_after,detail,actor)
       VALUES('subscription_bonus',$1,$2,'100 timbres de bienvenida del Plan Facturación Electrónica SAT',$3)`,
      [quantity, nextBalance, actor]
    );
    await tx.run(
      `UPDATE public.tenants
       SET plan_name='invoicing_sat',
           invoicing_enabled=1,
           invoicing_activated_at=COALESCE(invoicing_activated_at,now()),
           invoicing_plan_bonus_granted_at=now(),
           invoicing_activated_by=$2
       WHERE id=$1`,
      [Number(tenantId), actor]
    );
    return { granted: true, quantity, wallet: updated };
  });
}

async function getSetting(t, key, fallback = '') {
  const row = await t.get('SELECT value FROM {s}.settings WHERE key = $1', [key]);
  return row ? row.value : fallback;
}

async function setSetting(t, key, value) {
  await t.run(
    'INSERT INTO {s}.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, String(value ?? '')]
  );
}

async function getSuperAdminSetting(key, fallback = '') {
  const row = await q('SELECT value FROM superadmin_settings WHERE key = $1', [String(key)]);
  if (!row.rows[0]) return fallback;
  return row.rows[0].value ?? fallback;
}

async function setSuperAdminSetting(key, value) {
  await q(
    `INSERT INTO superadmin_settings (key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [String(key), String(value ?? '')]
  );
}

async function refreshTenantBillingStatuses() {
  const trialExpired = await q(
    `UPDATE tenants
     SET trial_status = 'expired'
     WHERE trial_status = 'active'
       AND customer_since IS NULL
       AND trial_ends_on IS NOT NULL
       AND trial_ends_on <= (now() AT TIME ZONE timezone)::date`
  );
  const dueUpdated = await q(
    `UPDATE tenants
     SET billing_status = 'due'
     WHERE billing_due_date IS NOT NULL
       AND billing_due_date < CURRENT_DATE
       AND billing_status = 'active'`
  );

  const suspendedUpdated = await q(
    `UPDATE tenants
     SET billing_status = 'suspended'
     WHERE billing_due_date IS NOT NULL
       AND billing_due_date < (CURRENT_DATE - INTERVAL '7 days')
       AND billing_status = 'due'`
  );

  return {
    trialsExpired: Number(trialExpired.rowCount || 0),
    movedToDue: Number(dueUpdated.rowCount || 0),
    movedToSuspended: Number(suspendedUpdated.rowCount || 0),
  };
}

async function initTenantDefaults(slug, businessName, regional = {}, tenantId = null) {
  await createTenantSchema(slug);
  await ensureTenantDefaults(slug, businessName, regional);
  await ensureTenantCourtesyStamps(slug, tenantId, 'system:registration');
  const t = tdb(slug);
  await ensurePerformanceIndexes(t);
  return t;
}

module.exports = {
  pool,
  q,
  tdb,
  schemaName,
  onDataWrite,
  slugForSchema,
  initMaster,
  createTenantSchema,
  initTenantDefaults,
  ensureTenantCourtesyStamps,
  ensureTenantSubscriptionStampBonus,
  getSetting,
  setSetting,
  getSuperAdminSetting,
  setSuperAdminSetting,
  refreshTenantBillingStatuses,
};
