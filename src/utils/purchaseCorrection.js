// Corrección de una orden de compra YA RECIBIDA (la captura mal hecha: cantidad, costo,
// producto de más o de menos). Deja todo como si se hubiera recibido bien:
//   - existencias de la sucursal (sólo la diferencia),
//   - movimientos de entrada de la orden,
//   - costo promedio: rehace el promedio de esta compra y el de las entradas posteriores,
//   - costo de las recetas que usan lo corregido.
// Lo que alguien fijó después a propósito (conteo físico, costo editado a mano) se respeta.
const { money, preciseCost, computeWeightedAverageCost } = require('./costing');
const { getResaleBaseCost, applyResaleBaseCost } = require('./recipeResale');
const { recalculateAffectedRecipeCosts } = require('./recipes');

const EPS = 0.00005;
const COST_TOLERANCE = 0.006; // unit_cost puede estar guardado a 2 decimales en negocios antiguos
const ENTRY_SOURCES = new Set(['purchase', 'inventory_entry']);
const qty = (value) => Number(Number(value || 0).toFixed(4));

// Una orden puede traer el mismo producto en dos renglones: el costo se mira junto.
function aggregateByProduct(items) {
  const map = new Map();
  for (const item of items) {
    const id = Number(item.productId);
    const row = map.get(id) || { productId: id, productName: item.productName, quantity: 0, amount: 0 };
    row.quantity = qty(row.quantity + Number(item.quantity));
    row.amount += Number(item.quantity) * Number(item.unitCost);
    map.set(id, row);
  }
  for (const row of map.values()) row.unitCost = row.quantity > 0 ? preciseCost(row.amount / row.quantity) : 0;
  return map;
}

// Rehace el promedio desde esta compra hacia adelante. `laterRows` son los renglones del
// historial de costos posteriores, del más antiguo al más nuevo.
function replayCostChain({ start, line, laterRows = [], stockShift = 0, isResale = false, countedAtMs = null }) {
  const own = line ? computeWeightedAverageCost({
    previousStock: start.stock, previousCost: start.cost, entryQuantity: line.quantity, entryCost: line.unitCost,
  }) : null;
  let cost = own ? own.newCost : preciseCost(start.cost);
  const updates = [];
  let overridden = false;
  for (const row of laterRows) {
    // En reventa con receta el historial de receta sólo mueve los extras, no el costo de compra.
    if (isResale && row.sourceType === 'recipe_recalc') continue;
    if (!ENTRY_SOURCES.has(row.sourceType) || !(row.entryQuantity > 0)) {
      if (Math.abs(row.newCost - row.previousCost) <= EPS) continue;
      // Alguien fijó el costo después: manda ese valor y el promedio ya no se arrastra.
      updates.push({ id: row.id, previousCost: cost });
      overridden = true;
      break;
    }
    const shift = countedAtMs !== null && row.atMs > countedAtMs ? 0 : stockShift;
    const next = computeWeightedAverageCost({
      previousStock: row.previousStock + shift, previousCost: cost, entryQuantity: row.entryQuantity, entryCost: row.entryCost,
    });
    updates.push({ id: row.id, previousStock: next.previousStock, previousCost: next.previousCost, newStock: next.newStock, newCost: next.newCost, method: next.method });
    cost = next.newCost;
  }
  return { own, updates, finalCost: cost, overridden };
}

// Órdenes recibidas antes de que existiera el historial: se quita lo mal capturado del
// promedio vigente y se vuelve a meter bien.
function revalueWithoutHistory({ stock, cost, oldLine, newLine }) {
  const units = qty(stock - (oldLine?.quantity || 0) + (newLine?.quantity || 0));
  const value = stock * cost - (oldLine ? oldLine.quantity * oldLine.unitCost : 0) + (newLine ? newLine.quantity * newLine.unitCost : 0);
  if (units > 0 && value >= 0) return preciseCost(value / units);
  return preciseCost(newLine ? newLine.unitCost : cost);
}

