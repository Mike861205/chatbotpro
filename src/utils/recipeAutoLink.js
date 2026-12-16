const {
  productDisplayUnit,
  detectRecipeCycle,
  expandProductRecipe,
} = require('./recipes');
const { money, preciseCost } = require('./costing');

function n(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(4)) : 0;
}

const STOP_WORDS = new Set([
  'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'unos', 'unas',
  'con', 'sin', 'en', 'al', 'para', 'por', 'gratis', 'promo', 'promocion',
  'oferta', 'exclusiva', 'plataforma', 'especial', 'combo', 'paquete', 'orden',
]);

const SIZE_ALIASES = new Map([
  ['ch', 'chico'],
  ['chico', 'chico'],
  ['chica', 'chico'],
  ['chicos', 'chico'],
  ['chicas', 'chico'],
  ['pequeno', 'chico'],
  ['pequena', 'chico'],
  ['mini', 'chico'],
  ['med', 'mediano'],
  ['mediano', 'mediano'],
  ['mediana', 'mediano'],
  ['medianos', 'mediano'],
  ['medianas', 'mediano'],
  ['gde', 'grande'],
  ['grande', 'grande'],
  ['grandes', 'grande'],
  ['jumbo', 'jumbo'],
  ['jumbos', 'jumbo'],
  ['familiar', 'familiar'],
  ['indiv', 'individual'],
  ['individual', 'individual'],
]);

const WORD_SYNONYMS = new Map([
  ['burguer', 'hamburguesa'],
  ['burguers', 'hamburguesa'],
  ['burger', 'hamburguesa'],
  ['burgers', 'hamburguesa'],
  ['hamburguesas', 'hamburguesa'],
  ['boneles', 'boneless'],
  ['boneleses', 'boneless'],
  ['boneles', 'boneless'],
  ['papo', 'papas pollo'],
  ['papos', 'papas pollo'],
  ['papa', 'papas'],
  ['alita', 'alitas'],
  ['costillas', 'costilla'],
  ['platos', 'plato'],
  ['vasos', 'vaso'],
  ['cajas', 'caja'],
  ['bolsas', 'bolsa'],
  ['charolas', 'charola'],
  ['piezas', 'pza'],
  ['pieza', 'pza'],
  ['pzas', 'pza'],
  ['pz', 'pza'],
  ['litros', 'l'],
  ['litro', 'l'],
  ['lt', 'l'],
  ['lts', 'l'],
  ['mls', 'ml'],
  ['cocas', 'coca'],
  ['refrescos', 'refresco'],
]);

const PACKAGING_KEYWORDS = new Set(['plato', 'charola', 'caja', 'vaso', 'bolsa', 'envoltura', 'contenedor', 'domo', 'tapa', 'empaque', 'desechable']);
const WEIGHT_OR_VOLUME_UNITS = new Set(['kg', 'g', 'L', 'ml']);

