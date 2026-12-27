/* Tienda web pública: catálogo, carrito y checkout. Los precios finales siempre los calcula el servidor. */
(() => {
  'use strict';

  const slug = decodeURIComponent(location.pathname.split('/')[2] || '').toLowerCase();
  const query = new URLSearchParams(location.search);
  const PREVIEW = query.get('preview') === '1' && window.parent !== window;
  const API = `/api/store/${encodeURIComponent(slug)}`;
  const app = document.getElementById('app');
  const productDialog = document.getElementById('productDialog');
  const checkoutDialog = document.getElementById('checkoutDialog');
  const textDialog = document.getElementById('textDialog');
  const welcomeDialog = document.getElementById('welcomeDialog');
  const closedDialog = document.getElementById('closedDialog');

  const FONTS = {
    mercado: 'Bricolage+Grotesque:opsz,wght@12..96,400..800',
    antojo: 'Lilita+One&family=Nunito+Sans:opsz,wght@6..12,400..800',
    boutique: 'Young+Serif&family=Instrument+Sans:wght@400..700',
    noche: 'Red+Hat+Display:wght@700..900&family=Red+Hat+Text:wght@400..700',
  };
  const PALETTES = {
    rainbow: ['#e5383b', '#f77f00', '#f4b400', '#2b9348', '#0096c7', '#5a4fcf', '#d6336c'],
    neon: ['#ff2bd6', '#00e5ff', '#39ff14', '#ffe600', '#ff7a00', '#9d4dff'],
    pastel: ['#ff9aa2', '#ffc48c', '#f6e58d', '#a8e6a1', '#8fd8f2', '#bdb2ff'],
    fire: ['#d00000', '#e85d04', '#faa307', '#dc2f02', '#f48c06'],
    ocean: ['#0077b6', '#00a896', '#4361ee', '#048a81', '#3a86ff'],
  };
  const COMPLEMENT = /bebida|refresco|jugo|postre|extra|complement|acompa|salsa|papa|entrada|snack/;
  const SOCIAL = { facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', x: 'X' };

  let STORE = null;
  let BY_ID = new Map();
  let CART = [];
  let QUOTE = null;
  let QUOTE_ERROR = '';
  let STEP = 1;
  let BUSY = false;
  let SEARCH = '';
  let LATER = false; // el cliente eligió programar su pedido
  let PICKED_DAY = '';
  let BENEFIT = ''; // '', 'cashback' o 'stamps': lo que el cliente eligió usar en este pedido
  let PROOF = '';
  let MY_CARD = null;
  let FORM = { name: '', phone: '', mode: '', address: '', neighborhood: '', reference: '', branchId: 0, lat: null, lng: null, payment: '', cashTendered: '', note: '', scheduledFor: '' };

  // ───────── Utilidades ─────────
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const icon = (name, weight = '') => `<i class="ph${weight ? `-${weight}` : ''} ph-${name}" aria-hidden="true"></i>`;
  const round = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const waLink = (number, text = '') => `https://wa.me/${number}${text ? `?text=${encodeURIComponent(text)}` : ''}`;

  function money(value) {
    const number = round(value || 0);
    const digits = Number.isInteger(number) ? 0 : 2;
    try {
      return new Intl.NumberFormat('es-MX', { style: 'currency', currency: STORE?.business.currency || 'MXN', currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(number);
    } catch { return `$${number.toFixed(digits)}`; }
  }

  async function request(path, body) {
    let response;
    try {
      response = await fetch(`${API}${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    } catch { throw new Error('No hay conexión. Revisa tu internet e intenta de nuevo.'); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || 'Algo falló de nuestro lado. Intenta de nuevo.'), { status: response.status, code: data.errorCode });
    return data;
  }

  const storageKey = (name) => `tienda:${slug}:${name}`;
  function remember(name, value) { if (PREVIEW) return; try { value === null ? localStorage.removeItem(storageKey(name)) : localStorage.setItem(storageKey(name), JSON.stringify(value)); } catch {} }
  function recall(name, fallback) { if (PREVIEW) return fallback; try { return JSON.parse(localStorage.getItem(storageKey(name))) ?? fallback; } catch { return fallback; } }

  let toastTimer;
  function toast(message) {
    const box = document.getElementById('toast');
    box.textContent = message;
    box.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove('show'), 2400);
  }

  // ───────── Medición para anuncios (ver store-marketing.js) ─────────
  const marketing = () => (PREVIEW ? null : window.StoreMarketing);
  const measuredItem = (line) => ({ id: line.productId, name: line.name, price: line.unitPrice, qty: line.qty });
  const measure = (name, items, extra = {}) => marketing()?.track(name, { value: round(items.reduce((sum, item) => sum + item.price * item.qty, 0)), currency: STORE.business.currency, items, ...extra });
  // Con píxeles la clave del pedido no se deja en la dirección: se enviaría a Meta y Google.
  const orderPath = (token) => (marketing()?.active ? [`/tienda/${slug}?compra=1`, { pedido: token }] : [`/tienda/${slug}?pedido=${token}`, null]);
  function rememberPurchase(token, items) { remember('compra', { token, items }); }
  function measurePurchase(order, token) {
    const pending = recall('compra', null);
    if (!pending || pending.token !== token || !marketing()?.active) return;
    // Sólo se quita la marca cuando el evento de verdad salió (puede faltar el permiso de cookies).
    if (marketing().track('purchase', { value: order.total, currency: order.currency, items: pending.items, orderId: order.orderId })) remember('compra', null);
  }

  // ───────── Color: el del negocio, siempre legible ─────────
  const rgbOf = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const luminance = (rgb) => rgb.map((part) => part / 255).map((part) => (part <= .03928 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)).reduce((sum, part, index) => sum + part * [.2126, .7152, .0722][index], 0);
  const contrast = (a, b) => { const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (high + .05) / (low + .05); };
  const mix = (from, to, share) => from.map((part, index) => Math.round(part + (to[index] - part) * share));
  function readable(color, background, toward, minimum) {
    for (let share = 0; share <= 1; share += .06) { const candidate = mix(color, toward, share); if (contrast(candidate, background) >= minimum) return candidate; }
    return toward;
  }
  const css = (rgb) => `rgb(${rgb.join(' ')})`;

  // Color de cada categoría del menú y cómo se lee encima y sobre el fondo.
  const brandHex = () => (/^#[0-9a-f]{6}$/i.test(STORE.business.color) ? STORE.business.color : '#1f7a4d');
  const palette = () => PALETTES[STORE.menu.palette] || [brandHex()];
  const toneOf = (index) => palette()[index % palette().length];
  function toneStyle(hex) {
    const light = contrast([255, 255, 255], rgbOf(hex)) >= 3;
    const text = STORE.theme === 'noche' ? readable(rgbOf(hex), [34, 38, 51], [255, 255, 255], 4.5) : readable(rgbOf(hex), [255, 255, 255], [24, 22, 28], 4.5);
    return `--c:${hex};--on:${light ? '#fff' : '#18161c'};--shade:${light ? '#000' : '#fff'};--ct:${css(text)}`;
  }

  function applyTheme() {
    const root = document.documentElement;
    const hex = /^#[0-9a-f]{6}$/i.test(STORE.business.color) ? STORE.business.color : '#1f7a4d';
    const brand = rgbOf(hex);
    const white = [255, 255, 255];
    const dark = [24, 22, 28];
    const onBrand = contrast(white, brand) >= 3.4 ? white : dark;
    const night = STORE.theme === 'noche';
    root.dataset.theme = STORE.theme;
    root.style.setProperty('--brand', hex);
    root.style.setProperty('--on-brand', css(onBrand));
    // Texto del color de marca sobre botones que usan --on-brand como fondo.
    root.style.setProperty('--brand-on-white', css(onBrand === white ? readable(brand, white, dark, 4.6) : white));
    root.style.setProperty('--brand-text', css(night ? readable(brand, [34, 38, 51], white, 5) : readable(brand, mix(brand, white, .88), dark, 4.6)));
    document.querySelector('meta[name="theme-color"]').content = hex;
    const { menu, effects } = STORE;
    root.dataset.menu = menu.style;
    root.dataset.accent = menu.style !== 'pills' || menu.palette !== 'brand' ? '1' : '0';
    root.dataset.glow = effects.glow ? '1' : '0';
    root.dataset.bg = effects.background;
    [0, 1, 2].forEach((index) => root.style.setProperty(`--glow${index + 1}`, toneOf(index)));
    if (root.dataset.font !== STORE.theme) {
      root.dataset.font = STORE.theme;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `https://fonts.googleapis.com/css2?family=${FONTS[STORE.theme] || FONTS.mercado}&display=swap`;
      document.head.append(link);
    }
  }

  // ───────── Piezas ─────────
  const photo = (product, eager = false) => `<span class="photo">${product.image
    ? `<img src="${esc(product.image)}" alt="" ${eager ? '' : 'loading="lazy"'} decoding="async" data-initial="${esc(initial(product.name))}">`
    : `<span class="blank" aria-hidden="true">${esc(initial(product.name))}</span>`}</span>`;
  const initial = (name) => (String(name || '').trim()[0] || '').toUpperCase();
  const hasOptions = (product) => product.variants.length > 0 || product.groups.length > 0;

  function tag(product, extra = '') {
    const fromVariants = product.variants.length ? Math.min(...product.variants.map((variant) => variant.price)) : null;
    const price = fromVariants ?? (product.promoPrice ?? product.price);
    const before = fromVariants === null && product.promoPrice !== null ? `<s>${money(product.price)}</s>` : '';
    const unit = product.unit ? `<small>por ${esc(product.unit)}</small>` : '';
    return `<span class="tag ${extra}">${fromVariants !== null && new Set(product.variants.map((variant) => variant.price)).size > 1 ? '<small>Desde</small>' : ''}${money(price)}${before}${unit}</span>`;
  }

  function itemHtml(product) {
    return `<article class="item" data-item="${product.id}">
      <button type="button" class="item-open" data-open="${product.id}" aria-label="Ver ${esc(product.name)}">${photo(product)}</button>
      ${tag(product)}
      <h3>${esc(product.name)}</h3>
      ${product.description || product.detail ? `<p>${esc(product.description || product.detail)}</p>` : ''}
      ${product.promo ? `<span class="promo">${esc(product.promo)}</span>` : ''}
      <div class="item-action" data-action-for="${product.id}">${actionHtml(product)}</div>
    </article>`;
  }

  function actionHtml(product) {
    if (hasOptions(product)) return `<button type="button" class="btn btn-soft" data-open="${product.id}">Elegir opciones</button>`;
    const line = CART.find((item) => item.productId === product.id);
    if (!line) return `<button type="button" class="btn btn-soft" data-add="${product.id}" aria-label="Agregar ${esc(product.name)}">${icon('plus', 'bold')} Agregar</button>`;
    return stepperHtml(line);
  }

  const stepperHtml = (line) => `<span class="stepper"><button type="button" data-less="${esc(line.key)}" aria-label="Quitar uno de ${esc(line.name)}">${icon(line.qty === 1 ? 'trash' : 'minus', 'bold')}</button><b aria-label="${line.qty} en tu pedido">${line.qty}</b><button type="button" data-more="${esc(line.key)}" aria-label="Agregar otro de ${esc(line.name)}">${icon('plus', 'bold')}</button></span>`;

  // ───────── Página ─────────
  function heroHtml() {
    const { hero, banners, business } = STORE;
    if (banners.length) {
      return `<section class="banners ${STORE.effects.banner === 'full' ? 'full' : ''}" aria-label="Portada" aria-roledescription="carrusel"><div class="banner-track" id="bannerTrack">
        ${banners.map((banner, index) => {
          if (banner.plain) {
            return `<div class="banner">${index === 0 ? `<h1 class="sr">${esc(business.name)}</h1>` : ''}<img src="${esc(banner.image)}" alt="${esc(`Promoción de ${business.name}`)}" ${index ? 'loading="lazy"' : 'fetchpriority="high"'}><button type="button" class="banner-hit" data-link="${esc(banner.link)}" aria-label="Ver productos"></button></div>`;
          }
          const title = banner.title || (index === 0 ? hero.title : '');
          const subtitle = banner.subtitle || (index === 0 ? hero.subtitle : '');
          const heading = index === 0 ? 'h1' : 'h2';
          const button = banner.button || (banner.link ? 'Ver más' : index === 0 && title ? hero.button || 'Ver productos' : '');
          return `<div class="banner ${title || subtitle ? 'has-text' : ''}"><img src="${esc(banner.image)}" alt="${title ? '' : esc(`Promoción de ${business.name}`)}" ${index ? 'loading="lazy"' : 'fetchpriority="high"'}>
            <div class="wrap banner-copy">${title ? `<${heading}>${esc(title)}</${heading}>` : ''}${subtitle ? `<p>${esc(subtitle)}</p>` : ''}${button ? `<button type="button" class="btn btn-main" data-link="${esc(banner.link)}">${esc(button)}</button>` : ''}</div></div>`;
        }).join('')}
        </div>${banners.length > 1 ? `<div class="dots" id="bannerDots">${banners.map((_, index) => `<button type="button" data-banner="${index}" aria-label="Ver banner ${index + 1}" aria-current="${index === 0}"></button>`).join('')}</div>` : ''}</section>`;
    }
    const star = BY_ID.get(STORE.featured[0]) || STORE.products.find((product) => product.image);
    const showStar = star?.image;
    return `<section class="hero"><div class="wrap hero-in ${showStar ? '' : 'solo'}">
      <div><h1>${esc(hero.title || business.name)}</h1><p>${esc(hero.subtitle || defaultSubtitle())}</p>
      <button type="button" class="btn" data-link="">${esc(hero.button || 'Ver productos')}</button></div>
      ${showStar ? `<button type="button" class="hero-product" data-open="${star.id}">${photo(star, true)}${tag(star, 'big')}<strong>${esc(star.name)}</strong><span class="more">${star.promo ? esc(star.promo) : 'Ver y agregar'}</span></button>` : ''}
    </div></section>`;
  }

  function defaultSubtitle() {
    const { delivery } = STORE;
    if (delivery.enabled && delivery.pickup) return 'Haz tu pedido en línea. Te lo llevamos o pasas por él.';
    return delivery.enabled ? 'Haz tu pedido en línea y te lo llevamos.' : 'Haz tu pedido en línea y pasa por él.';
  }

  function factsHtml() {
    const { benefits, delivery, status, payments } = STORE;
    const facts = benefits.length ? benefits : [
      delivery.enabled && { icon: 'moped', title: 'Envío a domicilio', text: delivery.note || (delivery.freeFrom ? `Gratis desde ${money(delivery.freeFrom)}` : delivery.flatFee ? `Costo de envío ${money(delivery.flatFee)}` : 'El costo depende de tu ubicación') },
      delivery.pickup && { icon: 'storefront', title: 'Recoge en sucursal', text: STORE.branches.length > 1 ? `Elige entre ${STORE.branches.filter((branch) => branch.pickup).length} sucursales` : 'Pide antes y pasa por tu pedido' },
      (status.hoursEnabled || status.closedToday) && {
        icon: 'clock',
        title: status.open ? 'Abierto ahora' : status.closedToday ? 'Hoy cerrado' : 'Cerrado por ahora',
        text: status.open ? (canSchedule() ? 'Pide ya o prográmalo para después' : 'Recibimos tu pedido enseguida') : canSchedule() ? 'Programa tu pedido desde aquí' : status.nextOpening ? `Abrimos ${status.nextOpening}` : '',
      },
      payments.length > 0 && { icon: 'credit-card', title: 'Paga como prefieras', text: payments.slice(0, 3).map((payment) => payment.label).join(', ') },
    ].filter(Boolean);
    return facts.length ? `<section class="wrap facts" aria-label="Cómo compras">${facts.slice(0, 4).map((fact) => `<div class="fact">${icon(fact.icon)}<div><b>${esc(fact.title)}</b><span>${esc(fact.text)}</span></div></div>`).join('')}</section>` : '';
  }

  function shelves() {
    const list = [];
    if (STORE.sections.featured && STORE.featured.length) {
      const favorites = STORE.featured.map((id) => BY_ID.get(id)).filter(Boolean);
      list.push({ id: 'destacados', name: 'Los favoritos', emoji: '⭐', image: favorites.find((product) => product.image)?.image || '', products: favorites });
    }
    for (const category of STORE.categories) list.push({ id: `cat-${category.id}`, name: category.name, emoji: category.emoji, image: category.image, products: STORE.products.filter((product) => product.categoryId === category.id) });
    return list.filter((shelf) => shelf.products.length).map((shelf, index) => ({ ...shelf, tone: toneOf(index) }));
  }

  const gridHtml = (products) => `<div class="grid ${STORE.layout === 'list' ? 'list' : ''}">${products.map(itemHtml).join('')}</div>`;
  const plain = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  function productsHtml() {
    if (!STORE.products.length) return '<p class="empty">Estamos preparando el catálogo. Vuelve pronto.</p>';
    if (SEARCH) {
      const words = plain(SEARCH).split(/\s+/).filter(Boolean);
      const found = STORE.products.filter((product) => { const text = plain(`${product.name} ${product.description} ${product.detail}`); return words.every((word) => text.includes(word)); });
      return `<section class="shelf"><h2>${found.length ? plural(found.length, 'resultado', 'resultados') : 'Sin resultados'}</h2>${found.length ? gridHtml(found) : `<p class="empty">No encontramos «${esc(SEARCH)}». Prueba con otra palabra o <button type="button" class="link" data-clear-search>mira todo el catálogo</button>.</p>`}</section>`;
    }
    return shelves().map((shelf) => `<section class="shelf" id="${shelf.id}" style="${toneStyle(shelf.tone)}"><h2>${STORE.menu.emojis ? `<span aria-hidden="true">${shelf.emoji}</span>` : ''}<span>${esc(shelf.name)}</span></h2>${gridHtml(shelf.products)}</section>`).join('');
  }

  // ───────── Horario, días cerrados y pedidos programados ─────────
  const clockLabel = (time) => { const [hour, minute] = time.split(':').map(Number); return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'a.m.' : 'p.m.'}`; };
  const canSchedule = () => Boolean(STORE.status.preorders && STORE.status.slots?.length);
  const isLater = () => canSchedule() && (LATER || Boolean(FORM.scheduledFor) || !STORE.status.open);
  const branchClosedOn = (branchId, date) => (STORE.status.closures || []).some((closure) => closure.branchId === branchId && closure.date === date);
  // La hora termina en «a.m.» o «p.m.»: sin esto la frase quedaba con dos puntos.
  const sentence = (text) => `${String(text).replace(/\.$/, '')}.`;
  const closedTitle = () => (STORE.status.closedToday ? `Hoy estamos cerrados${STORE.status.closedReason ? ` (${STORE.status.closedReason})` : ''}` : 'Ahora estamos cerrados');

  // Días y horas que se pueden elegir; al recoger en sucursal, sin los días que esa sucursal cierra.
  function scheduleDays() {
    const branchId = activeMode() === 'pickup' ? FORM.branchId : 0;
    return (STORE.status.slots || []).filter((day) => !branchId || !branchClosedOn(branchId, day.date));
  }

  function scheduledText() {
    const [date, time] = FORM.scheduledFor.split('T');
    const day = (STORE.status.slots || []).find((item) => item.date === date);
    return day && time ? `${day.label}, ${clockLabel(time)}` : '';
  }

  // Aviso arriba de la tienda: cerrado, o que se puede programar cuando las tarjetas del negocio no lo dicen.
  function statusStripHtml() {
    const { status, benefits } = STORE;
    let text = '';
    if (!status.open) text = `${closedTitle()}. ${canSchedule() ? 'Puedes ver el catálogo y programar tu pedido.' : status.nextOpening ? sentence(`Abrimos ${status.nextOpening}`) : 'Puedes ver el catálogo.'}`;
    else if (canSchedule() && benefits.length) text = 'Pide ya o programa tu pedido para otro día y hora.';
    return text ? `<div class="status-strip ${status.open ? '' : 'closed'}">${icon(status.open ? 'calendar-check' : 'clock', 'bold')}<span>${esc(text)}</span></div>` : '';
  }

  function closuresHtml() {
    const list = (STORE.status.closures || []).slice(0, 6);
    return list.length ? `<div class="closures"><b>Días que no abrimos</b>${list.map((item) => `<p>${esc(item.label)}${item.reason ? `, ${esc(item.reason)}` : ''}${item.branchName ? ` (sólo ${esc(item.branchName)})` : ''}</p>`).join('')}</div>` : '';
  }

  function hoursHtml() {
    const { status } = STORE;
    if (status.schedule.length) {
      return `<table class="hours"><tbody>${status.schedule.map((entry, index) => `<tr class="${index === status.today ? 'today' : ''}"><td>${esc(entry.day[0].toUpperCase() + entry.day.slice(1))}</td><td>${entry.enabled ? `${esc(entry.open)} a ${esc(entry.close)}` : 'Cerrado'}</td></tr>`).join('')}</tbody></table>${closuresHtml()}`;
    }
    return `${status.hoursText ? `<p>${esc(status.hoursText)}</p>` : ''}${closuresHtml()}`;
  }

  function placesHtml() {
    const { branches, sections, business } = STORE;
    const places = sections.branches ? (branches.length ? branches : business.address ? [{ name: business.name, address: business.address, whatsapp: '' }] : []) : [];
    const hours = sections.hours ? hoursHtml() : '';
    if (!places.length && !hours) return '';
    return `<section class="wrap places ${places.length && hours ? '' : 'solo'}" id="sucursales">
      ${places.length ? `<div><h2>Dónde estamos</h2>${places.map((place) => `<div class="place"><div><b>${esc(place.name)}</b>${place.address ? `<p>${esc(place.address)}</p>` : ''}${place.reference ? `<p>${esc(place.reference)}</p>` : ''}</div><div>
        ${place.address ? `<a class="icon-btn" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${business.name} ${place.address}`)}" aria-label="Cómo llegar a ${esc(place.name)}">${icon('map-pin')}</a>` : ''}
        ${place.whatsapp ? `<a class="icon-btn" target="_blank" rel="noopener" href="${waLink(place.whatsapp, STORE.whatsapp.message)}" aria-label="WhatsApp de ${esc(place.name)}">${icon('whatsapp-logo')}</a>` : ''}</div></div>`).join('')}</div>` : ''}
      ${hours ? `<div><h2>Horario</h2>${hours}</div>` : ''}</section>`;
  }

  function aboutHtml() {
    const { about } = STORE;
    if (!about.text && !about.image) return '';
    return `<section class="about"><div class="wrap about-in ${about.image && about.text ? '' : 'solo'}">${about.text ? `<div><h2>${esc(about.title || 'Nosotros')}</h2><p>${esc(about.text)}</p></div>` : ''}${about.image ? `<img src="${esc(about.image)}" alt="" loading="lazy">` : ''}</div></section>`;
  }

  function footerHtml() {
    const { business, contact, invoiceUrl, policies, whatsapp } = STORE;
    const socials = Object.keys(SOCIAL).filter((key) => contact[key]);
    return `<footer class="foot"><div class="wrap foot-in"><div><h2>${esc(business.name)}</h2>${business.address ? `<p>${esc(business.address)}</p>` : ''}
      ${socials.length ? `<div class="social">${socials.map((key) => `<a href="${esc(contact[key])}" target="_blank" rel="noopener" aria-label="${SOCIAL[key]}">${icon(`${key}-logo`)}</a>`).join('')}</div>` : ''}</div>
      <div class="foot-links">
        ${whatsapp.number ? `<a href="${waLink(whatsapp.number, whatsapp.message)}" target="_blank" rel="noopener">${icon('whatsapp-logo')}WhatsApp</a>` : ''}
        ${contact.phone ? `<a href="tel:${esc(contact.phone.replace(/[^\d+]/g, ''))}">${icon('phone')}${esc(contact.phone)}</a>` : ''}
        ${contact.email ? `<a href="mailto:${esc(contact.email)}">${icon('envelope-simple')}${esc(contact.email)}</a>` : ''}
        ${invoiceUrl ? `<a href="${esc(invoiceUrl)}" target="_blank" rel="noopener">${icon('receipt')}Facturar mi compra</a>` : ''}
        ${policies ? `<button type="button" data-policies>${icon('file-text')}Políticas de compra</button>` : ''}
        ${marketing()?.active ? `<button type="button" data-cookie-settings>${icon('cookie')}Cookies</button>` : ''}
      </div></div></footer>`;
  }

  function bubbleHtml() {
    const { whatsapp, branches, business } = STORE;
    if (!whatsapp.bubble) return '';
    const own = whatsapp.byBranch ? branches.filter((branch) => branch.whatsapp) : [];
    const targets = own.length ? own.map((branch) => ({ name: branch.name, number: branch.whatsapp })) : whatsapp.number ? [{ name: 'Escribir por WhatsApp', number: whatsapp.number }] : [];
    if (!targets.length) return '';
    const several = targets.length > 1;
    const link = ({ name, number }) => `<a class="${several ? '' : 'btn'}" href="${waLink(number, whatsapp.message)}" target="_blank" rel="noopener">${icon('whatsapp-logo', 'fill')}${esc(several ? name : 'Escribir por WhatsApp')}</a>`;
    return `<div class="bubble"><button type="button" id="bubbleToggle" aria-expanded="false" aria-controls="bubbleMenu" aria-label="Escríbenos por WhatsApp">${icon('whatsapp-logo', 'fill')}</button>
      <div class="bubble-menu" id="bubbleMenu" hidden><header>${business.logo ? `<img src="${esc(business.logo)}" alt="">` : icon('whatsapp-logo', 'fill')}<b>${esc(business.name)}</b></header>
        <p class="bubble-greeting">${esc(whatsapp.greeting)}</p>
        <div class="bubble-links">${several ? '<p>¿Con qué sucursal quieres hablar?</p>' : ''}${targets.map(link).join('')}</div></div></div>`;
  }

  function tabHtml(tab) {
    const bubbles = STORE.menu.style === 'bubbles';
    const lead = bubbles
      ? `<span class="orb" aria-hidden="true">${tab.image ? `<img src="${esc(tab.image)}" alt="" data-initial="${tab.emoji}">` : `<span>${tab.emoji}</span>`}</span>`
      : STORE.menu.emojis ? `<span class="emo" aria-hidden="true">${tab.emoji}</span>` : '';
    return `<a href="#${tab.id}" style="${toneStyle(tab.tone)}">${lead}<span class="name">${esc(tab.name)}</span></a>`;
  }

  function renderPage() {
    const { business, announcement } = STORE;
    const tabs = shelves();
    app.innerHTML = `${announcement ? `<div class="announce">${esc(announcement)}</div>` : ''}${statusStripHtml()}
      <header class="top"><div class="wrap top-row">
        <a class="brand" href="/tienda/${esc(slug)}">${business.logo ? `<img src="${esc(business.logo)}" alt="">` : ''}<b>${esc(business.name)}</b></a>
        <label class="search"><span hidden>Buscar</span>${icon('magnifying-glass')}<input type="search" id="search" placeholder="Buscar productos" aria-label="Buscar productos" autocomplete="off" value="${esc(SEARCH)}"></label>
        <button type="button" class="btn btn-main cart-button" data-cart>${icon('shopping-bag', 'bold')}<span class="label">Mi pedido</span><span class="count" id="cartCount">0</span></button>
      </div>${tabs.length > 1 ? `<nav class="wrap tabs" id="tabs" aria-label="Categorías">${tabs.map(tabHtml).join('')}</nav>` : ''}</header>
      <main>${heroHtml()}${factsHtml()}${rewardsHtml()}<div class="wrap" id="productos">${productsHtml()}</div>${aboutHtml()}${placesHtml()}</main>
      ${footerHtml()}${bubbleHtml()}
      <button type="button" class="btn btn-main cart-bar" id="cartBar" data-cart hidden><span id="cartBarCount"></span><span id="cartBarTotal"></span></button>`;
    syncCart();
    spyTabs();
    startBanners();
  }

  // La categoría encendida es la última que ya llegó al encabezado fijo.
  let activeTab = '';
  function setActiveTab(id) {
    if (id === activeTab) return;
    activeTab = id;
    const strip = document.getElementById('tabs');
    for (const link of strip?.children || []) {
      const active = link.hash === `#${id}`;
      link.setAttribute('aria-current', String(active));
      // Sólo mueve la tira de categorías; nunca la página.
      if (active) strip.scrollTo({ left: link.offsetLeft - strip.offsetLeft - (strip.clientWidth - link.offsetWidth) / 2, behavior: 'smooth' });
    }
  }

  function trackTabs() {
    const top = document.querySelector('.top');
    const sections = SEARCH || !top ? [] : [...document.querySelectorAll('.shelf[id]')];
    if (!sections.length) return;
    const edge = top.getBoundingClientRect().bottom + 48;
    setActiveTab((sections.filter((section) => section.getBoundingClientRect().top <= edge).pop() || sections[0]).id);
  }

  function spyTabs() {
    activeTab = '';
    trackTabs();
  }

  let bannerTimer = null;
  function startBanners() {
    clearInterval(bannerTimer);
    const track = document.getElementById('bannerTrack');
    const dots = [...document.querySelectorAll('[data-banner]')];
    if (!track || !dots.length) return;
    const current = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    const go = (index) => track.scrollTo({ left: index * track.clientWidth, behavior: 'smooth' });
    track.addEventListener('scroll', () => dots.forEach((dot, index) => dot.setAttribute('aria-current', String(index === current()))), { passive: true });
    dots.forEach((dot, index) => dot.addEventListener('click', () => { clearInterval(bannerTimer); go(index); }));
    for (const event of ['pointerdown', 'focusin']) track.addEventListener(event, () => clearInterval(bannerTimer));
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    bannerTimer = setInterval(() => { if (!document.hidden && !track.matches(':hover')) go((current() + 1) % dots.length); }, 6500);
  }

  // ───────── Carrito ─────────
  const lineKey = (productId, variantId, options) => [productId, variantId || 0, ...[...options].sort((a, b) => a - b)].join('-');
  const lineRequest = (line) => ({ productId: line.productId, variantId: line.variantId || undefined, modifierOptionIds: line.options, qty: line.qty, suggested: line.suggested });
  const cartCount = () => CART.reduce((sum, line) => sum + line.qty, 0);
  const cartSum = () => round(CART.reduce((sum, line) => sum + line.unitPrice * line.qty, 0));

  /** Precio de una selección con los datos actuales; null si algo ya no existe. */
  function resolveLine(line) {
    const product = BY_ID.get(line.productId);
    if (!product) return null;
    const variant = line.variantId ? product.variants.find((item) => item.id === line.variantId) : null;
    if (product.variants.length ? !variant : line.variantId) return null;
    const options = [];
    for (const group of product.groups) {
      const chosen = group.options.filter((option) => line.options.includes(option.id));
      if (chosen.length < group.min || (group.max > 0 && chosen.length > group.max)) return null;
      options.push(...chosen);
    }
    if (options.length !== line.options.length) return null;
    const base = variant ? variant.price : product.promoPrice ?? product.price;
    return { ...line, name: product.name, detail: [variant?.name, ...options.map((option) => option.name)].filter(Boolean).join(', '), unitPrice: round(base + options.reduce((sum, option) => sum + option.price, 0)) };
  }

  function restoreCart() {
    const saved = recall('cart', []);
    CART = (Array.isArray(saved) ? saved : []).map((line) => { try { return resolveLine({ ...line, qty: Math.min(99, Math.max(1, Math.trunc(line.qty) || 1)) }); } catch { return null; } }).filter(Boolean);
    if (saved.length > CART.length) toast('Quitamos de tu pedido lo que ya no está disponible');
  }

  function addToCart(selection) {
    const key = lineKey(selection.productId, selection.variantId, selection.options);
    const current = CART.find((line) => line.key === key);
    if (current) current.qty = Math.min(99, current.qty + selection.qty);
    else { const line = resolveLine({ key, productId: selection.productId, variantId: selection.variantId, options: selection.options, qty: selection.qty, suggested: selection.suggested || undefined }); if (!line) return; CART.push(line); }
    const added = CART.find((line) => line.key === key);
    measure('add_to_cart', [{ ...measuredItem(added), qty: selection.qty }]);
    cartChanged();
  }

  function changeQty(key, delta) {
    const line = CART.find((item) => item.key === key);
    if (!line) return;
    line.qty = Math.min(99, line.qty + delta);
    if (line.qty < 1) CART = CART.filter((item) => item !== line);
    cartChanged();
  }

  function cartChanged() {
    remember('cart', CART.map(({ key, productId, variantId, options, qty, suggested }) => ({ key, productId, variantId, options, qty, suggested })));
    QUOTE = null;
    syncCart();
    if (checkoutDialog.open) { renderCheckout(); requestQuote(); }
  }

  function syncCart() {
    const count = cartCount();
    const counter = document.getElementById('cartCount');
    if (!counter) return;
    counter.textContent = count;
    counter.hidden = !count;
    document.querySelector('.cart-button').setAttribute('aria-label', count ? `Mi pedido, ${plural(count, 'producto', 'productos')}` : 'Mi pedido, vacío');
    document.getElementById('cartBar').hidden = !count;
    document.body.classList.toggle('has-cart-bar', count > 0 && matchMedia('(max-width: 640px)').matches);
    document.getElementById('cartBarCount').textContent = `Ver mi pedido (${count})`;
    document.getElementById('cartBarTotal').textContent = money(cartSum());
    document.querySelectorAll('[data-action-for]').forEach((box) => { const product = BY_ID.get(Number(box.dataset.actionFor)); if (product && !hasOptions(product)) box.innerHTML = actionHtml(product); });
  }

  // ───────── Venta sugerida ─────────
  const priceOf = (product) => (product.variants.length ? Math.min(...product.variants.map((variant) => variant.price)) : product.promoPrice ?? product.price);
  const goalMissing = () => (STORE.delivery.enabled && STORE.delivery.freeFrom ? Math.max(0, round(STORE.delivery.freeFrom - cartSum())) : 0);

  // Primero lo que eligió el negocio; luego lo que sus clientes compran junto, los complementos y lo más pedido.
  function suggestions(forIds, exclude, limit) {
    const { upsell } = STORE;
    if (!upsell) return [];
    const score = new Map();
    const add = (id, points) => score.set(id, (score.get(id) || 0) + points);
    upsell.manual.forEach((id, index) => add(id, 1000 - index));
    if (upsell.auto) {
      for (const id of forIds) (upsell.pairs[id] || []).forEach((other, index) => add(other, 100 - index * 8));
      const extras = new Set(STORE.categories.filter((category) => COMPLEMENT.test(plain(category.name))).map((category) => category.id));
      STORE.products.forEach((product) => { if (extras.has(product.categoryId)) add(product.id, 20); });
      upsell.popular.forEach((id, index) => add(id, 10 - index / 2));
    }
    const skip = new Set(exclude);
    return [...score].map(([id, points]) => ({ product: BY_ID.get(id), points }))
      .filter((entry) => entry.product && !skip.has(entry.product.id))
      .sort((a, b) => b.points - a.points || priceOf(a.product) - priceOf(b.product))
      .slice(0, limit).map((entry) => entry.product);
  }

  function goalHtml() {
    if (!STORE.delivery.enabled || !STORE.delivery.freeFrom || (STORE.upsell && !STORE.upsell.goal)) return '';
    const missing = goalMissing();
    const share = Math.min(100, Math.round((cartSum() / STORE.delivery.freeFrom) * 100));
    return `<div class="goal ${missing ? '' : 'done'}"><p>${icon('moped', 'bold')}<span>${missing ? `Te faltan <b>${money(missing)}</b> para el envío gratis` : '<b>¡Ya tienes envío gratis!</b>'}</span></p><div class="bar" aria-hidden="true"><i style="width:${share}%"></i></div></div>`;
  }

  function upsellHtml() {
    const inCart = CART.map((line) => line.productId);
    const list = suggestions(inCart, inCart, STORE.upsell?.limit || 0);
    if (!list.length) return '';
    const missing = STORE.upsell.goal ? goalMissing() : 0;
    return `<section class="upsell"><h3>${esc(STORE.upsell.title || '¿Le agregas algo más?')}</h3><div class="upsell-row">${list.map((product) => `<article class="offer">${photo(product)}<b>${esc(product.name)}</b>
      <span class="offer-price">${product.variants.length ? '<small>Desde</small> ' : ''}${money(priceOf(product))}</span>${missing && priceOf(product) >= missing ? '<small class="offer-goal">Con esto el envío es gratis</small>' : ''}
      <button type="button" class="btn btn-main" data-upsell="${product.id}" aria-label="Agregar ${esc(product.name)}">${icon('plus', 'bold')} Agregar</button></article>`).join('')}</div></section>`;
  }

  // ───────── Producto ─────────
  let PICK = null;
  function openProduct(id, { suggested = false } = {}) {
    const product = BY_ID.get(Number(id));
    if (!product) return;
    PICK = { productId: product.id, variantId: product.variants[0]?.id || 0, options: [], qty: 1, suggested, extras: [] };
    const inCart = CART.map((line) => line.productId);
    const companions = STORE.upsell?.inProduct ? suggestions([product.id], [product.id, ...inCart], 12).filter((item) => !hasOptions(item)).slice(0, 3) : [];
    productDialog.innerHTML = `${photo(product, true)}<form class="pd-side" method="dialog"><div class="pd-body"><h2>${esc(product.name)}</h2>${tag(product, '')}
      ${product.promo ? `<p class="hint"><span class="promo">${esc(product.promo)}</span></p>` : ''}
      ${product.detail || product.description ? `<p class="about-product">${esc([product.detail, product.description].filter(Boolean).join('\n'))}</p>` : ''}
      ${product.variants.length ? `<fieldset class="group"><legend>Elige una presentación</legend>${product.variants.map((variant, index) => `<label class="opt"><input type="radio" name="variant" value="${variant.id}" ${index === 0 ? 'checked' : ''}><span>${esc(variant.name)}</span><span>${money(variant.price)}</span></label>`).join('')}</fieldset>` : ''}
      ${product.groups.map((group) => `<fieldset class="group" data-group="${group.id}"><legend>${esc(group.name)}</legend><p class="rule">${groupRule(group)}</p>${group.options.map((option) => `<label class="opt"><input type="${group.max === 1 && group.min === 1 ? 'radio' : 'checkbox'}" name="group-${group.id}" value="${option.id}"><span>${esc(option.name)}</span><span>${option.price ? `+${money(option.price)}` : ''}</span></label>`).join('')}</fieldset>`).join('')}
      ${companions.length ? `<fieldset class="group with"><legend>Acompáñalo con</legend>${companions.map((item) => `<label class="opt"><input type="checkbox" name="companion" value="${item.id}">${photo(item)}<span>${esc(item.name)}</span><span>+${money(priceOf(item))}</span></label>`).join('')}</fieldset>` : ''}
      </div><div class="pd-foot"><span class="stepper"><button type="button" data-pick="-1" aria-label="Quitar uno">${icon('minus', 'bold')}</button><b id="pickQty">1</b><button type="button" data-pick="1" aria-label="Agregar otro">${icon('plus', 'bold')}</button></span>
      <button type="button" class="btn btn-main" id="pickAdd"><span>Agregar</span><span id="pickTotal"></span></button></div></form>
      <button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`;
    productDialog.setAttribute('aria-label', product.name);
    productDialog.showModal();
    syncPick();
    measure('view_item', [{ id: product.id, name: product.name, price: priceOf(product), qty: 1 }]);
  }

  function groupRule(group) {
    if (group.min && group.min === group.max) return `Elige ${group.min}`;
    if (group.min) return group.max ? `Elige de ${group.min} a ${group.max}` : `Elige al menos ${group.min}`;
    return group.max ? `Opcional, hasta ${group.max}` : 'Opcional';
  }

  function syncPick() {
    const product = BY_ID.get(PICK.productId);
    PICK.variantId = Number(productDialog.querySelector('[name="variant"]:checked')?.value || 0);
    PICK.options = [];
    for (const group of product.groups) {
      const inputs = [...productDialog.querySelectorAll(`[name="group-${group.id}"]`)];
      const chosen = inputs.filter((input) => input.checked);
      PICK.options.push(...chosen.map((input) => Number(input.value)));
      if (inputs[0]?.type === 'checkbox' && group.max > 0) inputs.forEach((input) => { input.disabled = !input.checked && chosen.length >= group.max; });
      if (chosen.length >= group.min) productDialog.querySelector(`[data-group="${group.id}"]`).classList.remove('missing');
    }
    const variant = product.variants.find((item) => item.id === PICK.variantId);
    const extra = product.groups.flatMap((group) => group.options).filter((option) => PICK.options.includes(option.id)).reduce((sum, option) => sum + option.price, 0);
    const base = variant ? variant.price : product.promoPrice ?? product.price;
    PICK.extras = [...productDialog.querySelectorAll('[name="companion"]:checked')].map((input) => Number(input.value));
    const together = PICK.extras.reduce((sum, id) => sum + priceOf(BY_ID.get(id)), 0);
    productDialog.querySelector('#pickQty').textContent = PICK.qty;
    productDialog.querySelector('#pickTotal').textContent = money((base + extra) * PICK.qty + together);
  }

  function confirmPick() {
    const product = BY_ID.get(PICK.productId);
    const missing = product.groups.filter((group) => group.options.filter((option) => PICK.options.includes(option.id)).length < group.min);
    productDialog.querySelectorAll('[data-group]').forEach((box) => box.classList.toggle('missing', missing.some((group) => group.id === Number(box.dataset.group))));
    if (missing.length) { const box = productDialog.querySelector(`[data-group="${missing[0].id}"]`); box.scrollIntoView({ block: 'center', behavior: 'smooth' }); box.querySelector('input')?.focus({ preventScroll: true }); return; }
    addToCart(PICK);
    for (const id of PICK.extras) addToCart({ productId: id, variantId: 0, options: [], qty: 1, suggested: true });
    productDialog.close();
    toast(`${product.name} ya está en tu pedido`);
  }

  // ───────── Checkout ─────────
  const activeMode = () => {
    const { delivery } = STORE;
    if (FORM.mode === 'delivery' && delivery.enabled) return 'delivery';
    if (FORM.mode === 'pickup' && delivery.pickup) return 'pickup';
    return delivery.enabled ? 'delivery' : 'pickup';
  };
  const orderRequest = () => ({
    items: CART.map(lineRequest), mode: activeMode(), address: FORM.address, lat: FORM.lat, lng: FORM.lng,
    // En cuanto el teléfono está completo se reconoce al cliente y lo que puede usar.
    ...(STEP > 1 && STORE.rewards && phoneReady() ? { phone: FORM.phone, card: savedCard(FORM.phone), benefit: BENEFIT || undefined } : {}),
  });

  // ───────── Beneficios: tarjeta de sellos y cashback ─────────
  const digitsOf = (value) => String(value || '').replace(/\D/g, '');
  /** Llave de la tarjeta guardada en este dispositivo, sólo si es del mismo teléfono. */
  function savedCard(phone) {
    const saved = recall('tarjeta', null);
    const [a, b] = [digitsOf(saved?.phone), digitsOf(phone)];
    return a.length >= 7 && b.length >= 7 && (a.endsWith(b) || b.endsWith(a)) ? saved.token : undefined;
  }

  const phoneReady = () => digitsOf(FORM.phone).length >= (STORE.business.country === 'MX' ? 10 : 8);
  const { art } = window.BenefitCard;

  function rewardsHtml() {
    const { rewards } = STORE;
    if (!rewards) return '';
    const parts = [
      rewards.stamps && `<div>${art(rewards.stamps.icon)}<p><b>${esc(rewards.stamps.reward)}</b> al juntar ${rewards.stamps.needed} sellos</p></div>`,
      rewards.cashback && `<div>${art('money')}<p><b>${rewards.cashback.percent}\u00a0% de regreso</b> en cada compra</p></div>`,
    ].filter(Boolean).join('');
    return `<section class="wrap rewards" aria-label="Beneficios">${parts}<button type="button" class="btn btn-soft" data-rewards>Ver mis beneficios</button></section>`;
  }

  const shortDate = (value) => new Date(value).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' });
  function openRewards() { renderRewards(); rewardsDialog.showModal(); rewardsDialog.scrollTop = 0; if (!MY_CARD && savedCard(FORM.phone)) loadCard({ phone: FORM.phone, card: savedCard(FORM.phone) }, true); }

  function renderRewards(error = '') {
    const { rewards, business } = STORE;
    const { stamps, cashback } = rewards;
    const mine = MY_CARD;
    const blocks = [];
    if (stamps) {
      const state = mine?.stamps;
      const foot = state ? [state.rewards > 1 ? `Tienes ${state.rewards} premios` : '', state.expiresAt ? `${plural(state.expiring, 'sello vence', 'sellos vencen')} el ${shortDate(state.expiresAt)}` : ''].filter(Boolean).join('. ') : '';
      blocks.push(`<section>${window.BenefitCard.stamps({ ...stamps, business: business.name, logo: business.logo, progress: state ? (state.rewards ? state.needed : state.progress) : 0, foot })}<ul>${window.BenefitCard.stampRules(stamps, money).map((rule) => `<li>${esc(rule)}</li>`).join('')}${stamps.rewardProducts.length > 1 ? `<li>Tu premio puede ser: ${esc(stamps.rewardProducts.join(', '))}.</li>` : ''}</ul></section>`);
    }
    if (cashback) {
      const state = mine?.cashback;
      blocks.push(`<section>${window.BenefitCard.wallet({ name: cashback.name, color: cashback.color, business: business.name, logo: business.logo, label: state ? 'Tu saldo' : 'Te regresamos', amount: state ? money(state.balance) : `${cashback.percent}\u00a0%`, foot: state?.expiresAt ? `${money(state.expiring)} vencen el ${shortDate(state.expiresAt)}` : '' })}<ul>${window.BenefitCard.cashbackRules(cashback, money).map((rule) => `<li>${esc(rule)}</li>`).join('')}</ul></section>`);
    }
    rewardsDialog.innerHTML = `<h2>${mine?.name ? `Hola, ${esc(mine.name.split(' ')[0])}` : 'Tus beneficios'}</h2>
      <p>${mine ? 'Te los ofrecemos al pagar tu próximo pedido.' : 'Tu teléfono es tu tarjeta. Se acredita sola cuando recibes tu pedido.'}</p>
      <div class="rewards-cards">${blocks.join('')}</div>
      ${mine ? '' : `<form id="cardForm"><h3>Consulta cuánto llevas</h3>
        <label class="field"><span>Teléfono con el que pides</span><input name="cardPhone" type="tel" inputmode="tel" autocomplete="tel" maxlength="25" required value="${esc(FORM.phone)}"></label>
        ${rewards.protect ? `<label class="field"><span>Número de un pedido que ya recibiste</span><input name="cardOrder" inputmode="numeric" maxlength="12" required value="${esc(PROOF)}"></label><p class="hint">Está en tu ticket o en tu WhatsApp. Así nadie más usa tus beneficios.</p>` : ''}
        <p class="error" role="alert" ${error ? '' : 'hidden'}>${esc(error)}</p><button type="submit" class="btn btn-main btn-wide">Ver mis beneficios</button></form>`}
      <button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`;
  }

  async function loadCard(body, silent = false) {
    if (PREVIEW) return renderRewards('En la vista previa no se consultan clientes.');
    try {
      const { card, ...mine } = await request('/benefits/card', body);
      if (card) remember('tarjeta', { phone: body.phone, token: card });
      MY_CARD = mine;
      if (!FORM.phone) FORM.phone = body.phone;
      renderRewards();
      rewardsDialog.scrollTop = 0;
    } catch (error) {
      if (silent) { if (error.status === 404 || error.status === 400) remember('tarjeta', null); return; }
      PROOF = body.order || '';
      renderRewards(error.message);
    }
  }

  /** Desde el pago: demuestra que la tarjeta es suya y vuelve a calcular el total. */
  async function proveInCheckout() {
    const button = checkoutDialog.querySelector('#proveCard');
    button.disabled = true;
    try {
      const { card } = await request('/benefits/card', { phone: FORM.phone, order: PROOF });
      if (card) remember('tarjeta', { phone: FORM.phone, token: card });
      PROOF = ''; OFFERED = '';
      requestQuote(0);
    } catch (error) {
      const box = checkoutDialog.querySelector('#proofError');
      if (box) { box.textContent = error.message; box.hidden = false; }
      button.disabled = false;
    }
  }

  function benefitOption(id, title, detail, enabled) {
    return `<label class="choice ${enabled ? '' : 'off'}"><input type="radio" name="benefit" value="${id}" ${BENEFIT === id ? 'checked' : ''} ${enabled ? '' : 'disabled'}><span><b>${esc(title)}</b>${detail ? `<small>${esc(detail)}</small>` : ''}</span></label>`;
  }
  function benefitsBoxHtml() {
    const { rewards } = STORE;
    if (!rewards || PREVIEW) return '';
    const view = QUOTE?.benefits;
    if (!view) return `<div class="block"><h3>Tus beneficios</h3><p class="muted">${QUOTE_ERROR ? 'Los verás en cuanto tengamos tu total.' : 'Consultando tus beneficios'}</p></div>`;
    const { cashback, stamps } = view.options;
    const earn = view.earnText ? `<p class="earn">${art('gift')}<span>Con este pedido ganas <b>${esc(view.earnText)}</b> cuando lo recibas.</span></p>` : '';
    let body = '';
    if (view.verified) {
      const options = [];
      if (stamps?.rewards) {
        const names = rewards.stamps?.rewardProducts || [];
        options.push(benefitOption('stamps', `Usar mi premio: ${rewards.stamps?.reward || 'tarjeta llena'}`, stamps.discount ? `Ahorras ${money(stamps.discount)}` : stamps.reason === 'product' ? `Agrega a tu pedido ${names.length === 1 ? names[0] : `uno de estos: ${names.slice(0, 5).join(', ')}`}` : '', stamps.discount > 0));
      }
      if (cashback?.balance > 0) options.push(benefitOption('cashback', `Usar mi saldo: tienes ${money(cashback.balance)}`, cashback.discount ? `Ahorras ${money(cashback.discount)}` : cashback.reason === 'min' ? `Puedes usarlo desde ${money(rewards.cashback?.redeemMin)}` : '', cashback.discount > 0));
      body = options.length ? `${options.join('')}${benefitOption('', 'Guardarlos para después', '', true)}`
        : `<p class="muted">${stamps ? `Llevas ${stamps.progress} de ${stamps.needed} sellos.` : 'Todavía no tienes saldo por usar.'}</p>`;
    } else if (rewards.protect) {
      body = `<details ${PROOF ? 'open' : ''}><summary>¿Ya nos has comprado? Usa tus beneficios</summary><label class="field"><span>Número de un pedido que ya recibiste</span><input name="proof" inputmode="numeric" maxlength="12" value="${esc(PROOF)}"></label><p class="hint">Está en tu ticket o en tu WhatsApp. Sólo te lo pedimos una vez.</p><p class="error" id="proofError" role="alert" hidden></p><button type="button" class="btn btn-soft btn-wide" id="proveCard">Usar mis beneficios</button></details>`;
    }
    return earn || body ? `<fieldset class="block"><legend>Tus beneficios</legend>${body}${earn}</fieldset>` : '';
  }
  function syncBenefits() {
    const box = checkoutDialog.querySelector('#benefitBox');
    if (!box) return;
    // Si el beneficio ya no aplica a este pedido, no se queda marcado.
    if (QUOTE?.benefits) BENEFIT = QUOTE.benefits.used;
    const active = document.activeElement?.closest?.('#benefitBox') ? document.activeElement : null;
    const back = active?.name === 'benefit' ? `[name="benefit"][value="${active.value}"]` : active?.name === 'proof' ? '[name="proof"]' : '';
    box.innerHTML = benefitsBoxHtml();
    if (back) box.querySelector(back)?.focus({ preventScroll: true });
  }

  /** Debajo del teléfono: le confirma que lo reconocimos y cuánto lleva. */
  function knownHtml() {
    const { rewards } = STORE;
    if (!rewards || PREVIEW || !phoneReady()) return '';
    const view = QUOTE?.benefits;
    if (!view) return '';
    const { stamps, cashback } = view.options;
    if (!view.verified) return rewards.protect ? '' : `<p class="known">${art('sparkles')}<span>Con este pedido empiezas a juntar beneficios.</span></p>`;
    const parts = [stamps && (stamps.rewards ? '<b>tu premio listo</b>' : `<b>${stamps.progress} de ${stamps.needed} sellos</b>`), cashback?.balance > 0 && `<b>${money(cashback.balance)} de saldo</b>`].filter(Boolean);
    return parts.length ? `<p class="known">${art(stamps?.rewards ? 'trophy' : 'sparkles')}<span>¡Qué gusto verte otra vez! Tienes ${parts.join(' y ')}.</span></p>` : '';
  }

  // Lo que se puede ofrecer con este carrito: el premio (aunque falte agregar el producto) y el saldo.
  let OFFERED = '';
  function offers() {
    const view = QUOTE?.benefits;
    if (!view?.verified) return null;
    const { stamps, cashback } = view.options;
    const products = stamps?.reason === 'product' ? (STORE.rewards.stamps?.rewardProductIds || []).map((id) => BY_ID.get(id)).filter(Boolean).slice(0, 6) : [];
    const prize = Boolean(stamps?.rewards && (stamps.discount > 0 || products.length));
    const cash = cashback?.discount > 0 ? cashback : null;
    return prize || cash ? { prize, prizeDiscount: stamps?.discount || 0, products, cash } : null;
  }

  /** «¡Felicidades!»: una vez por teléfono en cada compra, al llegar al pago. */
  function offerBenefits() {
    if (STEP !== 3 || BENEFIT || OFFERED === digitsOf(FORM.phone) || !checkoutDialog.open || offerDialog.open) return;
    const offer = offers();
    if (!offer) return;
    OFFERED = digitsOf(FORM.phone);
    const { prize, products, cash } = offer;
    const reward = STORE.rewards.stamps?.reward || '';
    const firstName = FORM.name.trim().split(/\s+/)[0];
    const title = `¡Felicidades${firstName ? `, ${firstName}` : ''}!`;
    const lead = prize ? `Completaste tu tarjeta y en este pedido ganaste:` : 'Tienes saldo a favor para esta compra:';
    const yes = [];
    if (prize && offer.prizeDiscount > 0) yes.push(`<button type="button" class="btn btn-main btn-wide" data-use="stamps">Sí, quiero mi premio (ahorro ${money(offer.prizeDiscount)})</button>`);
    else if (prize) yes.push(...products.map((product) => `<button type="button" class="btn btn-main btn-wide" data-use="stamps" data-prize="${product.id}">Agregar ${esc(product.name)} gratis</button>`));
    if (cash) yes.push(`<button type="button" class="btn ${prize ? 'btn-soft' : 'btn-main'} btn-wide" data-use="cashback">${prize ? `Mejor usar ${money(cash.discount)} de mi saldo` : `Sí, usar ${money(cash.discount)} ahora`}</button>`);
    offerDialog.innerHTML = `<div class="offer-art">${art('party')}${art(prize ? 'gift' : 'money')}${art('party')}</div>
      <h2>${esc(title)}</h2><p>${lead}</p><strong>${prize ? esc(reward) : money(cash.balance)}</strong>
      <p>${cash && !prize && cash.discount < cash.balance ? `En este pedido puedes usar ${money(cash.discount)}. ` : ''}${prize && cash ? `También tienes ${money(cash.balance)} de saldo; se usa un beneficio por pedido.` : '¿Lo usas ahora o lo guardas para la siguiente?'}</p>
      <div class="offer-actions">${yes.join('')}<button type="button" class="btn btn-soft btn-wide" data-use="">No, guardarlo para la siguiente</button></div>`;
    offerDialog.showModal();
  }
  function useOffer(button) {
    offerDialog.close();
    BENEFIT = button.dataset.use;
    if (!BENEFIT) return;
    const prize = BY_ID.get(Number(button.dataset.prize));
    if (prize && hasOptions(prize)) return openProduct(prize.id);
    if (prize) return addToCart({ productId: prize.id, variantId: 0, options: [], qty: 1 });
    requestQuote(0);
  }

  let quoteTimer; let quoteSeq = 0;
  function requestQuote(delay = 350) {
    clearTimeout(quoteTimer);
    if (!CART.length || PREVIEW) return;
    const seq = ++quoteSeq;
    quoteTimer = setTimeout(async () => {
      try {
        const quote = await request('/quote', orderRequest());
        if (seq !== quoteSeq) return;
        QUOTE = quote; QUOTE_ERROR = '';
      } catch (error) {
        if (seq !== quoteSeq) return;
        QUOTE = null; QUOTE_ERROR = error.message;
      }
      renderTotals();
    }, delay);
  }

  function totalsHtml(withDelivery) {
    const subtotal = QUOTE?.subtotal ?? cartSum();
    const saved = QUOTE ? round(QUOTE.lines.reduce((sum, line) => sum + Number(line.discount || 0), 0)) : 0;
    const delivery = withDelivery && activeMode() === 'delivery';
    const fee = QUOTE?.deliveryFee || 0;
    const used = withDelivery ? QUOTE?.benefits?.discount || 0 : 0;
    return `<div class="sum">${saved > 0 ? `<div class="muted"><span>Ahorras con promociones</span><span>${money(saved)}</span></div>` : ''}
      ${delivery || used ? `<div class="muted"><span>Subtotal</span><span>${money(subtotal)}</span></div>` : ''}${used ? `<div class="gain"><span>${QUOTE.benefits.used === 'stamps' ? 'Tu premio' : 'Tu saldo'}</span><span>−${money(used)}</span></div>` : ''}
      ${delivery ? `<div class="muted"><span>Envío${QUOTE?.zone ? ` (${esc(QUOTE.zone)})` : ''}</span><span>${!QUOTE ? 'Calculando' : QUOTE.pendingReview ? 'Por confirmar' : fee ? money(fee) : 'Gratis'}</span></div>` : ''}
      <div class="total"><span>Total</span><span>${money(withDelivery && QUOTE ? QUOTE.total : subtotal)}</span></div></div>`;
  }

  function renderTotals() {
    const box = checkoutDialog.querySelector('#totals');
    if (!box) return;
    box.innerHTML = totalsHtml(STEP > 1);
    showError(QUOTE_ERROR);
    const zone = checkoutDialog.querySelector('#zoneNote');
    if (zone) zone.innerHTML = zoneNote();
    const known = checkoutDialog.querySelector('#knownBox');
    if (known) known.innerHTML = knownHtml();
    if (STEP === 3) { syncBenefits(); syncPayButton(); offerBenefits(); }
  }

  function zoneNote() {
    if (FORM.lat === null) return `<b>Falta tu ubicación: la necesitamos para ${STORE.delivery.byLocation ? 'calcular el envío y ' : ''}llegar a tu puerta.</b>`;
    if (!STORE.delivery.byLocation) return 'Ubicación marcada.';
    if (!QUOTE) return 'Calculando tu envío';
    if (QUOTE.pendingReview) return 'Estás fuera de nuestra zona habitual. Te confirmamos el costo por WhatsApp.';
    return `Envío a tu zona: ${QUOTE.deliveryFee ? money(QUOTE.deliveryFee) : 'gratis'}${QUOTE.branchName ? `. Te atiende la sucursal ${esc(QUOTE.branchName)}` : ''}.`;
  }

  function showError(message) {
    const box = checkoutDialog.querySelector('#checkoutError');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
  }

  function openCheckout() {
    if (CART.length) measure('begin_checkout', CART.map(measuredItem));
    STEP = 1;
    renderCheckout();
    if (!checkoutDialog.open) checkoutDialog.showModal();
    requestQuote(0);
    refreshStatus();
  }

  // El horario pudo cambiar con la página abierta (se hizo de noche, el negocio agregó un festivo).
  async function refreshStatus() {
    if (PREVIEW) return;
    try { STORE.status = (await request('')).status; } catch {}
  }

  /** Cerrado: se avisa antes de pedirle sus datos. Devuelve true si el aviso detiene el paso. */
  function showClosed() {
    const { status } = STORE;
    const schedulable = canSchedule();
    if (status.open || (LATER && schedulable)) return false;
    const text = [status.nextOpening ? sentence(`Abrimos el ${status.nextOpening}`) : '', schedulable ? 'Si quieres, programa tu pedido para el día y la hora en que lo necesitas.' : 'Puedes seguir viendo los productos y pedir cuando abramos.'].filter(Boolean).join(' ');
    closedDialog.innerHTML = `<h2>${status.closedToday ? 'Hoy estamos cerrados' : 'Ahora estamos cerrados'}</h2>${status.closedToday && status.closedReason ? `<p><b>${esc(status.closedReason)}</b></p>` : ''}<p>${esc(text)}</p>
      ${schedulable ? '<button type="button" class="btn btn-main btn-wide" data-schedule autofocus>Programar mi pedido</button>' : ''}
      <button type="button" class="btn ${schedulable ? 'btn-soft' : 'btn-main'} btn-wide" data-keep-browsing>Seguir viendo productos</button>
      <button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`;
    closedDialog.showModal();
    return true;
  }

  const timeOptions = (day, chosen) => `<option value="">Elige la hora</option>${(day?.times || []).map((time) => `<option value="${time}" ${time === chosen ? 'selected' : ''}>${clockLabel(time)}</option>`).join('')}`;

  function whenHtml() {
    const { status } = STORE;
    if (!status.preorders) return '';
    const later = isLater();
    const days = scheduleDays();
    const [date, time] = FORM.scheduledFor.split('T');
    const chosen = days.find((day) => day.date === (date || PICKED_DAY)) || days[0];
    // La hora elegida pudo dejar de estar disponible (pasó el tiempo o cambió de sucursal).
    const valid = Boolean(chosen && chosen.date === date && chosen.times.includes(time));
    if (!valid) FORM.scheduledFor = '';
    PICKED_DAY = chosen?.date || '';
    return `<fieldset class="block"><legend>¿Para cuándo?</legend>
      ${status.open ? `<label class="choice"><input type="radio" name="when" value="now" ${later ? '' : 'checked'}><span><b>Lo antes posible</b></span></label>` : ''}
      ${days.length ? `<label class="choice"><input type="radio" name="when" value="later" ${later ? 'checked' : ''}><span><b>Programar día y hora</b>${status.open ? '' : `<small>${esc(closedTitle())}</small>`}</span></label>
      <div class="when" id="whenField" ${later ? '' : 'hidden'}>
        <label class="field"><span>Día</span><select name="scheduleDay">${days.map((day) => `<option value="${day.date}" ${day.date === PICKED_DAY ? 'selected' : ''}>${esc(day.label)}</option>`).join('')}</select></label>
        <label class="field"><span>Hora</span><select name="scheduleTime">${timeOptions(chosen, valid ? time : '')}</select></label></div>`
        : '<p class="hint">Por ahora no hay horarios libres para programar.</p>'}</fieldset>`;
  }

  function stepsHtml() {
    return `<ol class="steps">${['Tu pedido', 'Entrega', 'Pago'].map((name, index) => {
      const number = index + 1;
      return `<li class="${number === STEP ? 'now' : number < STEP ? 'done' : ''}" ${number === STEP ? 'aria-current="step"' : ''}>${number < STEP ? `<button type="button" data-step="${number}">${name}</button>` : name}</li>`;
    }).join('')}</ol>`;
  }

  let drawnStep = 0;
  function renderCheckout() {
    MAP = null;
    // Al agregar una sugerencia el panel se redibuja: se conserva por dónde iba el cliente.
    const same = drawnStep === STEP;
    const scrolled = same ? checkoutDialog.querySelector('.panel-body')?.scrollTop || 0 : 0;
    const slid = same ? checkoutDialog.querySelector('.upsell-row')?.scrollLeft || 0 : 0;
    drawnStep = STEP;
    const body = !CART.length ? emptyCartHtml() : STEP === 1 ? cartHtml() : STEP === 2 ? detailsHtml() : paymentHtml();
    const next = STEP === 1 ? 'Continuar con la entrega' : STEP === 2 ? 'Continuar al pago' : '';
    checkoutDialog.innerHTML = `<div class="panel-head"><h2>${['Tu pedido', 'Entrega', 'Pago'][STEP - 1]}</h2>${CART.length ? stepsHtml() : ''}</div>
      <div class="panel-body">${body}</div>
      ${CART.length ? `<div class="panel-foot"><p class="error" id="checkoutError" role="alert" hidden></p><div id="totals">${totalsHtml(STEP > 1)}</div>
        <button type="button" class="btn btn-main btn-wide" id="checkoutNext">${next}</button></div>` : ''}
      <button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`;
    if (checkoutDialog.querySelector('.panel-body')) checkoutDialog.querySelector('.panel-body').scrollTop = scrolled;
    if (checkoutDialog.querySelector('.upsell-row')) checkoutDialog.querySelector('.upsell-row').scrollLeft = slid;
    if (STEP === 3) syncPayButton();
    if (STEP === 2 && CART.length && activeMode() === 'delivery' && FORM.lat !== null) showMap();
  }

  const emptyCartHtml = () => `<p class="empty">Aún no agregas productos.</p><button type="button" class="btn btn-main" data-close>Ver productos</button>`;

  function cartHtml() {
    const minimum = STORE.delivery.minOrder;
    return `${CART.map((line) => `<div class="line">${photo(BY_ID.get(line.productId))}<div><b>${esc(line.name)}</b>${line.detail ? `<small>${esc(line.detail)}</small>` : ''}</div><span class="price">${money(line.unitPrice * line.qty)}</span>${stepperHtml(line)}</div>`).join('')}
      ${minimum && cartSum() < minimum ? `<p class="notice">${icon('info')}<span>El pedido mínimo es de ${money(minimum)}. Te faltan ${money(minimum - cartSum())}.</span></p>` : ''}
      ${goalHtml()}${upsellHtml()}`;
  }

  function detailsHtml() {
    const { delivery, branches, status } = STORE;
    const mode = activeMode();
    const pickups = branches.filter((branch) => branch.pickup);
    if (!pickups.some((branch) => branch.id === FORM.branchId)) FORM.branchId = pickups.length === 1 ? pickups[0].id : 0;
    const when = whenHtml();
    // Cerrado, lo primero es decidir para cuándo; abierto, es un detalle al final.
    return `${status.open ? '' : when}<div class="block"><h3>¿Quién recibe?</h3>
        <label class="field"><span>Nombre</span><input name="name" autocomplete="name" maxlength="80" value="${esc(FORM.name)}"></label>
        <label class="field"><span>Teléfono de WhatsApp</span><input name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="25" value="${esc(FORM.phone)}"></label><div id="knownBox" aria-live="polite">${knownHtml()}</div></div>
      <fieldset class="block"><legend>¿Cómo lo quieres?</legend><div class="modes">
        ${delivery.enabled ? `<label class="choice"><input type="radio" name="mode" value="delivery" ${mode === 'delivery' ? 'checked' : ''}><span><b>A domicilio</b></span></label>` : ''}
        ${delivery.pickup ? `<label class="choice"><input type="radio" name="mode" value="pickup" ${mode === 'pickup' ? 'checked' : ''}><span><b>Paso por él</b></span></label>` : ''}</div></fieldset>
      ${mode === 'delivery' ? `<div class="block"><h3>¿A dónde lo llevamos?</h3>
        <button type="button" class="btn ${FORM.lat === null ? 'btn-main' : 'btn-soft'} btn-wide" id="locate">${icon('crosshair', 'bold')} ${FORM.lat === null ? 'Usar mi ubicación' : 'Actualizar mi ubicación'}</button>
        ${FORM.lat === null ? '<p class="hint"><button type="button" class="link" id="pickOnMap">Elegir en el mapa</button></p>' : ''}
        <div id="mapBox"></div><p class="hint" id="zoneNote" aria-live="polite">${zoneNote()}</p>
        <label class="field"><span>Calle y número <em>(opcional)</em></span><input name="address" autocomplete="street-address" maxlength="220" value="${esc(FORM.address)}"></label>
        <label class="field"><span>Colonia o barrio <em>(opcional)</em></span><input name="neighborhood" autocomplete="address-level3" maxlength="120" value="${esc(FORM.neighborhood)}"></label>
        <label class="field"><span>Referencias <em>(opcional)</em></span><input name="reference" maxlength="200" placeholder="Portón negro, frente al parque" value="${esc(FORM.reference)}"></label></div>`
      : `<fieldset class="block"><legend>${pickups.length > 1 ? '¿En qué sucursal lo recoges?' : 'Lo recoges en'}</legend>${pickups.map((branch) => `<label class="choice"><input type="radio" name="branchId" value="${branch.id}" ${branch.id === FORM.branchId ? 'checked' : ''}><span><b>${esc(branch.name)}</b>${branch.address ? `<small>${esc(branch.address)}</small>` : ''}${branchClosedOn(branch.id, status.todayKey) ? '<small class="shut">Hoy está cerrada</small>' : ''}</span></label>`).join('')}</fieldset>`}
      ${status.open ? when : ''}`;
  }

  function paymentHtml() {
    const { payments } = STORE;
    if (!payments.some((payment) => payment.id === FORM.payment)) FORM.payment = payments.length === 1 ? payments[0].id : '';
    const icons = { mercadopago: 'credit-card', stripe: 'credit-card', paypal: 'paypal-logo', cash: 'money', card: 'contactless-payment', transfer: 'bank' };
    return `<fieldset class="block"><legend>¿Cómo quieres pagar?</legend>${payments.map((payment) => `<label class="choice"><input type="radio" name="payment" value="${esc(payment.id)}" ${payment.id === FORM.payment ? 'checked' : ''}><span><b>${esc(payment.label)}</b>${payment.hint ? `<small>${esc(payment.hint)}</small>` : ''}</span>${icon(icons[payment.id] || 'wallet')}</label>`).join('')}</fieldset>
      <div id="payAccounts">${payAccountsHtml()}</div><div id="benefitBox">${benefitsBoxHtml()}</div>
      <label class="field" id="cashField" ${FORM.payment === 'cash' ? '' : 'hidden'}><span>¿Con cuánto pagas? <em>(opcional, para llevarte cambio)</em></span><input name="cashTendered" inputmode="decimal" maxlength="9" value="${esc(FORM.cashTendered)}"></label>
      <label class="field"><span>Nota para tu pedido <em>(opcional)</em></span><textarea name="note" maxlength="220">${esc(FORM.note)}</textarea></label>
      <div class="block"><h3>Revisa tus datos</h3>${FORM.scheduledFor ? `<p><b>Programado: ${esc(scheduledText())}</b></p>` : ''}<p>${esc(FORM.name)}, ${esc(FORM.phone)}</p><p class="muted">${esc(activeMode() === 'delivery' ? [FORM.address, FORM.neighborhood].map((part) => part.trim()).filter(Boolean).join(', ') || 'A la ubicación que marcaste en el mapa' : `Recoges en ${STORE.branches.find((branch) => branch.id === FORM.branchId)?.name || 'sucursal'}`)}</p></div>`;
  }

  // Cuentas de la forma de pago elegida, listas para copiar antes de confirmar.
  function payAccountsHtml() {
    const payment = STORE.payments.find((item) => item.id === FORM.payment);
    if (!payment?.accounts?.length) return '';
    return `<div class="block"><h3>Datos para tu pago</h3>${accountsHtml(payment.accounts)}<p class="hint">Al confirmar te damos tu número de pedido. Manda tu comprobante por WhatsApp.</p></div>`;
  }

  function accountsHtml(accounts) {
    const isNumber = (value) => /^\+?[\d\s-]{8,}$/.test(value);
    return accounts.map((account) => `<div class="account">${(account.fields || []).map((field) => {
      const value = String(field.value);
      const number = isNumber(value);
      return `<div class="account-row ${number ? 'number' : ''}"><div><span>${esc(field.label)}</span><b>${esc(value)}</b></div><button type="button" class="copy" data-copy="${esc(number ? value.replace(/[\s-]/g, '') : value)}" aria-label="Copiar ${esc(field.label)}">${icon('copy', 'bold')} Copiar</button></div>`;
    }).join('')}</div>`).join('');
  }

  async function copyValue(button) {
    let copied = false;
    try { await navigator.clipboard.writeText(button.dataset.copy); copied = true; } catch {
      // Sin https no hay portapapeles moderno; el campo temporal va junto al botón para que funcione dentro del panel.
      const area = Object.assign(document.createElement('textarea'), { value: button.dataset.copy });
      button.after(area);
      area.select();
      copied = document.execCommand('copy');
      area.remove();
    }
    button.innerHTML = copied ? `${icon('check', 'bold')} Copiado` : 'Selecciónalo y copia';
    setTimeout(() => { button.innerHTML = `${icon('copy', 'bold')} Copiar`; }, 1800);
  }

  function syncPayButton() {
    const button = checkoutDialog.querySelector('#checkoutNext');
    const payment = STORE.payments.find((item) => item.id === FORM.payment);
    const total = QUOTE ? QUOTE.total : cartSum();
    button.disabled = BUSY || PREVIEW;
    button.textContent = PREVIEW ? 'Vista previa: aquí se confirma el pedido' : BUSY ? 'Enviando tu pedido' : payment?.online ? `Ir a pagar ${money(total)}` : 'Confirmar pedido';
  }

  // Mapa (Leaflet) sólo cuando se necesita.
  let MAP = null; let leaflet = null;
  function loadLeaflet() {
    leaflet ||= new Promise((resolve, reject) => {
      const style = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css' });
      const script = Object.assign(document.createElement('script'), { src: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', onload: () => resolve(window.L), onerror: () => { leaflet = null; reject(new Error('mapa')); } });
      document.head.append(style, script);
    });
    return leaflet;
  }

  async function showMap(center = null, zoom = 12) {
    const box = checkoutDialog.querySelector('#mapBox');
    if (!box) return;
    try {
      const L = await loadLeaflet();
      if (!box.isConnected) return;
      if (!MAP) {
        box.innerHTML = '<div class="map" id="map"></div><p class="hint">Toca el mapa justo donde está tu puerta. También puedes mover el marcador.</p>';
        const view = L.map(box.firstElementChild, { attributionControl: true }).setView(center || [FORM.lat, FORM.lng], center ? zoom : 16);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(view);
        const marker = L.marker(center || [FORM.lat, FORM.lng], { draggable: true, alt: 'Tu ubicación', icon: L.divIcon({ className: 'pin', html: icon('map-pin', 'fill'), iconSize: [40, 40], iconAnchor: [20, 38] }) });
        // Sin ubicación no hay marcador: uno en el centro haría creer que ya quedó marcada.
        if (FORM.lat !== null) marker.addTo(view);
        marker.on('dragend', () => { const at = marker.getLatLng(); setLocation(at.lat, at.lng); });
        view.on('click', (event) => { marker.setLatLng(event.latlng).addTo(view); setLocation(event.latlng.lat, event.latlng.lng); });
        MAP = { view, marker };
        setTimeout(() => view.invalidateSize(), 320);
      } else if (FORM.lat !== null) { MAP.view.setView([FORM.lat, FORM.lng], 16); MAP.marker.setLatLng([FORM.lat, FORM.lng]).addTo(MAP.view); }
    } catch { box.innerHTML = `<p class="hint">${FORM.lat === null ? 'No pudimos cargar el mapa. Toca «Usar mi ubicación».' : 'No pudimos mostrar el mapa, pero tu ubicación quedó marcada.'}</p>`; }
  }

  function setLocation(lat, lng) {
    FORM.lat = Number(lat.toFixed(6)); FORM.lng = Number(lng.toFixed(6));
    QUOTE = null;
    const button = checkoutDialog.querySelector('#locate');
    if (button) {
      button.classList.replace('btn-main', 'btn-soft');
      button.innerHTML = `${icon('crosshair', 'bold')} Actualizar mi ubicación`;
    }
    renderTotals();
    requestQuote(200);
  }

  function locate() {
    const button = checkoutDialog.querySelector('#locate');
    if (!navigator.geolocation) return showError('Tu navegador no comparte la ubicación. Elígela en el mapa.');
    button.disabled = true;
    showError('');
    navigator.geolocation.getCurrentPosition((position) => {
      button.disabled = false;
      setLocation(position.coords.latitude, position.coords.longitude);
      showMap();
    }, () => { button.disabled = false; showError('No pudimos leer tu ubicación. Dale permiso al navegador o elígela en el mapa.'); }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  }

  // Sin permiso de ubicación: el mapa abre en la zona del negocio o, si no hay, en todo el país.
  function pickOnMap() {
    if (STORE.delivery.center) return showMap(STORE.delivery.center);
    showMap([23.6, -102.5], 5);
  }

  function validateDetails() {
    if (FORM.name.trim().length < 2) return ['name', 'Escribe tu nombre'];
    if (FORM.phone.replace(/\D/g, '').length < 7) return ['phone', 'Escribe tu teléfono con lada'];
    if (activeMode() === 'delivery' && FORM.lat === null) return ['location', 'Marca tu ubicación para continuar: toca «Usar mi ubicación» o elígela en el mapa'];
    if (activeMode() === 'pickup' && !FORM.branchId) return ['branchId', 'Elige la sucursal donde recoges'];
    if (!STORE.status.open && !canSchedule()) return ['', `${closedTitle()}.${STORE.status.nextOpening ? ` ${sentence(`Abrimos ${STORE.status.nextOpening}`)}` : ''}`];
    if (isLater() && !FORM.scheduledFor) return ['scheduleTime', 'Elige el día y la hora de tu pedido'];
    if (!isLater() && activeMode() === 'pickup' && branchClosedOn(FORM.branchId, STORE.status.todayKey)) return ['branchId', `Hoy esa sucursal está cerrada. Elige otra${canSchedule() ? ' o programa tu pedido' : ''}.`];
    return null;
  }

  function nextStep() {
    if (QUOTE_ERROR) { requestQuote(0); return showError(QUOTE_ERROR); }
    if (STEP === 1) {
      if (showClosed()) return;
      const minimum = STORE.delivery.minOrder;
      const subtotal = QUOTE?.subtotal ?? cartSum();
      if (minimum && subtotal < minimum) return showError(`El pedido mínimo es de ${money(minimum)}`);
    }
    if (STEP === 2) {
      const problem = validateDetails();
      if (problem) { showError(problem[1]); if (problem[0]) checkoutDialog.querySelector(problem[0] === 'location' ? '#locate' : `[name="${problem[0]}"]`)?.focus(); return; }
      remember('customer', { name: FORM.name, phone: FORM.phone, mode: FORM.mode, address: FORM.address, neighborhood: FORM.neighborhood, reference: FORM.reference, branchId: FORM.branchId, lat: FORM.lat, lng: FORM.lng });
    }
    if (STEP === 3) return submitOrder();
    STEP += 1;
    renderCheckout();
    checkoutDialog.querySelector('.panel-body').scrollTop = 0;
    requestQuote(0);
  }

  /** Misma compra = misma clave, para que un reintento por mala señal no genere dos pedidos. */
  function requestIdFor(body) {
    const fingerprint = JSON.stringify({ ...body, expectedTotal: undefined });
    const saved = recall('attempt', null);
    if (saved?.fingerprint === fingerprint && Date.now() - saved.at < 30 * 60 * 1000) return saved.id;
    const bytes = crypto.getRandomValues(new Uint8Array(18));
    const id = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    remember('attempt', { fingerprint, id, at: Date.now() });
    return id;
  }

  async function submitOrder() {
    if (BUSY || PREVIEW) return;
    if (!FORM.payment) return showError('Elige cómo quieres pagar');
    if (!QUOTE || (QUOTE.benefits && QUOTE.benefits.used !== BENEFIT)) { requestQuote(0); return showError('Estamos calculando tu total. Intenta en un segundo.'); }
    const body = {
      ...orderRequest(), name: FORM.name, phone: FORM.phone, phoneCountry: STORE.business.country, neighborhood: FORM.neighborhood, reference: FORM.reference,
      branchId: FORM.branchId, payment: FORM.payment, cashTendered: FORM.payment === 'cash' ? Number(String(FORM.cashTendered).replace(/[^\d.]/g, '')) || undefined : undefined,
      note: FORM.note, scheduledFor: FORM.scheduledFor || undefined, expectedTotal: QUOTE.total, attribution: marketing()?.attribution(),
    };
    const bought = CART.map(measuredItem);
    measure('add_payment_info', bought, { paymentType: FORM.payment });
    BUSY = true; showError(''); syncPayButton();
    try {
      const result = await request('/checkout', { ...body, requestId: requestIdFor(body) });
      rememberPurchase(result.token, bought);
      if (result.redirectUrl) { location.assign(result.redirectUrl); return; }
      finishPurchase();
      checkoutDialog.close();
      const [path, state] = orderPath(result.token);
      history.pushState(state, '', path);
      page = location.pathname + location.search;
      await showOrder(result.token, { justPlaced: true });
    } catch (error) {
      if (error.code === 'PROVIDER_ERROR') remember('attempt', null);
      if (error.code === 'TOTAL_CHANGED') requestQuote(0);
      if (error.code === 'BENEFIT_CHANGED') { BENEFIT = ''; remember('attempt', null); requestQuote(0); }
      if (error.code === 'STORE_CLOSED' || error.code === 'BRANCH_CLOSED') {
        // Se regresa a elegir cuándo, con el horario recién leído.
        await refreshStatus();
        BUSY = false; STEP = 2; renderCheckout(); showError(error.message);
        return;
      }
      BUSY = false; syncPayButton(); showError(error.message);
      return;
    }
    BUSY = false;
  }

  function finishPurchase() {
    CART = []; QUOTE = null;
    remember('cart', null); remember('attempt', null);
    FORM.note = ''; FORM.cashTendered = ''; FORM.scheduledFor = '';
    LATER = false; PICKED_DAY = ''; BENEFIT = ''; PROOF = ''; OFFERED = ''; MY_CARD = null;
  }

  // ───────── Después de comprar ─────────
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let ORDER_TOKEN = '';

  async function showOrder(token, { justPlaced = false } = {}) {
    ORDER_TOKEN = token;
    document.body.classList.remove('has-cart-bar');
    scrollTo(0, 0);
    const cancelled = new URLSearchParams(location.search).get('pago') === 'cancelado';
    if (!justPlaced) app.innerHTML = '<div class="loading" role="status"><span class="spinner"></span><span>Buscando tu pedido</span></div>';
    let order = null;
    // El proveedor puede tardar unos segundos en confirmar; se pregunta un rato y luego queda un botón.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try { order = await request(`/checkout/${token}`); } catch (error) {
        if (error.status === 404) { app.innerHTML = orderShell('No encontramos ese pedido', '<p>La liga puede estar incompleta.</p>'); return; }
        if (attempt === 11) { app.innerHTML = orderShell('No pudimos consultar tu pedido', `<p>${esc(error.message)}</p>`, '<button type="button" class="btn btn-main" data-refresh-order>Intentar de nuevo</button>'); return; }
      }
      if (ORDER_TOKEN !== token) return;
      if (order && (order.state !== 'pending' || cancelled)) break;
      if (order) app.innerHTML = orderShell('Confirmando tu pago', '<p role="status">Esto toma unos segundos. No cierres esta página.</p>', order.payUrl && attempt > 2 ? `<a class="btn btn-soft" href="${esc(order.payUrl)}">Volver a la página de pago</a>` : '');
      await sleep(4000);
    }
    renderOrder(order, cancelled);
    if (order.state !== 'completed') return;
    // El pedido ya se entregó: este dispositivo queda reconocido para usar sus beneficios.
    const buyer = recall('customer', null)?.phone;
    if (order.benefits?.card && buyer) remember('tarjeta', { phone: buyer, token: order.benefits.card });
    measurePurchase(order, token);
    if (!justPlaced && recall('attempt', null)) finishPurchase();
    const opened = `${token}:wa`;
    if (order.whatsappUrl && STORE?.whatsapp.autoOpen && !sessionStorage.getItem(opened) && (justPlaced || order.payment.online)) {
      sessionStorage.setItem(opened, '1');
      setTimeout(() => { matchMedia('(pointer: coarse)').matches ? location.assign(order.whatsappUrl) : window.open(order.whatsappUrl, '_blank', 'noopener'); }, 700);
    }
  }

  const orderShell = (title, body, actions = '') => `<main class="order"><h1>${esc(title)}</h1>${body}<div class="actions">${actions}<a class="btn btn-soft" href="/tienda/${esc(slug)}">Volver a la tienda</a></div></main>`;

  // La liga de WhatsApp lleva nombre y dirección; con Google activo se abre por botón para que no quede como «clic saliente».
  let ORDER_WHATSAPP = '';
  function whatsappOrderButton(url) {
    ORDER_WHATSAPP = url;
    const label = `${icon('whatsapp-logo', 'fill')} Enviar pedido por WhatsApp`;
    return marketing()?.active ? `<button type="button" class="btn btn-wa" data-wa-order>${label}</button>` : `<a class="btn btn-wa" href="${esc(url)}" target="_blank" rel="noopener">${label}</a>`;
  }

  function renderOrder(order, cancelled) {
    const retry = order.payUrl ? `<a class="btn btn-main" href="${esc(order.payUrl)}">Intentar el pago otra vez</a>` : '';
    if (order.state === 'review') { app.innerHTML = orderShell('Estamos revisando tu pago', '<p>Recibimos un pago con un monto distinto al del pedido. El negocio lo está revisando y se comunicará contigo.</p>'); return; }
    if (order.state !== 'completed') {
      remember('attempt', null);
      app.innerHTML = cancelled || order.state === 'rejected' || order.state === 'failed'
        ? orderShell('El pago no se completó', '<p>No se registró ningún pedido. Tus productos siguen en el carrito para que elijas otra forma de pago.</p>', retry)
        : orderShell('Tu pago sigue en proceso', '<p>Aún no recibimos la confirmación. En cuanto llegue, tu pedido se registra solo.</p>', `<button type="button" class="btn btn-main" data-refresh-order>Revisar otra vez</button>${order.payUrl ? `<a class="btn btn-soft" href="${esc(order.payUrl)}">Volver a la página de pago</a>` : ''}`);
      return;
    }
    const pickup = order.mode === 'pickup';
    app.innerHTML = `<main class="order"><h1>Recibimos tu pedido ${order.orderId}</h1>
      <p>${order.scheduledForLabel ? sentence(`Lo tendremos para el ${esc(order.scheduledForLabel)}`) : pickup ? `Te esperamos en ${esc(order.branchName)}.` : `Lo llevamos a ${order.address ? esc(order.address) : 'la ubicación que marcaste'}.`}${order.whatsappUrl ? '' : ' El negocio se comunicará contigo para confirmarlo.'}</p>
      ${order.whatsappUrl ? `<section class="send-step"><h2>Último paso: envíalo por WhatsApp</h2><p>Toca el botón verde y, ya en WhatsApp, dale «Enviar». Así el negocio te confirma.</p>${whatsappOrderButton(order.whatsappUrl)}</section>` : ''}
      ${order.accounts.length ? `<section class="receipt"><h2>Datos para tu pago</h2>${accountsHtml(order.accounts)}<p class="hint">Escribe «Pedido ${order.orderId}» en el concepto y manda tu comprobante por WhatsApp.</p></section>` : ''}
      <section class="receipt"><h2>Resumen</h2>${order.items.map((item) => `<div class="receipt-line"><span>${item.qty} × ${esc(item.name)}${item.options ? `<small>${esc(item.options)}</small>` : ''}</span><span>${money(item.total)}</span></div>`).join('')}
        <div class="sum">${order.benefits?.discount ? `<div class="gain"><span>Tus beneficios</span><span>−${money(order.benefits.discount)}</span></div>` : ''}${order.mode === 'delivery' ? `<div class="muted"><span>Envío</span><span>${order.deliveryPendingReview ? 'Por confirmar' : order.deliveryFee ? money(order.deliveryFee) : 'Gratis'}</span></div>` : ''}
        <div class="total"><span>${order.payment.paid ? 'Pagado' : 'Total'}</span><span>${money(order.total)}</span></div>
        <div class="muted"><span>Forma de pago</span><span>${esc(order.payment.label)}</span></div>${order.orderStatusLabel ? `<div class="muted"><span>Estado</span><span>${esc(order.orderStatusLabel)}</span></div>` : ''}</div>
        ${order.benefits?.earn ? `<p class="earn">${art('gift')}<span>${order.benefits.card ? 'Con este pedido ganaste' : 'Cuando lo recibas ganas'} <b>${esc(order.benefits.earn)}</b>.</span></p>` : ''}</section>
      ${order.invoice ? `<section class="receipt"><h2>¿Necesitas factura?</h2><p>Podrás solicitarla cuando el negocio registre tu pedido en caja, con estos datos:</p><dl style="margin-top:10px"><dt>Ticket</dt><dd>${order.invoice.ticket}</dd><dt>Código</dt><dd>${esc(order.invoice.code)}</dd></dl><p class="hint"><a class="link" href="${esc(order.invoice.url)}" target="_blank" rel="noopener">Ir a facturación</a></p></section>` : ''}
      ${order.benefits?.link ? `<section class="card-link">${art(STORE?.rewards?.stamps?.icon || 'gift')}<div><h2>Tu tarjeta de beneficios</h2><p>Ahí ves cómo van ${[STORE?.rewards?.stamps && 'tus sellos', STORE?.rewards?.cashback && 'tu cashback'].filter(Boolean).join(' y ') || 'tus beneficios'}. La liga también va en tu resumen de WhatsApp.</p></div><a class="btn btn-main" href="${esc(order.benefits.link)}">Ver mi tarjeta</a></section>` : ''}
      <div class="actions"><a class="btn btn-soft" href="/tienda/${esc(slug)}">Seguir comprando</a></div></main>`;
  }

  // ───────── Eventos ─────────
  // Lleva la sección justo debajo del encabezado fijo.
  let jumping = 0;
  function showSection(id, behavior = 'smooth') {
    const section = document.getElementById(id);
    if (!section) return;
    const top = document.querySelector('.top');
    const position = () => section.getBoundingClientRect().top + scrollY - (top?.offsetHeight || 0);
    // Si el destino queda abajo, el encabezado se encoge antes de medir para no pasarse.
    if (top && position() > 460) top.classList.add('compact');
    clearTimeout(jumping);
    jumping = setTimeout(() => { jumping = 0; trackTabs(); }, 1200);
    if (section.classList.contains('shelf')) setActiveTab(id);
    scrollTo({ top: position(), behavior });
  }

  function goToProducts(link) {
    const [kind, id] = String(link || '').split(':');
    if (kind === 'product') return openProduct(id);
    showSection(kind === 'category' && document.getElementById(`cat-${id}`) ? `cat-${id}` : 'productos');
  }

  document.addEventListener('click', (event) => {
    const hit = (selector) => event.target.closest(selector);
    let button;
    if ((button = hit('[data-close]'))) return button.closest('dialog').close();
    if (event.target.matches('dialog')) return event.target.close();
    if ((button = hit('[data-copy]'))) return copyValue(button);
    if ((button = hit('#tabs a'))) {
      event.preventDefault();
      const id = button.hash.slice(1);
      // Con una búsqueda abierta las categorías no están en pantalla: primero se vuelve al catálogo.
      if (SEARCH) { SEARCH = ''; document.getElementById('search').value = ''; refreshProducts(); }
      return showSection(id);
    }
    if ((button = hit('[data-add]'))) { addToCart({ productId: Number(button.dataset.add), variantId: 0, options: [], qty: 1 }); document.querySelector(`[data-action-for="${button.dataset.add}"] [data-more]`)?.focus(); return; }
    if ((button = hit('[data-less]'))) return changeQty(button.dataset.less, -1);
    if ((button = hit('[data-more]'))) return changeQty(button.dataset.more, 1);
    if ((button = hit('[data-upsell]'))) {
      const product = BY_ID.get(Number(button.dataset.upsell));
      if (hasOptions(product)) return openProduct(product.id, { suggested: true });
      addToCart({ productId: product.id, variantId: 0, options: [], qty: 1, suggested: true });
      return toast(`${product.name} ya está en tu pedido`);
    }
    if ((button = hit('[data-open]'))) return openProduct(button.dataset.open);
    if ((button = hit('[data-pick]'))) { PICK.qty = Math.min(99, Math.max(1, PICK.qty + Number(button.dataset.pick))); return syncPick(); }
    if (hit('#pickAdd')) return confirmPick();
    if (hit('[data-cart]')) return openCheckout();
    if ((button = hit('[data-step]'))) { STEP = Number(button.dataset.step); BENEFIT = ''; renderCheckout(); return requestQuote(0); }
    if (hit('[data-rewards]')) return openRewards();
    if ((button = hit('[data-use]'))) return useOffer(button);
    if (hit('#proveCard')) return proveInCheckout();
    if (hit('#checkoutNext')) return nextStep();
    if (hit('[data-schedule]')) { closedDialog.close(); LATER = true; return nextStep(); }
    if (hit('[data-keep-browsing]')) { closedDialog.close(); return checkoutDialog.close(); }
    if (hit('#locate')) return locate();
    if ((button = hit('#pickOnMap'))) { button.parentElement.remove(); return pickOnMap(); }
    if ((button = hit('[data-link]'))) return goToProducts(button.dataset.link);
    if (hit('[data-clear-search]')) { SEARCH = ''; document.getElementById('search').value = ''; return refreshProducts(); }
    if (hit('[data-refresh-order]')) return showOrder(ORDER_TOKEN);
    if (hit('[data-wa-order]')) return matchMedia('(pointer: coarse)').matches ? location.assign(ORDER_WHATSAPP) : window.open(ORDER_WHATSAPP, '_blank', 'noopener');
    if (hit('[data-policies]')) { textDialog.innerHTML = `<h2>Políticas de compra</h2><p>${esc(STORE.policies)}</p><button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`; return textDialog.showModal(); }
    const menu = document.getElementById('bubbleMenu');
    if (menu && (!hit('#bubbleMenu') || hit('a'))) toggleBubble(Boolean(hit('#bubbleToggle')) && menu.hidden);
  });

  function toggleBubble(open) {
    document.getElementById('bubbleMenu').hidden = !open;
    document.getElementById('bubbleToggle').setAttribute('aria-expanded', String(open));
  }
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || document.getElementById('bubbleMenu')?.hidden !== false) return;
    toggleBubble(false);
    document.getElementById('bubbleToggle').focus();
  });

  function refreshProducts() {
    document.getElementById('productos').innerHTML = productsHtml();
    spyTabs();
  }

  let searchTimer;
  document.addEventListener('input', (event) => {
    const { target } = event;
    if (target.id === 'search') {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        const before = SEARCH;
        SEARCH = target.value.trim();
        refreshProducts();
        if (SEARCH && !before) document.getElementById('productos').scrollIntoView({ behavior: 'auto' });
      }, 160);
      return;
    }
    if (target.closest('#productDialog')) return syncPick();
    if (!target.closest('#checkoutDialog')) return;
    if (target.name === 'mode') { FORM.mode = target.value; QUOTE = null; renderCheckout(); checkoutDialog.querySelector(`[name="mode"][value="${target.value}"]`).focus(); return requestQuote(0); }
    if (target.name === 'when') { LATER = target.value === 'later'; checkoutDialog.querySelector('#whenField')?.toggleAttribute('hidden', !LATER); if (!LATER) FORM.scheduledFor = ''; return showError(''); }
    if (target.name === 'scheduleDay') {
      const times = checkoutDialog.querySelector('[name="scheduleTime"]');
      const day = scheduleDays().find((item) => item.date === target.value);
      const time = day?.times.includes(times.value) ? times.value : '';
      PICKED_DAY = target.value;
      FORM.scheduledFor = time ? `${PICKED_DAY}T${time}` : '';
      times.innerHTML = timeOptions(day, time);
      return showError('');
    }
    if (target.name === 'scheduleTime') { FORM.scheduledFor = target.value ? `${PICKED_DAY}T${target.value}` : ''; return showError(''); }
    // Cada sucursal puede cerrar días distintos: la lista de días se vuelve a armar.
    if (target.name === 'branchId') { FORM.branchId = Number(target.value); renderCheckout(); checkoutDialog.querySelector(`[name="branchId"][value="${target.value}"]`)?.focus(); return showError(''); }
    if (target.name === 'proof') { PROOF = target.value; return; }
    if (target.name === 'benefit') { BENEFIT = target.value; return requestQuote(0); }
    if (target.name === 'phone' && STORE.rewards) {
      // Otro teléfono es otro cliente: lo elegido con el anterior no aplica.
      FORM.phone = target.value; BENEFIT = ''; showError('');
      if (QUOTE) QUOTE = { ...QUOTE, benefits: null };
      checkoutDialog.querySelector('#knownBox').innerHTML = '';
      return phoneReady() ? requestQuote(500) : undefined;
    }
    if (target.name in FORM) { FORM[target.name] = target.value; showError(''); }
    if (target.name === 'payment') { checkoutDialog.querySelector('#cashField').hidden = FORM.payment !== 'cash'; checkoutDialog.querySelector('#payAccounts').innerHTML = payAccountsHtml(); syncPayButton(); }
  });
  document.addEventListener('submit', (event) => {
    event.preventDefault();
    if (event.target.id !== 'cardForm') return;
    const data = new FormData(event.target);
    event.target.querySelector('[type=submit]').disabled = true;
    // Se guarda lo escrito por si hay que repetir el formulario con un error.
    FORM.phone = String(data.get('cardPhone') || '');
    loadCard({ phone: FORM.phone, order: String(data.get('cardOrder') || '') });
  });

  // Una foto que ya no existe se cambia por la inicial del producto.
  document.addEventListener('error', (event) => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement)) return;
    if (image.dataset.initial !== undefined) image.outerHTML = `<span class="blank" aria-hidden="true">${esc(image.dataset.initial)}</span>`;
    else if (image.closest('.brand')) image.remove();
  }, true);

  // Al bajar las burbujas siguen a la vista; en pantallas chicas sólo se reducen un poco (store.css).
  window.addEventListener('scroll', () => {
    const top = document.querySelector('.top');
    if (!top || jumping) return;
    if (scrollY > 460) top.classList.add('compact');
    else if (scrollY < 220) top.classList.remove('compact');
    trackTabs();
  }, { passive: true });

  // Al volver de WhatsApp se actualiza el estado del pedido, sin consultar en segundo plano.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !ORDER_TOKEN) return;
    try { const order = await request(`/checkout/${ORDER_TOKEN}`); if (order.state === 'completed') renderOrder(order, false); } catch {}
  });
  // Atrás y adelante entre la tienda y un pedido recargan; un cambio de «#sección» no.
  let page = location.pathname + location.search;
  window.addEventListener('popstate', () => { if (location.pathname + location.search !== page) location.reload(); });

  // ───────── Arranque ─────────
  function useStore(store) {
    STORE = store;
    BY_ID = new Map(store.products.map((product) => [product.id, product]));
    applyTheme();
  }

  function showPrivacy(privacy) {
    textDialog.innerHTML = `<h2>Aviso de privacidad y cookies</h2><p>${esc(privacy)}</p><button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`;
    textDialog.showModal();
  }

  // «Cómo pedir», una sola vez por visita: al recargar o volver a la carta ya no estorba.
  function showWelcome() {
    const welcome = STORE.welcome;
    const key = `tienda:${slug}:bienvenida`;
    if (!welcome) return;
    try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch {}
    welcomeDialog.innerHTML = `<h2>${esc(welcome.title)}</h2>
      <ol>${welcome.steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>
      <button type="button" class="btn btn-main btn-wide" data-close autofocus>${esc(welcome.button)}</button>
      <button type="button" class="close" data-close aria-label="Cerrar">${icon('x', 'bold')}</button>`;
    welcomeDialog.showModal();
  }

  async function start() {
    if (PREVIEW) {
      window.addEventListener('message', (event) => {
        if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== 'store-preview') return;
        const top = scrollY;
        useStore(event.data.store);
        CART = CART.map(resolveLine).filter(Boolean);
        renderPage();
        scrollTo({ top, behavior: 'instant' });
      });
      window.parent.postMessage({ type: 'store-preview-ready' }, location.origin);
      return;
    }
    const token = query.get('pedido') || (query.get('compra') && history.state?.pedido) || '';
    try { useStore(await request('')); } catch (error) {
      if (!token) { app.innerHTML = `<main class="order"><h1>${error.status === 404 ? 'Esta tienda no está disponible' : 'No pudimos abrir la tienda'}</h1><p>${esc(error.status === 404 ? 'Puede que el negocio la haya pausado. Vuelve a intentar más tarde.' : error.message)}</p></main>`; return; }
    }
    if (STORE?.tracking) {
      // La dirección se limpia antes de cargar cualquier píxel.
      const { metaPixelId, ga4Id, adsId } = STORE.tracking;
      if (query.get('pedido') && (metaPixelId || ga4Id || adsId)) {
        const rest = new URLSearchParams(location.search);
        rest.delete('pedido');
        rest.set('compra', '1');
        history.replaceState({ pedido: token }, '', `/tienda/${slug}?${rest}`);
        page = location.pathname + location.search;
      }
      marketing()?.init(STORE.tracking, { showPrivacy });
    }
    if (token) return showOrder(token);
    Object.assign(FORM, recall('customer', {}));
    restoreCart();
    renderPage();
    // Una liga directa a una categoría (…#cat-6): el contenido llega después que la página.
    if (location.hash) showSection(location.hash.slice(1), 'instant');
    showWelcome();
  }
  start();
})();
