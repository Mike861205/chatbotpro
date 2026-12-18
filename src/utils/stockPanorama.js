const { expandProductRecipe } = require('./recipes');

/*
 * Panorama de stock ligado a recetas.
 *
 * Un producto con receta "elaborado" no descuenta su propia existencia al venderse: descuenta sus
 * insumos (hojas de la receta). Por eso su existencia propia casi siempre es 0 aunque haya insumos
 * para prepararlo. Aquí se calcula, con el MISMO motor que descuenta las ventas
 * (expandProductRecipe + loadRecipeGraph), cuántas porciones permite preparar el stock de cada
 * sucursal y qué insumo lo limita.
 *
 * No se suma una "venta potencial de recetas" global a propósito: los insumos se comparten entre
 * recetas (el mismo pollo sirve para varias), así que sumar lo que cada una podría vender por
 * separado contaría el mismo insumo varias veces.
 */

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Recetas elaboradas: con receta y que NO descuentan su propio artículo (reventa con receta sí lo
// descuenta, y esa existencia ya se valúa como stock directo).
function planElaboratedRecipes(graph, productIds) {
  const plans = new Map();
  for (const id of productIds) {
    const leaves = expandProductRecipe(id, graph);
    if (!leaves || !leaves.length) continue;
    if (leaves.some((leaf) => Number(leaf.productId) === Number(id))) continue;
    plans.set(Number(id), leaves.map((leaf) => ({ id: Number(leaf.productId), quantity: num(leaf.quantity) })).filter((leaf) => leaf.quantity > 0));
  }
  return plans;
}

// Porciones que alcanzan con `quantityOf(insumoId)` y qué insumos no alcanzan ni para una.
function recipeCapacity(leaves, quantityOf) {
  let portions = Infinity;
  let limitingId = null;
  let limitingRatio = Infinity;
  const shortIds = [];
  for (const leaf of leaves) {
    const have = Math.max(0, num(quantityOf(leaf.id)));
    const ratio = have / leaf.quantity;
    const can = Math.floor(ratio + 1e-9);
    if (can < 1) shortIds.push(leaf.id);
    if (ratio < limitingRatio) { limitingRatio = ratio; limitingId = leaf.id; }
    if (can < portions) portions = can;
  }
  return { portions: Number.isFinite(portions) ? portions : 0, limitingId, shortIds };
}

/**
 * @param plans    Map<productId, leaves[]> de planElaboratedRecipes
 * @param names    Map<productId, name>
 * @param quantityOf (id) => existencia en la sucursal (0 si no hay renglón)
 */
function branchRecipePanorama(plans, names, quantityOf, blockerLimit = 3) {
  const capacities = new Map();
  const blockedBy = new Map();
  let ready = 0;
  for (const [productId, leaves] of plans) {
    const capacity = recipeCapacity(leaves, quantityOf);
    capacities.set(productId, capacity);
    if (capacity.portions > 0) { ready += 1; continue; }
    for (const id of capacity.shortIds) blockedBy.set(id, (blockedBy.get(id) || 0) + 1);
  }
  const blockers = [...blockedBy.entries()]
    .map(([id, blocks]) => ({ productId: id, name: names.get(id) || `#${id}`, blocks }))
    .sort((a, b) => b.blocks - a.blocks || a.name.localeCompare(b.name, 'es'))
    .slice(0, blockerLimit);
  return { total: plans.size, ready, blocked: plans.size - ready, blockers, capacities };
}

module.exports = { planElaboratedRecipes, recipeCapacity, branchRecipePanorama };
