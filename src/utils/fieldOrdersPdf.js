/** Hojas del almacén: una por pedido (para surtir y que firmen de recibido) y la lista de surtido con todo sumado. */
const { createPdf, wrapText } = require('./simplePdf');

const LEFT = 40;
const RIGHT = 572;
const BOTTOM = 742;
const MUTED = '#6b7280';
const LINE = '#d9dde5';
const SOFT = '#f3f5f9';

const qtyText = (value) => Number(value || 0).toLocaleString('es-MX', { maximumFractionDigits: 3 });
const unitText = (unit) => (unit === 'kg' ? ' kg' : unit === 'liter' ? ' L' : '');
const dayText = (value) => (value ? value.split('-').reverse().join('/') : '');

function moneyFormatter(currency) {
  try {
    const format = new Intl.NumberFormat('es-MX', { style: 'currency', currency: currency || 'MXN' });
    return (value) => format.format(Number(value) || 0);
  } catch { return (value) => `$${(Number(value) || 0).toFixed(2)}`; }
}

function brandOf(business) {
  return /^#[0-9a-f]{6}$/i.test(business.primaryColor || '') ? business.primaryColor : '#ff6b35';
}

function checkbox(pdf, x, y) { pdf.rect(x, y, 10, 10, { stroke: '#4b5563', lineWidth: 1 }); }

function signatures(pdf, y, labels) {
  const width = (RIGHT - LEFT - 24 * (labels.length - 1)) / labels.length;
  labels.forEach((label, index) => {
    const x = LEFT + index * (width + 24);
    pdf.line(x, y, x + width, y, { stroke: '#4b5563' });
    pdf.text(label, x + width / 2, y + 12, { size: 8.5, fill: MUTED, align: 'center' });
  });
}

function drawOrder(pdf, order, business, money) {
  const brand = brandOf(business);
  const first = pdf.pageCount;
  let y;

  const head = () => {
    pdf.addPage();
    pdf.rect(0, 0, pdf.width, 8, { fill: brand });
    pdf.text(business.name, LEFT, 46, { size: 18, bold: true, width: 330 });
    pdf.text(`Almacén: ${order.branchName || 'Sin sucursal'}`, LEFT, 62, { size: 9.5, fill: MUTED, width: 330 });
    pdf.text('PEDIDO', RIGHT, 34, { size: 9, bold: true, fill: MUTED, align: 'right' });
    pdf.text(order.folio, RIGHT, 56, { size: 22, bold: true, fill: brand, align: 'right' });
    y = 78;
  };
  const tableHead = () => {
    pdf.rect(LEFT, y, RIGHT - LEFT, 20, { fill: '#1f2937' });
    const label = (text, x, align = 'left') => pdf.text(text, x, y + 13.5, { size: 8.5, bold: true, fill: '#ffffff', align });
    label('PIDIÓ', 104, 'right');
    label('SURTIDO', 162, 'right');
    label('PRODUCTO', 176);
    label('PRECIO', 492, 'right');
    label('IMPORTE', RIGHT - 8, 'right');
    y += 20;
  };

  head();
  pdf.rect(LEFT, y, RIGHT - LEFT, 74, { fill: SOFT });
  pdf.text('CLIENTE', LEFT + 12, y + 16, { size: 8, bold: true, fill: MUTED });
  pdf.text(order.clientName, LEFT + 12, y + 32, { size: 13, bold: true, width: 310 });
  pdf.text([order.contact, order.phone].filter(Boolean).join(' · ') || 'Sin teléfono registrado', LEFT + 12, y + 46, { size: 9.5, width: 310 });
  wrapText(order.address || 'Sin dirección registrada', 310, 9).slice(0, 2).forEach((line, index) => pdf.text(line, LEFT + 12, y + 58 + index * 10.5, { size: 9, fill: MUTED }));
  [['Vendedor', order.sellerName], ['Levantado', order.takenAt], ['Entregar el', dayText(order.deliveryDate) || 'Lo antes posible']].forEach(([label, value], index) => {
    pdf.text(label, 392, y + 20 + index * 20, { size: 8.5, fill: MUTED });
    pdf.text(value, 450, y + 20 + index * 20, { size: 10, bold: true, width: 114 });
  });
  y += 88;
  tableHead();

  order.lines.forEach((line, index) => {
    const name = wrapText(line.name, 252, 10);
    const height = Math.max(22, name.length * 12 + 10);
    if (y + height > BOTTOM) { head(); tableHead(); }
    if (index % 2) pdf.rect(LEFT, y, RIGHT - LEFT, height, { fill: '#fafbfd' });
    checkbox(pdf, LEFT + 8, y + 6);
    pdf.text(`${qtyText(line.ordered)}${unitText(line.unit)}`, 104, y + 15, { size: 11, bold: true, align: 'right' });
    if (line.picked === null) pdf.line(124, y + 16, 162, y + 16, { stroke: '#9ca3af' });
    else pdf.text(`${qtyText(line.picked)}${unitText(line.unit)}`, 162, y + 15, { size: 11, bold: true, fill: line.picked < line.ordered ? '#b45309' : '#15803d', align: 'right' });
    name.forEach((text, row) => pdf.text(text, 176, y + 15 + row * 12, { size: 10 }));
    pdf.text(money(line.price), 492, y + 15, { size: 9.5, align: 'right' });
    pdf.text(money(line.price * line.qty), RIGHT - 8, y + 15, { size: 10, bold: true, align: 'right' });
    y += height;
    pdf.line(LEFT, y, RIGHT, y, { stroke: LINE, lineWidth: 0.5 });
  });

  const notes = order.notes ? wrapText(`Nota: ${order.notes}`, 300, 9.5) : [];
  if (y + 120 + notes.length * 12 > BOTTOM + 20) head();
  y += 14;
  pdf.rect(372, y, RIGHT - 372, 34, { fill: brand });
  pdf.text('TOTAL', 384, y + 21, { size: 10, bold: true, fill: '#ffffff' });
  pdf.text(money(order.total), RIGHT - 10, y + 23, { size: 17, bold: true, fill: '#ffffff', align: 'right' });
  pdf.text(`${order.lines.length} ${order.lines.length === 1 ? 'producto' : 'productos'} · ${qtyText(order.units)} piezas`, LEFT, y + 14, { size: 10, bold: true });
  notes.forEach((line, index) => pdf.text(line, LEFT, y + 30 + index * 12, { size: 9.5 }));
  signatures(pdf, y + 92 + notes.length * 12, ['Surtió (almacén)', 'Recibió (vendedor)', 'Recibió (cliente)']);

  const total = pdf.pageCount - first;
  for (let page = 0; page < total; page += 1) {
    pdf.onPage(first + page, () => pdf.text(`${order.folio} · Hoja ${page + 1} de ${total}`, RIGHT, 776, { size: 8, fill: MUTED, align: 'right' }));
  }
}

