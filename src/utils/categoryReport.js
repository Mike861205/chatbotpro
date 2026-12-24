'use strict';

/**
 * Comparativo de categorías (Ventas por producto › Categorías).
 *
 * Lógica pura: recibe los pedidos ya filtrados (mismas reglas que la pestaña Ventas) y el
 * catálogo, y devuelve todo lo que dibuja la pantalla. La venta de una categoría es la suma
 * de precio × cantidad de sus renglones; el costo, unidades × costo vigente de la receta.
 */

const { money } = require('./costing');

const DAY_MS = 86400000;
const NONE_NAME = 'Sin categoría';

const toDate = (iso) => new Date(`${iso}T12:00:00Z`);
const isoOf = (date) => date.toISOString().slice(0, 10);
const addDays = (iso, days) => isoOf(new Date(toDate(iso).getTime() + days * DAY_MS));
const daysBetween = (start, end) => Math.round((toDate(end) - toDate(start)) / DAY_MS) + 1;
// Lunes = 0 … domingo = 6.
const weekdayOf = (iso) => (toDate(iso).getUTCDay() + 6) % 7;
const round4 = (value) => Number(Number(value || 0).toFixed(4));
const percent = (part, whole, digits = 1) => (whole > 0 ? Number(((part / whole) * 100).toFixed(digits)) : 0);

/**
 * Periodo comparado. No cuenta días futuros (un "mes" a medias se promedia por lo que va), y el
 * periodo anterior dura lo mismo y termina justo antes.
 */
function comparisonPeriods(startDate, endDate, today) {
  const effectiveEnd = today && endDate > today && startDate <= today ? today : endDate;
  const days = daysBetween(startDate, effectiveEnd);
  const previousEnd = addDays(startDate, -1);
  return {
    period: { startDate, endDate, effectiveEnd, days },
    previous: { startDate: addDays(previousEnd, -(days - 1)), endDate: previousEnd },
  };
}

