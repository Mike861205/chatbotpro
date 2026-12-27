// Tarjetas de beneficios (sellos y cashback). Las comparten el panel, la tienda y la liga personal del
// cliente, para que el dueño vea exactamente lo mismo que su cliente.
window.BenefitCard = (() => {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const art = (name, className = '') => `<img class="bc-art ${className}" src="/static/img/benefits/${String(name).replace(/[^a-z-]/g, '')}.svg" alt="" draggable="false">`;
  const columns = (count) => (count <= 5 ? count : count <= 14 ? Math.ceil(count / 2) : Math.ceil(count / 3));
  const logoHtml = (logo, business) => `<span class="bc-logo">${logo ? `<img src="${esc(logo)}" alt="">` : esc(String(business || '?').trim()[0] || '?').toUpperCase()}</span>`;
  const head = ({ logo, business, name }, extra = '') => `<div class="bc-top">${logoHtml(logo, business)}<div><b>${esc(business)}</b><small>${esc(name)}</small></div>${extra}</div>`;

  function stamps({ name, business, logo = '', color, icon, needed, progress = 0, reward, foot = '' }) {
    const left = needed - progress;
    const slots = Array.from({ length: needed }, (_, index) => {
      const prize = index === needed - 1;
      return `<span class="bc-slot ${index < progress ? 'on' : ''} ${prize ? 'prize' : ''}">${art(prize ? 'gift' : icon)}</span>`;
    }).join('');
    return `<div class="bc-card bc-${esc(color)}" role="img" aria-label="${esc(`${name} de ${business}: ${progress} de ${needed} sellos. Premio: ${reward}`)}">
      <div class="bc-main">${head({ logo, business, name }, `<span class="bc-count">${progress}<em>/${needed}</em></span>`)}
        <div class="bc-slots" style="--bc-cols:${columns(needed)}">${slots}</div></div>
      <div class="bc-stub">${art('trophy')}<div><b>${esc(reward)}</b><small>${esc(left > 0 ? `Te ${left === 1 ? 'falta 1 sello' : `faltan ${left} sellos`} para tu premio` : 'Tu premio está listo')}${foot ? `. ${esc(foot)}` : ''}</small></div></div></div>`;
  }

  function wallet({ name, business, logo = '', color = 'bosque', amount, foot = '', label = 'Tu saldo' }) {
    return `<div class="bc-card bc-wallet bc-${esc(color)}"><div class="bc-main">${head({ logo, business, name })}
      <div class="bc-amount"><span>${esc(label)}</span><b>${esc(amount)}</b></div>${art('money', 'bc-hero')}</div>
      <div class="bc-stub">${art('coin')}<div><small>${esc(foot || 'Úsalo como dinero en tu siguiente pedido')}</small></div></div></div>`;
  }

  const DAYS = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
  const dayText = (list) => (list.length === 7 ? 'todos los días' : `los ${list.map((day) => DAYS[day]).join(', ').replace(/, ([^,]*)$/, ' y $1')}`);

  /** Cómo se gana y cómo se usa, en frases cortas. `money` da formato a los montos. */
  function stampRules(program, money) {
    return [
      program.earnBy === 'amount' ? `Ganas 1 sello por cada ${money(program.amountPerStamp)} de compra${program.minPurchase ? `, en compras desde ${money(program.minPurchase)}` : ''}.` : `Ganas 1 sello por cada compra${program.minPurchase ? ` desde ${money(program.minPurchase)}` : ''}.`,
      program.doubleDays.length ? `Sellos dobles ${dayText(program.doubleDays)}.` : '',
      program.maxPerDay ? `Cuentan hasta ${program.maxPerDay === 1 ? '1 compra' : `${program.maxPerDay} compras`} por día.` : '',
      program.expireDays ? `Cada sello dura ${program.expireDays} días.` : 'Tus sellos no vencen.',
    ].filter(Boolean);
  }
  function cashbackRules(cashback, money) {
    return [
      `Te regresamos ${cashback.percent}\u00a0% de cada compra${cashback.minPurchase ? ` desde ${money(cashback.minPurchase)}` : ''}.`,
      cashback.boostDays.length && cashback.boostPercent > cashback.percent ? `${cashback.boostPercent}\u00a0% ${dayText(cashback.boostDays)}.` : '',
      cashback.redeemMaxPercent < 100 ? `Puedes pagar con tu saldo hasta ${cashback.redeemMaxPercent}\u00a0% de un pedido.` : 'Puedes pagar con tu saldo todo un pedido.',
      cashback.redeemMin ? `Se usa a partir de ${money(cashback.redeemMin)} de saldo.` : '',
      cashback.expireDays ? `El saldo dura ${cashback.expireDays} días.` : 'Tu saldo no vence.',
    ].filter(Boolean);
  }
  return { art, stamps, wallet, stampRules, cashbackRules, dayText };
})();
