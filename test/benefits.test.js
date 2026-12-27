const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const kit = require('../src/utils/benefits');

const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const day = (offset, base = '2026-12-01T18:00:00Z') => new Date(new Date(base).getTime() + offset * 86400000).toISOString();
const move = (id, amount, at, expires = null, voided = false) => ({ id, amount, created_at: day(at), expires_at: expires === null ? null : day(expires), voided });
const on = (extra = {}) => kit.normalizeBenefits({
  stamps: { enabled: true, needed: 5, reward: { type: 'amount', value: 100 }, ...extra.stamps },
  cashback: { enabled: true, percent: 5, ...extra.cashback },
});

test('el saldo gasta primero lo que vence antes y descarta lo vencido', () => {
  const moves = [move(1, 50, 0, 30), move(2, 40, 1, 10), move(3, -30, 2)];
  assert.equal(kit.ledgerState(moves, new Date(day(3))).balance, 60);
  assert.equal(kit.ledgerState(moves, new Date(day(3))).expiring, 10, 'del segundo sólo quedan 10');
  assert.equal(kit.ledgerState(moves, new Date(day(15))).balance, 50);
  assert.deepEqual(kit.ledgerState(moves, new Date(day(40))), { balance: 0, expiresAt: null, expiring: 0 });
});

test('si se cancela la compra que dio un saldo ya usado, queda como adeudo de lo siguiente', () => {
  const moves = [move(1, 50, 0, null, true), move(2, -50, 1), move(3, 80, 2)];
  assert.equal(kit.ledgerState(moves.slice(0, 2), new Date(day(3))).balance, 0);
  assert.equal(kit.ledgerState(moves, new Date(day(3))).balance, 30);
});

test('sellos por compra o por monto, días dobles, mínimo y tope por día', () => {
  const byOrder = on({ stamps: { minPurchase: 100, doubleDays: [2] } });
  assert.equal(kit.earnFor(byOrder, { net: 99, weekday: 1 }).stamps, 0);
  assert.equal(kit.earnFor(byOrder, { net: 100, weekday: 1 }).stamps, 1);
  assert.equal(kit.earnFor(byOrder, { net: 100, weekday: 2 }).stamps, 2);
  assert.equal(kit.earnFor(byOrder, { net: 100, weekday: 2, stampsToday: 1 }).stamps, 0);
  const byAmount = on({ stamps: { earnBy: 'amount', amountPerStamp: 1.1 } });
  assert.equal(kit.earnFor(byAmount, { net: 3.3, weekday: 1 }).stamps, 3, 'sin perder un sello por decimales');
});

test('cashback con tope, días con más porcentaje y promociones excluidas', () => {
  assert.equal(kit.earnFor(on(), { net: 199.99, weekday: 1 }).cashback, 10);
  assert.equal(kit.earnFor(on({ cashback: { maxPerOrder: 8 } }), { net: 1000, weekday: 1 }).cashback, 8);
  assert.equal(kit.earnFor(on({ cashback: { boostDays: [1], boostPercent: 10 } }), { net: 100, weekday: 1 }).cashback, 10);
  assert.equal(kit.earnFor(on({ cashback: { onPromos: false } }), { net: 300, promoNet: 100, weekday: 1 }).cashback, 10);
});

test('el canje respeta topes y regala el producto sin sus extras', () => {
  const items = [{ productId: 7, qty: 2, price: 60, lineTotal: 120, modifiersExtraPrice: 10 }, { productId: 8, qty: 1, price: 30, lineTotal: 30 }];
  assert.equal(kit.redeemQuote(on(), 'cashback', 500, items).discount, 75, 'la mitad del pedido');
  assert.equal(kit.redeemQuote(on({ cashback: { redeemMin: 50 } }), 'cashback', 40, items).reason, 'min');
  assert.equal(kit.redeemQuote(on(), 'stamps', 4, items).discount, 0);
  assert.deepEqual(kit.redeemQuote(on(), 'stamps', 5, items), { discount: 100, cost: 5, reason: '' });
  const free = (productIds) => kit.redeemQuote(on({ stamps: { reward: { type: 'product', productIds } } }), 'stamps', 5, items);
  assert.equal(free([7]).discount, 50);
  assert.equal(free([99]).reason, 'product');
  const percent = on({ stamps: { reward: { type: 'percent', value: 50, maxDiscount: 40 } } });
  assert.equal(kit.redeemQuote(percent, 'stamps', 5, items).discount, 40);
});

