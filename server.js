const path = require('path');
const http = require('http');
const express = require('express');
const { Server: SocketIO } = require('socket.io');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const config = require('./src/config');
const { initMaster, refreshTenantBillingStatuses, q, tdb, pool, onDataWrite, slugForSchema } = require('./src/db');
const { measureRequest, startPerformanceLogging } = require('./src/utils/performanceMetrics');
const { setIo, emitKdsUpdate, ownerRoom } = require('./src/notifications');
const { startKdsLiveUpdates } = require('./src/utils/kdsLiveUpdates');
const { verifyNotificationMailer } = require('./src/utils/mailer');
const jwt = require('jsonwebtoken');
const {
  apiNoStore,
  createRateLimiter,
  requireSameOrigin,
  securityHeaders,
} = require('./src/middleware/security');

const app = express();
app.disable('x-powered-by');
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

let databaseReady = false;
let resolveDatabaseReady;
let rejectDatabaseReady;
const databaseReadyPromise = new Promise((resolve, reject) => {
  resolveDatabaseReady = resolve;
  rejectDatabaseReady = reject;
});
// Evita una advertencia de promesa no controlada si el arranque falla antes
// de que llegue la primera solicitud. Los requests reciben el error abajo.
databaseReadyPromise.catch(() => {});

function markDatabaseReady() {
  if (databaseReady) return;
  databaseReady = true;
  resolveDatabaseReady();
  console.log('[startup] Autenticación y APIs habilitadas');
}

app.use(securityHeaders());
app.use('/api', requireSameOrigin);
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); },
}));
app.use(express.urlencoded({ extended: false, limit: '256kb' }));
app.use(cookieParser());
app.get('/health/ready', (_req, res) => res.status(databaseReady ? 200 : 503).json({ status: databaseReady ? 'ready' : 'starting' }));
app.use('/api', measureRequest);
app.use('/api', async (req, res, next) => {
  if (databaseReady) return next();
  try {
    // En desarrollo el puerto abre antes de las migraciones. La primera
    // solicitud espera aquí y continúa en cuanto Neon queda listo.
    await databaseReadyPromise;
    return next();
  } catch {
    res.setHeader('Retry-After', '1');
    return res.status(503).json({ error: 'El servidor está iniciando. Intenta de nuevo en un momento.', errorCode: 'SERVER_STARTING' });
  }
});

const chatLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 90,
  message: 'Demasiados mensajes. Espera un momento.',
});
const BILLING_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Estáticos
app.use('/static', express.static(path.join(__dirname, 'public')));
app.get('/static/vendor/qz-tray.js', (req, res) => {
  res.sendFile(require.resolve('qz-tray'));
});
app.use('/uploads', (req, res, next) => {
  if (/\.svg(?:$|[?#])/i.test(req.url)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  next();
}, express.static(config.UPLOADS_DIR, { dotfiles: 'deny', fallthrough: true }));
app.use('/assets', require('./src/middleware/assets').servePublicAsset);

// Service Worker en raíz para que el scope cubra toda la app (necesario para PWA)
app.get('/sw.js', (req, res) => {
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});

// APIs
app.use('/api', apiNoStore);
app.use('/api/auth', require('./src/routes/auth'));
app.use('/api/products', require('./src/routes/products'));
app.use('/api/supplies', require('./src/routes/supplies'));
app.use('/api/promotions', require('./src/routes/promotions'));
app.use('/api/orders', require('./src/routes/orders'));
app.use('/api/customers', require('./src/routes/customers'));
app.use('/api/benefits', require('./src/routes/benefits'));
app.use('/api/dashboard', require('./src/routes/dashboard'));
app.use('/api/sales', require('./src/routes/sales'));
app.use('/api/hourly-sales', require('./src/routes/hourlySales'));
app.use('/api/channel-mix', require('./src/routes/channelMix'));
app.use('/api/costs', require('./src/routes/costs'));
app.use('/api/purchases', require('./src/routes/purchases'));
app.use('/api/branch-stock', require('./src/routes/branchStock'));
app.use('/api/settings', require('./src/routes/settings'));
app.use('/api/branches', require('./src/routes/branches'));
app.use('/api/cashiers', require('./src/routes/cashiers'));
app.use('/api/users', require('./src/routes/users'));
app.use('/api/pos', require('./src/routes/pos'));
app.use('/api/semaphore', require('./src/routes/semaphore'));
app.use('/api/pos-messages', require('./src/routes/posMessages'));
app.use('/api/chat', chatLimiter, require('./src/routes/chatbot'));
app.use('/api/whatsapp', require('./src/routes/whatsapp'));
app.use('/api/whatsapp-bot', require('./src/routes/whatsappBot'));
app.use('/api/superadmin', require('./src/routes/superadmin'));
app.use('/api/resellers', require('./src/routes/resellers'));
app.use('/api/notifications', require('./src/routes/notifications'));
app.use('/api/printing', require('./src/routes/printing'));
app.use('/api/inventory', require('./src/routes/inventory'));
app.use('/api/stock-counts', require('./src/routes/stockCounts'));
app.use('/api/employees', require('./src/routes/employees'));
app.use('/api/checador', require('./src/routes/checador'));
app.use('/api/kds', require('./src/routes/kds'));
app.use('/api/invoicing', require('./src/routes/invoicing'));
app.use('/api/sar', require('./src/routes/sar'));
app.use('/api/self-service', require('./src/routes/selfService'));
app.use('/api/integrations', require('./src/routes/integrations'));
app.use('/api/store', require('./src/routes/storefront'));
app.use('/api/web-store', require('./src/routes/webStore'));
app.use('/api/field-sales', require('./src/routes/fieldSales'));
app.use('/api/vendor', require('./src/routes/vendorApp'));

// Páginas
const page = (name) => (req, res) => res.sendFile(path.join(__dirname, 'public', name));
const isInvoicingHost = (req) => String(req.hostname || '').toLowerCase().startsWith('facturacion.');
const productPage = (defaultPage, invoicingPage) => (req, res) => page(isInvoicingHost(req) ? invoicingPage : defaultPage)(req, res);
const validSlug = (req, res, next) => /^[a-z0-9-]{3,40}$/.test(String(req.params.slug || '')) ? next() : res.status(404).end();
const validKdsToken = (req, res, next) => /^[A-Za-z0-9_-]{20,80}$/.test(String(req.params.token || '')) ? next() : res.status(404).end();

app.get('/', productPage('index.html', 'invoicing-home.html'));
app.get('/login', productPage('login.html', 'invoicing-login.html'));
app.get('/register', productPage('register.html', 'invoicing-register.html'));
app.get('/app', productPage('app.html', 'invoicing-app.html'));
app.get('/facturacion', page('invoicing-home.html'));
app.get('/facturacion/login', page('invoicing-login.html'));
app.get('/facturacion/registro', page('invoicing-register.html'));
app.get('/facturacion/panel', page('invoicing-app.html'));
app.get('/notificaciones', page('notify.html'));
app.get('/bandeja', page('inbox.html'));
app.get('/caja/:slug', validSlug, page('cashier-login.html'));
// App instalable del vendedor externo: cada negocio tiene la suya.
app.get('/vendedor/:slug', validSlug, page('vendedor.html'));
app.get('/vendedor/:slug/app.webmanifest', validSlug, (req, res) => {
  res.type('application/manifest+json').json({
    name: 'Vendedor externo', short_name: 'Pedidos', lang: 'es',
    start_url: `/vendedor/${req.params.slug}`, scope: `/vendedor/${req.params.slug}`,
    display: 'standalone', orientation: 'portrait', background_color: '#f2f4f8', theme_color: '#16203a',
    icons: [
      { src: '/static/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/static/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  });
});
app.get('/autorizar-cierre/:slug/:token', validSlug, (req, res) => {
  if (!/^[a-f0-9]{64}$/.test(req.params.token)) return res.status(404).end();
  res.setHeader('Cache-Control', 'no-store');
  return page('pos-close-approval.html')(req, res);
});
app.get('/kds/:slug/:token', validSlug, validKdsToken, page('kds.html'));
app.get('/checador/:slug/:token', validSlug, validKdsToken, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return page('checador.html')(req, res);
});
app.get('/superadmin/login', page('superadmin-login.html'));
app.get('/superadmin', page('superadmin.html'));
app.get('/resellers/panel', page('reseller.html'));
app.get('/resellers/:slug', validSlug, page('reseller-login.html'));
app.get('/c/:slug', validSlug, page('chat.html'));
app.get('/menu/:slug', validSlug, page('menu.html'));
app.get('/tienda/:slug', validSlug, require('./src/routes/storefront').storePage);
app.get('/beneficios/:slug/:token', validSlug, require('./src/routes/storefront').cardPage);
app.get('/facturacion/:slug', validSlug, page('invoice.html'));
app.get('/autoservicio/:slug/:token', validSlug, validKdsToken, page('self-service.html'));
app.get('/:slug', validSlug, async (req, res, next) => {
  try {
    const hostname = String(req.hostname || '').toLowerCase();
    if (hostname.startsWith('facturacion.')) {
      return res.sendFile(path.join(__dirname, 'public', 'invoice.html'));
    }
    const found = await q('SELECT id FROM resellers WHERE slug = $1 AND active = 1 LIMIT 1', [req.params.slug]);
    if (found.rows[0]) return res.redirect(302, `/?reseller=${encodeURIComponent(req.params.slug)}`);
    return res.sendFile(path.join(__dirname, 'public', 'chat.html'));
  } catch (error) {
    next(error);
  }
});

// Manejador central de errores (mensajes amigables, sin stack al cliente)
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'El archivo es demasiado grande (máximo 8 MB). Usa un archivo más ligero.'
        : 'No se pudo procesar el archivo. Revisa su tamaño y formato.';
    return res.status(400).json({ error: msg });
  }
  if (err?.code === 'UNSUPPORTED_FILE_TYPE') {
    return res.status(415).json({ error: 'Formato no permitido. Usa PNG, JPG, WEBP o GIF.' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'La solicitud excede el tamaño permitido' });
  }
  if (err?.code === '23505' && /products_barcode/i.test(String(err.constraint || ''))) {
    return res.status(409).json({ error: 'El código de barras ya está asignado a otro producto de tu negocio.' });
  }
  // numeric_value_out_of_range: un importe no cabe en la columna (p. ej. un código de barras escaneado
  // en un campo de dinero). Es un dato mal capturado, no una falla del servidor.
  if (err?.code === '22003') {
    console.warn('[error] importe fuera de rango:', req.method, req.originalUrl);
    return res.status(400).json({ error: 'Un importe o cantidad es demasiado grande. Revisa lo capturado (¿se escaneó un código de barras en un campo de dinero?) y vuelve a intentarlo.' });
  }
  if (err instanceof SyntaxError && err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'El contenido JSON no es válido' });
  }
  const status = Number(err?.status || err?.statusCode || 0);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: String(err.message || 'Solicitud no válida').slice(0, 240) });
  }
  console.error('[error]', err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

// Abre localhost de inmediato. initMaster puede tardar mientras Neon despierta
// y migra los schemas; mantener el puerto cerrado hacía fallar el primer login.
const httpServer = http.createServer(app);
httpServer.listen(config.PORT, config.HOST, () => {
  console.log(`\n⏳ ChatBotPro iniciando en http://localhost:${config.PORT}`);
});

initMaster({
  onMasterReady: config.NODE_ENV === 'development' ? markDatabaseReady : undefined,
})
  .then(async () => {
    markDatabaseReady();
    startPerformanceLogging(pool);

    try {
      const firstRefresh = await refreshTenantBillingStatuses();
      console.log(`[billing] refresco inicial -> due:${firstRefresh.movedToDue} suspended:${firstRefresh.movedToSuspended}`);
    } catch (e) {
      console.error('[billing] error en refresco inicial:', e.message);
    }

    setInterval(async () => {
      try {
        const refreshed = await refreshTenantBillingStatuses();
        if (refreshed.movedToDue || refreshed.movedToSuspended) {
          console.log(`[billing] cron -> due:${refreshed.movedToDue} suspended:${refreshed.movedToSuspended}`);
        }
      } catch (e) {
        console.error('[billing] error en cron:', e.message);
      }
    }, BILLING_REFRESH_INTERVAL_MS);

    // Socket.io se activa una vez que las tablas y schemas están listos.
    const io = new SocketIO(httpServer, {
      cors: { origin: false },
      path: '/socket.io',
    });

    // Auth de sockets: valida sesiones del panel o la liga privada de KDS.
    io.use(async (socket, next) => {
      try {
        const kdsSlug = String(socket.handshake.auth?.kdsSlug || '').trim().toLowerCase();
        const kdsToken = String(socket.handshake.auth?.kdsToken || '');
        if (kdsSlug && kdsToken) {
          const tenantResult = await q(
            `SELECT slug FROM tenants
             WHERE slug = $1 AND account_status = 'active' AND billing_status <> 'suspended'
             LIMIT 1`,
            [kdsSlug]
          );
          const tenant = tenantResult.rows[0];
          if (!tenant) return next(new Error('auth'));
          const area = await tdb(tenant.slug).get(
            'SELECT id FROM {s}.kds_areas WHERE access_token = $1 AND active = 1 LIMIT 1',
            [kdsToken]
          );
          if (!area) return next(new Error('auth'));
          socket.tenantSlug = tenant.slug;
          socket.clientType = 'kds';
          return next();
        }

        const scope = String(socket.handshake.auth?.scope || 'owner').trim().toLowerCase() === 'cashier'
          ? 'cashier'
          : 'owner';
        const cookieName = scope === 'cashier' ? 'cbp_cashier_token' : 'cbp_owner_token';
        const rawToken = socket.handshake.auth?.token || (socket.handshake.headers.cookie || '')
          .split(';')
          .map((cookie) => cookie.trim())
          .find((cookie) => cookie.startsWith(`${cookieName}=`))
          ?.split('=')
          .slice(1)
          .join('=');
        if (!rawToken) return next(new Error('auth'));
        const decoded = jwt.verify(rawToken, config.JWT_SECRET, {
          issuer: 'chatbotpro',
          audience: `cbp:${scope}`,
        });
        const tenantSlug = decoded?.slug;
        if (!tenantSlug || decoded.typ !== scope) return next(new Error('auth'));
        const [{ rows: tRows }, { rows: uRows }] = await Promise.all([
          q(`SELECT slug FROM tenants
             WHERE slug = $1 AND account_status = $2 AND billing_status <> 'suspended'`, [tenantSlug, 'active']),
          q('SELECT role, permissions_json FROM users WHERE id = $1 AND active = 1', [decoded.uid]),
        ]);
        if (!tRows[0]) return next(new Error('auth'));
        const sessionRole = uRows[0]?.role;
        const roleMatchesScope = scope === 'owner' ? ['owner', 'staff'].includes(sessionRole) : sessionRole === 'cashier';
        if (!roleMatchesScope) return next(new Error('auth'));
        if (sessionRole === 'staff') {
          let permissions = [];
          try { permissions = JSON.parse(uRows[0]?.permissions_json || '[]'); } catch {}
          if (!permissions.some((key) => ['pedidos', 'pos', 'cortes', 'cancelaciones', 'whatsapp', 'whatsapp-bot', 'vendedores-externos'].includes(key))) return next(new Error('auth'));
        }
        socket.tenantSlug = tenantSlug;
        socket.clientType = scope;
        socket.sessionRole = sessionRole;
        next();
      } catch {
        next(new Error('auth'));
      }
    });

    io.on('connection', (socket) => {
      socket.join(`tenant:${socket.tenantSlug}`);
      // La actividad de caja de todas las sucursales (ventas, cancelaciones…) sólo llega al dueño.
      if (socket.sessionRole === 'owner') socket.join(ownerRoom(socket.tenantSlug));
      console.log(`[ws] ${socket.tenantSlug}/${socket.clientType} conectado (${socket.id})`);
      socket.on('disconnect', () => {
        console.log(`[ws] ${socket.tenantSlug}/${socket.clientType} desconectado (${socket.id})`);
      });
    });

    setIo(io);
    // KDS screens are event-driven: every committed change to orders, rounds, kitchen
    // states or the catalog notifies that tenant's screens (see utils/kdsLiveUpdates).
    startKdsLiveUpdates({ onDataWrite, slugForSchema, emit: emitKdsUpdate });

    console.log(`\n🤖 ChatBotPro listo en http://localhost:${config.PORT}`);
    console.log(`   Panel:    http://localhost:${config.PORT}/login`);
    console.log(`   Registro: http://localhost:${config.PORT}/register`);
    console.log(`   Notifs:   http://localhost:${config.PORT}/notificaciones\n`);
    verifyNotificationMailer().catch((error) => {
      console.error('[mailer] No se pudo verificar SMTP al iniciar:', error.message);
    });
  })
  .catch((e) => {
    rejectDatabaseReady(e);
    console.error('[db] No se pudo conectar a Neon:', e.message);
    process.exit(1);
  });