function sameLine(a, b) {
  return Boolean(a && b) && Math.abs(a.quantity - b.quantity) <= EPS && Math.abs(a.unitCost - b.unitCost) <= EPS;
}

async function updateLedgerRow(tx, row) {
  if (row.newCost === undefined) {
    await tx.run('UPDATE {s}.product_cost_ledger SET previous_cost=$1 WHERE id=$2', [row.previousCost, row.id]);
    return;
  }
  await tx.run(
    'UPDATE {s}.product_cost_ledger SET previous_stock=$1,previous_cost=$2,new_stock=$3,new_cost=$4,method=$5 WHERE id=$6',
    [row.previousStock, row.previousCost, row.newStock, row.newCost, row.method, row.id]
  );
}

async function correctProductCost(tx, { order, productId, oldLine, newLine, stockBefore, countedAtMs, branch, referenceLabel, actor }) {
  const product = await tx.get('SELECT id,name,COALESCE(unit_cost,0)::float AS unit_cost FROM {s}.products WHERE id=$1 FOR UPDATE', [productId]);
  if (!product) return null;
  const resaleBase = await getResaleBaseCost(tx, productId);
  const isResale = resaleBase !== null;
  const current = isResale ? resaleBase : preciseCost(product.unit_cost);
  const rows = (await tx.all(
    `SELECT l.id, l.source_type, l.reference_id, l.previous_stock::float AS previous_stock, l.previous_cost::float AS previous_cost,
            l.entry_quantity::float AS entry_quantity, l.entry_cost::float AS entry_cost, l.new_cost::float AS new_cost,
            (EXTRACT(EPOCH FROM l.created_at)*1000)::float AS at_ms,
            (l.created_at > (SELECT received_at FROM {s}.purchase_orders WHERE id=$2)) AS after_receipt
     FROM {s}.product_cost_ledger l WHERE l.product_id=$1 ORDER BY l.created_at, l.id`,
    [productId, order.id]
  )).map((row) => ({
    id: Number(row.id), sourceType: row.source_type, referenceId: Number(row.reference_id || 0),
    previousStock: Number(row.previous_stock), previousCost: Number(row.previous_cost),
    entryQuantity: Number(row.entry_quantity), entryCost: Number(row.entry_cost), newCost: Number(row.new_cost),
    atMs: Number(row.at_ms), afterReceipt: row.after_receipt === true,
  }));
  const isOwn = (row) => row.sourceType === 'purchase' && row.referenceId === Number(order.id);
  const own = rows.filter(isOwn);
  const stockShift = qty((newLine?.quantity || 0) - (oldLine?.quantity || 0));

  let later = [];
  let start = null;
  if (own.length) {
    later = rows.slice(rows.indexOf(own[0]) + 1).filter((row) => !isOwn(row));
    start = { stock: own[0].previousStock, cost: own[0].previousCost };
  } else if (!oldLine) {
    // Producto agregado en la corrección: entra con el estado que había al recibir la orden.
    later = rows.filter((row) => row.afterReceipt);
    start = later.length ? { stock: later[0].previousStock, cost: later[0].previousCost } : { stock: stockBefore, cost: current };
  }

  let finalCost;
  let keptReason = '';
  if (!start) {
    finalCost = revalueWithoutHistory({ stock: stockBefore, cost: current, oldLine, newLine });
  } else {
    const chain = [...own, ...later].filter((row) => !(isResale && row.sourceType === 'recipe_recalc'));
    const changedElsewhere = chain.length > 0 && Math.abs(current - chain[chain.length - 1].newCost) > COST_TOLERANCE;
    const replay = replayCostChain({ start, line: newLine, laterRows: later, stockShift, isResale, countedAtMs });
    finalCost = replay.finalCost;
    if (replay.overridden || changedElsewhere) keptReason = 'el costo se cambió a mano después de recibir';

    if (own.length && replay.own) {
      await tx.run(
        `UPDATE {s}.product_cost_ledger SET previous_stock=$1,previous_cost=$2,entry_quantity=$3,entry_cost=$4,new_stock=$5,new_cost=$6,method=$7,notes=$8 WHERE id=$9`,
        [replay.own.previousStock, replay.own.previousCost, replay.own.entryQuantity, replay.own.entryCost, replay.own.newStock, replay.own.newCost,
          replay.own.method, `Orden ${order.order_number} corregida por ${actor}`.slice(0, 260), own[0].id]
      );
    } else if (replay.own) {
      await tx.run(
        `INSERT INTO {s}.product_cost_ledger
          (product_id,source_type,reference_id,reference_label,branch_id,branch_name,previous_stock,previous_cost,entry_quantity,entry_cost,new_stock,new_cost,method,notes,actor,created_at)
         VALUES ($1,'purchase',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT received_at FROM {s}.purchase_orders WHERE id=$2))`,
        [productId, order.id, referenceLabel, branch.id, branch.name, replay.own.previousStock, replay.own.previousCost, replay.own.entryQuantity,
          replay.own.entryCost, replay.own.newStock, replay.own.newCost, replay.own.method, `Orden ${order.order_number} corregida por ${actor}`.slice(0, 260), actor]
      );
    }
    const extraOwn = own.slice(newLine ? 1 : 0).map((row) => row.id);
    if (extraOwn.length) await tx.run('DELETE FROM {s}.product_cost_ledger WHERE id=ANY($1::int[])', [extraOwn]);
    for (const row of replay.updates) await updateLedgerRow(tx, row);
  }

  const change = { productId, productName: product.name, previousCost: current, newCost: finalCost };
  if (keptReason) return { ...change, newCost: current, kept: keptReason };
  if (Math.abs(finalCost - current) <= EPS) return null;
  if (isResale) await applyResaleBaseCost(tx, productId, finalCost);
  else await tx.run('UPDATE {s}.products SET unit_cost=$1 WHERE id=$2', [finalCost, productId]);
  return change;
}

