// Historial de costos: qué productos e insumos subieron o bajaron de costo, cuándo y por qué.
//
// La fuente es product_cost_ledger: cada compra recibida, entrada de inventario, edición de
// costo, alta de insumo y recálculo de receta deja un renglón con el costo anterior y el nuevo.
// Aquí sólo se ordena esa información por producto (sin tocar la base de datos).
const { preciseCost } = require('./costing');

const EPS = 0.00005;          // un costo "cambió" si la diferencia pasa de la precisión guardada
const FLAT_BELOW = 0.005;     // y se llama "igual" si el cambio acumulado es menor a medio centavo
const PAID_NOISE_PERCENT = 0.5;
const MAX_TREND_POINTS = 40;

function pct(from, to) {
  return from > EPS ? Number((((to - from) / from) * 100).toFixed(2)) : null;
}

// Origen del movimiento en lenguaje de negocio. `group` alimenta los filtros de la pantalla:
// purchase = compras y entradas de inventario, recipe = recálculo por receta, manual = ediciones y altas.
function describeEvent(row = {}) {
  const type = String(row.source_type || row.sourceType || '');
  const label = String(row.reference_label || row.referenceLabel || '').trim();
  const notes = String(row.notes || '');
  switch (type) {
    case 'purchase':
      return { group: 'purchase', kind: 'Compra', title: label ? `Compra ${label}` : 'Compra recibida' };
    case 'inventory_entry':
      return { group: 'purchase', kind: 'Entrada', title: label || 'Entrada de inventario' };
    case 'supply_edit':
      return { group: 'manual', kind: 'Edición', title: 'Cambio de costo del insumo' };
    case 'manual_edit':
      return { group: 'manual', kind: 'Edición', title: 'Edición manual del costo' };
    case 'initial':
      return { group: 'manual', kind: 'Alta', title: 'Alta del insumo con costo' };
    case 'recipe_recalc': {
      let title = 'Recálculo de receta';
      if (/^costo insumo:/i.test(label)) title = `Cambió el costo de ${label.replace(/^costo insumo:\s*/i, '')}`;
      else if (/recibir compra/i.test(notes)) title = `Compra de un componente · ${label}`;
      else if (/^entrada manual/i.test(label)) title = `Entrada de un componente · ${label}`;
      else if (/costo de ventas/i.test(label)) title = 'Edición manual de un componente';
      else if (/reventa/i.test(label)) title = 'Reventa sin insumos extra';
      else if (/receta/i.test(label)) title = 'Cambio en la receta';
      return { group: 'recipe', kind: 'Receta', title };
    }
    default:
      return { group: 'manual', kind: type || 'Otro', title: label || 'Cambio de costo' };
  }
}

function downsample(points, max = MAX_TREND_POINTS) {
  if (points.length <= max) return points;
  const out = [];
  const step = (points.length - 1) / (max - 1);
  for (let i = 0; i < max; i += 1) out.push(points[Math.round(i * step)]);
  return out;
}

