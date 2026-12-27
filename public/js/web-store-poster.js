/* Cartel imprimible con el QR de la tienda web: logo, nombre y teléfonos del negocio.
   Se dibuja en un lienzo tamaño carta a 300 ppp; lo que se ve es lo que se descarga. */
(function (root) {
  'use strict';

  const WIDTH = 1275;
  const HEIGHT = 1650;
  const SCALE = 2;
  const FONT = '"Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif';
  const INK = '#111827';

  /** 526241310357 → 624 131 0357. Lo que no sea un número se deja como lo escribieron. */
  function formatPhone(value) {
    const raw = String(value || '').trim();
    if (!/^\+?[\d\s().-]+$/.test(raw)) return raw;
    const digits = raw.replace(/\D/g, '');
    const group = (ten) => `${ten.slice(0, 3)} ${ten.slice(3, 6)} ${ten.slice(6)}`;
    const mx = digits.match(/^521?(\d{10})$/);
    if (mx) return group(mx[1]);
    if (digits.length === 10) return group(digits);
    if (digits.length === 11 && digits.startsWith('1')) return `+1 ${group(digits.slice(1))}`;
    return digits.length > 10 ? `+${digits}` : raw;
  }

  /** Qué teléfonos van abajo: uno por sucursal si cada una recibe lo suyo; si no, el de la tienda. */
  function contacts(data) {
    const branches = (data.branches || []).slice(0, 6).map((branch) => ({ label: branch.name, value: formatPhone(branch.whatsapp) }));
    if (branches.length > 1) return branches;
    const whatsapp = branches[0]?.value || formatPhone(data.whatsapp);
    const phone = formatPhone(data.phone);
    const list = [];
    if (whatsapp) list.push({ label: 'Pedidos por WhatsApp', value: whatsapp });
    if (phone && phone.replace(/\D/g, '') !== whatsapp.replace(/\D/g, '')) list.push({ label: 'Teléfono', value: phone });
    return list;
  }

  const rgb = (hex) => {
    const match = /^#?([0-9a-f]{6})$/i.exec(String(hex || '')) || [null, 'ff6b35'];
    return [0, 2, 4].map((at) => parseInt(match[1].slice(at, at + 2), 16));
  };
  const shade = (hex, amount) => `rgb(${rgb(hex).map((c) => Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount)).join(',')})`;
  const isLight = (hex) => { const [r, g, b] = rgb(hex); return (r * 299 + g * 587 + b * 114) / 1000 > 165; };

  function box(ctx, x, y, w, h, r, fill) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fillStyle = fill;
    ctx.fill();
  }

  // Escribe centrado y achica la letra hasta que quepa; nunca corta el nombre del negocio.
  function fitText(ctx, text, x, y, maxWidth, size, weight, color, min = 18) {
    let px = size;
    do { ctx.font = `${weight} ${px}px ${FONT}`; px -= 2; } while (ctx.measureText(text).width > maxWidth && px > min);
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y, maxWidth);
  }

  // Nombres largos: se parten en dos renglones antes que achicarlos hasta no leerse.
  function nameLines(ctx, name, maxWidth) {
    ctx.font = `800 92px ${FONT}`;
    const words = name.split(/\s+/);
    if (ctx.measureText(name).width <= maxWidth || words.length < 2) return [name];
    let best = null;
    for (let at = 1; at < words.length; at += 1) {
      const lines = [words.slice(0, at).join(' '), words.slice(at).join(' ')];
      const widest = Math.max(...lines.map((line) => ctx.measureText(line).width));
      if (!best || widest < best.widest) best = { lines, widest };
    }
    return best.lines;
  }

  function phoneBadge(ctx, x, y, size) {
    ctx.beginPath();
    ctx.arc(x, y, size / 2, 0, Math.PI * 2);
    ctx.fillStyle = '#25d366';
    ctx.fill();
    ctx.save();
    ctx.translate(x - size * 0.3, y - size * 0.3);
    ctx.scale((size * 0.6) / 24, (size * 0.6) / 24);
    ctx.fillStyle = '#fff';
    ctx.fill(new Path2D('M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.6 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11.4 11.4 0 0 0 .6 3.6 1 1 0 0 1-.25 1z'));
    ctx.restore();
  }

  function draw(canvas, data, { url, qr, logo }) {
    canvas.width = WIDTH * SCALE;
    canvas.height = HEIGHT * SCALE;
    const ctx = canvas.getContext('2d');
    ctx.scale(SCALE, SCALE);
    const center = WIDTH / 2;
    const color = data.color || '#ff6b35';
    const onColor = isLight(color) ? INK : '#fff';
    const list = contacts(data);
    const rows = list.length > 3 ? 2 : 1;
    const footer = rows === 2 ? 320 : data.address ? 250 : 210;

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    // Cabecera con el color de la tienda.
    const gradient = ctx.createLinearGradient(0, 0, WIDTH, 700);
    gradient.addColorStop(0, shade(color, 0.08));
    gradient.addColorStop(1, shade(color, -0.22));
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(0, 0, WIDTH, 700, [0, 0, 70, 70]);
    ctx.clip();
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, WIDTH, 700);
    ctx.fillStyle = 'rgba(255,255,255,.10)';
    for (const [x, y, r] of [[80, 60, 210], [1210, 250, 250], [190, 640, 130]]) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); }
    ctx.restore();

    // Logo (o las iniciales si el negocio no subió uno).
    box(ctx, center - 120, 50, 240, 240, 56, '#fff');
    if (logo) {
      const scale = Math.min(212 / logo.naturalWidth, 212 / logo.naturalHeight);
      const w = logo.naturalWidth * scale;
      const h = logo.naturalHeight * scale;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(center - 106, 64, 212, 212, 44);
      ctx.clip();
      ctx.drawImage(logo, center - w / 2, 170 - h / 2, w, h);
      ctx.restore();
    } else {
      const initials = String(data.name || '').split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0].toUpperCase()).join('');
      fitText(ctx, initials || '★', center, 174, 200, 110, 800, shade(color, -0.25));
    }

    const lines = nameLines(ctx, String(data.name || 'Mi tienda'), 1110);
    lines.forEach((line, index) => fitText(ctx, line, center, (lines.length === 1 ? 372 : 340) + index * 80, 1110, lines.length === 1 ? 92 : 74, 800, onColor, 34));
    fitText(ctx, data.grocery ? 'Haz tu compra en línea' : 'Haz tu pedido en línea', center, lines.length === 1 ? 460 : 482, 1000, 40, 600, onColor);

    // Tarjeta del QR.
    const stepsY = HEIGHT - footer - 82;
    const top = 530;
    const height = stepsY - 66 - top;
    const side = Math.min(height - 210, 640);
    ctx.save();
    ctx.shadowColor = 'rgba(15,23,42,.22)';
    ctx.shadowBlur = 80;
    ctx.shadowOffsetY = 30;
    box(ctx, center - 430, top, 860, height, 56, '#fff');
    ctx.restore();
    fitText(ctx, data.grocery ? 'ESCANEA Y COMPRA' : 'ESCANEA Y PIDE', center, top + 68, 780, 62, 800, INK);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(qr, center - side / 2, top + 118, side, side);
    ctx.imageSmoothingEnabled = true;
    const shortUrl = String(url).replace(/^https?:\/\//, '');
    ctx.font = `700 30px ${FONT}`;
    const pill = Math.min(800, ctx.measureText(shortUrl).width + 60);
    box(ctx, center - pill / 2, top + height - 76, pill, 56, 28, '#f1f5f9');
    fitText(ctx, shortUrl, center, top + height - 47, 760, 30, 700, '#334155');

    // Tres pasos.
    const badge = isLight(color) ? shade(color, -0.35) : color;
    ['Abre la cámara', 'Escanea el código', data.grocery ? 'Haz tu compra' : 'Haz tu pedido'].forEach((step, index) => {
      const x = 240 + index * 398;
      ctx.font = `700 31px ${FONT}`;
      const width = 54 + 16 + ctx.measureText(step).width;
      const left = x - width / 2;
      ctx.beginPath();
      ctx.arc(left + 27, stepsY, 27, 0, Math.PI * 2);
      ctx.fillStyle = badge;
      ctx.fill();
      fitText(ctx, String(index + 1), left + 27, stepsY + 1, 40, 30, 800, '#fff');
      ctx.font = `700 31px ${FONT}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = INK;
      ctx.fillText(step, left + 70, stepsY + 1);
    });

    // Pie con los teléfonos.
    const footerTop = HEIGHT - footer;
    ctx.fillStyle = INK;
    ctx.fillRect(0, footerTop, WIDTH, footer);
    ctx.fillStyle = color;
    ctx.fillRect(0, footerTop, WIDTH, 10);
    const accent = shade(color, isLight(color) ? 0 : 0.45);

    if (!list.length) {
      fitText(ctx, 'Pide desde tu celular, sin instalar nada', center, footerTop + 90, 1150, 40, 700, '#fff');
    } else if (list.length === 1) {
      const [only] = list;
      fitText(ctx, only.label.toUpperCase(), center, footerTop + 58, 1100, 30, 800, accent);
      ctx.font = `800 84px ${FONT}`;
      const width = Math.min(ctx.measureText(only.value).width, 940);
      phoneBadge(ctx, center - width / 2 - 62, footerTop + 134, 88);
      fitText(ctx, only.value, center + 8, footerTop + 137, 940, 84, 800, '#fff');
    } else {
      const perRow = rows === 2 ? Math.ceil(list.length / 2) : list.length;
      list.forEach((item, index) => {
        const row = Math.floor(index / perRow);
        const inRow = row === 0 ? Math.min(perRow, list.length) : list.length - perRow;
        const column = WIDTH / inRow;
        const x = column * (index - row * perRow) + column / 2;
        const y = footerTop + 62 + row * 128;
        fitText(ctx, item.label.toUpperCase(), x, y, column - 40, 28, 800, accent, 16);
        fitText(ctx, item.value, x, y + 58, column - 40, 58, 800, '#fff', 24);
      });
    }
    if (data.address && rows === 1) fitText(ctx, data.address, center, HEIGHT - 34, 1150, 28, 600, '#cbd5e1', 18);
  }

  const loadImage = (src) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('No se pudo cargar la imagen'));
    image.src = src;
  });

  function printImage(src) {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    document.body.appendChild(frame);
    const page = frame.contentDocument;
    page.open();
    page.write('<!doctype html><title>Cartel QR</title><style>@page{size:letter portrait;margin:0}html,body{margin:0;height:100%}img{display:block;width:100%;height:100%;object-fit:contain}</style><img alt="">');
    page.close();
    const image = page.querySelector('img');
    image.onload = () => {
      frame.contentWindow.focus();
      frame.contentWindow.print();
      setTimeout(() => frame.remove(), 60000);
    };
    image.src = src;
  }

  async function open(data, url) {
    document.getElementById('wsPoster')?.remove();
    const dialog = document.createElement('dialog');
    dialog.id = 'wsPoster';
    dialog.className = 'ws-poster';
    dialog.setAttribute('aria-label', 'Cartel con tu código QR');
    dialog.innerHTML = `<header><div><h3>Tu cartel para imprimir</h3><p>Tamaño carta, con el logo, nombre y teléfono de tu negocio.</p></div>
      <button type="button" class="btn btn-ghost btn-icon" data-poster-close aria-label="Cerrar"><i class="ph-bold ph-x"></i></button></header>
      <div class="ws-poster-view"><p class="hint">Preparando tu cartel…</p><canvas hidden></canvas></div>
      <footer><button type="button" class="btn btn-primary" data-poster-download disabled><i class="ph-bold ph-download-simple"></i> Descargar cartel</button>
      <button type="button" class="btn btn-ghost" data-poster-print disabled><i class="ph-bold ph-printer"></i> Imprimir</button>
      <a class="btn btn-ghost" href="/api/web-store/qr.png?size=1000" download="qr-tienda.png"><i class="ph-bold ph-qr-code"></i> Solo el QR</a></footer>`;
    document.body.appendChild(dialog);
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', (event) => { if (event.target === dialog || event.target.closest('[data-poster-close]')) dialog.close(); });
    dialog.showModal();

    const canvas = dialog.querySelector('canvas');
    const message = dialog.querySelector('.ws-poster-view p');
    try {
      const [qr, logo] = await Promise.all([
        loadImage('/api/web-store/qr.png?size=1000'),
        data.logo ? loadImage(data.logo).catch(() => null) : null,
        Promise.all(['600', '700', '800'].map((weight) => document.fonts.load(`${weight} 40px "Plus Jakarta Sans"`))).catch(() => null),
      ]);
      draw(canvas, data, { url, qr, logo });
    } catch {
      message.textContent = 'No pudimos preparar el cartel. Revisa tu conexión e intenta de nuevo.';
      return;
    }
    canvas.hidden = false;
    message.remove();
    const png = () => new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const withPng = async (use) => {
      const href = URL.createObjectURL(await png());
      use(href);
      setTimeout(() => URL.revokeObjectURL(href), 60000);
    };
    const download = dialog.querySelector('[data-poster-download]');
    const print = dialog.querySelector('[data-poster-print]');
    download.disabled = false;
    print.disabled = false;
    download.addEventListener('click', () => withPng((href) => {
      const link = document.createElement('a');
      link.href = href;
      link.download = `cartel-qr-${data.slug || 'tienda'}.png`;
      link.click();
    }));
    print.addEventListener('click', () => withPng(printImage));
  }

  const api = { open, draw, contacts, formatPhone };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WebStorePoster = api;
})(typeof window !== 'undefined' ? window : globalThis);
