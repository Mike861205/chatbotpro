/* Tienda web: aviso de cookies, origen de la visita (campaña) y eventos para Meta (Facebook/Instagram) y Google.
 * Nada de terceros se carga sin identificadores del negocio ni, si pide permiso, antes de que el cliente acepte.
 * A Meta y Google sólo van productos, importes y número de pedido: nunca nombre, teléfono ni dirección. */
(() => {
  'use strict';

  const slug = decodeURIComponent(location.pathname.split('/')[2] || '').toLowerCase();
  const CONSENT = `cbp_ok_${slug}`;
  const CAMPAIGN = `cbp_mkt_${slug}`;
  const PATH = `/tienda/${slug}`;

  const getCookie = (name) => document.cookie.split('; ').find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1) || '';
  const setCookie = (name, value, days) => {
    document.cookie = `${name}=${value}; Max-Age=${Math.round(days * 86400)}; Path=${PATH}; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
  };
  const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } };

  // Se lee al llegar, antes de que la tienda cambie la dirección.
  function fromVisit() {
    const query = new URLSearchParams(location.search);
    let source = query.get('utm_source') || '';
    let medium = query.get('utm_medium') || '';
    const campaign = query.get('utm_campaign') || '';
    if (!source && query.get('gclid')) [source, medium] = ['google', medium || 'cpc'];
    if (!source && query.get('fbclid')) [source, medium] = ['facebook', medium || 'social'];
    if (!source && document.referrer) {
      let host = '';
      try { host = new URL(document.referrer).hostname; } catch {}
      const known = [[/(^|\.)instagram\.com$/, 'instagram'], [/(^|\.)(facebook\.com|fb\.com)$/, 'facebook'], [/(^|\.)google\.[a-z.]+$/, 'google'], [/(^|\.)tiktok\.com$/, 'tiktok'], [/(^|\.)(whatsapp\.com|wa\.me)$/, 'whatsapp']]
        .find(([pattern]) => pattern.test(host));
      if (known) [source, medium] = [known[1], medium || 'referral'];
    }
    return source || medium || campaign ? { source, medium, campaign } : null;
  }

  let VISIT = fromVisit();
  try {
    if (VISIT) sessionStorage.setItem(CAMPAIGN, JSON.stringify(VISIT));
    else VISIT = parse(sessionStorage.getItem(CAMPAIGN));
  } catch {}

  let TRACKING = null;
  let OPTIONS = {};
  let loaded = false;
  const queue = [];

  const usesMeta = () => Boolean(TRACKING?.metaPixelId);
  const usesGoogle = () => Boolean(TRACKING?.ga4Id || TRACKING?.adsId);
  const active = () => usesMeta() || usesGoogle();
  const consent = () => getCookie(CONSENT); // '1' aceptó, '0' rechazó, '' sin decidir
  const allowed = () => consent() === '1' || (!TRACKING?.askConsent && consent() !== '0');

  // Guarda la campaña 30 días para reconocer al cliente que vuelve después a comprar.
  function keepCampaign() {
    if (VISIT) setCookie(CAMPAIGN, encodeURIComponent(JSON.stringify(VISIT)), 30);
  }

  /** Dirección de la página sin la clave privada del pedido. */
  function cleanUrl() {
    const url = new URL(location.href);
    url.searchParams.delete('pedido');
    url.hash = '';
    return url.toString();
  }

  function script(src) {
    const node = document.createElement('script');
    node.async = true;
    node.src = src;
    document.head.appendChild(node);
  }

  function load() {
    if (loaded || !active() || !allowed()) return;
    loaded = true;
    keepCampaign();
    if (usesMeta()) {
      if (!window.fbq) {
        const fbq = function fbq(...args) { if (fbq.callMethod) fbq.callMethod(...args); else fbq.queue.push(args); };
        Object.assign(fbq, { push: fbq, loaded: true, version: '2.0', queue: [] });
        window.fbq = fbq;
        window._fbq = fbq;
      }
      window.fbq.disablePushState = true;
      // Sin eventos automáticos: así el píxel no lee botones ni formularios con datos del cliente.
      window.fbq('set', 'autoConfig', false, TRACKING.metaPixelId);
      window.fbq('init', TRACKING.metaPixelId);
      window.fbq('track', 'PageView');
      script('https://connect.facebook.net/en_US/fbevents.js');
    }
    if (usesGoogle()) {
      window.dataLayer = window.dataLayer || [];
      window.gtag = window.gtag || function gtag() { window.dataLayer.push(arguments); }; // gtag espera «arguments»
      window.gtag('js', new Date());
      const settings = { page_location: cleanUrl(), cookie_path: PATH };
      for (const id of [TRACKING.ga4Id, TRACKING.adsId].filter(Boolean)) window.gtag('config', id, settings);
      script(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(TRACKING.ga4Id || TRACKING.adsId)}`);
    }
    for (const [name, data] of queue.splice(0)) send(name, data);
  }

  const META_EVENTS = { view_item: 'ViewContent', add_to_cart: 'AddToCart', begin_checkout: 'InitiateCheckout', add_payment_info: 'AddPaymentInfo', purchase: 'Purchase', contact: 'Contact' };

  function send(name, { value, currency, items = [], orderId, paymentType } = {}) {
    if (usesMeta()) {
      const data = {};
      if (value !== undefined) Object.assign(data, { value, currency });
      if (items.length) {
        Object.assign(data, { content_type: 'product', content_ids: items.map((item) => String(item.id)), contents: items.map((item) => ({ id: String(item.id), quantity: item.qty })), num_items: items.reduce((sum, item) => sum + item.qty, 0) });
        if (name === 'view_item' || name === 'add_to_cart') data.content_name = items[0].name;
      }
      window.fbq('track', META_EVENTS[name], data, orderId ? { eventID: `pedido-${orderId}` } : undefined);
    }
    if (usesGoogle()) {
      const data = {};
      if (value !== undefined) Object.assign(data, { value, currency });
      if (items.length) data.items = items.map((item) => ({ item_id: String(item.id), item_name: item.name, price: item.price, quantity: item.qty }));
      if (orderId) data.transaction_id = String(orderId);
      if (paymentType) data.payment_type = paymentType;
      if (TRACKING.ga4Id) window.gtag('event', name, { ...data, send_to: TRACKING.ga4Id });
      if (name === 'purchase' && TRACKING.adsId && TRACKING.adsLabel) {
        window.gtag('event', 'conversion', { send_to: `${TRACKING.adsId}/${TRACKING.adsLabel}`, value, currency, transaction_id: String(orderId) });
      }
    }
  }

  function track(name, data) {
    if (!active()) return false;
    if (loaded) { send(name, data); return true; }
    // Sin decidir: se guarda por si acepta en esta misma visita. Rechazó: se descarta.
    if (consent() !== '0' && queue.length < 30) queue.push([name, data]);
    return false;
  }

  // ───────── Aviso de cookies ─────────
  const banner = () => document.getElementById('cookieBanner');

  function forget() {
    setCookie(CAMPAIGN, '', 0);
    const domains = ['', location.hostname, `.${location.hostname.split('.').slice(-2).join('.')}`];
    for (const name of document.cookie.split('; ').map((part) => part.split('=')[0]).filter((part) => /^(_fbp|_fbc|_ga|_gid|_gcl)/.test(part))) {
      for (const path of ['/', PATH]) {
        for (const domain of domains) document.cookie = `${name}=; Max-Age=0; Path=${path}${domain ? `; Domain=${domain}` : ''}`;
      }
    }
  }

  function decide(accept) {
    setCookie(CONSENT, accept ? '1' : '0', 180);
    banner()?.remove();
    if (accept) return load();
    queue.length = 0;
    forget();
    // Lo que ya estaba cargado no se puede apagar: se vuelve a abrir la página sin ello.
    if (loaded) location.reload();
  }

  function showBanner() {
    if (banner()) return;
    const box = document.createElement('div');
    box.id = 'cookieBanner';
    box.className = 'cookie-banner';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', 'Aviso de cookies');
    const ads = [usesMeta() ? 'Facebook e Instagram' : '', usesGoogle() ? 'Google' : ''].filter(Boolean).join(' y ');
    box.innerHTML = `<p><b>Usamos cookies</b> para saber si nuestros anuncios en ${ads} funcionan. La tienda es la misma si no aceptas.</p>
      <div><button type="button" class="btn btn-soft" data-cookies="no">Rechazar</button><button type="button" class="btn btn-main" data-cookies="yes">Aceptar</button><button type="button" class="cookie-more" data-cookies="more">Aviso de privacidad</button></div>`;
    box.addEventListener('click', (event) => {
      const choice = event.target.closest('[data-cookies]')?.dataset.cookies;
      if (choice === 'more') return OPTIONS.showPrivacy?.(privacyText());
      if (choice) decide(choice === 'yes');
    });
    document.body.appendChild(box);
  }

  function privacyText() {
    if (TRACKING?.privacy) return TRACKING.privacy;
    const tools = [usesMeta() ? 'Meta (Facebook e Instagram)' : '', usesGoogle() ? 'Google' : ''].filter(Boolean).join(' y ');
    return `Esta tienda usa cookies propias y de ${tools} para saber qué anuncios te trajeron y medir las compras.\n\nLa tienda no les envía tu nombre, teléfono ni dirección: sólo los productos, el importe y el número de pedido. Esas empresas también reciben datos técnicos de tu navegador, según sus propias políticas.\n\nPuedes aceptar o rechazar, y cambiar de opinión en «Cookies», al final de la página.`;
  }

  function init(tracking, options = {}) {
    TRACKING = tracking || null;
    OPTIONS = options;
    if (!active()) return;
    if (allowed()) load();
    if (!consent()) showBanner();
  }

  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-cookie-settings]')) return showBanner();
    if (event.target.closest('a[href*="wa.me/"]')) track('contact', {});
  }, true);

  window.StoreMarketing = {
    init,
    track,
    get active() { return active(); },
    /** Campaña con la que llegó: la de esta visita o, si aceptó cookies, la guardada. */
    attribution: () => VISIT || parse(decodeURIComponent(getCookie(CAMPAIGN) || '')) || undefined,
  };
})();