// Los movimientos se actualizan en su lugar para que conserven fecha e id de la recepción.
async function syncMovements(tx, { order, items, branch, actor }) {
  const existing = await tx.all(
    `SELECT id,product_id FROM {s}.inventory_movements WHERE purchase_order_id=$1 AND source_type='purchase' ORDER BY id`,
    [order.id]
  );
  const free = new Map();
  for (const row of existing) {
    const id = Number(row.product_id);
    if (!free.has(id)) free.set(id, []);
    free.get(id).push(Number(row.id));
  }
  const notes = `Compra ${order.order_number} (corregida)`;
  for (const item of items) {
    const movementId = free.get(item.productId)?.shift();
    if (movementId) {
      await tx.run(
        'UPDATE {s}.inventory_movements SET quantity=$1,unit_cost=$2,total_cost=$3,branch_id=$4,notes=$5 WHERE id=$6',
        [item.quantity, item.unitCost, item.lineTotal, branch.id, notes, movementId]
      );
    } else {
      await tx.run(
        `INSERT INTO {s}.inventory_movements (product_id,type,quantity,unit_cost,total_cost,notes,created_by,branch_id,purchase_order_id,source_type,created_at)
         VALUES ($1,'entrada',$2,$3,$4,$5,$6,$7,$8,'purchase',(SELECT received_at FROM {s}.purchase_orders WHERE id=$8))`,
        [item.productId, item.quantity, item.unitCost, item.lineTotal, notes, order.received_by || actor, branch.id, order.id]
      );
    }
  }
  const leftover = [...free.values()].flat();
  if (leftover.length) await tx.run('DELETE FROM {s}.inventory_movements WHERE id=ANY($1::int[])', [leftover]);
}

