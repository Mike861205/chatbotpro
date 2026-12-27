/* ===== Tienda web: configuración de la página pública /tienda/:slug ===== */
(() => {
  const TABS = [
    ['resumen', 'Resumen', 'ph-gauge', '#2563eb'], ['pedidos', 'Pedidos', 'ph-receipt', '#0f766e'], ['diseno', 'Diseño', 'ph-paint-brush', '#d6336c'], ['contenido', 'Contenido', 'ph-text-aa', '#7c3aed'],
    ['productos', 'Productos', 'ph-hamburger', '#e8590c'], ['venta', 'Vender más', 'ph-trend-up', '#c27c00'],
    ['entrega', 'Entrega y WhatsApp', 'ph-moped', '#0b8f6a'], ['horario', 'Horario', 'ph-clock', '#b45309'], ['pagos', 'Pagos', 'ph-credit-card', '#0e7c99'],
    ['publicidad', 'Publicidad', 'ph-megaphone', '#4f46e5'],
  ];
  const PALETTES = {
    brand: ['De tu marca', []], rainbow: ['Arcoíris', ['#e5383b', '#f77f00', '#f4b400', '#2b9348', '#0096c7', '#5a4fcf']],
    neon: ['Neón', ['#ff2bd6', '#00e5ff', '#39ff14', '#ffe600', '#ff7a00', '#9d4dff']], pastel: ['Pastel', ['#ff9aa2', '#ffc48c', '#f6e58d', '#a8e6a1', '#8fd8f2', '#bdb2ff']],
    fire: ['Fuego', ['#d00000', '#e85d04', '#faa307', '#dc2f02', '#f48c06']], ocean: ['Océano', ['#0077b6', '#00a896', '#4361ee', '#048a81', '#3a86ff']],
  };
  const MENU_STYLES = { pills: 'Sencillo', solid: 'Colores', neon: 'Neón', glow: 'Esplendor', bubbles: 'Burbujas con foto', underline: 'Subrayado' };
  const look = (theme, color, style, palette, glow, background, layout = 'grid', emojis = true) => ({ theme, color, layout, menu: { style, palette, emojis }, effects: { glow, background } });
  const TEMPLATES = [
    ['Neón nocturno', 'Oscuro, luces de colores', look('noche', '#ff2bd6', 'neon', 'neon', true, 'aurora')],
    ['Fiesta', 'Todo color, comida rápida', look('antojo', '#ff5a1f', 'solid', 'rainbow', false, 'dots')],
    ['Fuego', 'Oscuro con brillo cálido', look('noche', '#f5a300', 'glow', 'fire', true, 'aurora')],
    ['Historias', 'Categorías en burbujas con foto', look('mercado', '', 'bubbles', 'rainbow', true, 'plain')],
    ['Océano', 'Fresco y luminoso', look('mercado', '#0077b6', 'glow', 'ocean', false, 'aurora')],
    ['Elegante', 'Sobrio, fotos altas', look('boutique', '#2f5d50', 'underline', 'brand', false, 'plain', 'grid', false)],
  ];
  const EMOJIS = ['🍗', '🍔', '🍟', '🍕', '🌮', '🌯', '🌭', '🍖', '🥖', '🍣', '🦐', '🥗', '🍜', '🍳', '🍺', '☕', '🧃', '🥤', '🍨', '🍰', '🥐', '🥫', '🎁', '🔥', '⭐', '🛍️', '👕', '👟', '🛋️', '💊', '🐾', '💐'];
  const THEMES = {
    mercado: ['Mercado', 'Claro y amable. Va bien con casi todo.'],
    antojo: ['Antojo', 'Letras gorditas y contornos marcados. Comida rápida y postres.'],
    boutique: ['Boutique', 'Elegante, con fotos altas. Ropa, regalos y belleza.'],
    noche: ['Noche', 'Fondo oscuro con tu color. Bares, alitas y tecnología.'],
  };
  const ICON_NAMES = { moped: 'Envío', clock: 'Reloj', 'shield-check': 'Seguridad', 'credit-card': 'Pago', leaf: 'Fresco', heart: 'Corazón', star: 'Estrella', gift: 'Regalo', package: 'Paquete', storefront: 'Tienda', 'whatsapp-logo': 'WhatsApp', fire: 'Fuego' };
  const PROVIDERS = {
    mercadopago: {
      name: 'Mercado Pago', text: 'Tarjetas y saldo de Mercado Pago.', url: 'https://www.mercadopago.com/developers/panel/app',
      steps: ['Entra a Tus integraciones con la cuenta donde quieres recibir el dinero.', 'Crea una aplicación de tipo Checkout Pro (o abre la que ya tengas).', 'En Credenciales de producción copia el Access Token y pégalo aquí.'],
      fields: [['accessToken', 'Access Token', 'APP_USR-…']],
      hook: {
        intro: 'No es obligatorio: en cada cobro ya le mandamos esta dirección a Mercado Pago. Dala de alta si quieres un respaldo.',
        steps: ['Abre tu aplicación en Mercado Pago y entra a <b>Configuración de webhooks</b>, pestaña <b>Producción</b>.', 'Pega la dirección en <b>URL de producción</b>.', 'En <b>Otros eventos</b> marca sólo <b>Pagos (legacy)</b>: es el aviso de los cobros con Checkout Pro. Deja lo demás sin marcar.', 'Guarda. No necesitas copiar la firma secreta.'],
      },
    },
    stripe: {
      name: 'Stripe', text: 'Crédito y débito. Al cliente le aparece como «Tarjeta en línea».', url: 'https://dashboard.stripe.com/apikeys',
      steps: ['Entra a Desarrolladores, Claves de API.', 'Copia la Clave secreta y pégala aquí.'],
      fields: [['secretKey', 'Clave secreta', 'sk_live_…']],
      hook: { steps: ['Entra a <b>Desarrolladores</b>, <b>Webhooks</b>, y agrega un destino.', 'Pega la dirección como URL del destino.', 'Elige sólo el evento <b>checkout.session.completed</b> y guarda.'] },
    },
    paypal: {
      name: 'PayPal', text: 'Cuenta de PayPal o tarjeta.', url: 'https://developer.paypal.com/dashboard/applications/live',
      steps: ['Entra a Apps & Credentials con tu cuenta Business, en modo Live.', 'Crea una app y copia su Client ID y su Secret.'],
      fields: [['clientId', 'Client ID', ''], ['clientSecret', 'Secret', '']],
      hook: { steps: ['Abre tu app en PayPal y busca <b>Webhooks</b>, <b>Add Webhook</b>.', 'Pega la dirección como Webhook URL.', 'Marca <b>Checkout order approved</b> y <b>Payment capture completed</b>, y guarda.'] },
    },
  };
  const STATUS = { completed: ['Pagado', 'ok'], pending: ['Esperando pago', 'wait'], creating: ['Sin terminar', 'wait'], rejected: ['No se completó', 'off'], failed: ['No se abrió el pago', 'off'], review: ['Revisar monto', 'bad'] };

  let STATE = null; let DRAFT = null; let SAVED = ''; let TAB = 'resumen'; let CHECKOUTS = null; let PRODUCT_SEARCH = ''; let UPSELL_SEARCH = ''; const OPEN = new Set(); let SAVING = false; let bound = false;
  const el = (id) => document.getElementById(id);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  // El horario y los días cerrados son del negocio, no del diseño: viajan aparte de la configuración.
  let HOURS = null;
  const dirty = () => Boolean(DRAFT) && JSON.stringify([DRAFT, HOURS]) !== SAVED;
  const publicUrl = () => `${location.origin}${STATE.path}`;
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const target = (path) => (path.startsWith('hours.') ? [HOURS, path.slice(6)] : [DRAFT, path]);
  const read = (path) => { const [root, rest] = target(path); return rest.split('.').reduce((value, key) => value?.[key], root); };
  function write(path, value) {
    const [root, rest] = target(path);
    const keys = rest.split('.');
    const last = keys.pop();
    const node = keys.reduce((parent, key) => (parent[key] ??= {}), root);
    node[last] = value;
  }
  // Los WhatsApp se guardan sólo con dígitos; en pantalla llevan + para que se vea la lada.
  function withPlus(config) {
    const copy = clone(config);
    const plus = (value) => (/^\d+$/.test(value || '') ? `+${value}` : value || '');
    copy.whatsapp.number = plus(copy.whatsapp.number);
    for (const branch of STATE.branches) copy.branches[branch.id] ??= { whatsapp: '', pickup: true };
    for (const branch of Object.values(copy.branches)) branch.whatsapp = plus(branch.whatsapp);
    return copy;
  }

  function adopt(state) {
    STATE = state;
    DRAFT = withPlus(state.config);
    HOURS = clone(state.availability);
    SAVED = JSON.stringify([DRAFT, HOURS]);
  }

  // ───────── Controles ─────────
  const input = (path, label, { type = 'text', max = 120, placeholder = '', hint = '', step = '' } = {}) => `<label class="field ws-field"><span>${label}</span><input type="${type}" data-path="${path}" ${type === 'number' ? `min="0" step="${step || '0.01'}" inputmode="decimal"` : `maxlength="${max}"`} placeholder="${esc(placeholder)}" value="${esc(type === 'number' ? read(path) || '' : read(path) ?? '')}">${hint ? `<small class="hint">${hint}</small>` : ''}</label>`;
  const area = (path, label, { max = 1200, rows = 4, placeholder = '' } = {}) => `<label class="field ws-field"><span>${label}</span><textarea data-path="${path}" maxlength="${max}" rows="${rows}" placeholder="${esc(placeholder)}">${esc(read(path) ?? '')}</textarea></label>`;
  const toggle = (path, title, text, icon, { disabled = false } = {}) => `<div class="toggle-row"><div class="t-info"><i class="ph-bold ${icon}"></i><div><b>${title}</b><span>${text}</span></div></div><label class="switch"><input type="checkbox" data-path="${path}" aria-label="${esc(title)}" ${read(path) ? 'checked' : ''} ${disabled ? 'disabled' : ''}><span class="track"></span></label></div>`;
  const choices = (path, options) => `<div class="segmented">${options.map(([value, label]) => `<button type="button" data-set="${path}" data-value="${value}" class="${String(read(path)) === value ? 'on' : ''}">${label}</button>`).join('')}</div>`;
  const card = (title, icon, body, note = '') => `<div class="card ws-card"><h3><i class="ph-bold ${icon}"></i> ${title}</h3>${note ? `<p class="ws-note">${note}</p>` : ''}${body}</div>`;

  // ───────── Pestañas ─────────
  function resumenTab() {
    const { checklist, stats } = STATE;
    const live = STATE.config.enabled;
    const missing = checklist.filter((item) => item.blocking && !item.ok);
    return `<div class="card ws-card ws-publish ${live ? 'live' : ''}">
        <div><h3>${live ? 'Tu tienda está publicada' : 'Tu tienda aún no está publicada'}</h3>
        <p class="ws-note">${live ? 'Cualquiera con la liga puede comprar.' : missing.length ? `Antes de publicarla falta: ${missing.map((item) => item.label.toLowerCase()).join(', ')}.` : 'Ya tiene lo necesario para vender. Dale una última mirada a la vista previa y publícala.'}</p></div>
        <button type="button" class="btn ${live ? 'btn-ghost' : 'btn-primary'}" id="wsPublish">${live ? '<i class="ph-bold ph-pause"></i> Pausar tienda' : '<i class="ph-bold ph-rocket-launch"></i> Publicar tienda'}</button>
      </div>
      ${card('Comparte tu tienda', 'ph-share-network', `<div class="ws-share"><img src="/api/web-store/qr.png" alt="Código QR de tu tienda" width="132" height="132"><div><div class="ws-link">${esc(publicUrl())}</div><div class="ws-actions"><button type="button" class="btn btn-primary" data-copy="${esc(publicUrl())}"><i class="ph-bold ph-copy"></i> Copiar liga</button>${live ? `<a class="btn btn-ghost" href="${esc(STATE.path)}" target="_blank" rel="noopener"><i class="ph-bold ph-arrow-square-out"></i> Abrir</a>` : ''}<button type="button" class="btn btn-ghost" id="wsPosterOpen"><i class="ph-bold ph-qr-code"></i> Descargar QR</button></div><p class="hint">Pégala en tu Instagram, Facebook y perfil de WhatsApp. «Descargar QR» arma un cartel con tu logo para imprimir en mesas, mostrador o volantes.</p></div></div>`)}
      ${card('Lista para vender', 'ph-list-checks', `<ul class="ws-check">${checklist.map((item) => `<li class="${item.ok ? 'ok' : item.blocking ? 'bad' : 'tip'}"><i class="ph-fill ${item.ok ? 'ph-check-circle' : item.blocking ? 'ph-warning-circle' : 'ph-lightbulb'}"></i><div><b>${esc(item.label)}</b>${item.ok ? '' : `<span>${esc(item.help)}</span>`}</div></li>`).join('')}</ul>`)}
      <div class="ws-tiles">${[['ph-receipt', 'Pedidos en 30 días', stats.orders, '#2563eb', '#4f8bff'], ['ph-money', 'Vendido', fmtMoney(stats.sales), '#0b8f6a', '#21b58a'], ['ph-basket', 'Ticket promedio', fmtMoney(stats.orders ? stats.sales / stats.orders : 0), '#7c3aed', '#a46bff'], ['ph-trend-up', 'Extra por sugerencias', fmtMoney(stats.suggested), '#c2410c', '#f59f00']].map(([icon, label, value, from, to]) => `<div class="ws-tile" style="--a:${from};--b:${to}"><i class="ph-fill ${icon}"></i><b>${value}</b><span>${label}</span></div>`).join('')}</div>
      <div class="ws-actions"><button type="button" class="btn btn-ghost" data-tab="pedidos"><i class="ph-bold ph-receipt"></i> Ver todos los pedidos de la tienda</button></div>`;
  }

  function pedidosTab() {
    return `${window.WebStoreOrders.html(STATE.branches)}
      ${card('Intentos recientes y pagos sin terminar', 'ph-shopping-bag', `<div id="wsCheckouts">${checkoutsHtml()}</div>`, 'Los últimos 25. Aquí puedes verificar un pago en línea que no se terminó.')}`;
  }

  function checkoutsHtml() {
    if (!CHECKOUTS) return '<p class="hint">Cargando</p>';
    if (!CHECKOUTS.length) return '<p class="hint">Aún no hay pedidos de la tienda.</p>';
    return `<div class="ws-orders">${CHECKOUTS.map((row) => {
      const [label, tone] = row.online ? STATUS[row.status] || [row.status, 'wait'] : ['Paga al recibir', 'ok'];
      const canVerify = row.online && !row.orderId && ['pending', 'rejected', 'review'].includes(row.status);
      return `<div class="ws-order"><div><b>${row.orderId ? `Pedido ${row.orderId}` : 'Sin pedido'}</b><span>${esc(row.customer)}, ${esc(new Date(row.createdAt).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short', timeZone: ME?.tenant?.timezone || undefined }))}</span></div><div><b>${fmtMoney(row.amount)}</b><span>${esc(row.payment)}</span></div><span class="ws-pill ${tone}">${label}</span>${canVerify ? `<button type="button" class="btn btn-ghost" data-verify="${row.id}">Verificar pago</button>` : ''}${row.error && !row.orderId ? `<p class="hint">${esc(row.error)}</p>` : ''}</div>`;
    }).join('')}</div>`;
  }

  const toneList = (palette, color) => (PALETTES[palette]?.[1].length ? PALETTES[palette][1] : [color]);
  const businessColor = () => ME?.tenant?.primaryColor || ME?.tenant?.primary_color || '#ff6b35';
  const chips = (style, palette, color, labels) => `<span class="ws-chips ws-chips-${style}">${labels.map((label, index) => `<i style="--c:${esc(toneList(palette, color)[index % toneList(palette, color).length])}">${label}</i>`).join('')}</span>`;
  const isTemplate = (preset) => DRAFT.theme === preset.theme && DRAFT.color === preset.color && DRAFT.menu.style === preset.menu.style && DRAFT.menu.palette === preset.menu.palette && DRAFT.effects.glow === preset.effects.glow && DRAFT.effects.background === preset.effects.background;

  function templatesHtml() {
    return `<div class="ws-templates">${TEMPLATES.map(([name, text, preset], index) => {
      const color = preset.color || businessColor();
      return `<button type="button" class="ws-template ${isTemplate(preset) ? 'on' : ''}" data-template="${index}" aria-pressed="${isTemplate(preset)}">
        <span class="ws-mock ws-mock-${preset.theme} ${preset.effects.glow ? 'glow' : ''}" style="--c:${esc(color)}">${chips(preset.menu.style, preset.menu.palette, color, ['', '', '', ''])}<em></em><span><u></u><u></u><u></u></span></span>
        <strong>${name}</strong><small>${text}</small></button>`;
    }).join('')}</div>`;
  }

  function disenoTab() {
    const own = Boolean(DRAFT.color);
    const color = DRAFT.color || businessColor();
    return `${card('Plantillas', 'ph-magic-wand', templatesHtml(), 'Un toque cambia colores, menú, fondo y brillo. Después puedes ajustar cada cosa.')}
      ${card('Menú de categorías', 'ph-squares-four', `<div class="ws-styles">${Object.entries(MENU_STYLES).map(([id, name]) => `<button type="button" class="ws-style ${DRAFT.menu.style === id ? 'on' : ''}" data-set="menu.style" data-value="${id}" aria-pressed="${DRAFT.menu.style === id}">${chips(id, DRAFT.menu.palette, color, id === 'bubbles' ? ['🍗', '🍔', '🥤'] : ['Alitas', 'Bebidas'])}<strong>${name}</strong></button>`).join('')}</div>
        <div class="field ws-field"><span>Colores del menú</span><div class="ws-palettes">${Object.entries(PALETTES).map(([id, [name, tones]]) => `<button type="button" class="ws-palette ${DRAFT.menu.palette === id ? 'on' : ''}" data-set="menu.palette" data-value="${id}" aria-pressed="${DRAFT.menu.palette === id}"><span>${(tones.length ? tones.slice(0, 5) : [color]).map((tone) => `<i style="background:${esc(tone)}"></i>`).join('')}</span>${name}</button>`).join('')}</div></div>
        ${toggle('menu.emojis', 'Iconos en las categorías', 'Cada categoría lleva su emoji; lo cambias en Productos', 'ph-smiley')}`)}
      ${card('Brillo y fondo', 'ph-sparkle', `${toggle('effects.glow', 'Esplendor', 'Botones y fotos con resplandor, y el botón de WhatsApp late', 'ph-sparkle')}<div class="field ws-field"><span>Fondo de la página</span>${choices('effects.background', [['plain', 'Liso'], ['aurora', 'Aurora de colores'], ['dots', 'Puntitos']])}</div>`)}
      ${card('Estilo de letra y formas', 'ph-swatches', `<div class="ws-themes">${Object.entries(THEMES).map(([id, [name, text]]) => `<button type="button" class="ws-theme ${DRAFT.theme === id ? 'on' : ''}" data-set="theme" data-value="${id}" aria-pressed="${DRAFT.theme === id}"><span class="ws-swatch ws-${id}" style="--c:${esc(color)}"><b>Aa</b><i></i></span><strong>${name}</strong><small>${text}</small></button>`).join('')}</div>`)}
      ${card('Color y acomodo', 'ph-palette', `<div class="ws-color"><input type="color" id="wsColor" value="${esc(color)}" aria-label="Color de la tienda"><div><b>${own ? 'Color propio de la tienda' : 'Color de tu negocio'}</b><span>El texto se ajusta solo para que siempre se lea.</span></div>${own ? '<button type="button" class="btn btn-ghost" id="wsColorReset">Usar el de mi negocio</button>' : ''}</div><div class="field ws-field"><span>Productos</span>${choices('layout', [['grid', 'En cuadrícula, fotos grandes'], ['list', 'En lista, más compacta']])}</div>`, 'El logo se toma de Mi negocio.')}
      ${card('Portada', 'ph-image-square', `${input('hero.title', 'Título', { max: 90, placeholder: 'Si lo dejas vacío usamos el nombre de tu negocio' })}${input('hero.subtitle', 'Texto', { max: 180, placeholder: 'Qué vendes y por qué pedirte a ti' })}${input('hero.button', 'Botón', { max: 28, placeholder: 'Ver productos' })}`)}
      ${card('Banners', 'ph-images', `<div class="field ws-field"><span>Cómo se muestran</span>${choices('effects.banner', [['crop', 'Llenan la portada'], ['full', 'Imagen completa, sin recortar']])}</div>${DRAFT.banners.map(bannerHtml).join('')}${DRAFT.banners.length < 6 ? `<label class="ws-upload"><input type="file" accept="image/png,image/jpeg,image/webp" data-upload="banner"><i class="ph-bold ph-upload-simple"></i><span><b>Subir banner</b><small>Horizontal, de preferencia 1920 × 730. JPG, PNG o WebP.</small></span></label>` : ''}`, 'Hasta 6 imágenes que se van turnando. Si tu imagen ya trae letras, activa «Sólo la imagen» y usa «Imagen completa».')}
      ${card('Aviso superior', 'ph-megaphone', `${toggle('announcement.enabled', 'Mostrar aviso', 'Una franja arriba de todo', 'ph-megaphone')}${input('announcement.text', 'Texto del aviso', { max: 140, placeholder: 'Hoy envío gratis en pedidos desde $300' })}`)}`;
  }

  function bannerHtml(banner, index) {
    const path = `banners.${index}`;
    const option = (value, label) => `<option value="${esc(value)}" ${banner.link === value ? 'selected' : ''}>${esc(label)}</option>`;
    return `<div class="ws-banner"><div class="ws-banner-img"><img src="${esc(banner.image)}" alt=""><div>${index ? `<button type="button" class="btn btn-ghost btn-icon" data-banner-up="${index}" aria-label="Mover antes"><i class="ph-bold ph-arrow-up"></i></button>` : ''}<button type="button" class="btn btn-danger btn-icon" data-banner-remove="${index}" aria-label="Quitar banner"><i class="ph-bold ph-trash"></i></button></div></div>
      ${toggle(`${path}.plain`, 'Sólo la imagen', 'Sin título ni botón encima', 'ph-image')}
      <div class="ws-two">${banner.plain ? '' : `${input(`${path}.title`, 'Título (opcional)', { max: 80 })}${input(`${path}.subtitle`, 'Texto (opcional)', { max: 140 })}${input(`${path}.button`, 'Botón (opcional)', { max: 28 })}`}
      <label class="field ws-field"><span>Al tocarlo lleva a</span><select data-path="${path}.link">${option('', 'Todos los productos')}<optgroup label="Categorías">${STATE.categories.filter((category) => category.id).map((category) => option(`category:${category.id}`, category.name)).join('')}</optgroup><optgroup label="Productos">${STATE.products.slice(0, 400).map((product) => option(`product:${product.id}`, product.name)).join('')}</optgroup></select></label></div></div>`;
  }

  function welcomeCard() {
    const defaults = STATE.welcomeDefaults;
    const field = (key, label, max) => input(`welcome.${key}`, label, { max, placeholder: defaults[key] });
    return card('Aviso de bienvenida', 'ph-hand-waving', `${toggle('welcome.enabled', 'Mostrar al entrar', 'Una ventana con los pasos para pedir', 'ph-hand-waving')}${field('title', 'Título', 60)}${field('step1', 'Paso 1', 120)}${field('step2', 'Paso 2', 120)}${field('step3', 'Paso 3', 120)}${field('button', 'Texto del botón', 28)}`, 'Tu cliente lo ve una vez al abrir tu liga. Lo que dejes vacío usa el texto que se ve en gris.');
  }

  function contenidoTab() {
    return `${welcomeCard()}
      ${card('Ventajas de comprarte', 'ph-seal-check', `${DRAFT.benefits.map((benefit, index) => `<div class="ws-benefit"><label class="field ws-field"><span>Icono</span><select data-path="benefits.${index}.icon">${STATE.options.icons.map((name) => `<option value="${name}" ${benefit.icon === name ? 'selected' : ''}>${ICON_NAMES[name] || name}</option>`).join('')}</select></label>${input(`benefits.${index}.title`, 'Título', { max: 40 })}${input(`benefits.${index}.text`, 'Texto', { max: 90 })}<button type="button" class="btn btn-danger btn-icon" data-benefit-remove="${index}" aria-label="Quitar"><i class="ph-bold ph-trash"></i></button></div>`).join('')}${DRAFT.benefits.length < 4 ? '<button type="button" class="btn btn-ghost" id="wsAddBenefit"><i class="ph-bold ph-plus"></i> Agregar ventaja</button>' : ''}`, 'Si no agregas ninguna mostramos tus formas de entrega, tu horario y tus formas de pago.')}
      ${card('Nosotros', 'ph-storefront', `${input('about.title', 'Título', { max: 80, placeholder: 'Nosotros' })}${area('about.text', 'Tu historia', { placeholder: 'Quiénes son, desde cuándo y qué los hace distintos' })}
        ${DRAFT.about.image ? `<div class="ws-banner-img"><img src="${esc(DRAFT.about.image)}" alt=""><div><button type="button" class="btn btn-danger btn-icon" id="wsAboutRemove" aria-label="Quitar foto"><i class="ph-bold ph-trash"></i></button></div></div>` : '<label class="ws-upload"><input type="file" accept="image/png,image/jpeg,image/webp" data-upload="about"><i class="ph-bold ph-upload-simple"></i><span><b>Subir foto</b><small>Tu local, tu equipo o tu producto estrella.</small></span></label>'}`)}
      ${card('Contacto y redes', 'ph-at', `<div class="ws-two">${input('contact.phone', 'Teléfono', { max: 30 })}${input('contact.email', 'Correo', { type: 'email' })}${input('contact.instagram', 'Instagram', { placeholder: '@minegocio' })}${input('contact.facebook', 'Facebook', { placeholder: 'facebook.com/minegocio', max: 300 })}${input('contact.tiktok', 'TikTok', { placeholder: '@minegocio' })}${input('contact.youtube', 'YouTube', { placeholder: '@minegocio' })}${input('contact.x', 'X', { placeholder: '@minegocio' })}</div>`)}
      ${card('Qué se muestra', 'ph-eye', `${toggle('sections.featured', 'Los favoritos', 'Los productos que marques con estrella, al inicio', 'ph-star')}${toggle('sections.branches', 'Dónde estamos', 'Sucursales con dirección y cómo llegar', 'ph-map-pin')}${toggle('sections.hours', 'Horario', 'El que tienes en Mi negocio', 'ph-clock')}${toggle('sections.invoice', 'Facturación', STATE.invoicing ? 'Liga a tu portal para que el cliente facture su compra' : 'Aparece cuando actives Facturación MX en tu cuenta', 'ph-receipt')}`)}
      ${card('Políticas de compra', 'ph-file-text', area('policies', 'Envíos, cambios y devoluciones', { max: 3000, rows: 6 }))}
      ${card('Buscadores y redes', 'ph-magnifying-glass', `${input('seo.title', 'Título de la página', { max: 70 })}${input('seo.description', 'Descripción', { max: 160 })}`, 'Es lo que se ve en Google y al compartir tu liga por WhatsApp.')}`;
  }

  const fold = (value) => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  function orderedCategories() {
    const rank = new Map(DRAFT.categoryOrder.map((id, index) => [id, index]));
    return STATE.categories.map((category, index) => ({ category, position: category.id ? rank.get(category.id) ?? rank.size + index : Infinity }))
      .sort((a, b) => a.position - b.position).map((entry) => entry.category);
  }
  const thumb = (image) => (image ? `<img src="${esc(image)}" alt="" loading="lazy">` : '<span class="ws-noimg"><i class="ph-bold ph-image"></i></span>');

  function productosTab() {
    return card('Qué vendes en la tienda', 'ph-hamburger', `<input type="search" id="wsProductSearch" placeholder="Buscar producto en todas las categorías" value="${esc(PRODUCT_SEARCH)}" aria-label="Buscar producto"><div id="wsProducts">${productsHtml()}</div>`, 'Apaga una categoría completa o entra a ella para elegir productos. Precios, fotos y promociones se toman de Productos. Lo que ocultes sigue en tu chatbot y en caja.');
  }

  function productRow(product) {
    const hidden = DRAFT.hidden.includes(product.id); const star = DRAFT.featured.includes(product.id);
    return `<div class="ws-product ${hidden ? 'off' : ''}">${thumb(product.image)}<div><b>${esc(product.name)}</b><span>${fmtMoney(product.price)}${product.image ? '' : ', sin foto'}</span></div><button type="button" class="ws-star ${star ? 'on' : ''}" data-star="${product.id}" aria-pressed="${star}" aria-label="Destacar ${esc(product.name)}" ${hidden ? 'disabled' : ''}><i class="ph-${star ? 'fill' : 'bold'} ph-star"></i></button><label class="switch"><input type="checkbox" data-show="${product.id}" aria-label="Vender ${esc(product.name)} en la tienda" ${hidden ? '' : 'checked'}><span class="track"></span></label></div>`;
  }

  function productsHtml() {
    if (!STATE.products.length) return '<p class="hint">Agrega tus productos en el módulo Productos.</p>';
    const search = fold(PRODUCT_SEARCH.trim());
    const categories = orderedCategories();
    const colors = PALETTES.rainbow[1];
    const off = STATE.products.filter((product) => DRAFT.hidden.includes(product.id) || DRAFT.categories[product.categoryId]?.hidden).length;
    const groups = categories.map((category, index) => {
      const all = STATE.products.filter((product) => (category.id ? product.categoryId === category.id : !categories.some((item) => item.id && item.id === product.categoryId)));
      const rows = search ? all.filter((product) => fold(product.name).includes(search)) : all;
      if (!rows.length) return '';
      const chosen = DRAFT.categories[category.id] || {};
      const open = Boolean(search) || OPEN.has(category.id);
      const selling = chosen.hidden ? 0 : all.filter((product) => !DRAFT.hidden.includes(product.id)).length;
      const emoji = category.id ? `<select class="ws-emoji" data-path="categories.${category.id}.emoji" aria-label="Icono de ${esc(category.name)}"><option value="">${category.emoji}</option>${EMOJIS.map((item) => `<option value="${item}" ${chosen.emoji === item ? 'selected' : ''}>${item}</option>`).join('')}</select>` : `<span class="ws-emoji">${category.emoji}</span>`;
      return `<section class="ws-cat ${chosen.hidden ? 'off' : ''} ${open ? 'open' : ''}" style="--c:${colors[index % colors.length]}"><header>${emoji}
        <button type="button" class="ws-cat-name" data-cat-open="${category.id}" aria-expanded="${open}"><span><b>${esc(category.name)}</b><small>${selling} de ${all.length} a la venta</small></span><i class="ph-bold ph-caret-${open ? 'up' : 'down'}"></i></button>
        ${category.id && !search ? `<span class="ws-cat-move"><button type="button" data-cat-move="${category.id}" data-step="-1" aria-label="Subir ${esc(category.name)}" ${index === 0 ? 'disabled' : ''}><i class="ph-bold ph-arrow-up"></i></button><button type="button" data-cat-move="${category.id}" data-step="1" aria-label="Bajar ${esc(category.name)}" ${!categories[index + 1]?.id ? 'disabled' : ''}><i class="ph-bold ph-arrow-down"></i></button></span>` : ''}
        ${category.id ? `<label class="switch"><input type="checkbox" data-cat-show="${category.id}" aria-label="Mostrar la categoría ${esc(category.name)}" ${chosen.hidden ? '' : 'checked'}><span class="track"></span></label>` : ''}</header>
        ${open ? `<div class="ws-cat-body">${rows.map(productRow).join('')}</div>` : ''}</section>`;
    }).join('');
    return `<p class="hint">${STATE.products.length - off} de ${STATE.products.length} a la venta. El orden de las categorías es el del menú de tu tienda.</p>${groups || '<p class="hint">Ningún producto con ese nombre.</p>'}`;
  }

  function pickerHtml() {
    const byId = new Map(STATE.products.map((product) => [product.id, product]));
    const chosen = DRAFT.upsell.products.map((id) => byId.get(id)).filter(Boolean);
    const search = fold(UPSELL_SEARCH.trim());
    const found = STATE.products.filter((product) => !DRAFT.upsell.products.includes(product.id) && fold(product.name).includes(search)).slice(0, 8);
    return `<div class="ws-chosen">${chosen.length ? chosen.map((product) => `<button type="button" data-offer-remove="${product.id}" aria-label="Quitar ${esc(product.name)}">${esc(product.name)} <i class="ph-bold ph-x"></i></button>`).join('') : '<p class="hint">Aún no eliges ninguno.</p>'}</div>
      ${found.map((product) => `<div class="ws-product">${thumb(product.image)}<div><b>${esc(product.name)}</b><span>${fmtMoney(product.price)}</span></div><button type="button" class="btn btn-ghost" data-offer-add="${product.id}"><i class="ph-bold ph-plus"></i> Sugerir</button></div>`).join('') || '<p class="hint">Ningún producto con ese nombre.</p>'}`;
  }

  function ventaTab() {
    const { upsell } = DRAFT;
    const byId = new Map(STATE.products.map((product) => [product.id, product]));
    const combos = STATE.combos.filter(([a, b]) => byId.has(a) && byId.has(b));
    return `${card('Venta inteligente', 'ph-magic-wand', `${toggle('upsell.enabled', 'Sugerir productos al comprar', 'Antes de pagar, la tienda ofrece algo más', 'ph-trend-up')}
        ${upsell.enabled ? `<div class="field ws-field"><span>¿Qué se sugiere?</span>${choices('upsell.mode', [['auto', 'Automático'], ['manual', 'Lo que yo elija'], ['both', 'Ambos']])}<small class="hint">Automático usa lo que tus clientes compran junto en los últimos 90 días, y completa con bebidas, extras y postres.</small></div>
        ${input('upsell.title', 'Título en el carrito', { max: 60, placeholder: '¿Le agregas algo más?' })}
        <div class="field ws-field"><span>Cuántos se muestran</span>${choices('upsell.limit', [['3', '3'], ['6', '6'], ['9', '9']])}</div>
        ${toggle('upsell.inProduct', 'Acompáñalo con', 'Al abrir un producto ofrece hasta 3 complementos con una casilla', 'ph-check-square')}
        ${toggle('upsell.goal', 'Meta de envío gratis', DRAFT.delivery.freeFrom ? `Barra «te faltan…» hasta llegar a ${fmtMoney(DRAFT.delivery.freeFrom)}` : 'Pon un monto en Entrega y WhatsApp, «Envío gratis desde»', 'ph-moped')}` : ''}`)}
      ${upsell.enabled && upsell.mode !== 'auto' ? card('Tus recomendados', 'ph-star', `<input type="search" id="wsUpsellSearch" placeholder="Buscar producto para recomendar" value="${esc(UPSELL_SEARCH)}" aria-label="Buscar producto para recomendar"><div id="wsPicker">${pickerHtml()}</div>`, 'Salen primero y en este orden. Conviene que sean baratos y fáciles de agregar.') : ''}
      ${card('Lo que tus clientes compran junto', 'ph-intersect', combos.length ? `<div class="ws-combos">${combos.map(([a, b, count]) => `<div><span>${esc(byId.get(a).name)}</span><i class="ph-bold ph-plus"></i><span>${esc(byId.get(b).name)}</span><em>${count} veces</em></div>`).join('')}</div>` : '<p class="hint">Todavía no hay suficientes pedidos para encontrar combinaciones.</p>', 'Sirve para armar combos y promociones en el módulo Promociones.')}`;
  }

  function entregaTab() {
    const { branches, deliveryByLocation, deliveryByDistance, zones } = STATE;
    const byBranch = DRAFT.whatsapp.mode === 'branch';
    return `${card('WhatsApp de pedidos', 'ph-whatsapp-logo', `<div class="field ws-field"><span>¿A dónde llegan los pedidos?</span>${choices('whatsapp.mode', [['general', 'Un solo número'], ['branch', 'Al de cada sucursal']])}</div>
        ${input('whatsapp.number', byBranch ? 'Número general' : 'Número', { max: 30, type: 'tel', placeholder: STATE.whatsapp ? `+${STATE.whatsapp}` : '+52 624 123 4567', hint: byBranch ? 'Se usa cuando la sucursal no tiene número o el envío no cae en ninguna.' : 'Con lada. Vacío usa el de Mi negocio.' })}
        ${byBranch ? branches.length ? branches.map((branch) => input(`branches.${branch.id}.whatsapp`, esc(branch.name), { max: 30, type: 'tel', placeholder: 'Usa el general' })).join('') : '<p class="hint">Agrega tus sucursales en Mi negocio para ponerles número.</p>' : ''}
        ${toggle('whatsapp.autoOpen', 'Abrir WhatsApp al confirmar', 'El cliente sólo toca enviar; el resumen ya va escrito', 'ph-paper-plane-tilt')}
        ${toggle('whatsapp.bubble', 'Burbuja de WhatsApp', 'Botón flotante para dudas en toda la tienda', 'ph-chat-circle-dots')}
        ${input('whatsapp.greeting', 'Saludo de bienvenida', { max: 200, placeholder: STATE.whatsappDefaults.greeting, hint: 'Lo ve el cliente en tu tienda al tocar la burbuja. Vacío usa el saludo automático.' })}
        ${input('whatsapp.message', 'Mensaje que manda el cliente', { max: 160, placeholder: STATE.whatsappDefaults.message, hint: 'Ya va escrito al abrir WhatsApp; el cliente sólo toca enviar. Vacío usa el automático.' })}`, 'El pedido también queda en Pedidos, aunque el cliente no mande el mensaje.')}
      ${card('Envío a domicilio', 'ph-moped', `${toggle('delivery.enabled', 'Hacemos envíos', deliveryByLocation ? `El costo sale de ${deliveryByDistance ? 'tu tabla de costos por km' : zones ? 'tus zonas de reparto' : 'tus tarifas de envío'} en Mi chatbot` : 'Aún no tienes zonas de reparto: se cobra el costo fijo de abajo', 'ph-moped')}
        <div class="ws-two">${deliveryByLocation ? '' : input('delivery.flatFee', 'Costo fijo de envío', { type: 'number' })}${input('delivery.freeFrom', 'Envío gratis desde', { type: 'number', hint: 'Vacío: sin envío gratis' })}${input('delivery.minOrder', 'Pedido mínimo', { type: 'number', hint: 'Aplica a envío y a recoger' })}</div>${input('delivery.note', 'Nota de envío', { max: 160, placeholder: 'Entregamos en 40 a 60 minutos' })}`)}
      ${card('Recoger en sucursal', 'ph-storefront', `${toggle('delivery.pickup', 'Pueden pasar por su pedido', branches.length ? 'El cliente elige la sucursal' : 'Necesitas al menos una sucursal activa en Mi negocio', 'ph-storefront')}${DRAFT.delivery.pickup ? branches.map((branch) => toggle(`branches.${branch.id}.pickup`, esc(branch.name), esc(branch.address || 'Sin dirección'), 'ph-map-pin')).join('') : ''}`)}
      ${card('Horario', 'ph-clock', `<p class="ws-note">${STATE.hoursEnabled ? 'La tienda respeta tu horario de atención. Cámbialo en la pestaña «Horario».' : 'La tienda recibe pedidos a toda hora. Para cerrarla fuera de horario activa el horario semanal en la pestaña «Horario».'}</p>`)}`;
  }

  function pagosTab() {
    const online = STATE.providers.map((provider) => providerHtml(provider)).join('');
    return `${card('Cobro en línea', 'ph-credit-card', online, 'El dinero llega directo a tu cuenta. El cliente paga en la página segura de cada proveedor y el pedido entra hasta que el pago se confirma. Las devoluciones se hacen desde el panel del proveedor. En caja y reportes cuentan como transferencia, con el nombre del proveedor.')}
      ${card('Pago al recibir', 'ph-hand-coins', `${toggle('payments.cash', 'Efectivo', 'Le preguntamos con cuánto paga para llevar cambio', 'ph-money')}${toggle('payments.card', 'Tarjeta al recibir', 'Con tu terminal al entregar', 'ph-contactless-payment')}${toggle('payments.transfer', 'Transferencia', STATE.bankAccounts ? 'Al confirmar ve tus datos bancarios' : 'Agrega tus cuentas en Mi chatbot para que las vea al confirmar', 'ph-bank')}${STATE.customMethods.length ? toggle('payments.custom', 'Tus otros medios', esc(STATE.customMethods.join(', ')), 'ph-wallet') : ''}`)}`;
  }

  function providerHtml(provider) {
    const info = PROVIDERS[provider.id];
    if (!provider.supported) return `<div class="ws-provider off"><div class="ws-provider-head"><div><b>${info.name}</b><span>No cobra en ${esc(STATE.currency)}, la moneda de tu negocio.</span></div></div></div>`;
    const connected = provider.configured;
    const form = STATE.canEditPayments ? `<details ${connected ? '' : 'data-connect'}><summary>${connected ? 'Cambiar cuenta' : 'Conectar'}</summary><form data-connect-form="${provider.id}" autocomplete="off"><ol>${info.steps.map((step) => `<li>${step}</li>`).join('')}</ol><p><a href="${info.url}" target="_blank" rel="noopener">Abrir panel de ${info.name}</a></p>
        ${info.fields.map(([key, label, placeholder]) => `<label class="field ws-field"><span>${label}</span><input type="password" name="${key}" autocomplete="new-password" spellcheck="false" placeholder="${placeholder}" required></label>`).join('')}
        ${provider.id === 'paypal' ? '<label class="ws-inline"><input type="checkbox" name="sandbox"> Son llaves de prueba (Sandbox)</label>' : ''}
        <button type="submit" class="btn btn-primary">Probar y conectar</button></form></details>` : '<p class="hint">Sólo el dueño puede conectar cuentas de cobro.</p>';
    const hookUrl = `${location.origin}/api/store/${STATE.path.split('/').pop()}/webhook/${provider.id}`;
    const webhook = connected && info.hook ? `<details class="ws-hook" open><summary>Webhook (aviso automático, opcional)</summary>
        <p class="hint">${info.hook.intro || 'Confirmamos cada pago aunque no configures esto. Con el webhook es inmediato incluso cuando el cliente cierra la página.'}</p>
        <div class="ws-link">${esc(hookUrl)}</div><button type="button" class="btn btn-ghost" data-copy="${esc(hookUrl)}">Copiar dirección</button>
        <ol>${info.hook.steps.map((step) => `<li>${step}</li>`).join('')}</ol><p><a href="${info.url}" target="_blank" rel="noopener">Abrir panel de ${info.name}</a></p></details>` : '';
    return `<div class="ws-provider ${connected ? 'on' : ''}"><div class="ws-provider-head"><div><b>${info.name}</b><span>${connected ? `Conectado${provider.account ? `: ${esc(provider.account)}` : ''}, termina en ${esc(provider.ending)}` : info.text}</span></div>${connected && provider.test ? '<span class="ws-pill wait">Modo de prueba</span>' : ''}${connected ? `<label class="switch"><input type="checkbox" data-path="payments.${provider.id}" aria-label="Cobrar con ${info.name}" ${read(`payments.${provider.id}`) ? 'checked' : ''}><span class="track"></span></label>` : ''}</div>${form}${webhook}${connected && STATE.canEditPayments ? `<button type="button" class="ws-text-btn" data-disconnect="${provider.id}">Desconectar</button>` : ''}</div>`;
  }

  // ───────── Publicidad y medición ─────────
  const AD_SOURCES = { instagram: ['Instagram', 'paid_social'], facebook: ['Facebook', 'paid_social'], google: ['Google', 'cpc'], tiktok: ['TikTok', 'paid_social'], whatsapp: ['WhatsApp', 'message'] };
  let AD = { source: 'instagram', campaign: '' };
  function adLink() {
    const campaign = fold(AD.campaign.trim()).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return `${publicUrl()}?utm_source=${AD.source}&utm_medium=${AD_SOURCES[AD.source][1]}${campaign ? `&utm_campaign=${campaign}` : ''}`;
  }

  function publicidadTab() {
    const tracking = DRAFT.tracking;
    const on = tracking.metaPixelId || tracking.ga4Id || tracking.adsId;
    const guide = (title, steps, url, link) => `<details class="ws-guide"><summary>${title}</summary><ol>${steps.map((step) => `<li>${step}</li>`).join('')}</ol><p><a href="${url}" target="_blank" rel="noopener">${link}</a></p></details>`;
    return `${card('Facebook e Instagram (píxel de Meta)', 'ph-meta-logo', `${input('tracking.metaPixelId', 'ID del píxel (conjunto de datos)', { max: 20, placeholder: '123456789012345' })}${guide('¿Dónde lo encuentro?', ['Entra al Administrador de eventos de Meta.', 'Conecta un origen de datos de tipo Web (píxel) o abre el que ya tienes.', 'Copia el número «ID del conjunto de datos» y pégalo aquí.', 'No actives las «coincidencias avanzadas automáticas» si no lo avisas en tu aviso de privacidad.'], 'https://business.facebook.com/events_manager2', 'Abrir el Administrador de eventos')}`, 'El mismo píxel sirve para tus anuncios de Facebook e Instagram.')}
      ${card('Google', 'ph-google-logo', `${input('tracking.ga4Id', 'Google Analytics 4 (ID de medición)', { max: 20, placeholder: 'G-XXXXXXXXXX' })}<div class="ws-two">${input('tracking.adsId', 'Google Ads (ID de conversión)', { max: 20, placeholder: 'AW-123456789' })}${input('tracking.adsLabel', 'Etiqueta de la conversión «Compra»', { max: 40, placeholder: 'AbCdEfGhIj' })}</div>${guide('¿Dónde los encuentro?', ['Analytics: Administrar › Flujos de datos › tu sitio web › «ID de medición».', 'Google Ads: Objetivos › Conversiones › crea una conversión de tipo Compra en un sitio web.', 'En «Usar la etiqueta de Google» verás algo como AW-123456789/AbCdEfGhIj: la primera parte es el ID y la segunda la etiqueta.'], 'https://ads.google.com/aw/conversions', 'Abrir conversiones de Google Ads')}`, 'Puedes usar sólo Analytics, sólo Ads o los dos.')}
      ${card('Cookies y privacidad', 'ph-cookie', `${toggle('tracking.askConsent', 'Pedir permiso antes de medir', 'Recomendado: nada de Meta o Google se carga hasta que el cliente acepta. Apagado, se mide desde el inicio y puede rechazar', 'ph-shield-check')}${area('tracking.privacy', 'Tu aviso de privacidad', { max: 2000, rows: 5, placeholder: 'Si lo dejas vacío mostramos un aviso básico sobre las cookies de medición' })}`, on ? 'El aviso de cookies aparece a tus clientes en cuanto guardes.' : 'El aviso de cookies sólo aparece cuando pones algún ID arriba.')}
      ${card('Ligas para tus anuncios', 'ph-link', `<div class="field ws-field"><span>¿Dónde vas a anunciarte?</span><div class="segmented">${Object.entries(AD_SOURCES).map(([id, [name]]) => `<button type="button" data-ad-source="${id}" class="${AD.source === id ? 'on' : ''}">${name}</button>`).join('')}</div></div><label class="field ws-field"><span>Nombre de la campaña</span><input type="text" id="wsAdCampaign" maxlength="60" value="${esc(AD.campaign)}" placeholder="Promo viernes"></label><div class="ws-link" id="wsAdLink">${esc(adLink())}</div><div class="ws-actions"><button type="button" class="btn btn-primary" id="wsAdCopy"><i class="ph-bold ph-copy"></i> Copiar liga</button></div>`, 'Usa esta liga como destino del anuncio. Así en «Pedidos» filtras por origen y campaña, aunque no uses píxeles.')}
      ${card('Qué se mide', 'ph-chart-line-up', '<ul class="ws-events"><li><b>Visita</b> a la tienda</li><li><b>Ver producto</b></li><li><b>Agregar al carrito</b></li><li><b>Iniciar compra</b> al abrir el pedido</li><li><b>Datos de pago</b> al confirmar</li><li><b>Compra</b> con importe, una sola vez por pedido</li><li><b>Contacto</b> al tocar WhatsApp</li></ul>', 'Para comprobarlo: publica la tienda, ábrela y revisa «Probar eventos» en Meta o «Informes en tiempo real» en Analytics. Un pago en línea cuenta como Compra cuando el cliente regresa a la tienda.')}`;
  }

  const RENDER = { pedidos: pedidosTab, publicidad: publicidadTab, resumen: resumenTab, diseno: disenoTab, contenido: contenidoTab, productos: productosTab, venta: ventaTab, entrega: entregaTab, horario: horarioTab, pagos: pagosTab };

  // ───────── Horario y días cerrados ─────────
  const DAY_LABELS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const LEAD_OPTIONS = [[0, 'Sin anticipación'], [15, '15 minutos'], [30, '30 minutos'], [45, '45 minutos'], [60, '1 hora'], [120, '2 horas'], [180, '3 horas'], [1440, '1 día']];

  function scheduleHtml() {
    // De lunes a domingo, como se lee un horario.
    return `<div class="ws-hours">${[1, 2, 3, 4, 5, 6, 0].map((day) => {
      const entry = HOURS.schedule[day];
      return `<div class="ws-hours-row ${entry.enabled ? '' : 'off'}"><label class="ws-hours-day"><input type="checkbox" data-path="hours.schedule.${day}.enabled" ${entry.enabled ? 'checked' : ''}><b>${DAY_LABELS[day]}</b></label>
        ${entry.enabled ? `<input type="time" data-path="hours.schedule.${day}.open" value="${esc(entry.open)}" aria-label="${DAY_LABELS[day]}: abre"><span>a</span><input type="time" data-path="hours.schedule.${day}.close" value="${esc(entry.close)}" aria-label="${DAY_LABELS[day]}: cierra">` : '<em>Cerrado</em>'}</div>`;
    }).join('')}</div>`;
  }

  function closedDaysHtml() {
    if (!HOURS.closedDays.length) return '<p class="hint">No tienes días cerrados registrados.</p>';
    return `<div class="ws-closed">${HOURS.closedDays.map((day, index) => `<div class="ws-closed-row">
      <label class="field ws-field"><span>Fecha</span><input type="date" data-path="hours.closedDays.${index}.date" value="${esc(day.date)}"></label>
      <label class="field ws-field"><span>Motivo</span><input type="text" data-path="hours.closedDays.${index}.label" maxlength="80" placeholder="Navidad" value="${esc(day.label)}"></label>
      ${STATE.branches.length > 1 ? `<label class="field ws-field"><span>Se cierra</span><select data-path="hours.closedDays.${index}.branchId"><option value="0">Todo el negocio</option>${STATE.branches.map((branch) => `<option value="${branch.id}" ${Number(day.branchId) === Number(branch.id) ? 'selected' : ''}>Sólo ${esc(branch.name)}</option>`).join('')}</select></label>` : ''}
      <label class="ws-closed-yearly"><input type="checkbox" data-path="hours.closedDays.${index}.yearly" ${day.yearly ? 'checked' : ''}> Cada año</label>
      <button type="button" class="btn btn-ghost" data-closed-remove="${index}" aria-label="Quitar este día"><i class="ph-bold ph-trash"></i></button></div>`).join('')}</div>`;
  }

  function horarioTab() {
    return `${card('Horario de atención', 'ph-clock', `${toggle('hours.hoursEnabled', 'Usar horario semanal', 'Fuera de horario la tienda se puede ver, pero avisa que está cerrada', 'ph-calendar-check')}
        ${HOURS.hoursEnabled ? scheduleHtml() : ''}`, 'Es el mismo horario de Mi negocio y de tu chatbot: lo que cambies aquí cambia en los dos.')}
      ${card('Pedidos programados', 'ph-clock-countdown', HOURS.hoursEnabled ? `${toggle('hours.preorders', 'Permitir programar el pedido', 'El cliente elige día y hora, aunque en ese momento esté cerrado', 'ph-calendar-plus')}
        ${HOURS.preorders ? `<label class="field ws-field"><span>Anticipación mínima</span><select data-path="preorder.leadMinutes">${LEAD_OPTIONS.map(([value, label]) => `<option value="${value}" ${Number(DRAFT.preorder.leadMinutes) === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        ${input('preorder.daysAhead', 'Hasta cuántos días adelante', { type: 'number', step: '1', hint: '0 = sólo para hoy. Máximo 60.' })}
        <p class="hint">El pedido aparece en «Pedidos chatbot» de la caja el día programado, al abrirla, y vuelve a avisar 30 minutos antes de la hora.</p>` : ''}` : '<p class="hint">Activa el horario semanal para que tus clientes puedan programar pedidos.</p>')}
      ${card('Días cerrados y festivos', 'ph-calendar-x', `${closedDaysHtml()}<div class="ws-actions"><button type="button" class="btn btn-ghost" id="wsAddClosed"><i class="ph-bold ph-plus"></i> Agregar día cerrado</button></div>`, 'Ese día el cliente puede ver tus productos, y al querer pedir se le avisa que está cerrado.')}`;
  }

  // ───────── Vista previa ─────────
  let frameReady = false; let previewTimer = null; let previewSeq = 0;
  function requestPreview(delay = 500) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      if (!frameReady || !el('wsPreview')) return;
      const seq = ++previewSeq;
      try {
        const store = await api('/api/web-store/preview', json('POST', { config: DRAFT, availability: HOURS }));
        if (seq === previewSeq) el('wsPreview').contentWindow.postMessage({ type: 'store-preview', store }, location.origin);
      } catch (error) { console.warn('[tienda-web] vista previa', error.message); }
    }, delay);
  }

  function render() {
    const root = el('webStoreRoot');
    if (!el('wsEditor')) {
      root.innerHTML = `<div class="ws-tabs" role="tablist">${TABS.map(([id, name, icon, color]) => `<button type="button" role="tab" data-tab="${id}" style="--tab:${color}"><i class="ph-fill ${icon}"></i> ${name}</button>`).join('')}</div>
        <div class="ws-layout"><div id="wsEditor" role="tabpanel"></div>
        <aside class="ws-preview" id="wsPreviewBox"><div class="ws-preview-bar"><b>Vista previa</b><div class="segmented"><button type="button" data-device="phone" class="on" aria-label="Ver como celular"><i class="ph-bold ph-device-mobile"></i></button><button type="button" data-device="desktop" aria-label="Ver como computadora"><i class="ph-bold ph-desktop"></i></button></div></div><div class="ws-frame phone" id="wsFrame"><iframe id="wsPreview" title="Vista previa de la tienda" src="${esc(STATE.path)}?preview=1"></iframe></div></aside></div>
        <button type="button" class="btn btn-ghost ws-preview-toggle" id="wsPreviewToggle"><i class="ph-bold ph-eye"></i> Vista previa</button>
        <div class="ws-savebar" id="wsSavebar" hidden><span>Tienes cambios sin guardar</span><button type="button" class="btn btn-ghost" id="wsDiscard">Descartar</button><button type="button" class="btn btn-primary" id="wsSave">Guardar cambios</button></div>`;
      frameReady = false;
      new ResizeObserver(scaleFrame).observe(el('wsFrame'));
    }
    root.querySelectorAll('[data-tab]').forEach((button) => { const on = button.dataset.tab === TAB; button.classList.toggle('on', on); button.setAttribute('aria-selected', String(on)); });
    el('wsEditor').style.setProperty('--tab', TABS.find(([id]) => id === TAB)[3]);
    el('wsEditor').innerHTML = RENDER[TAB]();
    // El reporte usa todo el ancho; la vista previa no aplica ahí.
    root.querySelector('.ws-layout').classList.toggle('wide', TAB === 'pedidos');
    el('wsPreviewToggle').hidden = TAB === 'pedidos';
    if (TAB === 'pedidos') { window.WebStoreOrders.load(); loadCheckouts(); } else scaleFrame();
    syncSavebar();
  }

  // La vista de computadora se dibuja a 1280 px y se reduce para que quepa.
  function scaleFrame() {
    const box = el('wsFrame'); const frame = el('wsPreview');
    if (!box || !frame || !box.clientWidth) return;
    const width = box.classList.contains('phone') ? 390 : 1280;
    const scale = Math.min(1, box.clientWidth / width);
    frame.style.width = `${width}px`;
    frame.style.height = `${box.clientHeight / scale}px`;
    frame.style.transform = `scale(${scale})`;
    frame.style.marginLeft = `${Math.max(0, (box.clientWidth - width * scale) / 2)}px`;
  }

  function syncSavebar() {
    const bar = el('wsSavebar');
    if (!bar) return;
    bar.hidden = !dirty();
    el('wsSave').disabled = SAVING;
    el('wsSave').textContent = SAVING ? 'Guardando' : 'Guardar cambios';
  }
  const changed = (rerender = false) => { if (rerender) render(); else syncSavebar(); requestPreview(); };

  async function save({ enabled } = {}) {
    if (SAVING) return false;
    SAVING = true; syncSavebar();
    try {
      const config = { ...DRAFT, ...(enabled === undefined ? {} : { enabled }) };
      adopt(await api('/api/web-store', json('PUT', { config, availability: HOURS })));
      // Mi negocio tiene su copia del horario: sin esto, al guardar allá regresaría el anterior.
      if (typeof SETTINGS === 'object' && SETTINGS) {
        Object.assign(SETTINGS, {
          business_hours_enabled: HOURS.hoursEnabled ? '1' : '0', chatbot_preorders_enabled: HOURS.preorders ? '1' : '0',
          business_hours_json: JSON.stringify(HOURS.schedule), business_closed_days_json: JSON.stringify(HOURS.closedDays),
        });
      }
      render(); requestPreview(0);
      return true;
    } catch (error) { toast(error.message || 'No se pudo guardar', true); return false; } finally { SAVING = false; syncSavebar(); }
  }

  async function loadCheckouts() {
    try { CHECKOUTS = await api('/api/web-store/checkouts'); } catch { CHECKOUTS = []; }
    if (el('wsCheckouts')) el('wsCheckouts').innerHTML = checkoutsHtml();
  }

  async function uploadImage(file, target, holder) {
    if (file.size > 12 * 1024 * 1024) return toast('La imagen pesa demasiado. Usa una de menos de 12 MB.', true);
    holder.classList.add('busy');
    try {
      const body = new FormData();
      body.append('image', file);
      const { image } = await api('/api/web-store/images', { method: 'POST', body });
      if (target === 'about') DRAFT.about.image = image;
      else DRAFT.banners.push({ image, title: '', subtitle: '', button: '', link: '' });
      changed(true);
    } catch (error) { toast(error.message || 'No se pudo subir la imagen', true); } finally { holder.classList.remove('busy'); }
  }

  function bind() {
    if (bound) return;
    bound = true;
    const root = el('webStoreRoot');
    window.WebStoreOrders.bind(root);
    window.addEventListener('message', (event) => {
      if (event.origin !== location.origin || event.source !== el('wsPreview')?.contentWindow || event.data?.type !== 'store-preview-ready') return;
      frameReady = true; requestPreview(0);
    });
    // Una foto que no existe se cambia por un icono en vez del cuadro roto.
    root.addEventListener('error', (event) => {
      if (event.target instanceof HTMLImageElement) event.target.outerHTML = '<span class="ws-noimg"><i class="ph-bold ph-image-broken"></i></span>';
    }, true);
    window.addEventListener('beforeunload', (event) => { if (dirty()) event.preventDefault(); });

    root.addEventListener('input', (event) => {
      const { target } = event;
      if (target.dataset.path) {
        write(target.dataset.path, target.type === 'checkbox' ? target.checked : target.type === 'number' ? Number(target.value) || 0 : target.value);
        const redraws = ['delivery.pickup', 'upsell.enabled', 'menu.emojis', 'effects.glow', 'hours.hoursEnabled', 'hours.preorders'].includes(target.dataset.path)
          || target.dataset.path.endsWith('.plain') || /^hours\.schedule\.\d\.enabled$/.test(target.dataset.path);
        return changed(redraws);
      }
      if (target.id === 'wsColor') { DRAFT.color = target.value; return changed(); }
      if (target.id === 'wsAdCampaign') { AD.campaign = target.value; el('wsAdLink').textContent = adLink(); return; }
      if (target.id === 'wsProductSearch') { PRODUCT_SEARCH = target.value; el('wsProducts').innerHTML = productsHtml(); return; }
      if (target.id === 'wsUpsellSearch') { UPSELL_SEARCH = target.value; el('wsPicker').innerHTML = pickerHtml(); return; }
      if (target.dataset.catShow) {
        const id = Number(target.dataset.catShow);
        const emoji = DRAFT.categories[id]?.emoji || '';
        if (target.checked && !emoji) delete DRAFT.categories[id];
        else DRAFT.categories[id] = { hidden: !target.checked, emoji };
        el('wsProducts').innerHTML = productsHtml();
        return changed();
      }
      if (target.dataset.show) {
        const id = Number(target.dataset.show);
        DRAFT.hidden = target.checked ? DRAFT.hidden.filter((item) => item !== id) : [...DRAFT.hidden, id];
        if (!target.checked) DRAFT.featured = DRAFT.featured.filter((item) => item !== id);
        el('wsProducts').innerHTML = productsHtml();
        changed();
      }
    });
    root.addEventListener('change', (event) => {
      const { target } = event;
      if (target.id === 'wsColor') return render();
      if (target.dataset.upload && target.files[0]) uploadImage(target.files[0], target.dataset.upload, target.closest('.ws-upload'));
    });
    root.addEventListener('submit', async (event) => {
      event.preventDefault();
      const id = event.target.dataset.connectForm;
      if (!id) return;
      const button = event.target.querySelector('[type="submit"]');
      const values = Object.fromEntries(new FormData(event.target));
      button.disabled = true; button.textContent = 'Probando la cuenta';
      try {
        const provider = await api(`/api/web-store/payments/${id}`, json('PUT', { ...values, mode: values.sandbox ? 'sandbox' : 'live' }));
        STATE.providers = STATE.providers.map((item) => (item.id === id ? provider : item));
        DRAFT.payments[id] = true;
        toast(`${PROVIDERS[id].name} conectado`);
        changed(true);
      } catch (error) { toast(error.message || 'No se pudo conectar', true); button.disabled = false; button.textContent = 'Probar y conectar'; }
    });
    root.addEventListener('click', async (event) => {
      const hit = (selector) => event.target.closest(selector);
      let button;
      if ((button = hit('[data-template]'))) {
        const preset = clone(TEMPLATES[Number(button.dataset.template)][2]);
        Object.assign(DRAFT, { theme: preset.theme, color: preset.color, layout: preset.layout, menu: preset.menu, effects: { ...DRAFT.effects, ...preset.effects } });
        return changed(true);
      }
      if ((button = hit('[data-cat-open]'))) { const id = Number(button.dataset.catOpen); OPEN.has(id) ? OPEN.delete(id) : OPEN.add(id); el('wsProducts').innerHTML = productsHtml(); return; }
      if ((button = hit('[data-cat-move]'))) {
        const order = orderedCategories().map((category) => category.id).filter(Boolean);
        const from = order.indexOf(Number(button.dataset.catMove));
        const to = from + Number(button.dataset.step);
        [order[from], order[to]] = [order[to], order[from]];
        DRAFT.categoryOrder = order;
        el('wsProducts').innerHTML = productsHtml();
        return changed();
      }
      if ((button = hit('[data-offer-add]'))) {
        if (DRAFT.upsell.products.length >= 24) return toast('Puedes recomendar hasta 24 productos', true);
        DRAFT.upsell.products.push(Number(button.dataset.offerAdd));
        el('wsPicker').innerHTML = pickerHtml();
        return changed();
      }
      if ((button = hit('[data-offer-remove]'))) { DRAFT.upsell.products = DRAFT.upsell.products.filter((id) => id !== Number(button.dataset.offerRemove)); el('wsPicker').innerHTML = pickerHtml(); return changed(); }
      if ((button = hit('[data-tab]'))) { TAB = button.dataset.tab; render(); const tabs = root.querySelector('.ws-tabs'); const own = tabs.querySelector(`[data-tab="${TAB}"]`); tabs.scrollTo({ left: own.offsetLeft - tabs.offsetLeft - (tabs.clientWidth - own.offsetWidth) / 2, behavior: 'smooth' }); return; }
      if ((button = hit('[data-ad-source]'))) { AD.source = button.dataset.adSource; return render(); }
      if (hit('#wsAdCopy')) { try { await navigator.clipboard.writeText(adLink()); toast('Liga copiada'); } catch { toast('No se pudo copiar. Selecciona el texto y cópialo.', true); } return; }
      if ((button = hit('[data-set]'))) { write(button.dataset.set, button.dataset.value); return changed(true); }
      if ((button = hit('[data-device]'))) { root.querySelectorAll('[data-device]').forEach((item) => item.classList.toggle('on', item === button)); el('wsFrame').classList.toggle('phone', button.dataset.device === 'phone'); return scaleFrame(); }
      if (hit('#wsPreviewToggle')) { const open = el('wsPreviewBox').classList.toggle('open'); el('wsPreviewToggle').innerHTML = open ? '<i class="ph-bold ph-x"></i> Cerrar vista previa' : '<i class="ph-bold ph-eye"></i> Vista previa'; return scaleFrame(); }
      if (hit('#wsSave')) { if (await save()) toast('Cambios guardados'); return; }
      if (hit('#wsDiscard')) { [DRAFT, HOURS] = JSON.parse(SAVED); return changed(true); }
      if (hit('#wsAddClosed')) { HOURS.closedDays.push({ date: '', label: '', yearly: false, branchId: 0 }); return render(); }
      if ((button = hit('[data-closed-remove]'))) { HOURS.closedDays.splice(Number(button.dataset.closedRemove), 1); return changed(true); }
      if (hit('#wsPosterOpen')) return window.WebStorePoster.open(STATE.poster, publicUrl());
      if (hit('#wsPublish')) {
        const live = STATE.config.enabled;
        if (live && !await askConfirm('¿Pausar la tienda?', 'Quien abra la liga verá que no está disponible. Tu configuración se conserva.', { yesLabel: 'Pausar tienda', noLabel: 'Seguir vendiendo' })) return;
        if (await save({ enabled: !live })) toast(live ? 'Tienda en pausa' : 'Tu tienda ya está publicada');
        return;
      }
      if ((button = hit('[data-copy]'))) { try { await navigator.clipboard.writeText(button.dataset.copy); toast('Copiado'); } catch { toast('No se pudo copiar. Selecciona el texto y cópialo.', true); } return; }
      if (hit('#wsColorReset')) { DRAFT.color = ''; return changed(true); }
      if ((button = hit('[data-banner-remove]'))) { DRAFT.banners.splice(Number(button.dataset.bannerRemove), 1); return changed(true); }
      if ((button = hit('[data-banner-up]'))) { const at = Number(button.dataset.bannerUp); [DRAFT.banners[at - 1], DRAFT.banners[at]] = [DRAFT.banners[at], DRAFT.banners[at - 1]]; return changed(true); }
      if (hit('#wsAddBenefit')) { DRAFT.benefits.push({ icon: 'star', title: '', text: '' }); return changed(true); }
      if ((button = hit('[data-benefit-remove]'))) { DRAFT.benefits.splice(Number(button.dataset.benefitRemove), 1); return changed(true); }
      if (hit('#wsAboutRemove')) { DRAFT.about.image = ''; return changed(true); }
      if ((button = hit('[data-star]'))) {
        const id = Number(button.dataset.star);
        if (DRAFT.featured.includes(id)) DRAFT.featured = DRAFT.featured.filter((item) => item !== id);
        else if (DRAFT.featured.length >= 24) return toast('Puedes destacar hasta 24 productos', true);
        else DRAFT.featured.push(id);
        el('wsProducts').innerHTML = productsHtml();
        return changed();
      }
      if ((button = hit('[data-disconnect]'))) {
        const id = button.dataset.disconnect;
        if (!await askConfirm(`¿Desconectar ${PROVIDERS[id].name}?`, 'Tus clientes ya no podrán pagar con este medio. Termina antes los pagos pendientes: sin la cuenta no se pueden verificar.', { yesLabel: 'Desconectar', noLabel: 'Cancelar' })) return;
        try { await api(`/api/web-store/payments/${id}`, { method: 'DELETE' }); STATE.providers = STATE.providers.map((item) => (item.id === id ? { id, supported: true, configured: false } : item)); DRAFT.payments[id] = false; toast(`${PROVIDERS[id].name} desconectado`); changed(true); } catch (error) { toast(error.message, true); }
        return;
      }
      if ((button = hit('[data-verify]'))) {
        button.disabled = true;
        try {
          const result = await api(`/api/web-store/checkouts/${button.dataset.verify}/verify`, { method: 'POST' });
          toast(result.orderId ? `Pago confirmado: se creó el pedido ${result.orderId}` : result.status === 'review' ? 'El monto pagado no coincide con el pedido' : 'El proveedor aún no reporta este pago');
          await loadCheckouts();
        } catch (error) { toast(error.message, true); button.disabled = false; }
      }
    });
  }

  window.loadWebStore = async () => {
    bind();
    // Al volver al módulo no se pierde lo que se estaba editando.
    if (!STATE || !dirty()) {
      if (!STATE) el('webStoreRoot').innerHTML = '<p class="hint">Cargando tu tienda</p>';
      adopt(await api('/api/web-store'));
    }
    render();
    requestPreview(0);
  };
})();