test('el descuento se reparte al centavo, no se acumula y se puede quitar', () => {
  const items = [{ qty: 3, price: 33.33, lineTotal: 99.99 }, { qty: 1, price: 0.01, lineTotal: 0.01 }, { qty: 1, price: 50, lineTotal: 50 }];
  const sum = (list) => Math.round(list.reduce((total, item) => total + item.lineTotal, 0) * 100) / 100;
  const once = kit.applyBenefitDiscount(items, 33.35);
  assert.equal(sum(once), 116.65);
  assert.equal(kit.benefitTotal(once), 33.35);
  assert.equal(sum(kit.applyBenefitDiscount(once, 33.35)), 116.65);
  assert.equal(sum(kit.applyBenefitDiscount(once, 0)), 150);
  assert.equal(sum(kit.applyBenefitDiscount(items, 9999)), 0, 'nunca queda negativo');
});

test('la configuración se valida y conserva la fecha en que empezó cada beneficio', () => {
  const before = kit.normalizeBenefits({ cashback: { enabled: true, startedAt: day(0) } });
  const now = new Date(day(9));
  const next = kit.prepareConfig({ stamps: { enabled: true, reward: { type: 'amount', value: 50 } }, cashback: { enabled: true } }, before, now);
  assert.equal(next.cashback.startedAt, day(0));
  assert.equal(next.stamps.startedAt, now.toISOString());
  assert.equal(kit.prepareConfig({}, before, now).cashback.startedAt, '');
  assert.equal(next.askProof, false, 'el teléfono basta, salvo que el dueño pida más');
  assert.throws(() => kit.prepareConfig({ stamps: { enabled: true, reward: { type: 'product' } } }, before), /Elige al menos un producto/);
  assert.throws(() => kit.prepareConfig({ stamps: { enabled: true, reward: { type: 'percent', value: 150 } } }, before), /100 %/);
  assert.throws(() => kit.prepareConfig({ cashback: { enabled: true }, channels: { web: false, chatbot: false } }, before), /canal/);
});

test('el módulo está conectado: menú, vista, tienda, API sólo del dueño y su permiso', () => {
  const html = source('public/app.html');
  assert.match(html, /data-view="beneficios"/);
  assert.match(html, /id="view-beneficios"/);
  assert.ok(html.indexOf('benefit-card.js') < html.indexOf('js/benefits.js'));
  assert.match(source('public/store.html'), /benefit-card\.js[\s\S]*js\/store\.js/);
  assert.match(source('public/js/app.js'), /beneficios: \(\) => window\.loadBenefits/);
  assert.match(source('src/routes/benefits.js'), /requireModules\('beneficios'\)\);\nrouter\.use\(requireOwner\)/);
  assert.match(source('src/utils/modules.js'), /'beneficios'/);
  assert.match(source('src/utils/webStore.js'), /publicBenefits \} = require\('\.\/benefits'\)/);
});

test('la liga personal sólo abre con su firma, y la firma depende del negocio, el pedido y el teléfono', () => {
  const url = kit.cardUrl('https://x.test', 'mi-negocio', 125, '6241112233');
  assert.match(url, /^https:\/\/x\.test\/beneficios\/mi-negocio\/125-[a-f0-9]{24}$/);
  assert.equal(kit.cardUrl('https://x.test', 'mi-negocio', 125, '+52 624 111 2233'), url, 'con o sin lada es la misma');
  assert.notEqual(kit.cardUrl('https://x.test', 'mi-negocio', 126, '6241112233').split('-').pop(), url.split('-').pop());
  assert.notEqual(kit.cardUrl('https://x.test', 'mi-negocio', 125, '6241112234'), url);
  assert.notEqual(kit.cardUrl('https://x.test', 'otro-local', 125, '6241112233').split('/').pop(), url.split('/').pop());
  assert.equal(kit.cardUrl('', 'mi-negocio', 125, '6241112233'), '');
  assert.equal(kit.cardUrl('https://x.test\\nOTRA_CLAVE=abc123', 'mi-negocio', 125, '6241112233'), url, 'una dirección mal configurada no filtra lo pegado');
  assert.equal(kit.cardUrl('no es una dirección', 'mi-negocio', 125, '6241112233'), '');
  assert.match(kit.cardLinkText(on(), url), /tarjeta de fidelidad y tu cashback/);
  assert.doesNotMatch(kit.cardLinkText(on({ stamps: { enabled: false } }), url), /fidelidad/);
});

test('cada icono de sello tiene su imagen en el proyecto y su nombre en el panel', () => {
  const panel = source('public/js/benefits.js');
  for (const icon of kit.ICONS) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'public/img/benefits', `${icon}.svg`)), icon);
    assert.match(panel, new RegExp(`['{ ]${icon}'?: '`), icon);
  }
  for (const color of kit.COLORS) assert.match(source('public/css/benefit-card.css'), new RegExp(`\\.bc-${color} \\{`));
});
