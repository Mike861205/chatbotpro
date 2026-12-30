// Service Worker - ChatBotPro Notificaciones y Bandeja WhatsApp
const CACHE_NAME = 'cbp-notify-v4';
const OFFLINE_PAGES = ['/notificaciones', '/bandeja'];
const PRECACHE = [...OFFLINE_PAGES, '/sw.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  const url = new URL(e.request.url);
  // El worker sólo da soporte offline a las apps instalables y sus estáticos.
  // Nunca debe servir logins ni respuestas de API desde caché.
  // La app del vendedor también abre sin señal (su página; los datos los guarda el celular).
  const vendorPage = url.pathname.startsWith('/vendedor/');
  if (!OFFLINE_PAGES.includes(url.pathname) && !vendorPage && url.pathname !== '/sw.js' && !url.pathname.startsWith('/static/')) return;
  const cached = async () => await caches.match(e.request) || caches.match(e.request, { ignoreSearch: true });
  const network = fetch(e.request).then((res) => {
    if (res && res.status === 200 && res.type === 'basic') {
      const clone = res.clone();
      caches.open(CACHE_NAME).then(async (cache) => {
        // Sólo se guarda la última versión de cada archivo (cambian de ?v= al publicar).
        await cache.delete(e.request, { ignoreSearch: true });
        await cache.put(e.request, clone);
      }).catch(() => {});
    }
    return res;
  });
  if (vendorPage || url.pathname.includes('/vendor-app.')) {
    // En la calle la señal suele estar pero no responder: a los 4 segundos abre lo guardado.
    const slow = new Promise((resolve) => { setTimeout(resolve, 4000); }).then(cached).then((hit) => hit || network);
    e.respondWith(Promise.race([network, slow]).catch(cached));
    return;
  }
  e.respondWith(network.catch(cached));
});

self.addEventListener('push', (e) => {
  let data = { title: 'Nuevo pedido', body: 'Tienes un nuevo pedido', slug: '', url: '/notificaciones' };
  try {
    if (e.data) data = { ...data, ...JSON.parse(e.data.text()) };
  } catch {}

  const isChat = data.event === 'whatsapp_message';
  // Actividad de caja para el dueño: cada venta avisa sin quedarse fija; cambios de pago,
  // cancelaciones y reimpresiones se quedan hasta que el dueño las vea.
  const isPos = /^pos_/.test(String(data.event || ''));
  const isSale = data.event === 'pos_sale';
  const options = isPos
    ? {
      body: data.body,
      icon: '/static/icons/icon-192.png',
      badge: '/static/icons/badge-72.png',
      tag: data.tag || `${data.event}-${data.orderId || Date.now()}`,
      renotify: true,
      requireInteraction: !isSale,
      silent: false,
      timestamp: Date.now(),
      vibrate: isSale ? [120] : [200, 100, 200, 100, 400],
      data: { url: data.url || '/notificaciones', slug: data.slug, orderId: data.orderId, event: data.event },
      actions: [
        { action: 'open', title: 'Ver actividad' },
        { action: 'dismiss', title: 'Cerrar' },
      ],
    }
    : isChat
    ? {
      body: data.body,
      icon: '/static/icons/icon-192.png',
      badge: '/static/icons/badge-72.png',
      tag: `wa-${data.conversationId || 'chat'}`,
      renotify: true,
      timestamp: Date.now(),
      vibrate: [120, 60, 120],
      data: { url: data.url || '/bandeja', conversationId: data.conversationId, event: data.event },
    }
    : {
      body: data.body,
      icon: '/static/icons/icon-192.png',
      badge: '/static/icons/badge-72.png',
      tag: data.orderId ? `order-${data.orderId}` : `${data.event || 'chatbot'}-${data.sessionId || Date.now()}`,
      renotify: true,
      requireInteraction: true,
      silent: false,
      timestamp: Date.now(),
      vibrate: [200, 100, 200, 100, 400],
      data: { url: data.url || '/notificaciones', slug: data.slug, orderId: data.orderId, event: data.event },
      actions: [
        { action: 'open', title: 'Ver pedidos' },
        { action: 'dismiss', title: 'Cerrar' },
      ],
    };

  e.waitUntil((async () => {
    // With the inbox open and visible the page already alerts the user.
    if (isChat || isPos) {
      const page = isChat ? '/bandeja' : '/notificaciones';
      const open = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (open.some((client) => client.visibilityState === 'visible' && new URL(client.url).pathname === page)) return;
    }
    await self.registration.showNotification(data.title, options);
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  if (e.action === 'dismiss') return;

  const targetUrl = e.notification.data?.url || '/notificaciones';
  const target = new URL(targetUrl, self.location.origin);
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      const existing = windowClients.find((windowClient) => {
        try { return new URL(windowClient.url).pathname === target.pathname && 'focus' in windowClient; } catch { return false; }
      });
      if (existing) {
        const conversationId = e.notification.data?.conversationId;
        if (conversationId) existing.postMessage({ type: 'open-conversation', id: conversationId });
        return existing.focus();
      }
      return clients.openWindow(targetUrl);
    })
  );
});