function buildCostHistory({
  items = [],
  events = [],
  priorPaid = new Map(),
  liveCosts = new Map(),
  resaleMarks = new Map(),
  edges = [],
  range = {},
} = {}) {
  const rangeStart = Number.isFinite(range.startMs) ? range.startMs : 0;
  const rangeEnd = Number.isFinite(range.endMs) ? range.endMs : Date.now();

  const rawByProduct = new Map();
  for (const row of events) {
    const id = Number(row.product_id);
    if (!rawByProduct.has(id)) rawByProduct.set(id, []);
    rawByProduct.get(id).push(row);
  }

  const itemById = new Map(items.map((row) => [Number(row.id), row]));
  const recipeByParent = new Map();
  for (const edge of edges) {
    const parentId = Number(edge.product_id);
    const quantity = Number(edge.quantity);
    if (!parentId || !Number.isFinite(quantity) || quantity <= 0) continue;
    if (!recipeByParent.has(parentId)) recipeByParent.set(parentId, []);
    recipeByParent.get(parentId).push({ componentId: Number(edge.component_id), quantity });
  }

  const currentCostOf = (id) => {
    const live = Number(liveCosts.get(id));
    if (Number.isFinite(live) && live > 0) return live;
    return preciseCost(itemById.get(id)?.unit_cost);
  };

  // Costo de un componente al arrancar el periodo, para repartir el cambio de un platillo.
  // Un insumo dado de alta dentro del periodo no tenía costo antes: se compara con su primer costo.
  const componentStart = (id) => {
    const list = rawByProduct.get(id);
    if (!list || !list.length) return currentCostOf(id);
    const before = preciseCost(list[0].previous_cost);
    return before > EPS ? before : preciseCost(list[0].new_cost);
  };

  const outEvents = [];
  const outItems = items.map((item) => {
    const id = Number(item.id);
    const current = currentCostOf(id);
    const mark = resaleMarks.get(id);
    // Reventa con extras: las compras mueven el costo de compra; el total suma los extras de hoy.
    const extrasOffset = mark?.withRecipe ? preciseCost(current - preciseCost(mark.baseCost)) : 0;

    let lastPaid = priorPaid.has(id) ? preciseCost(priorPaid.get(id)) : null;
    const evs = (rawByProduct.get(id) || []).map((row) => {
      const info = describeEvent(row);
      const offset = info.group === 'purchase' ? extrasOffset : 0;
      const previousCost = preciseCost(preciseCost(row.previous_cost) + offset);
      const newCost = preciseCost(preciseCost(row.new_cost) + offset);
      const entryCost = preciseCost(row.entry_cost);
      const entryQuantity = Number(row.entry_quantity || 0);
      const isPaid = info.group === 'purchase' && entryCost > EPS && entryQuantity > 0;
      const paidChangePercent = isPaid && lastPaid > EPS ? pct(lastPaid, entryCost) : null;
      if (isPaid) lastPaid = entryCost;
      const delta = preciseCost(newCost - previousCost);
      return {
        id: Number(row.id),
        productId: id,
        sourceType: row.source_type,
        group: info.group,
        kind: info.kind,
        title: info.title,
        label: row.reference_label || '',
        notes: row.notes || '',
        branchName: row.branch_name || '',
        actor: row.actor || '',
        atMs: Number(row.at_ms),
        atLabel: row.at_label || '',
        previousCost,
        newCost,
        delta,
        deltaPercent: pct(previousCost, newCost),
        entryCost,
        entryQuantity,
        paidChangePercent,
        isPaid,
      };
    });

    const hasEvents = evs.length > 0;
    const start = hasEvents ? evs[0].previousCost : current;
    const deltaAmount = preciseCost(current - start);
    const direction = !hasEvents
      ? 'flat'
      : (start <= EPS && current > EPS)
        ? 'new'
        : Math.abs(deltaAmount) < FLAT_BELOW ? 'flat' : deltaAmount > 0 ? 'up' : 'down';

    const costChanges = evs.filter((e) => Math.abs(e.delta) > EPS).length;
    const sources = { purchase: 0, recipe: 0, manual: 0 };
    for (const e of evs) sources[e.group] = (sources[e.group] || 0) + 1;

    const series = [start, ...evs.map((e) => e.newCost), current];
    let trend = [];
    if (hasEvents) {
      const t0 = Math.min(rangeStart || evs[0].atMs, evs[0].atMs);
      const t1 = Math.max(rangeEnd, evs[evs.length - 1].atMs);
      trend = downsample([
        { t: t0, c: start },
        ...evs.map((e) => ({ t: e.atMs, c: e.newCost })),
        { t: t1, c: current },
      ]);
    }

    const lastMove = [...evs].reverse().find((e) => Math.abs(e.delta) > EPS) || evs[evs.length - 1] || null;

    const paidEvents = evs.filter((e) => e.isPaid);
    let purchases = null;
    if (paidEvents.length) {
      const last = paidEvents[paidEvents.length - 1];
      const totalQty = paidEvents.reduce((sum, e) => sum + e.entryQuantity, 0);
      const spent = paidEvents.reduce((sum, e) => sum + e.entryQuantity * e.entryCost, 0);
      const paid = paidEvents.map((e) => e.entryCost);
      purchases = {
        count: paidEvents.length,
        lastPaid: last.entryCost,
        lastChangePercent: last.paidChangePercent,
        higher: paidEvents.filter((e) => (e.paidChangePercent ?? 0) > PAID_NOISE_PERCENT).length,
        lower: paidEvents.filter((e) => (e.paidChangePercent ?? 0) < -PAID_NOISE_PERCENT).length,
        minPaid: Math.min(...paid),
        maxPaid: Math.max(...paid),
        avgPaid: totalQty > 0 ? preciseCost(spent / totalQty) : last.entryCost,
        totalQty: Number(totalQty.toFixed(4)),
      };
    }

    const price = Number(item.price || 0);
    const isSupply = item.item_type === 'supply';

    // Qué componentes de la receta se movieron y cuánto pesó cada uno en el cambio del platillo.
    let recipe = null;
    const comps = recipeByParent.get(id);
    if (comps && comps.length) {
      const rows = comps.map((comp) => {
        const now = currentCostOf(comp.componentId);
        const was = componentStart(comp.componentId);
        const impact = preciseCost(comp.quantity * (now - was));
        const src = itemById.get(comp.componentId);
        return {
          componentId: comp.componentId,
          name: src?.name || `Componente #${comp.componentId}`,
          itemType: src?.item_type === 'supply' ? 'supply' : 'product',
          unit: src?.unit || '',
          quantity: Number(comp.quantity),
          startCost: was,
          currentCost: now,
          deltaPercent: pct(was, now),
          lineStart: preciseCost(comp.quantity * was),
          lineNow: preciseCost(comp.quantity * now),
          impact,
        };
      }).sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact) || a.name.localeCompare(b.name, 'es-MX'));
      const moved = rows.some((row) => Math.abs(row.impact) >= FLAT_BELOW);
      if (hasEvents || moved) {
        const explained = preciseCost(rows.reduce((sum, row) => sum + row.impact, 0));
        recipe = {
          components: rows,
          explained,
          // lo que no se explica por precios de componentes: se cambió la receta o el costo de compra
          residual: preciseCost(deltaAmount - explained),
        };
      }
    }

    for (const e of evs) outEvents.push(e);

    return {
      id,
      name: item.name,
      itemType: isSupply ? 'supply' : 'product',
      categoryName: item.category_name || '',
      unit: item.unit || '',
      price: isSupply ? 0 : preciseCost(price),
      currentCost: current,
      startCost: start,
      deltaAmount,
      deltaPercent: direction === 'new' ? null : pct(start, current),
      direction,
      events: evs.length,
      costChanges,
      minCost: Math.min(...series),
      maxCost: Math.max(...series),
      trend,
      sources,
      last: lastMove ? {
        atMs: lastMove.atMs,
        atLabel: lastMove.atLabel,
        kind: lastMove.kind,
        group: lastMove.group,
        title: lastMove.title,
        delta: lastMove.delta,
        deltaPercent: lastMove.deltaPercent,
      } : null,
      purchases,
      marginNow: !isSupply && price > 0 ? Number((((price - current) / price) * 100).toFixed(1)) : null,
      marginStart: !isSupply && price > 0 && hasEvents ? Number((((price - start) / price) * 100).toFixed(1)) : null,
      hasRecipe: Boolean(comps && comps.length),
      isResale: Boolean(mark),
      recipe,
    };
  });

  outEvents.sort((a, b) => b.atMs - a.atMs || b.id - a.id);
  return { items: outItems, events: outEvents };
}

module.exports = { buildCostHistory, describeEvent, EPS, FLAT_BELOW };
