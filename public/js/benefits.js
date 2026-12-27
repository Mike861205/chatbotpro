// Módulo Beneficios (panel): tarjeta de fidelidad y cashback, cada uno con su configuración.
(() => {
  const { art } = window.BenefitCard;
  const TABS = [['resumen', 'Resumen', 'gift', '#6d28d9'], ['stamps', 'Tarjeta de fidelidad', 'star', '#be185d'], ['cashback', 'Cashback', 'money', '#15803d'], ['clientes', 'Clientes', 'people', '#1d4ed8'], ['reglas', 'Reglas', 'shield', '#b45309']];
  const WEEK = [[1, 'Lun'], [2, 'Mar'], [3, 'Mié'], [4, 'Jue'], [5, 'Vie'], [6, 'Sáb'], [0, 'Dom']];
  const COLOR_NAMES = { noche: 'Noche', cafe: 'Café', menta: 'Menta', bosque: 'Bosque', oceano: 'Océano', uva: 'Uva', rosa: 'Rosa', coral: 'Coral', fuego: 'Fuego', oro: 'Oro' };
  const ICON_NAMES = { star: 'Estrella', heart: 'Corazón', hamburger: 'Hamburguesa', chicken: 'Pollo', fries: 'Papas', pizza: 'Pizza', hotdog: 'Hot dog', taco: 'Taco', burrito: 'Burrito', steak: 'Carne', sushi: 'Sushi', fish: 'Pescado', shrimp: 'Camarón', ramen: 'Sopa', bread: 'Pan', coffee: 'Café', drink: 'Bebida', beer: 'Cerveza', 'ice-cream': 'Helado', cupcake: 'Panqué', donut: 'Dona', cake: 'Pastel', 'shopping-bag': 'Bolsas', shirt: 'Ropa', flower: 'Flor', paw: 'Mascota', gem: 'Joya', crown: 'Corona', sparkles: 'Brillos', gift: 'Regalo' };
  const KIND = { earn: 'Compra', welcome: 'Regalo de bienvenida', redeem: 'Canje', adjust: 'Ajuste' };
  // Esquemas listos: cada uno llena la configuración y se puede ajustar después.
  const STAMP_PRESETS = [
    { id: 'clasica', icon: 'gift', name: 'La clásica', text: '10 compras y la siguiente lleva un producto gratis', set: () => ({ needed: 10, earnBy: 'order', minPurchase: 0, reward: { type: 'product' } }) },
    { id: 'rapida', icon: 'sparkles', name: 'Premio rápido', text: '5 compras y 15 % en la siguiente. El cliente ve el premio cerca', set: () => ({ needed: 5, earnBy: 'order', minPurchase: 0, reward: { type: 'percent', value: 15, maxDiscount: round(ticket() * 0.3) } }) },
    { id: 'ticket', icon: 'chart', name: 'Subir el ticket', text: 'Sólo cuentan compras arriba de tu ticket promedio', set: () => ({ needed: 8, earnBy: 'order', minPurchase: nice(ticket() * 1.15), reward: { type: 'amount', value: nice(ticket() * 0.8) } }) },
    { id: 'gasto', icon: 'shopping-bag', name: 'Por lo que gastan', text: 'Un sello por cada tanto de compra. Premia más a quien compra más', set: () => ({ needed: 10, earnBy: 'amount', amountPerStamp: nice(ticket() * 0.5), minPurchase: 0, reward: { type: 'amount', value: nice(ticket() * 0.4) } }) },
  ];
  const CASH_PRESETS = [
    { id: 'conservador', icon: 'shield', name: 'Conservador', text: 'Cuida tu margen: poco saldo y dura 60 días', set: { percent: 3, boostDays: [], expireDays: 60, redeemMaxPercent: 30 } },
    { id: 'equilibrado', icon: 'coin', name: 'Equilibrado', text: 'El cliente lo nota y vuelve en menos de 3 meses', set: { percent: 5, boostDays: [], expireDays: 90, redeemMaxPercent: 50 } },
    { id: 'impulso', icon: 'calendar', name: 'Días flojos', text: '4 % normal y 10 % de lunes a miércoles', set: { percent: 4, boostDays: [1, 2, 3], boostPercent: 10, expireDays: 60, redeemMaxPercent: 50 } },
    { id: 'agresivo', icon: 'party', name: 'Agresivo', text: 'Para arrancar o ganar clientes nuevos', set: { percent: 10, boostDays: [], expireDays: 45, redeemMaxPercent: 50 } },
  ];

  let STATE = null; let DRAFT = null; let SAVED = ''; let TAB = 'resumen'; let SAVING = false; let bound = false;
  let SEARCH = ''; let FILTER = 'todos'; let PRODUCT_SEARCH = ''; let TICKET = 0; let SHOWN = 60; let MEMBER = null;

  const el = (id) => document.getElementById(id);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const round = (value) => Math.round(Number(value || 0) * 100) / 100;
  // Redondea a una cifra que se vea bien en un anuncio: 187 → 190, 1 843 → 1 850.
  const nice = (value) => { const step = value >= 1000 ? 50 : value >= 100 ? 10 : 5; return Math.max(step, Math.round(value / step) * step); };
  const money = (value) => fmtMoney(value, STATE.currency);
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const ticket = () => TICKET || STATE.history.ticket || 200;
  const dirty = () => Boolean(DRAFT) && JSON.stringify(DRAFT) !== SAVED;
  const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const dateText = (value) => new Date(value).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });
  const read = (path) => path.split('.').reduce((value, key) => value?.[key], DRAFT);
  function write(path, value) { const keys = path.split('.'); const last = keys.pop(); keys.reduce((node, key) => node[key], DRAFT)[last] = value; }
  const businessName = () => (typeof SETTINGS === 'object' && SETTINGS?.business_name) || 'Tu negocio';
  const brand = () => ({ business: businessName(), logo: (typeof SETTINGS === 'object' && SETTINGS?.logo) || '' });
  function adopt(state) { STATE = state; DRAFT = clone(state.config); SAVED = JSON.stringify(DRAFT); }

  function rewardText(stamps = DRAFT.stamps) {
    const { reward } = stamps;
    if (reward.label.trim()) return reward.label.trim();
    if (reward.type === 'product') {
      const chosen = STATE.products.filter((product) => reward.productIds.includes(product.id));
      return chosen.length === 1 ? `${chosen[0].name} gratis` : 'Un producto gratis';
    }
    return reward.type === 'percent' ? `${reward.value} % de descuento` : `${money(reward.value)} de descuento`;
  }

  // ───────── Controles ─────────
  const number = (path, label, { hint = '', step = '1', min = 0, max = '', prefix = '', suffix = '', empty = '' } = {}) => `<label class="bf-field"><span>${label}</span><span class="bf-num">${prefix ? `<em>${prefix}</em>` : ''}<input type="number" data-path="${path}" min="${min}" ${max === '' ? '' : `max="${max}"`} step="${step}" inputmode="decimal" placeholder="${empty}" value="${empty && !read(path) ? '' : read(path)}">${suffix ? `<em>${suffix}</em>` : ''}</span>${hint ? `<small>${hint}</small>` : ''}</label>`;
  const text = (path, label, max, placeholder = '') => `<label class="bf-field"><span>${label}</span><input type="text" data-path="${path}" maxlength="${max}" placeholder="${esc(placeholder)}" value="${esc(read(path))}"></label>`;
  const choice = (path, options) => `<div class="segmented">${options.map(([value, label]) => `<button type="button" data-set="${path}" data-value="${value}" aria-pressed="${read(path) === value}" class="${read(path) === value ? 'on' : ''}">${label}</button>`).join('')}</div>`;
  const colors = (path) => `<div class="bf-field"><span>Color</span><div class="bf-colors">${STATE.options.colors.map((color) => `<button type="button" class="bc-${color} ${read(path) === color ? 'on' : ''}" data-set="${path}" data-value="${color}" aria-pressed="${read(path) === color}" aria-label="${COLOR_NAMES[color]}" title="${COLOR_NAMES[color]}"></button>`).join('')}</div></div>`;
  const weekdays = (path) => `<div class="bf-week">${WEEK.map(([day, label]) => `<button type="button" data-day="${path}" data-value="${day}" aria-pressed="${read(path).includes(day)}" class="${read(path).includes(day) ? 'on' : ''}">${label}</button>`).join('')}</div>`;
  const toggle = (path, title, hint, icon) => `<div class="toggle-row"><div class="t-info"><i class="ph-bold ${icon}"></i><div><b>${title}</b><span>${hint}</span></div></div><label class="switch"><input type="checkbox" data-path="${path}" aria-label="${esc(title)}" ${read(path) ? 'checked' : ''}><span class="track"></span></label></div>`;
  const card = (title, note, body, icon = '') => `<section class="card bf-block"><h3>${icon ? art(icon) : ''}${title}</h3>${note ? `<p class="bf-note">${note}</p>` : ''}${body}</section>`;
  const currencySign = () => (money(0).replace(/[\d.,\s]/g, '') || '$');

  // ───────── Cuentas para el dueño ─────────
  /** Cuánto cuesta el premio frente a lo que compró el cliente para ganarlo. */
  function stampMath() {
    const { stamps } = DRAFT;
    const spend = Math.max(ticket(), stamps.minPurchase);
    const perOrder = stamps.earnBy === 'amount' ? Math.floor(spend / Math.max(1, stamps.amountPerStamp)) : 1;
    const orders = perOrder ? Math.ceil(stamps.needed / perOrder) : 0;
    const chosen = STATE.products.filter((product) => stamps.reward.productIds.includes(product.id));
    let value = stamps.reward.value;
    if (stamps.reward.type === 'percent') { value = spend * stamps.reward.value / 100; if (stamps.reward.maxDiscount) value = Math.min(value, stamps.reward.maxDiscount); }
    if (stamps.reward.type === 'product') value = chosen.reduce((most, product) => Math.max(most, product.price), 0);
    const sales = orders * spend;
    return { orders, sales, value, percent: sales ? value / sales * 100 : 0 };
  }
  const verdict = (percent, kind) => {
    if (percent <= 0) return '';
    if (percent > 15) return ['alto', `Es un beneficio alto. Revisa que tu margen lo aguante antes de publicarlo.`];
    if (percent >= 4) return ['bien', kind === 'stamps' ? 'Atractivo para el cliente y manejable para la mayoría de los negocios.' : 'Se nota en el bolsillo del cliente sin comerse la venta.'];
    return ['bajo', 'Cuesta poco, aunque puede sentirse lejano o pequeño para el cliente.'];
  };

  function stampSimHtml() {
    const math = stampMath();
    if (!math.orders) return '<p class="bf-note">Con este ticket una compra no alcanza ni un sello. Baja el monto por sello.</p>';
    const [tone, advice] = verdict(math.percent, 'stamps') || ['bajo', 'Elige la recompensa para ver cuánto te cuesta.'];
    return `<dl class="bf-sim"><div><dt>Compras para llenarla</dt><dd>${math.orders}</dd></div><div><dt>Te habrá comprado</dt><dd>${money(math.sales)}</dd></div><div><dt>Le regalas hasta</dt><dd>${money(math.value)}</dd></div><div class="key"><dt>Equivale a un descuento de</dt><dd>${math.percent.toFixed(1)} %</dd></div></dl><p class="bf-advice ${tone}">${advice}</p>`;
  }
  function cashSimHtml() {
    const { cashback } = DRAFT;
    const earn = (percent) => { const value = ticket() < cashback.minPurchase ? 0 : round(ticket() * percent / 100); return cashback.maxPerOrder ? Math.min(value, cashback.maxPerOrder) : value; };
    const gives = earn(cashback.percent);
    const visits = Math.max(2, Math.round(STATE.history.perCustomer || 4));
    const [tone, advice] = verdict(cashback.percent, 'cashback') || ['bajo', ''];
    return `<dl class="bf-sim"><div><dt>Gana en esa compra</dt><dd>${money(gives)}</dd></div>${cashback.boostDays.length && cashback.boostPercent > cashback.percent ? `<div><dt>En día con más cashback</dt><dd>${money(earn(cashback.boostPercent))}</dd></div>` : ''}<div><dt>Después de ${visits} compras junta</dt><dd>${money(gives * visits)}</dd></div><div class="key"><dt>Máximo que usa por pedido</dt><dd>${money(ticket() * cashback.redeemMaxPercent / 100)}</dd></div></dl><p class="bf-advice ${tone}">${advice} Sólo te cuesta cuando el cliente vuelve a comprar.</p>`;
  }
  const simulator = (id, html) => card('¿Cuánto me cuesta?', STATE.history.ticket ? `Calculado con tu ticket promedio en línea de los últimos 90 días: ${money(STATE.history.ticket)}. Puedes probar con otro.` : 'Aún no hay pedidos en línea para calcular tu ticket promedio. Escribe uno aproximado.', `<label class="bf-field"><span>Ticket promedio</span><span class="bf-num"><em>${esc(currencySign())}</em><input type="number" id="bfTicket" min="1" step="1" inputmode="decimal" value="${ticket()}"></span></label><div id="${id}">${html}</div>`);

  // ───────── Vistas previas ─────────
  const stampPreview = () => window.BenefitCard.stamps({ ...DRAFT.stamps, ...brand(), reward: rewardText(), progress: Math.min(DRAFT.stamps.needed - 1, Math.max(1, Math.round(DRAFT.stamps.needed * 0.4))) });
  const cashPreview = () => window.BenefitCard.wallet({ name: DRAFT.cashback.name, color: DRAFT.cashback.color, ...brand(), amount: money(ticket() * DRAFT.cashback.percent / 100 * 4), foot: `${DRAFT.cashback.percent} % de regreso en cada compra` });
  const rulesList = (rules) => `<ul class="bf-rules">${rules.map((rule) => `<li>${esc(rule)}</li>`).join('')}</ul>`;
  function previewHtml(kind) {
    return `<h3>Así lo ve tu cliente</h3>${kind === 'stamps' ? stampPreview() : cashPreview()}${rulesList(kind === 'stamps' ? window.BenefitCard.stampRules(DRAFT.stamps, money) : window.BenefitCard.cashbackRules(DRAFT.cashback, money))}`;
  }

  const switchHtml = (kind) => `<section class="card bf-switch ${DRAFT[kind].enabled ? 'on' : ''}">${art(kind === 'stamps' ? 'ticket' : 'money')}<div><h2>${kind === 'stamps' ? 'Tarjeta de fidelidad' : 'Cashback'}</h2><p>${kind === 'stamps' ? 'Cada compra pone un sello. Al llenarla, tu cliente gana un premio.' : 'Una parte de cada compra regresa como saldo para la siguiente.'}</p></div><div class="bf-switch-control"><b>${DRAFT[kind].enabled ? 'Activa' : 'Apagada'}</b><label class="switch"><input type="checkbox" data-path="${kind}.enabled" aria-label="Activar ${kind === 'stamps' ? 'la tarjeta de fidelidad' : 'el cashback'}" ${DRAFT[kind].enabled ? 'checked' : ''}><span class="track"></span></label></div></section>`;
  const presetsHtml = (kind, list) => card('Empieza con un esquema', 'Elige el que se parezca a lo que buscas y ajústalo a tu gusto.', `<div class="bf-presets">${list.map((preset) => `<button type="button" data-preset="${kind}:${preset.id}">${art(preset.icon)}<div><b>${preset.name}</b><span>${preset.text}</span></div></button>`).join('')}</div>`);

  function productsHtml() {
    const chosen = DRAFT.stamps.reward.productIds;
    const query = PRODUCT_SEARCH.trim().toLowerCase();
    const list = STATE.products.filter((product) => !query || `${product.name} ${product.category || ''}`.toLowerCase().includes(query)).sort((a, b) => chosen.includes(b.id) - chosen.includes(a.id)).slice(0, 60);
    return list.length ? list.map((product) => `<label><input type="checkbox" data-product="${product.id}" ${chosen.includes(product.id) ? 'checked' : ''}><span>${esc(product.name)}</span><b>${money(product.price)}</b></label>`).join('') : '<p class="bf-note">No hay productos con ese nombre.</p>';
  }

  function stampsTab() {
    const { stamps } = DRAFT;
    const { reward } = stamps;
    const sign = esc(currencySign());
    return `${switchHtml('stamps')}<div class="bf-layout"><div>
      ${presetsHtml('stamps', STAMP_PRESETS)}
      ${card('Cómo se ganan los sellos', '', `${choice('stamps.earnBy', [['order', 'Un sello por compra'], ['amount', 'Un sello por monto']])}
        <div class="bf-grid">${number('stamps.needed', 'Sellos para el premio', { min: 2, max: 30, hint: 'Si lo cambias, las tarjetas en curso se recalculan.' })}
        ${stamps.earnBy === 'amount' ? number('stamps.amountPerStamp', 'Un sello por cada', { prefix: sign, min: 1, step: '0.01' }) : ''}
        ${number('stamps.minPurchase', 'Compra mínima', { prefix: sign, step: '0.01', empty: 'Sin mínimo', hint: 'Sin contar el envío.' })}
        ${number('stamps.maxPerDay', 'Compras que cuentan por día', { max: 20, empty: 'Sin límite', hint: 'Evita que partan un pedido en varios.' })}</div>`, 'star')}
      ${card('El premio', '', `${choice('stamps.reward.type', [['product', 'Producto gratis'], ['amount', 'Descuento en dinero'], ['percent', 'Descuento en %']])}
        ${reward.type === 'product' ? `<label class="bf-field"><span>¿Qué productos puede elegir?</span><input type="search" id="bfProductSearch" placeholder="Buscar producto" value="${esc(PRODUCT_SEARCH)}"><small>El cliente agrega uno de estos a su pedido y sale gratis. Los extras se cobran.</small></label><div class="bf-products" id="bfProducts">${productsHtml()}</div>`
          : `<div class="bf-grid">${number('stamps.reward.value', 'Descuento', reward.type === 'percent' ? { suffix: '%', max: 100, step: '0.5' } : { prefix: sign, step: '0.01' })}${reward.type === 'percent' ? number('stamps.reward.maxDiscount', 'Hasta un máximo de', { prefix: sign, step: '0.01', empty: 'Sin tope', hint: 'Te protege en pedidos muy grandes.' }) : ''}</div>`}
        ${text('stamps.reward.label', 'Nombre del premio (opcional)', 60, rewardText({ ...stamps, reward: { ...reward, label: '' } }))}`, 'trophy')}
      ${card('Para que vuelvan más', '', `<div class="bf-field"><span>Días con sellos dobles</span>${weekdays('stamps.doubleDays')}<small>Úsalo en tus días flojos.</small></div>
        <div class="bf-grid">${number('stamps.welcome', 'Sellos de regalo en su primera compra', { max: 10, empty: 'Ninguno', hint: 'Una tarjeta ya empezada se termina más.' })}${number('stamps.expireDays', 'Cada sello dura', { suffix: 'días', max: 730, empty: 'No vence' })}</div>`, 'calendar')}
      ${card('Diseño', '', `${text('stamps.name', 'Nombre de la tarjeta', 40)}
        ${colors('stamps.color')}
        <div class="bf-field"><span>Sello</span><div class="bf-icons">${STATE.options.icons.map((icon) => `<button type="button" class="${stamps.icon === icon ? 'on' : ''}" data-set="stamps.icon" data-value="${icon}" aria-pressed="${stamps.icon === icon}" aria-label="${ICON_NAMES[icon]}" title="${ICON_NAMES[icon]}">${art(icon)}</button>`).join('')}</div></div>`, 'sparkles')}
      </div><aside class="bf-aside"><section class="card bf-block" id="bfPreview">${previewHtml('stamps')}</section>${simulator('bfSim', stampSimHtml())}</aside></div>`;
  }

  function cashbackTab() {
    const { cashback } = DRAFT;
    const sign = esc(currencySign());
    return `${switchHtml('cashback')}<div class="bf-layout"><div>
      ${presetsHtml('cashback', CASH_PRESETS)}
      ${card('Cuánto regresa', '', `<div class="bf-grid">${number('cashback.percent', 'Porcentaje de cada compra', { suffix: '%', min: 0.5, max: 50, step: '0.5' })}
        ${number('cashback.minPurchase', 'Compra mínima para ganar', { prefix: sign, step: '0.01', empty: 'Sin mínimo', hint: 'Sin contar el envío.' })}
        ${number('cashback.maxPerOrder', 'Tope por compra', { prefix: sign, step: '0.01', empty: 'Sin tope' })}</div>
        ${toggle('cashback.onPromos', 'También en productos con promoción', 'Apágalo para no sumar dos beneficios al mismo producto.', 'ph-tag')}`, 'money')}
      ${card('Cómo se usa', '', `<div class="bf-grid">${number('cashback.redeemMaxPercent', 'Puede pagar con saldo hasta', { suffix: '% del pedido', min: 5, max: 100, hint: 'Así siempre entra dinero en cada venta.' })}
        ${number('cashback.redeemMin', 'Saldo mínimo para usarlo', { prefix: sign, step: '0.01', empty: 'Sin mínimo' })}
        ${number('cashback.expireDays', 'El saldo dura', { suffix: 'días', max: 730, empty: 'No vence', hint: 'Una fecha límite da motivo para volver.' })}</div>`, 'coin')}
      ${card('Para que vuelvan más', '', `<div class="bf-field"><span>Días con más cashback</span>${weekdays('cashback.boostDays')}<small>Úsalo en tus días flojos.</small></div>
        <div class="bf-grid">${cashback.boostDays.length ? number('cashback.boostPercent', 'Porcentaje en esos días', { suffix: '%', max: 50, step: '0.5' }) : ''}${number('cashback.welcome', 'Saldo de regalo en su primera compra', { prefix: sign, step: '0.01', empty: 'Ninguno' })}</div>`, 'calendar')}
      ${card('Diseño', '', `${text('cashback.name', 'Cómo se llama para tus clientes', 40, 'Cashback')}${colors('cashback.color')}`, 'sparkles')}
      </div><aside class="bf-aside"><section class="card bf-block" id="bfPreview">${previewHtml('cashback')}</section>${simulator('bfSim', cashSimHtml())}</aside></div>`;
  }

  function resumenTab() {
    const { month, totals, config } = STATE;
    const program = (kind, title, body, preview) => `<section class="card bf-program"><div class="bf-program-head"><h3>${title}</h3><span class="bf-state ${config[kind].enabled ? 'on' : ''}">${config[kind].enabled ? 'Activa' : 'Apagada'}</span></div>${preview}<p>${body}</p><button type="button" class="btn ${config[kind].enabled ? 'btn-ghost' : 'btn-primary'}" data-tab="${kind}">${config[kind].enabled ? 'Cambiar' : 'Configurar y activar'}</button></section>`;
    const active = config.stamps.enabled || config.cashback.enabled;
    const stat = (value, label, icon, tone) => `<div class="bf-tile ${tone}">${art(icon)}<dd>${value}</dd><dt>${label}</dt></div>`;
    return `<header class="bf-hero"><div><h2>Que cada cliente tenga un motivo para volver</h2><p>Tu cliente se identifica con su teléfono. Gana al recibir su pedido, lo ve en su liga personal y lo usa en la siguiente compra.</p></div>${art('party')}</header>
      <div class="bf-programs">
      ${program('stamps', 'Tarjeta de fidelidad', `${config.stamps.needed} sellos y gana: ${esc(rewardText())}.`, stampPreview())}
      ${program('cashback', 'Cashback', `${config.cashback.percent} % de cada compra regresa como saldo.`, cashPreview())}</div>
      ${active || totals.members ? `<section class="card bf-block"><h3>Últimos 30 días</h3><dl class="bf-stats">
        ${stat(money(month.redeem_sales), `vendidos en ${plural(month.redeem_orders, 'pedido', 'pedidos')} con beneficio`, 'chart', 'blue')}${stat(money(month.discount), 'en descuentos que diste', 'ticket', 'pink')}
        ${stat(month.stamps_given, `sellos dados, ${plural(month.cards_used, 'tarjeta canjeada', 'tarjetas canjeadas')}`, 'star', 'amber')}${stat(money(month.cashback_given), `de cashback dado, ${money(month.cashback_used)} usado`, 'money', 'green')}</dl></section>
      <section class="card bf-block"><h3>Hoy</h3><dl class="bf-stats">${stat(totals.members, totals.members === 1 ? 'cliente con beneficios' : 'clientes con beneficios', 'people', 'blue')}${stat(totals.rewards, totals.rewards === 1 ? 'premio listo para canjear' : 'premios listos para canjear', 'trophy', 'amber')}${stat(totals.almost, totals.almost === 1 ? 'cliente a 1 o 2 sellos del premio' : 'clientes a 1 o 2 sellos del premio', 'alarm', 'pink')}${stat(money(totals.liability), `de saldo por usar, de ${plural(totals.holders, 'cliente', 'clientes')}`, 'coin', 'green')}</dl></section>` : ''}
      <section class="card bf-block"><h3>Cómo funciona</h3><ol class="bf-steps"><li>${art('shopping-bag')}<b>Tu cliente pide</b><span>Por tu tienda web o tu chatbot, con su teléfono de siempre. Ese número es su tarjeta.</span></li><li>${art('sparkles')}<b>Se acredita solo</b><span>Cuando el pedido se entrega o se cobra en caja. En su WhatsApp lleva la liga para ver su avance.</span></li><li>${art('gift')}<b>Lo usa en su siguiente pedido</b><span>Al reconocer su teléfono lo felicitamos y se lo ofrecemos. El descuento ya viene en el total que cobra tu cajero.</span></li></ol></section>`;
  }

  // ───────── Clientes ─────────
  const soon = (state) => state.expiresAt && new Date(state.expiresAt) - Date.now() < 7 * 86400000;
  const FILTERS = [['todos', 'Todos', () => true], ['premio', 'Con premio listo', (m) => m.stamps.rewards > 0], ['casi', 'Les falta poco', (m) => m.stamps.progress > 0 && m.stamps.needed - m.stamps.progress <= 2], ['saldo', 'Con saldo', (m) => m.cashback.balance > 0], ['vence', 'Vence en 7 días', (m) => soon(m.stamps) || soon(m.cashback)]];
  function membersHtml() {
    const query = SEARCH.trim().toLowerCase();
    const digits = query.replace(/\D/g, '');
    const test = FILTERS.find(([id]) => id === FILTER)[2];
    const list = STATE.members.filter((member) => test(member) && (!query || member.name.toLowerCase().includes(query) || (digits.length > 2 && member.phone.replace(/\D/g, '').includes(digits))))
      .sort((a, b) => new Date(b.lastAt || 0) - new Date(a.lastAt || 0));
    if (!list.length) return `<p class="bf-empty">${STATE.members.length ? 'Ningún cliente coincide.' : 'Aquí aparecerán tus clientes en cuanto se entregue su primer pedido en línea con un beneficio activo.'}</p>`;
    return `${list.slice(0, SHOWN).map((member) => `<button type="button" class="bf-member" data-member="${member.id}"><span class="cust">${custAvatar(member.name)}</span><span class="who"><b>${esc(member.name)}</b><small>${esc(member.phone)}</small></span>
      <span class="bf-meter"><b>${member.stamps.progress} de ${member.stamps.needed} sellos</b><i><em style="width:${member.stamps.rewards ? 100 : member.stamps.progress / member.stamps.needed * 100}%"></em></i>${member.stamps.rewards ? `<small class="ready">${plural(member.stamps.rewards, 'premio listo', 'premios listos')}</small>` : ''}</span>
      <span class="cash"><b>${money(member.cashback.balance)}</b><small>de saldo</small></span><i class="ph-bold ph-caret-right"></i></button>`).join('')}${list.length > SHOWN ? `<button type="button" class="btn btn-ghost" id="bfMore">Ver más (${list.length - SHOWN})</button>` : ''}`;
  }
  const clientesTab = () => `<section class="card bf-block"><input type="search" id="bfSearch" class="bf-search" placeholder="Buscar por nombre o teléfono" aria-label="Buscar cliente" value="${esc(SEARCH)}">
    <div class="segmented bf-filters">${FILTERS.map(([id, label, test]) => `<button type="button" data-filter="${id}" aria-pressed="${FILTER === id}" class="${FILTER === id ? 'on' : ''}">${label} (${STATE.members.filter(test).length})</button>`).join('')}</div><div id="bfMembers">${membersHtml()}</div></section>`;

  function reminder(member) {
    const { stamps, cashback } = member;
    const lines = [`Hola ${member.name.split(' ')[0]}, te escribimos de ${businessName()}.`];
    if (stamps.rewards) lines.push(`Ya tienes tu premio: ${rewardText(STATE.config.stamps)}. Úsalo en tu próximo pedido.`);
    else if (stamps.progress && STATE.config.stamps.enabled) lines.push(`Llevas ${stamps.progress} de ${stamps.needed} sellos. Te ${stamps.needed - stamps.progress === 1 ? 'falta 1' : `faltan ${stamps.needed - stamps.progress}`} para: ${rewardText(STATE.config.stamps)}.`);
    if (cashback.balance > 0) lines.push(`Tienes ${money(cashback.balance)} de saldo para tu siguiente compra${cashback.expiresAt ? `. ${cashback.expiring < cashback.balance ? `${money(cashback.expiring)} vencen` : 'Vence'} el ${dateText(cashback.expiresAt)}` : ''}.`);
    return lines.join('\n');
  }

  function memberHtml() {
    const member = MEMBER;
    const amount = (move) => `${move.amount > 0 ? '+' : '−'}${move.program === 'stamps' ? plural(Math.abs(move.amount), 'sello', 'sellos') : money(Math.abs(move.amount))}`;
    const phone = member.phone.replace(/\D/g, '');
    return `<header><div><h2>${esc(member.name)}</h2><p>${esc(member.phone)}</p></div><button type="button" class="bf-close" data-close-member aria-label="Cerrar"><i class="ph-bold ph-x"></i></button></header>
      <div class="bf-member-cards">${window.BenefitCard.stamps({ ...STATE.config.stamps, ...brand(), reward: rewardText(STATE.config.stamps), progress: member.stamps.rewards ? member.stamps.needed : member.stamps.progress, foot: [member.stamps.rewards ? plural(member.stamps.rewards, 'premio listo', 'premios listos') : '', member.stamps.expiresAt ? `${plural(member.stamps.expiring, 'sello vence', 'sellos vencen')} el ${dateText(member.stamps.expiresAt)}` : ''].filter(Boolean).join('. ') })}
        ${window.BenefitCard.wallet({ name: STATE.config.cashback.name, color: STATE.config.cashback.color, ...brand(), label: 'Saldo', amount: money(member.cashback.balance), foot: member.cashback.expiresAt ? `${money(member.cashback.expiring)} vencen el ${dateText(member.cashback.expiresAt)}` : '' })}</div>
      <a class="btn btn-ghost" href="https://wa.me/${phone.length === 10 && STATE.currency === 'MXN' ? `52${phone}` : phone}?text=${encodeURIComponent(reminder(member))}" target="_blank" rel="noopener"><i class="ph-bold ph-whatsapp-logo"></i> Recordarle por WhatsApp</a>
      <h3>Corregir su saldo</h3><form id="bfAdjust" class="bf-adjust"><label class="bf-field"><span>Beneficio</span><select name="program"><option value="stamps">Sellos</option><option value="cashback">Cashback</option></select></label>
        <label class="bf-field"><span>Movimiento</span><select name="sign"><option value="1">Agregar</option><option value="-1">Quitar</option></select></label>
        <label class="bf-field"><span>Cantidad</span><input type="number" name="amount" min="0.01" step="0.01" inputmode="decimal" required></label>
        <label class="bf-field wide"><span>Motivo</span><input type="text" name="note" maxlength="160" minlength="3" required placeholder="Compró en mostrador"></label><p class="bf-error" role="alert" hidden></p><button type="submit" class="btn btn-primary">Aplicar</button></form>
      <h3>Movimientos</h3>${member.moves.length ? `<ul class="bf-moves">${member.moves.map((move) => `<li class="${move.voided ? 'void' : ''}"><div><b>${KIND[move.kind] || ''}${move.order_id ? ` del pedido ${move.order_id}` : ''}</b><small>${dateText(move.created_at)}${move.voided ? '. Anulado: pedido cancelado' : ''}${move.kind === 'adjust' ? `. ${esc(move.note)}${move.actor ? ` (${esc(move.actor)})` : ''}` : ''}</small></div><span class="${move.amount > 0 ? 'plus' : ''}">${amount(move)}</span></li>`).join('')}</ul>` : '<p class="bf-note">Sin movimientos.</p>'}`;
  }

  async function openMember(id) {
    try {
      MEMBER = await api(`/api/benefits/members/${id}`);
      el('bfMember').innerHTML = memberHtml();
      if (!el('bfMember').open) el('bfMember').showModal();
    } catch (error) { toast(error.message, true); }
  }

  async function adjust(form) {
    const data = new FormData(form);
    const error = form.querySelector('.bf-error');
    const button = form.querySelector('[type=submit]');
    button.disabled = true;
    try {
      await api(`/api/benefits/members/${MEMBER.id}/adjust`, json('POST', { program: data.get('program'), amount: Number(data.get('amount')) * Number(data.get('sign')), note: data.get('note') }));
      const fresh = await api('/api/benefits');
      STATE = { ...fresh, config: STATE.config };
      el('bfMembers').innerHTML = membersHtml();
      await openMember(MEMBER.id);
      toast('Saldo corregido');
    } catch (problem) { error.textContent = problem.message; error.hidden = false; button.disabled = false; }
  }

  const reglasTab = () => `${card('Dónde aplican', '', `${toggle('channels.web', 'Tienda web', 'Gana y usa sus beneficios al comprar en tu página.', 'ph-storefront')}${toggle('channels.chatbot', 'Chatbot', 'Gana y usa sus beneficios al pedir por el chatbot.', 'ph-robot')}`)}
    ${card('Protección del saldo', 'Al escribir su teléfono, el cliente ve lo que lleva y puede usarlo. Quien sepa el teléfono de otra persona también podría gastarlo.', toggle('askProof', 'Pedir además el número de un pedido anterior', 'Más seguro, con un paso extra: se pide una vez por dispositivo en la tienda. En WhatsApp no hace falta.', 'ph-shield-check'), 'shield')}
    ${card('Lo que ya está cuidado', '', rulesList(['Se usa un beneficio por pedido: la tarjeta o el saldo, no los dos.', 'El envío no gana sellos ni cashback, y tampoco se descuenta.', 'Un pedido cancelado quita lo que ganó y devuelve lo que usó.', 'Cuentan las compras hechas desde que activas cada beneficio.', 'Si apagas uno, los saldos se guardan y vuelven al encenderlo. Las fechas de vencimiento siguen corriendo.']))}`;

  // ───────── Pintar ─────────
  function render() {
    const body = { resumen: resumenTab, stamps: stampsTab, cashback: cashbackTab, clientes: clientesTab, reglas: reglasTab }[TAB]();
    el('benefitsRoot').innerHTML = `<div class="ws-tabs" role="navigation" aria-label="Secciones de Beneficios">${TABS.map(([id, label, icon, color]) => `<button type="button" data-tab="${id}" style="--tab:${color}" class="${TAB === id ? 'on' : ''}" ${TAB === id ? 'aria-current="page"' : ''}>${art(icon)} ${label}</button>`).join('')}</div><div class="bf-body" style="--tab:${TABS.find(([id]) => id === TAB)[3]}">${body}</div>
      <div class="ws-savebar" id="bfSavebar"><span>Tienes cambios sin guardar</span><button type="button" class="btn btn-ghost" id="bfDiscard">Descartar</button><button type="button" class="btn btn-primary" id="bfSave">Guardar cambios</button></div><dialog class="bf-dialog" id="bfMember" aria-label="Beneficios del cliente"></dialog>`;
    syncSavebar();
  }
  function syncSavebar() {
    if (!el('bfSavebar')) return;
    el('bfSavebar').hidden = !dirty();
    el('bfSave').disabled = SAVING; el('bfDiscard').disabled = SAVING;
    el('bfSave').textContent = SAVING ? 'Guardando' : 'Guardar cambios';
  }
  function changed(redraw = false) {
    if (redraw) return render();
    if (el('bfPreview')) el('bfPreview').innerHTML = previewHtml(TAB);
    if (el('bfSim')) el('bfSim').innerHTML = TAB === 'stamps' ? stampSimHtml() : cashSimHtml();
    syncSavebar();
  }
  async function save() {
    if (SAVING) return;
    SAVING = true; syncSavebar();
    try { adopt(await api('/api/benefits', json('PUT', { config: DRAFT }))); render(); toast('Beneficios guardados'); } catch (error) { toast(error.message || 'No se pudo guardar', true); } finally { SAVING = false; syncSavebar(); }
  }

  function bind() {
    if (bound) return;
    bound = true;
    const root = el('benefitsRoot');
    window.addEventListener('beforeunload', (event) => { if (dirty()) event.preventDefault(); });
    root.addEventListener('input', (event) => {
      const { target } = event;
      if (target.dataset.path) {
        if (target.type === 'checkbox') { write(target.dataset.path, target.checked); return changed(target.dataset.path.endsWith('.enabled')); }
        write(target.dataset.path, target.type === 'number' ? Number(target.value) || 0 : target.value);
        // Mientras se escribe, la vista previa no debe intentar pintar 0 o 500 sellos.
        if (target.dataset.path === 'stamps.needed') DRAFT.stamps.needed = Math.min(30, Math.max(2, Math.round(DRAFT.stamps.needed)));
        return changed();
      }
      if (target.id === 'bfTicket') { TICKET = Math.max(0, Number(target.value) || 0); return changed(); }
      if (target.id === 'bfProductSearch') { PRODUCT_SEARCH = target.value; el('bfProducts').innerHTML = productsHtml(); return; }
      if (target.id === 'bfSearch') { SEARCH = target.value; SHOWN = 60; el('bfMembers').innerHTML = membersHtml(); return; }
      if (target.dataset.product) {
        const id = Number(target.dataset.product);
        const { reward } = DRAFT.stamps;
        reward.productIds = target.checked ? [...reward.productIds, id] : reward.productIds.filter((item) => item !== id);
        changed();
      }
    });
    // Al salir del campo se muestra el valor que de verdad quedó.
    root.addEventListener('change', (event) => { if (event.target.dataset.path === 'stamps.needed') event.target.value = DRAFT.stamps.needed; });
    root.addEventListener('submit', (event) => { event.preventDefault(); if (event.target.id === 'bfAdjust') adjust(event.target); });
    root.addEventListener('click', (event) => {
      if (event.target.id === 'bfMember') return event.target.close();
      const button = event.target.closest('button');
      if (!button) return;
      const { dataset } = button;
      if (dataset.tab) { TAB = dataset.tab; render(); return scrollTo({ top: 0 }); }
      if (button.id === 'bfSave') return save();
      if (button.id === 'bfDiscard') { DRAFT = clone(STATE.config); return render(); }
      if (button.id === 'bfMore') { SHOWN += 60; el('bfMembers').innerHTML = membersHtml(); return; }
      if (dataset.filter) { FILTER = dataset.filter; SHOWN = 60; return render(); }
      if (dataset.member) return openMember(dataset.member);
      if (dataset.closeMember !== undefined) return el('bfMember').close();
      if (dataset.preset) {
        const [kind, id] = dataset.preset.split(':');
        if (kind === 'stamps') { const preset = STAMP_PRESETS.find((item) => item.id === id).set(); Object.assign(DRAFT.stamps, preset, { reward: { ...DRAFT.stamps.reward, label: '', maxDiscount: 0, ...preset.reward } }); } else Object.assign(DRAFT.cashback, CASH_PRESETS.find((item) => item.id === id).set);
        render();
        return toast(kind === 'stamps' && DRAFT.stamps.reward.type === 'product' && !DRAFT.stamps.reward.productIds.length ? 'Esquema aplicado. Falta elegir el producto gratis' : 'Esquema aplicado. Ajústalo a tu gusto');
      }
      if (dataset.day) { const list = read(dataset.day); const day = Number(dataset.value); write(dataset.day, list.includes(day) ? list.filter((item) => item !== day) : [...list, day].sort()); return redrawKeeping(`[data-day="${dataset.day}"][data-value="${day}"]`); }
      if (dataset.set) {
        // Un descuento de $150 no puede volverse 150 %: al cambiar de tipo se pone un valor razonable.
        if (dataset.set === 'stamps.reward.type' && dataset.value !== DRAFT.stamps.reward.type) Object.assign(DRAFT.stamps.reward, { value: dataset.value === 'percent' ? 20 : nice(ticket() * 0.5), label: '' });
        write(dataset.set, dataset.value);
        return redrawKeeping(`[data-set="${dataset.set}"][data-value="${dataset.value}"]`);
      }
    });
  }
  function redrawKeeping(selector) { const top = scrollY; render(); scrollTo({ top }); el('benefitsRoot').querySelector(selector)?.focus({ preventScroll: true }); }

  window.loadBenefits = async () => {
    bind();
    // Con cambios sin guardar no se pisa lo que el dueño estaba editando.
    if (dirty()) return render();
    if (!STATE) el('benefitsRoot').innerHTML = '<p class="bf-empty">Cargando tus beneficios</p>';
    try { adopt(await api('/api/benefits')); render(); } catch (error) { el('benefitsRoot').innerHTML = `<p class="bf-empty">${esc(error.message)}</p>`; }
  };
})();
