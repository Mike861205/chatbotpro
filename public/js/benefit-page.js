// Página personal de beneficios: /beneficios/:negocio/:liga
(() => {
  const root = document.getElementById('page');
  const [, , slug, token] = location.pathname.split('/');
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const { art, stamps, wallet, stampRules, cashbackRules } = window.BenefitCard;
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const day = (value) => new Date(value).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' });
  const list = (rules) => `<ul>${rules.map((rule) => `<li>${esc(rule)}</li>`).join('')}</ul>`;
  const KIND = { earn: 'Compra', welcome: 'Regalo de bienvenida', redeem: 'Lo usaste', adjust: 'Ajuste del negocio' };

  function render({ name, business, rewards, card, pending, shopUrl }) {
    const money = (value) => {
      const digits = Number.isInteger(Number(value)) ? 0 : 2;
      try { return new Intl.NumberFormat('es-MX', { style: 'currency', currency: business.currency, currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(value || 0); } catch { return `$${Number(value || 0).toFixed(digits)}`; }
    };
    if (!rewards) { root.innerHTML = `<div class="state"><h1>${esc(business.name)}</h1><p class="lead">Por ahora este negocio no tiene beneficios activos.</p></div>`; return; }
    const brand = { business: business.name, logo: business.logo };
    const { stamps: mine, cashback: cash, moves } = card;
    const ready = rewards.stamps && mine.rewards > 0;
    const missing = rewards.stamps ? mine.needed - mine.progress : 0;
    const title = ready ? `${name ? `${name}, ganaste` : 'Ganaste'} tu premio` : cash.balance > 0 && rewards.cashback ? `${name ? `${name}, tienes` : 'Tienes'} ${money(cash.balance)} para tu siguiente pedido`
      : mine.progress && rewards.stamps ? `${name ? `${name}, te` : 'Te'} ${missing === 1 ? 'falta 1 sello' : `faltan ${missing} sellos`}` : name ? `${name}, aquí crecen tus beneficios` : 'Aquí crecen tus beneficios';
    const cards = [];
    if (rewards.stamps) {
      const foot = [mine.rewards > 1 ? `Tienes ${mine.rewards} premios` : '', mine.expiresAt ? `${plural(mine.expiring, 'sello vence', 'sellos vencen')} el ${day(mine.expiresAt)}` : ''].filter(Boolean).join('. ');
      cards.push(`<section>${stamps({ ...rewards.stamps, ...brand, progress: ready ? mine.needed : mine.progress, foot })}${list(stampRules(rewards.stamps, money))}</section>`);
    }
    if (rewards.cashback) cards.push(`<section>${wallet({ ...rewards.cashback, ...brand, amount: money(cash.balance), foot: cash.expiresAt ? `${money(cash.expiring)} vencen el ${day(cash.expiresAt)}` : '' })}${list(cashbackRules(rewards.cashback, money))}</section>`);
    root.classList.toggle('wide', cards.length > 1);
    root.innerHTML = `<header><h1>${esc(title)}</h1><p class="lead">Tu teléfono es tu tarjeta. Escríbelo en tu próximo pedido en ${esc(business.name)} y te los ofrecemos.</p></header>
      ${pending ? `<p class="pending">${art('sparkles')}<span>Al recibir tu pedido ${pending.orderId} sumas <b>${esc(pending.text)}</b>.</span></p>` : ''}
      <div class="cards">${cards.join('')}</div>
      <a class="btn" href="${esc(shopUrl)}">Hacer otro pedido</a>
      ${moves.length ? `<section><h2>Tus movimientos</h2><ul class="moves">${moves.map((move) => `<li>${art(move.kind === 'redeem' ? 'gift' : move.program === 'stamps' ? rewards.stamps?.icon || 'star' : 'coin')}<div><b>${KIND[move.kind] || ''}</b><small>${day(move.at)}${move.orderId ? `, pedido ${move.orderId}` : ''}</small></div><span class="${move.amount > 0 ? 'plus' : ''}">${move.amount > 0 ? '+' : '−'}${move.program === 'stamps' ? plural(Math.abs(move.amount), 'sello', 'sellos') : money(Math.abs(move.amount))}</span></li>`).join('')}</ul></section>` : ''}
      <p class="save">Guarda esta liga: siempre muestra lo que llevas.</p>`;
  }

  async function load(first) {
    try {
      const response = await fetch(`/api/store/${encodeURIComponent(slug)}/benefits/link/${encodeURIComponent(token)}`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(response.status === 404 ? 'No encontramos esta tarjeta. Abre la liga completa que llegó en tu pedido.' : data.error || 'No pudimos abrir tu tarjeta. Intenta de nuevo.');
      render(data);
    } catch (error) { if (first) root.innerHTML = `<p class="state">${esc(error.message)}</p>`; }
  }
  load(true);
  // Al volver a la página se actualiza: pudo entregarse un pedido.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(false); });
})();