/** Columnas de la gráfica de tendencia: por día, por semana (lunes) o por mes según el largo. */
function timeBuckets(startDate, endDate) {
  const days = daysBetween(startDate, endDate);
  const granularity = days <= 31 ? 'day' : days <= 182 ? 'week' : 'month';
  const keyOf = (iso) => {
    if (granularity === 'day') return iso;
    if (granularity === 'month') return iso.slice(0, 7);
    return addDays(iso, -weekdayOf(iso));
  };
  const keys = [];
  const seen = new Set();
  for (let i = 0; i < days; i += 1) {
    const key = keyOf(addDays(startDate, i));
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return { granularity, keys, keyOf };
}

/** Cambio porcentual contra el periodo anterior; null cuando antes no había ventas. */
function changePercent(current, previous) {
  if (!(previous > 0)) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function parseItems(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Renglones válidos de un pedido con su categoría vigente. */
function orderLines(order, catalog, categoryNames, costOf) {
  const lines = [];
  for (const item of parseItems(order.items)) {
    const qty = Number(item?.qty ?? item?.quantity ?? 0);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const productId = Number(item?.id || item?.product_id || 0);
    const product = productId ? catalog.get(productId) : null;
    const rawCategory = Number(product ? product.category_id : item?.categoryId) || 0;
    const categoryId = categoryNames.has(rawCategory) ? rawCategory : 0;
    const price = Math.max(0, Number(item?.price || 0));
    const name = String(product?.name || item?.name || 'Producto').trim() || 'Producto';
    lines.push({
      categoryId,
      productKey: productId ? `id:${productId}` : `name:${name.toLowerCase()}`,
      productId: productId || null,
      name,
      qty,
      sales: price * qty,
      cogs: costOf(productId, item, product) * qty,
    });
  }
  return lines;
}

function blankCategory(id, name, bucketCount) {
  return {
    id,
    name,
    sales: 0,
    cogs: 0,
    units: 0,
    tickets: 0,
    previousSales: 0,
    previousUnits: 0,
    series: new Array(bucketCount).fill(0),
    unitsSeries: new Array(bucketCount).fill(0),
    weekday: new Array(7).fill(0),
    branches: new Map(),
    products: new Map(),
  };
}

/**
 * "Qué hacer": reglas simples y explicables sobre las cifras del periodo. Cada una sale sólo si
 * hay datos que la sostengan.
 */
function buildInsights(categories, summary) {
  const sold = categories.filter((c) => c.sales > 0);
  if (!sold.length) return [];
  const out = [];
  const real = sold.filter((c) => c.id);
  const fairShare = 100 / sold.length;
  const leader = sold[0];
  out.push({
    kind: 'leader',
    category: leader.name,
    title: `Fortalece ${leader.name}`,
    text: `Es tu categoría líder con ${leader.sharePercent}% de las ventas`
      + `${leader.products[0] ? ` y su estrella es ${leader.products[0].name}` : ''}.`
      + `${leader.sharePercent >= 50 && sold.length > 1 ? ' Dependes mucho de ella: impulsa otra categoría para repartir el riesgo.' : ' Cuida su disponibilidad, calidad y visibilidad.'}`,
  });

  const promote = real
    .filter((c) => c !== leader && c.sharePercent < fairShare && c.marginPercent >= summary.marginPercent && c.profit > 0)
    .sort((a, b) => b.sales - a.sales)[0];   // con buen margen, la que ya tiene más demanda
  if (promote) {
    out.push({
      kind: 'promote',
      category: promote.name,
      title: `Impulsa ${promote.name}`,
      text: `Deja ${promote.marginPercent}% de margen (tu promedio es ${summary.marginPercent}%) pero pesa sólo ${promote.sharePercent}% de las ventas. Buena candidata para promoción o combo.`,
    });
  }

  const crossSell = real
    .filter((c) => c !== leader && c !== promote && c.penetrationPercent < 30 && c.marginPercent >= summary.marginPercent)
    .sort((a, b) => b.penetrationPercent - a.penetrationPercent)[0];
  if (crossSell && summary.tickets >= 10) {
    out.push({
      kind: 'cross',
      category: crossSell.name,
      title: `Ofrece ${crossSell.name} en cada venta`,
      text: `Sólo ${crossSell.penetrationPercent}% de los tickets la llevan. Pide a caja sugerirla junto con ${leader.name}.`,
    });
  }

  const thinMargin = real
    .filter((c) => c.sharePercent >= fairShare && c.marginPercent < summary.marginPercent - 8)
    .sort((a, b) => a.marginPercent - b.marginPercent)[0];
  if (thinMargin) {
    out.push({
      kind: 'margin',
      category: thinMargin.name,
      title: `Revisa el margen de ${thinMargin.name}`,
      text: `Vende mucho pero deja ${thinMargin.marginPercent}% de margen contra ${summary.marginPercent}% de promedio. Revisa precio, porciones o costo de la receta.`,
    });
  }

  // Sólo se comparan categorías que antes pesaban algo: de $20 a $40 no es "crecer 100%".
  const relevant = real.filter((c) => c.changePercent !== null && c.previousSales >= summary.previousSales * 0.03);
  const falling = categories
    .filter((c) => c.id && c.changePercent !== null && c.changePercent <= -15 && c.previousSales >= summary.previousSales * 0.03)
    .sort((a, b) => a.changePercent - b.changePercent)[0];
  if (falling) {
    out.push({
      kind: 'falling',
      category: falling.name,
      title: `${falling.name} va a la baja`,
      text: `Vendió ${Math.abs(falling.changePercent)}% menos que en el periodo anterior. Revisa existencias, precio y si sigue visible en el menú.`,
    });
  }
  const rising = relevant.filter((c) => c.changePercent >= 15).sort((a, b) => b.changePercent - a.changePercent)[0];
  if (rising) {
    out.push({
      kind: 'rising',
      category: rising.name,
      title: `${rising.name} está creciendo`,
      text: `Vendió ${rising.changePercent}% más que en el periodo anterior. Aprovecha el impulso y asegura que no falte.`,
    });
  }

  const silent = categories.filter((c) => c.id && !(c.sales > 0) && c.availableProducts > 0);
  if (silent.length) {
    const names = silent.slice(0, 4).map((c) => c.name).join(', ');
    out.push({
      kind: 'silent',
      category: silent[0].name,
      title: `${silent.length} ${silent.length === 1 ? 'categoría sin ventas' : 'categorías sin ventas'}`,
      text: `${names}${silent.length > 4 ? ` y ${silent.length - 4} más` : ''}: tienen productos a la venta y no vendieron nada en el periodo.`,
    });
  }

  const weakest = real.filter((c) => c.unsold.length).sort((a, b) => b.unsold.length - a.unsold.length)[0];
  const unsoldCount = real.reduce((sum, c) => sum + c.unsold.length, 0);
  if (weakest && unsoldCount) {
    out.push({
      kind: 'unsold',
      category: weakest.name,
      title: `${unsoldCount} ${unsoldCount === 1 ? 'producto sin venderse' : 'productos sin venderse'}`,
      text: `${weakest.name} concentra ${weakest.unsold.length} (${weakest.unsold.slice(0, 3).join(', ')}${weakest.unsold.length > 3 ? '…' : ''}). Promociónalos, cámbialos o retíralos.`,
    });
  }
  return out;
}

/**
 * @param {object} input
 * @param {Array} input.orders  { id, items, branch_id, branch_name, sale_date } de ambos periodos
 * @param {Array} input.products  { id, name, category_id, item_type, active, pos_active }
 * @param {Array} input.categories  { id, name } en el orden del negocio
 * @param {Function} input.costOf  (productId, item, product) => costo unitario
 */
function buildCategoryReport({ orders = [], products = [], categories = [], costOf = () => 0, startDate, endDate, today }) {
  const { period, previous } = comparisonPeriods(startDate, endDate, today);
  const buckets = timeBuckets(period.startDate, period.effectiveEnd);
  const bucketIndex = new Map(buckets.keys.map((key, index) => [key, index]));

  const catalog = new Map(products.map((row) => [Number(row.id), row]));
  const categoryNames = new Map(categories.map((row) => [Number(row.id), row.name]));
  const map = new Map();
  const categoryOf = (id) => {
    let entry = map.get(id);
    if (!entry) {
      entry = blankCategory(id, id ? categoryNames.get(id) : NONE_NAME, buckets.keys.length);
      map.set(id, entry);
    }
    return entry;
  };

  // Lo que está a la venta hoy: una categoría sin ventas también debe verse (es la que hay que reforzar).
  const onSale = new Map();
  for (const product of products) {
    if (String(product.item_type || 'product') === 'supply') continue;
    if (!Number(product.active ?? 1) && !Number(product.pos_active ?? 0)) continue;
    const id = categoryNames.has(Number(product.category_id)) ? Number(product.category_id) : 0;
    if (!onSale.has(id)) onSale.set(id, []);
    onSale.get(id).push(product);
    if (id) categoryOf(id);
  }

  const branchTotals = new Map();
  const pairs = new Map();
  let totalTickets = 0;
  let previousTickets = 0;

  for (const order of orders) {
    const date = String(order.sale_date || '');
    const isCurrent = date >= period.startDate && date <= period.effectiveEnd;
    const isPrevious = date >= previous.startDate && date <= previous.endDate;
    if (!isCurrent && !isPrevious) continue;
    const lines = orderLines(order, catalog, categoryNames, costOf);
    if (!lines.length) continue;

    if (isPrevious) {
      previousTickets += 1;
      for (const line of lines) {
        const entry = categoryOf(line.categoryId);
        entry.previousSales += line.sales;
        entry.previousUnits += line.qty;
      }
      continue;
    }

    totalTickets += 1;
    const branchId = Number(order.branch_id || 0);
    const branchName = order.branch_name || 'Sin sucursal';
    const branchKey = branchId > 0 ? `b:${branchId}` : `n:${branchName}`;
    let branch = branchTotals.get(branchKey);
    if (!branch) {
      branch = { key: branchKey, id: branchId || null, name: branchName, sales: 0, units: 0, tickets: 0 };
      branchTotals.set(branchKey, branch);
    }
    branch.tickets += 1;

    const bucket = bucketIndex.get(buckets.keyOf(date));
    const weekday = weekdayOf(date);
    const inTicket = new Set();

    for (const line of lines) {
      const entry = categoryOf(line.categoryId);
      entry.sales += line.sales;
      entry.cogs += line.cogs;
      entry.units += line.qty;
      entry.series[bucket] += line.sales;
      entry.unitsSeries[bucket] += line.qty;
      entry.weekday[weekday] += line.sales;
      if (!inTicket.has(line.categoryId)) {
        inTicket.add(line.categoryId);
        entry.tickets += 1;
      }

      const byBranch = entry.branches.get(branchKey) || { key: branchKey, sales: 0, units: 0 };
      byBranch.sales += line.sales;
      byBranch.units += line.qty;
      entry.branches.set(branchKey, byBranch);

      const product = entry.products.get(line.productKey)
        || { productId: line.productId, name: line.name, units: 0, sales: 0, cogs: 0 };
      product.units += line.qty;
      product.sales += line.sales;
      product.cogs += line.cogs;
      entry.products.set(line.productKey, product);

      branch.sales += line.sales;
      branch.units += line.qty;
    }

    // Venta cruzada: qué categorías salen juntas en el mismo ticket.
    const together = [...inTicket].filter(Boolean).sort((a, b) => a - b);
    for (let i = 0; i < together.length; i += 1) {
      for (let j = i + 1; j < together.length; j += 1) {
        const key = `${together[i]}|${together[j]}`;
        pairs.set(key, (pairs.get(key) || 0) + 1);
      }
    }
  }

  const raw = [...map.values()].filter((entry) => entry.sales > 0 || entry.previousSales > 0 || onSale.has(entry.id));
  const totalSales = raw.reduce((sum, row) => sum + row.sales, 0);
  const totalCogs = raw.reduce((sum, row) => sum + row.cogs, 0);
  const totalUnits = raw.reduce((sum, row) => sum + row.units, 0);
  const previousSales = raw.reduce((sum, row) => sum + row.previousSales, 0);
  const sortIndex = new Map(categories.map((row, index) => [Number(row.id), index]));

  const result = raw.map((row) => {
    const soldProducts = [...row.products.values()]
      .map((p) => ({
        productId: p.productId,
        name: p.name,
        units: round4(p.units),
        sales: money(p.sales),
        profit: money(p.sales - p.cogs),
        marginPercent: percent(p.sales - p.cogs, p.sales),
      }))
      .sort((a, b) => b.sales - a.sales || b.units - a.units || a.name.localeCompare(b.name, 'es-MX'));
    const soldIds = new Set(soldProducts.map((p) => p.productId).filter(Boolean));
    const available = onSale.get(row.id) || [];
    const unsold = available
      .filter((p) => !soldIds.has(Number(p.id)))
      .map((p) => p.name)
      .sort((a, b) => a.localeCompare(b, 'es-MX'));
    const profit = row.sales - row.cogs;
    return {
      id: row.id,
      name: row.name,
      order: sortIndex.has(row.id) ? sortIndex.get(row.id) : categories.length,
      sales: money(row.sales),
      cogs: money(row.cogs),
      profit: money(profit),
      marginPercent: percent(profit, row.sales),
      units: round4(row.units),
      tickets: row.tickets,
      sharePercent: percent(row.sales, totalSales),
      unitsSharePercent: percent(row.units, totalUnits),
      penetrationPercent: percent(row.tickets, totalTickets),
      avgUnitPrice: row.units > 0 ? money(row.sales / row.units) : 0,
      avgTicket: row.tickets > 0 ? money(row.sales / row.tickets) : 0,
      avgDailySales: money(row.sales / period.days),
      avgDailyUnits: round4(row.units / period.days),
      previousSales: money(row.previousSales),
      previousUnits: round4(row.previousUnits),
      changePercent: changePercent(row.sales, row.previousSales),
      series: row.series.map(money),
      unitsSeries: row.unitsSeries.map(round4),
      weekday: row.weekday.map(money),
      branches: [...row.branches.values()].map((b) => ({ key: b.key, sales: money(b.sales), units: round4(b.units) })),
      availableProducts: available.length,
      soldProducts: soldProducts.length,
      products: soldProducts,
      unsold,
    };
  }).sort((a, b) => b.sales - a.sales || b.units - a.units || a.order - b.order);

  const withSales = result.filter((row) => row.sales > 0);
  const nameOf = (id) => categoryNames.get(id) || NONE_NAME;
  const ticketsOf = new Map(result.map((row) => [row.id, row.tickets]));
  const topPairs = [...pairs.entries()]
    .map(([key, count]) => {
      let [a, b] = key.split('|').map(Number);
      // "De cada 100 tickets con A, tantos llevan B": A es la menos frecuente de las dos.
      if (ticketsOf.get(a) > ticketsOf.get(b)) [a, b] = [b, a];
      return {
        a: nameOf(a),
        b: nameOf(b),
        tickets: count,
        percentOfA: percent(count, ticketsOf.get(a) || 0),
        percentOfTickets: percent(count, totalTickets),
      };
    })
    .sort((x, y) => y.tickets - x.tickets || y.percentOfA - x.percentOfA)
    .slice(0, 8);

  const summary = {
    sales: money(totalSales),
    cogs: money(totalCogs),
    profit: money(totalSales - totalCogs),
    marginPercent: percent(totalSales - totalCogs, totalSales),
    units: round4(totalUnits),
    tickets: totalTickets,
    previousSales: money(previousSales),
    previousTickets,
    changePercent: changePercent(totalSales, previousSales),
    categories: result.length,
    categoriesWithSales: withSales.length,
    avgPerCategory: withSales.length ? money(totalSales / withSales.length) : 0,
    avgUnitsPerCategory: withSales.length ? round4(totalUnits / withSales.length) : 0,
    avgPerDay: money(totalSales / period.days),
  };

  return {
    period: { ...period },
    previous,
    granularity: buckets.granularity,
    buckets: buckets.keys,
    summary,
    insights: buildInsights(result, summary),
    branchTotals: [...branchTotals.values()]
      .map((row) => ({ ...row, sales: money(row.sales), units: round4(row.units) }))
      .sort((a, b) => b.sales - a.sales),
    pairs: topPairs,
    categories: result,
  };
}

module.exports = { buildCategoryReport, comparisonPeriods, timeBuckets, changePercent, weekdayOf };