// Se llama dentro de la transacción, con la orden ya bloqueada. No toca la tabla de la
// orden ni sus renglones: eso lo hace la ruta.
async function correctReceivedPurchase(tx, { order, oldItems, items, supplier, branch, actor, currentProductStock }) {
  const oldMap = aggregateByProduct(oldItems);
  const newMap = aggregateByProduct(items);
  const productIds = [...new Set([...oldMap.keys(), ...newMap.keys()])];
  const oldBranchId = Number(order.branch_id);
  const referenceLabel = `${order.order_number} · ${supplier.name}`.slice(0, 120);

  // La existencia de antes de mover nada.
  const stockBefore = new Map();
  for (const id of productIds) stockBefore.set(id, await currentProductStock(tx, id));

  // Un conteo físico posterior ya dejó la existencia real: a esa no se le suma la corrección.
  const counts = await tx.all(
    `SELECT m.product_id, m.branch_id, (EXTRACT(EPOCH FROM m.created_at)*1000)::float AS at_ms
     FROM {s}.inventory_movements m
     WHERE m.source_type='branch_adjustment' AND m.product_id=ANY($1::int[])
       AND m.created_at > (SELECT received_at FROM {s}.purchase_orders WHERE id=$2)`,
    [productIds, order.id]
  );
  const counted = new Set(counts.map((row) => `${Number(row.branch_id)}:${Number(row.product_id)}`));

  const deltas = new Map();
  const addDelta = (branchId, productId, amount) => {
    const key = `${branchId}:${productId}`;
    deltas.set(key, { branchId, productId, quantity: qty((deltas.get(key)?.quantity || 0) + amount) });
  };
  for (const line of oldMap.values()) addDelta(oldBranchId, line.productId, -line.quantity);
  for (const line of newMap.values()) addDelta(Number(branch.id), line.productId, line.quantity);

  const nameOf = (id) => newMap.get(id)?.productName || oldMap.get(id)?.productName || `Producto #${id}`;
  const stockChanges = [];
  const stockKept = [];
  for (const [key, delta] of deltas) {
    if (!delta.quantity) continue;
    const entry = { ...delta, productName: nameOf(delta.productId) };
    if (counted.has(key)) { stockKept.push(entry); continue; }
    const row = await tx.get(
      `INSERT INTO {s}.branch_inventory (branch_id,product_id,quantity,initial_quantity,baseline_started_at,updated_at)
       VALUES ($1,$2,$3,0,now(),now()) ON CONFLICT(branch_id,product_id)
       DO UPDATE SET quantity={s}.branch_inventory.quantity+EXCLUDED.quantity,updated_at=now()
       RETURNING quantity::float AS quantity`,
      [delta.branchId, delta.productId, delta.quantity]
    );
    stockChanges.push({ ...entry, resulting: Number(row?.quantity || 0) });
  }

  await syncMovements(tx, { order, items, branch, actor });
  await tx.run(
    `UPDATE {s}.product_cost_ledger SET reference_label=$1,branch_id=$2,branch_name=$3 WHERE source_type='purchase' AND reference_id=$4`,
    [referenceLabel, branch.id, branch.name, order.id]
  );

  const costUpdates = [];
  const costKept = [];
  for (const id of productIds) {
    const oldLine = oldMap.get(id) || null;
    const newLine = newMap.get(id) || null;
    if (sameLine(oldLine, newLine)) continue;
    const countTimes = counts.filter((row) => Number(row.product_id) === id).map((row) => Number(row.at_ms));
    const change = await correctProductCost(tx, {
      order, productId: id, oldLine, newLine, branch, referenceLabel, actor,
      stockBefore: stockBefore.get(id), countedAtMs: countTimes.length ? Math.min(...countTimes) : null,
    });
    if (!change) continue;
    (change.kept ? costKept : costUpdates).push(change);
  }

  const recipeCostUpdates = costUpdates.length
    ? await recalculateAffectedRecipeCosts(tx, costUpdates.map((row) => row.productId), [], {
      referenceId: order.id,
      referenceLabel: `Corrección ${referenceLabel}`,
      branchId: branch.id,
      branchName: branch.name,
      notes: `Costo recalculado al corregir compra ${order.order_number}`,
      actor,
    })
    : [];

  return {
    previousTotal: money(order.total),
    stockChanges, stockKept, costUpdates, costKept, recipeCostUpdates,
  };
}

module.exports = { aggregateByProduct, replayCostChain, revalueWithoutHistory, correctReceivedPurchase };