function ordersPdf(orders, business) {
  const pdf = createPdf({ title: orders.length === 1 ? `Pedido ${orders[0].folio}` : `${orders.length} pedidos` });
  const money = moneyFormatter(business.currency);
  for (const order of orders) drawOrder(pdf, order, business, money);
  return pdf.toBuffer();
}

/** Suma de cada producto entre varios pedidos, para juntarlos de una sola vuelta al almacén. */
function pickingLines(orders) {
  const products = new Map();
  for (const order of orders) {
    for (const line of order.lines) {
      const qty = line.picked ?? line.ordered;
      if (!(qty > 0)) continue;
      const key = `${line.productId}:${line.variantId || 0}`;
      const entry = products.get(key) || { name: line.name, unit: line.unit, qty: 0, stock: line.stock, orders: [] };
      entry.qty = Number((entry.qty + qty).toFixed(4));
      entry.orders.push(`${order.folio} ×${qtyText(qty)}`);
      products.set(key, entry);
    }
  }
  return [...products.values()].sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

function pickingPdf(orders, business, printedAt) {
  const pdf = createPdf({ title: 'Lista de surtido' });
  const brand = brandOf(business);
  const lines = pickingLines(orders);
  let y;
  const head = () => {
    pdf.addPage();
    pdf.rect(0, 0, pdf.width, 8, { fill: brand });
    pdf.text('Lista de surtido', LEFT, 46, { size: 18, bold: true });
    pdf.text(business.name, RIGHT, 40, { size: 10, bold: true, align: 'right' });
    pdf.text(printedAt, RIGHT, 54, { size: 9, fill: MUTED, align: 'right' });
    pdf.text(`${orders.length} ${orders.length === 1 ? 'pedido' : 'pedidos'} · ${lines.length} productos`, LEFT, 62, { size: 9.5, fill: MUTED });
    y = 78;
    pdf.rect(LEFT, y, RIGHT - LEFT, 20, { fill: '#1f2937' });
    pdf.text('JUNTAR', 118, y + 13.5, { size: 8.5, bold: true, fill: '#ffffff', align: 'right' });
    pdf.text('PRODUCTO', 132, y + 13.5, { size: 8.5, bold: true, fill: '#ffffff' });
    pdf.text('PARA LOS PEDIDOS', 372, y + 13.5, { size: 8.5, bold: true, fill: '#ffffff' });
    y += 20;
  };
  head();
  lines.forEach((line, index) => {
    const name = wrapText(line.name, 228, 10.5);
    const detail = wrapText(line.orders.join(', '), 194, 8.5);
    const height = Math.max(24, name.length * 12.5 + 11, detail.length * 10.5 + 11);
    if (y + height > BOTTOM) head();
    if (index % 2) pdf.rect(LEFT, y, RIGHT - LEFT, height, { fill: '#fafbfd' });
    checkbox(pdf, LEFT + 8, y + 7);
    pdf.text(`${qtyText(line.qty)}${unitText(line.unit)}`, 118, y + 16.5, { size: 13, bold: true, align: 'right' });
    name.forEach((text, row) => pdf.text(text, 132, y + 16 + row * 12.5, { size: 10.5 }));
    detail.forEach((text, row) => pdf.text(text, 372, y + 15.5 + row * 10.5, { size: 8.5, fill: MUTED }));
    y += height;
    pdf.line(LEFT, y, RIGHT, y, { stroke: LINE, lineWidth: 0.5 });
  });
  for (let page = 0; page < pdf.pageCount; page += 1) {
    pdf.onPage(page, () => pdf.text(`Hoja ${page + 1} de ${pdf.pageCount}`, RIGHT, 776, { size: 8, fill: MUTED, align: 'right' }));
  }
  return pdf.toBuffer();
}

module.exports = { ordersPdf, pickingPdf, pickingLines };