function stripAccents(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function normalizePhrase(raw) {
  let text = stripAccents(raw);
  // Normalize volumes: "1 litro" / "1 lt" / "1 l" -> "1l", "600 ml" -> "600ml"
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(litros?|lts?|l)\b/g, '$1l');
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(mililitros?|mls?)\b/g, '$1ml');
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(piezas?|pzas?|pz)\b/g, '$1pza');
  text = text.replace(/[^a-z0-9+x./\s]/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

function tokenizeCanonical(raw) {
  const norm = normalizePhrase(raw);
  const rawTokens = norm.split(/\s+/).filter(Boolean);
  const out = [];
  for (const tok of rawTokens) {
    if (STOP_WORDS.has(tok)) continue;
    const size = SIZE_ALIASES.get(tok);
    if (size) {
      out.push(size);
      continue;
    }
    const syn = WORD_SYNONYMS.get(tok);
    if (syn) {
      for (const part of syn.split(' ')) {
        if (part && !STOP_WORDS.has(part)) out.push(part);
      }
      continue;
    }
    out.push(tok);
  }
  return out;
}

function extractSize(tokens) {
  for (const tok of tokens) {
    if (SIZE_ALIASES.has(tok)) return SIZE_ALIASES.get(tok);
  }
  return '';
}

function extractVolume(tokens) {
  for (const tok of tokens) {
    if (/^\d+(?:\.\d+)?(?:l|ml)$/.test(tok)) return tok;
  }
  return '';
}

function splitComboSegments(name) {
  const clean = normalizePhrase(name);
  if (!clean) return [];
  return clean
    .split(/\s*(?:\+|&|,)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Parse a single combo segment into:
 * - multiplier: exact inventory quantity to deduct (e.g. "3x2 burguer" -> 3, "2x1 boneles" -> 2, "2 papas..." -> 2)
 * - pieceCount: embedded piece count if present (e.g. "alitas 12pza" -> 12)
 * - coreText: remaining descriptive phrase
 * - promoRatio: e.g. "3x2" or null
 */
function parseSegmentQuantity(segment) {
  let text = normalizePhrase(segment);
  let multiplier = 1;
  let promoRatio = null;

  // Detect promo multipliers like "3x2 burguer", "2x1 boneles" -> deducts the FIRST number (3 or 2)
  const promoMatch = text.match(/^(\d+)\s*x\s*(\d+)\b\s*(.*)$/i);
  if (promoMatch) {
    const dispatched = Number(promoMatch[1]);
    const billed = Number(promoMatch[2]);
    if (dispatched > 0 && dispatched <= 50 && billed > 0) {
      multiplier = dispatched;
      promoRatio = `${dispatched}x${billed}`;
      text = promoMatch[3].trim();
    }
  } else {
    // Detect leading integer count: "2 papas con pollo mediano", "3 tacos" (but NOT "1l" or "600ml")
    const leadMatch = text.match(/^(\d+)\s+([a-z].*)$/i);
    if (leadMatch) {
      const qty = Number(leadMatch[1]);
      if (qty > 0 && qty <= 50) {
        multiplier = qty;
        text = leadMatch[2].trim();
      }
    }
  }

  // Detect piece count inside segment: "alitas 12pza", "alitas bbq 12"
  let pieceCount = null;
  const pzaMatch = text.match(/\b(\d+)pza\b/i);
  if (pzaMatch) {
    const pcs = Number(pzaMatch[1]);
    if (pcs > 0 && pcs <= 500) {
      pieceCount = pcs;
      text = text.replace(pzaMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  } else {
    // Trailing bare count like "alitas bbq 12" when not preceded by volume/size
    const trailNum = text.match(/^([a-z\s]+?)\s+(\d{1,3})$/);
    if (trailNum && Number(trailNum[2]) >= 2 && Number(trailNum[2]) <= 100) {
      pieceCount = Number(trailNum[2]);
      text = trailNum[1].trim();
    }
  }

  return {
    multiplier,
    promoRatio,
    pieceCount,
    coreText: text,
    tokens: tokenizeCanonical(text),
  };
}

function tokenSimilarity(segTokens, candTokens) {
  if (!segTokens.length || !candTokens.length) return 0;
  const segSet = new Set(segTokens);
  const candSet = new Set(candTokens);

  const segSize = extractSize(segTokens);
  const candSize = extractSize(candTokens);
  if (segSize && candSize && segSize !== candSize) return 0;

  const segVol = extractVolume(segTokens);
  const candVol = extractVolume(candTokens);
  if (segVol && candVol && segVol !== candVol) return 0;

  let overlap = 0;
  for (const t of candSet) {
    if (segSet.has(t)) {
      overlap += 1;
    } else if (t.length >= 4 && [...segSet].some((s) => s.length >= 4 && (s.startsWith(t) || t.startsWith(s)))) {
      overlap += 0.85;
    }
  }
  if (overlap === 0) return 0;

  const precision = overlap / candSet.size;
  const recall = overlap / segSet.size;
  const f1 = (2 * precision * recall) / (precision + recall);

  // Bonus when volume or size matches explicitly
  let bonus = 0;
  if (segSize && candSize && segSize === candSize) bonus += 0.08;
  if (segVol && candVol && segVol === candVol) bonus += 0.1;

  return Math.min(1, f1 + bonus);
}

function isPackagingSupply(component) {
  if (component.itemType !== 'supply') return false;
  const tokens = tokenizeCanonical(`${component.name} ${component.supplyCategory || ''}`);
  return tokens.some((t) => PACKAGING_KEYWORDS.has(t));
}

function buildComponentIndex(components = []) {
  return components.map((comp) => {
    const tokens = tokenizeCanonical(comp.name);
    return {
      ...comp,
      id: Number(comp.id),
      unit: comp.unit || productDisplayUnit(comp),
      unitCost: preciseCost(comp.unitCost ?? comp.unit_cost ?? 0),
      itemType: comp.itemType || comp.item_type || 'product',
      hasRecipe: Boolean(comp.hasRecipe),
      tokens,
      size: extractSize(tokens),
      volume: extractVolume(tokens),
      isPackaging: isPackagingSupply({
        name: comp.name,
        itemType: comp.itemType || comp.item_type || 'product',
        supplyCategory: comp.supplyCategory || comp.supply_category || '',
      }),
    };
  });
}

function evaluateRecipeGuardrails({
  product,
  draftItems = [],
  componentMap = new Map(),
  recipeGraph = new Map(),
}) {
  const pid = Number(product.id);
  const salePrice = money(product.price || 0);
  const alerts = [];

  // Build temporary graph with draftItems replacing pid's edges
  const tempGraph = new Map();
  for (const [key, list] of recipeGraph.entries()) {
    tempGraph.set(Number(key), list.map((edge) => ({ ...edge })));
  }

  const normalizedDraft = draftItems
    .filter((row) => Number(row.componentId) > 0 && n(row.quantity) > 0)
    .map((row) => ({
      componentId: Number(row.componentId),
      quantity: n(row.quantity),
      notes: String(row.notes || ''),
    }));

  const hasCycle = normalizedDraft.length > 0 && detectRecipeCycle(recipeGraph, pid, normalizedDraft);
  if (hasCycle) {
    alerts.push({
      code: 'cycle_detected',
      severity: 'error',
      message: 'Referencia circular detectada: un producto no puede depender de sí mismo directa ni indirectamente.',
    });
  } else {
    tempGraph.set(pid, normalizedDraft);
  }

  let draftCost = 0;
  for (const item of normalizedDraft) {
    const comp = componentMap.get(item.componentId);
    if (!comp) continue;
    const uCost = preciseCost(comp.unitCost ?? comp.unit_cost ?? 0);
    const lineCost = preciseCost(item.quantity * uCost);
    draftCost = preciseCost(draftCost + lineCost);

    if (uCost <= 0) {
      alerts.push({
        code: 'zero_cost_component',
        severity: 'warning',
        componentId: item.componentId,
        message: `${comp.name} tiene costo $0.00 (descontará stock, pero no sumará costo hasta capturar su costo o compra).`,
      });
    }
    if ((comp.unit === 'kg' || comp.unit === 'L') && item.quantity > 5) {
      alerts.push({
        code: 'unit_weight_suspicious',
        severity: 'error',
        componentId: item.componentId,
        message: `${comp.name}: ${item.quantity} ${comp.unit} parece muy alto por 1 unidad vendida. ¿Quisiste poner ${Number((item.quantity / 1000).toFixed(4))} ${comp.unit}?`,
      });
    }
  }

  if (normalizedDraft.length > 0 && salePrice > 0.05 && draftCost > salePrice) {
    alerts.push({
      code: 'cost_exceeds_price',
      severity: 'error',
      message: `El costo calculado ($${draftCost.toFixed(2)}) supera el precio de venta ($${salePrice.toFixed(2)}). Revisa cantidades o unidades.`,
    });
  }

  const expandedList = hasCycle ? [] : (expandProductRecipe(pid, tempGraph) || []);
  const expandedDeductions = expandedList.map((entry) => {
    const compId = Number(entry.productId);
    const comp = componentMap.get(compId);
    return {
      componentId: compId,
      componentName: comp?.name || `#${compId}`,
      itemType: comp?.itemType || 'product',
      unit: comp?.unit || 'pcs',
      quantity: n(entry.quantity),
    };
  });
  expandedDeductions.sort((a, b) => a.componentName.localeCompare(b.componentName, 'es'));

  const margin = money(salePrice - draftCost);
  const marginPercent = salePrice > 0 ? Number(((margin / salePrice) * 100).toFixed(1)) : 0;

  return {
    draftCost,
    salePrice,
    margin,
    marginPercent,
    hasCycle,
    alerts,
    expandedDeductions,
  };
}

/**
 * Deterministic smart matcher for a single finished product against the full indexed catalog.
 */
function suggestRecipeForProduct(product, indexedComponents, recipeGraph = new Map()) {
  const pid = Number(product.id);
  const componentMap = new Map(indexedComponents.map((c) => [c.id, c]));
  const segments = splitComboSegments(product.name);
  const suggestedMap = new Map();
  const missingComponents = [];
  let needsReview = false;

  const addSuggestion = (comp, quantity, reason, reviewFlag = false) => {
    if (!comp || comp.id === pid) return;
    const qty = n(quantity);
    if (qty <= 0) return;
    const candidateEdges = [...suggestedMap.values(), { componentId: comp.id, quantity: qty }];
    if (detectRecipeCycle(recipeGraph, pid, candidateEdges)) return;

    const existing = suggestedMap.get(comp.id);
    if (existing) {
      existing.quantity = n(existing.quantity + qty);
      if (reviewFlag) existing.needsQtyReview = true;
      if (reason && !existing.reason.includes(reason)) existing.reason = `${existing.reason}; ${reason}`;
    } else {
      suggestedMap.set(comp.id, {
        componentId: comp.id,
        componentName: comp.name,
        itemType: comp.itemType,
        unit: comp.unit,
        unitCost: comp.unitCost,
        quantity: qty,
        reason,
        needsQtyReview: Boolean(reviewFlag),
      });
    }
    if (reviewFlag) needsReview = true;
  };

  for (const rawSeg of segments) {
    const parsed = parseSegmentQuantity(rawSeg);
    const segTokens = parsed.tokens;
    if (!segTokens.length) continue;

    const segSize = extractSize(segTokens);
    const segVol = extractVolume(segTokens);
    const isMultiOrCombo = segments.length > 1 || parsed.multiplier > 1 || Boolean(parsed.promoRatio);

    // 1. Try matching an existing finished product (prefer base products that already have recipes or exact beverages!)
    let bestProduct = null;
    let bestProductScore = 0;

    for (const cand of indexedComponents) {
      if (cand.id === pid || cand.itemType !== 'product') continue;
      // Avoid matching another multi-item combo when looking for a single segment
      if (cand.name.includes('+') && !rawSeg.includes('+')) continue;
      const sim = tokenSimilarity(segTokens, cand.tokens);
      if (sim <= 0) continue;
      const score = sim + (cand.hasRecipe ? 0.08 : 0);
      if (score > bestProductScore) {
        bestProductScore = score;
        bestProduct = cand;
      }
    }

    // High-confidence finished product match (e.g. "Coca 1 Litro", or base "Papas con pollo mediano" in a 2x combo or 3x2 promo)
    const minProdScore = segVol ? 0.65 : (isMultiOrCombo ? 0.68 : 0.92);
    if (bestProduct && bestProductScore >= minProdScore) {
      const reason = parsed.promoRatio
        ? `Promo ${parsed.promoRatio} → ${parsed.multiplier}× ${bestProduct.name}`
        : parsed.multiplier > 1
          ? `Detectado ${parsed.multiplier}× ${bestProduct.name}`
          : `Coincidencia exacta con ${bestProduct.name}`;
      addSuggestion(bestProduct, parsed.multiplier, reason, false);
      continue;
    }

    // 2. Match supplies (packaging by size + ingredients/proteins by token)
    let matchedAnySupply = false;

    // 2a. Packaging supply matching explicit size (e.g. "mediano" -> "plato mediano" × multiplier)
    if (segSize) {
      let bestPack = null;
      let bestPackScore = 0;
      for (const cand of indexedComponents) {
        if (!cand.isPackaging) continue;
        if (cand.size && cand.size === segSize) {
          const score = 0.8 + (cand.tokens.some((t) => PACKAGING_KEYWORDS.has(t)) ? 0.2 : 0);
          if (score > bestPackScore) {
            bestPackScore = score;
            bestPack = cand;
          }
        }
      }
      if (bestPack) {
        addSuggestion(bestPack, parsed.multiplier, `Empaque tamaño ${segSize} (×${parsed.multiplier})`, false);
        matchedAnySupply = true;
      }
    }

    // 2b. Non-packaging supplies matching tokens in this segment (e.g. pollo, papa, alitas, boneless, coca)
    const supplyMatches = [];
    for (const cand of indexedComponents) {
      if (cand.itemType !== 'supply' || cand.isPackaging) continue;
      const sim = tokenSimilarity(segTokens, cand.tokens);
      // Also allow single strong keyword match (e.g. supply "Pollo congelado" matching "papas con pollo")
      const coreKeywordMatch = cand.tokens.some(
        (ct) => ct.length >= 4 && !SIZE_ALIASES.has(ct) && segTokens.includes(ct)
      );
      if (sim >= 0.45 || coreKeywordMatch) {
        supplyMatches.push({ cand, score: Math.max(sim, coreKeywordMatch ? 0.52 : 0) });
      }
    }
    supplyMatches.sort((a, b) => b.score - a.score);

    const usedRoots = new Set();
    for (const { cand } of supplyMatches) {
      const root = cand.tokens[0] || String(cand.id);
      if (usedRoots.has(root)) continue;
      usedRoots.add(root);

      const isWeightOrVol = WEIGHT_OR_VOLUME_UNITS.has(cand.unit);
      let qty = parsed.multiplier;
      let reviewFlag = false;
      let reason = `Insumo detectado en "${rawSeg}"`;

      if (parsed.pieceCount && cand.unit === 'pcs') {
        qty = n(parsed.pieceCount * parsed.multiplier);
        reason = `${qty} piezas detectadas en nombre`;
      } else if (isWeightOrVol) {
        // Default safe starter portion for weight/volume, ALWAYS flagged for user confirmation!
        const starter = cand.unit === 'kg' ? 0.25 : cand.unit === 'g' ? 250 : cand.unit === 'L' ? 0.25 : 250;
        qty = n(starter * parsed.multiplier);
        reviewFlag = true;
        reason = `Confirmar porción exacta (${cand.unit})`;
      }

      addSuggestion(cand, qty, reason, reviewFlag);
      matchedAnySupply = true;
    }

    if (!matchedAnySupply) {
      missingComponents.push(rawSeg);
    }
  }

  const items = [...suggestedMap.values()];
  const guardrails = evaluateRecipeGuardrails({
    product,
    draftItems: items,
    componentMap,
    recipeGraph,
  });

  let confidence = 'missing';
  if (items.length > 0) {
    if (missingComponents.length > 0 || needsReview || guardrails.alerts.some((a) => a.severity === 'error')) {
      confidence = 'review';
    } else {
      confidence = 'high';
    }
  }

  return {
    productId: pid,
    productName: product.name,
    categoryId: product.categoryId ? Number(product.categoryId) : null,
    categoryName: product.categoryName || 'Sin categoría',
    hasExistingRecipe: Boolean(product.hasRecipe),
    confidence,
    items,
    missingComponents,
    source: 'rules',
    ...guardrails,
  };
}

function suggestRecipesForCatalog(products = [], components = [], recipeGraph = new Map()) {
  const indexed = buildComponentIndex(components);
  return products.map((product) => suggestRecipeForProduct(product, indexed, recipeGraph));
}

module.exports = {
  normalizePhrase,
  tokenizeCanonical,
  splitComboSegments,
  parseSegmentQuantity,
  buildComponentIndex,
  evaluateRecipeGuardrails,
  suggestRecipeForProduct,
  suggestRecipesForCatalog,
};
