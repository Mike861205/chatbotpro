const {
  productDisplayUnit,
  detectRecipeCycle,
  expandProductRecipe,
  deductQuantity,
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
  ['wings', 'alitas'],
  ['alas', 'alitas'],
  ['hamb', 'hamburguesa'],
  ['nugets', 'nuggets'],
  ['papitas', 'papas'],
  ['picosas', 'picositas'],
  ['picosa', 'picositas'],
  ['picosita', 'picositas'],
  ['bufalo', 'buffalo'],
  ['barbecue', 'bbq'],
  ['barbacoa', 'bbq'],
  ['b.b.q', 'bbq'],
  ['b.b.q.', 'bbq'],
]);

const PACKAGING_KEYWORDS = new Set(['plato', 'charola', 'caja', 'vaso', 'bolsa', 'envoltura', 'contenedor', 'domo', 'tapa', 'empaque', 'desechable']);
const WEIGHT_OR_VOLUME_UNITS = new Set(['kg', 'g', 'L', 'ml']);
// Distinguen un sabor: "alitas BBQ" no es "alitas picositas".
const FLAVOR_WORDS = new Set(['bbq', 'picositas', 'picosas', 'picante', 'buffalo', 'bufalo', 'mango', 'habanero', 'chipotle', 'teriyaki', 'hawaiana', 'hawaiano', 'parmesano', 'lemon', 'limon', 'tamarindo', 'mostaza', 'adobadas', 'agridulce', 'diabla']);
// Acompañan al ingrediente principal pero no lo sustituyen.
const CONDIMENT_WORDS = new Set(['salsa', 'aderezo', 'sazonador', 'condimento', 'aceite', 'polvo']);
// No nombran el producto: "medio pollo", "docena de alitas".
const PORTION_WORDS = new Set(['medio', 'media', 'cuarto', 'docena', 'porcion', 'doble', 'triple', 'kilo', 'kg', 'pza']);
const PROMO_WORDS = new Set(['gratis', 'promo', 'promocion', 'oferta', 'exclusiva', 'plataforma', 'especial', 'combo', 'paquete', 'orden']);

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
  text = text.replace(/\b(\d{2,4})\s*mil\b/g, '$1ml'); // "coca 600 mil"
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(piezas?|pzas?|pz)\b/g, '$1pza');
  // Peso: "500 gr", "500 gramos" -> "500g"; "1 kilo", "1.5 kg" -> "1.5kg"
  text = text.replace(/(\d),(\d)/g, '$1.$2');
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(kilogramos?|kilos?|kgs?)\b/g, '$1kg');
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*(gramos?|grs?|g)\b/g, '$1g');
  // "alitas & papas" y "alitas, papas" también separan platillos
  text = text.replace(/\s*[&,]\s*/g, ' + ');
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

  // Gramaje en el nombre: "alitas 500 g", "alitas 1 kg"
  let grams = null;
  const weightMatch = text.match(/\b(\d+(?:\.\d+)?)(kg|g)\b/);
  if (weightMatch) {
    grams = Number(weightMatch[1]) * (weightMatch[2] === 'kg' ? 1000 : 1);
    text = text.replace(weightMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  // Detect piece count inside segment: "alitas 12pza", "alitas bbq 12", "alitas 17 bbq"
  let pieceCount = null;
  const pzaMatch = text.match(/\b(\d+)pza\b/i);
  if (pzaMatch) {
    const pcs = Number(pzaMatch[1]);
    if (pcs > 0 && pcs <= 500) {
      pieceCount = pcs;
      text = text.replace(pzaMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  } else {
    const words = text.split(' ');
    const counts = words.filter((word) => /^\d{1,3}$/.test(word) && Number(word) >= 2 && Number(word) <= 200);
    if (counts.length === 1 && words.length > 1) {
      pieceCount = Number(counts[0]);
      text = words.filter((word) => word !== counts[0]).join(' ');
    }
  }

  return {
    multiplier,
    promoRatio,
    pieceCount,
    grams,
    coreText: text,
    tokens: tokenizeCanonical(text),
  };
}

function stemWord(word) {
  if (word.length <= 3 || word.endsWith('ss')) return word;
  if (/(ones|anes|ines|enes|unes|ores)$/.test(word)) return word.slice(0, -2);
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

function withinEdits(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[b.length] <= max;
}

// Mayúsculas y acentos ya se quitaron al normalizar. Aquí: plural/singular, abreviaturas
// ("hamb") y errores de dedo ("hamburgesa") en palabras largas, sin juntar "pollo" con "polvo".
function similarWord(left, right) {
  const a = String(left).toLowerCase();
  const b = String(right).toLowerCase();
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  const x = stemWord(a);
  const y = stemWord(b);
  if (x === y) return true;
  if (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x))) return true;
  if (x[0] !== y[0] || Math.min(x.length, y.length) < 6) return false;
  return withinEdits(x, y, Math.min(x.length, y.length) >= 10 ? 2 : 1);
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
    } else if ([...segSet].some((s) => similarWord(s, t))) {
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

function isCountToken(token) {
  return /^\d+pza$/.test(token) || (/^\d{1,3}$/.test(token) && Number(token) >= 2 && Number(token) <= 200);
}

function isWeightToken(token) {
  return /^\d+(?:\.\d+)?(?:kg|g)$/.test(token);
}

function gramsOf(tokens) {
  const token = tokens.find(isWeightToken);
  if (!token) return null;
  return Number.parseFloat(token) * (token.endsWith('kg') ? 1000 : 1);
}

function countOf(tokens) {
  const token = tokens.find(isCountToken);
  return token ? Number.parseInt(token, 10) : null;
}

const sameWord = similarWord;

function headToken(tokens) {
  return tokens.find((token) => !SIZE_ALIASES.has(token) && !PORTION_WORDS.has(token) && !/\d/.test(token)) || tokens[0] || '';
}

// Cuántas veces cabe el componente en lo que pide el nombre. 0 significa que no corresponde:
// otro número de piezas, tamaño, volumen o sabor.
function fitRatio(segment, candidate) {
  const size = extractSize(segment.tokens);
  if (size && candidate.size && size !== candidate.size) return 0;
  const volume = extractVolume(segment.tokens);
  if (volume && candidate.volume && volume !== candidate.volume) return 0;
  const wanted = segment.tokens.filter((token) => FLAVOR_WORDS.has(token));
  const offered = candidate.tokens.filter((token) => FLAVOR_WORDS.has(token));
  if (wanted.length && offered.length && !offered.some((flavor) => wanted.some((w) => similarWord(w, flavor)))) return 0;
  if (segment.grams && candidate.grams) return segment.grams % candidate.grams === 0 ? segment.grams / candidate.grams : 0;
  if (!segment.pieceCount || !candidate.count) return 1;
  return segment.pieceCount % candidate.count === 0 ? segment.pieceCount / candidate.count : 0;
}

function missingName(coreText) {
  return coreText.split(' ').filter((word) => !PROMO_WORDS.has(word)).join(' ').trim();
}

function isPackagingSupply(component) {
  if (component.itemType !== 'supply') return false;
  const tokens = tokenizeCanonical(`${component.name} ${component.supplyCategory || ''}`);
  return tokens.some((t) => PACKAGING_KEYWORDS.has(t));
}

function buildComponentIndex(components = []) {
  return components.map((comp) => {
    const tokens = tokenizeCanonical(comp.name);
    const coreTokens = tokens.filter((token) => !isCountToken(token) && !isWeightToken(token));
    return {
      ...comp,
      id: Number(comp.id),
      unit: comp.unit || productDisplayUnit(comp),
      unitCost: preciseCost(comp.unitCost ?? comp.unit_cost ?? 0),
      itemType: comp.itemType || comp.item_type || 'product',
      hasRecipe: Boolean(comp.hasRecipe),
      tokens,
      coreTokens,
      count: countOf(tokens),
      grams: gramsOf(tokens),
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

/* ── Porciones medias de restaurantes en México ──
 * Sirven para deducir cantidades cuando el nombre sólo trae piezas, tamaño o gramos.
 * Todo lo estimado se marca para que el negocio lo confirme. */

// Piezas → gramos crudos: 8 ≈ 300 g, 12 ≈ 500 g, 17 ≈ 700 g; fuera de ese rango se escala.
const PORTION_FAMILIES = [
  { words: ['alitas'], anchors: [[8, 300], [12, 500], [17, 700]], sauceMlPerPiece: 4 },
  { words: ['boneless'], anchors: [[8, 250], [12, 375], [17, 525]], sauceMlPerPiece: 4 },
];
// Guarniciones por tamaño (g); "side" es la que acompaña a otro platillo en un combo.
const SIDE_PORTIONS = {
  papas: { chico: 150, mediano: 250, grande: 350, familiar: 500, jumbo: 450, individual: 150, side: 150, fallback: 250 },
};
const INGREDIENT_PORTIONS = [
  { words: ['pollo'], bySize: { chico: 100, mediano: 150, grande: 200, familiar: 300 }, fallback: 150, base: 'g' },
  { words: ['carne'], fixed: 120, base: 'g', scalesWithDoble: true },
  { words: ['queso'], fixed: 30, base: 'g' },
  { words: ['tocino'], fixed: 20, base: 'g' },
  { words: ['lechuga'], fixed: 20, base: 'g' },
  { words: ['jitomate', 'tomate'], fixed: 30, base: 'g' },
  { words: ['cebolla'], fixed: 15, base: 'g' },
  { words: ['aderezo', 'mayonesa', 'catsup', 'ketchup', 'mostaza'], fixed: 20, base: 'ml' },
  { words: ['salsa'], fixed: 30, base: 'ml' },
];
const DRINK_WORDS = ['coca', 'refresco', 'agua', 'jugo', 'cerveza', 'limonada', 'malteada', 'cafe', 'soda', 'pepsi', 'sprite', 'fanta', 'horchata', 'naranjada', 'te'];
const FOOD_PACKAGING_RANK = ['plato', 'charola', 'caja', 'contenedor', 'domo', 'bolsa', 'envoltura', 'empaque', 'desechable'];

function familyOf(head) {
  return PORTION_FAMILIES.find((family) => family.words.some((word) => similarWord(word, head))) || null;
}

function isDrinkSegment(tokens, head) {
  return Boolean(extractVolume(tokens)) || DRINK_WORDS.some((word) => similarWord(word, head));
}

function scaleByPoints(points, x) {
  const [firstX, firstY] = points[0];
  const [lastX, lastY] = points[points.length - 1];
  if (x <= firstX) return (firstY * x) / firstX;
  if (x >= lastX) return (lastY * x) / lastX;
  for (let i = 1; i < points.length; i += 1) {
    const [x1, y1] = points[i];
    const [x0, y0] = points[i - 1];
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return lastY;
}

const gramsForPieces = (family, pieces) => scaleByPoints(family.anchors, pieces);
const piecesForGrams = (family, grams) => scaleByPoints(family.anchors.map(([pieces, g]) => [g, pieces]), grams);
const roundTo = (value, step) => Math.max(step, Math.round(value / step) * step);
const convertAmount = (amount, unit) => (unit === 'kg' || unit === 'L' ? amount / 1000 : amount);

// Piezas o gramos del nombre → tamaño de empaque que "por sentido común" lleva el platillo.
function inferPackagingSize(parsed, head) {
  const explicit = extractSize(parsed.tokens);
  if (explicit) return explicit;
  const family = familyOf(head);
  if (!family) return '';
  const pieces = parsed.pieceCount || (parsed.grams ? Math.round(piecesForGrams(family, parsed.grams)) : 0);
  if (!pieces) return '';
  return pieces <= 9 ? 'chico' : pieces <= 14 ? 'mediano' : 'grande';
}

function pickPackaging(indexedComponents, size, drink) {
  const rank = drink ? ['vaso'] : FOOD_PACKAGING_RANK;
  const position = (comp) => {
    const index = rank.findIndex((word) => comp.coreTokens.some((token) => similarWord(token, word)));
    return index < 0 ? Infinity : index;
  };
  return indexedComponents
    .filter((comp) => comp.isPackaging && comp.size === size && position(comp) < Infinity)
    .sort((a, b) => position(a) - position(b))[0] || null;
}

// Cantidad media por venta en gramos o mililitros. `exact` cuando sale del nombre.
function estimatePortion({ cand, parsed, isHead, inCombo }) {
  const head = headToken(parsed.tokens);
  const family = familyOf(head);
  const size = extractSize(parsed.tokens);
  const condiment = cand.coreTokens.some((token) => CONDIMENT_WORDS.has(token));
  const grams = (value) => `${n(value)} g`;

  if (isHead && parsed.grams) {
    return { amount: parsed.grams, exact: true, note: `Gramaje del nombre: ${grams(parsed.grams)}` };
  }
  if (isHead && family && parsed.pieceCount) {
    const amount = roundTo(gramsForPieces(family, parsed.pieceCount), 25);
    return { amount, exact: false, note: `Porción media: ${grams(amount)} para ${parsed.pieceCount} piezas (≈${Math.round(amount / parsed.pieceCount)} g c/u)` };
  }
  if (isHead) {
    const side = Object.entries(SIDE_PORTIONS).find(([word]) => similarWord(word, head))?.[1];
    if (side) {
      const amount = side[size] || (inCombo ? side.side : side.fallback);
      return { amount, exact: false, note: `Porción media de ${head}${size ? ` ${size}` : inCombo ? ' como guarnición' : ''}: ${grams(amount)}` };
    }
  }
  const sauceFor = parsed.pieceCount || (family && parsed.grams ? Math.round(piecesForGrams(family, parsed.grams)) : 0);
  if (condiment && family && sauceFor) {
    const amount = roundTo(sauceFor * family.sauceMlPerPiece, 5);
    return { amount, exact: false, note: `Porción media: ${amount} ml de salsa para ${sauceFor} piezas` };
  }
  const entry = INGREDIENT_PORTIONS.find((item) => item.words.some((word) => cand.coreTokens.some((token) => similarWord(word, token))));
  if (entry) {
    const factor = entry.scalesWithDoble ? (parsed.tokens.includes('triple') ? 3 : parsed.tokens.includes('doble') ? 2 : 1) : 1;
    const amount = (entry.bySize ? (entry.bySize[size] || entry.fallback) : entry.fixed) * factor;
    return { amount, exact: false, note: `Porción media: ${amount} ${entry.base}${size && entry.bySize ? ` (${size})` : ''}` };
  }
  return null;
}

// Cantidad de un insumo para una venta, en la unidad en que se controla el insumo.
function supplyQuantity({ cand, ratio, parsed, isHead, inCombo }) {
  const multiplier = parsed.multiplier;
  if (WEIGHT_OR_VOLUME_UNITS.has(cand.unit)) {
    const estimate = estimatePortion({ cand, parsed, isHead, inCombo });
    if (estimate) {
      return {
        qty: n(convertAmount(estimate.amount, cand.unit) * multiplier),
        review: !estimate.exact,
        reason: multiplier > 1 ? `${estimate.note} × ${multiplier}` : estimate.note,
      };
    }
    // Sin dato de porción: arranque seguro que el negocio debe confirmar.
    const starter = cand.unit === 'kg' ? 0.25 : cand.unit === 'g' ? 250 : cand.unit === 'L' ? 0.25 : 250;
    return {
      qty: n(starter * multiplier),
      review: true,
      reason: parsed.pieceCount && isHead ? `Confirmar el peso de ${parsed.pieceCount} piezas (${cand.unit})` : `Confirmar porción exacta (${cand.unit})`,
    };
  }
  if (cand.count && parsed.pieceCount) {
    return { qty: n(ratio * multiplier), review: false, reason: `${parsed.pieceCount} piezas en presentaciones de ${cand.count}` };
  }
  if (isHead && parsed.pieceCount) {
    const qty = n(parsed.pieceCount * multiplier);
    return { qty, review: false, reason: `${qty} piezas detectadas en nombre` };
  }
  const family = familyOf(headToken(parsed.tokens));
  if (isHead && parsed.grams && family) {
    const qty = n(Math.round(piecesForGrams(family, parsed.grams)) * multiplier);
    return { qty, review: true, reason: `${grams(parsed.grams)} ≈ ${qty} piezas` };
  }
  return { qty: multiplier, review: false, reason: null };
}

function grams(value) {
  return `${n(value)} g`;
}

/* ── Artículos de reventa ──
 * Lo que se compra y se vende tal cual (refresco, cerveza, botana) es el mismo artículo:
 * no lleva receta, descuenta su propio inventario y su costo es el de compra.
 * Aquí sólo se propone; el negocio confirma antes de que quede marcado. */
const RESALE_BRANDS = new Set([
  'coca', 'cola', 'pepsi', 'sprite', 'fanta', 'fresca', 'jarritos', 'boing', 'sidral', 'manzanita', 'squirt', 'mirinda',
  '7up', 'delaware', 'topochico', 'ciel', 'bonafont', 'epura', 'evian', 'electrolit', 'gatorade', 'powerade', 'monster',
  'redbull', 'cerveza', 'corona', 'modelo', 'victoria', 'pacifico', 'tecate', 'indio', 'heineken', 'bohemia', 'michelob',
  'stella', 'budweiser', 'sabritas', 'doritos', 'cheetos', 'ruffles', 'takis', 'fritos', 'tostitos', 'rancheritos',
  'gansito', 'pinguinos', 'mamut', 'galleta', 'galletas', 'oreo', 'chokis', 'emperador', 'barrita', 'snickers',
  'kitkat', 'mentos', 'chicle', 'trident', 'paleta', 'cacahuates', 'churrumais', 'maruchan', 'yogurt', 'yoghurt',
]);
const RESALE_DRINK_WORDS = new Set(['refresco', 'agua', 'jugo', 'cerveza', 'bebida', 'energetica', 'energizante', 'soda', 'botella', 'lata', 'isotonico']);
const PREPARED_WORDS = new Set([
  'sabor', 'natural', 'naturales', 'preparada', 'preparado', 'frappe', 'licuado', 'malteada', 'smoothie', 'cafe',
  'capuchino', 'latte', 'michelada', 'limonada', 'naranjada', 'horchata', 'jamaica', 'casero', 'casera',
]);

function findWord(tokens, words) {
  for (const token of tokens) {
    if (words.has(token)) return token;
    if (token.length >= 5) {
      for (const word of words) if (word.length >= 5 && similarWord(word, token)) return token;
    }
  }
  return '';
}

function detectResaleSignals(product = {}) {
  const name = String(product.name || '');
  if (!name || splitComboSegments(name).length > 1) return { candidate: false, signals: [] };
  const tokens = tokenizeCanonical(name);
  const barcode = String(product.barcode || '').trim();
  const purchased = Boolean(product.hasPurchases);
  const brand = findWord(tokens, RESALE_BRANDS);
  const drink = findWord(tokens, RESALE_DRINK_WORDS);
  let prepared = findWord(tokens, PREPARED_WORDS);
  // "Agua natural 600 ml" es agua embotellada; "jugo natural" sí es preparado.
  if (/^natural/.test(prepared) && drink === 'agua') prepared = '';
  const volume = extractVolume(tokens);

  const signals = [];
  if (barcode) signals.push('Tiene código de barras');
  if (purchased) signals.push('Se compra directo a proveedor');
  if (brand) signals.push(`Artículo envasado conocido (${brand})`);
  if (volume && drink) signals.push(`Presentación embotellada (${volume.replace(/^(\d+(?:\.\d+)?)(l|ml)$/, (m, num, unit) => `${num} ${unit === 'l' ? 'L' : 'ml'}`)})`);
  // Un platillo preparado ("agua de sabor") sólo se toma por reventa si se compra o tiene código.
  const candidate = Boolean(barcode || purchased || ((brand || (volume && drink)) && !prepared));
  if (!candidate) return { candidate: false, signals: [] };
  if (Number(product.unitCost) > 0) signals.push(`Ya tiene costo propio (${money(product.unitCost).toFixed(2)})`);
  if (Number(product.globalStock) > 0) signals.push('Tiene existencias propias');
  return { candidate: true, signals };
}

// Costo y margen de un artículo de reventa: su costo es el de compra, sin receta.
function evaluateResaleCost(product = {}) {
  const salePrice = money(product.price || 0);
  const draftCost = n(product.unitCost || 0);
  const alerts = [];
  if (!(draftCost > 0)) {
    alerts.push({ code: 'resale_no_cost', severity: 'warning', message: 'Sin costo de compra: captúralo en Compras o en el producto para costear la venta.' });
  } else if (salePrice > 0.05 && draftCost > salePrice) {
    alerts.push({ code: 'cost_exceeds_price', severity: 'error', message: `El costo de compra ($${draftCost.toFixed(2)}) supera el precio de venta ($${salePrice.toFixed(2)}).` });
  } else if (salePrice > 0.05 && draftCost > salePrice * 0.65) {
    alerts.push({ code: 'cost_ratio_high', severity: 'warning', message: `El costo es el ${Math.round((draftCost / salePrice) * 100)}% del precio; revisa el margen de este artículo.` });
  }
  const margin = Number((salePrice - draftCost).toFixed(2));
  return {
    draftCost,
    salePrice,
    margin,
    marginPercent: salePrice > 0 ? Number(((margin / salePrice) * 100).toFixed(1)) : 0,
    hasCycle: false,
    alerts,
    expandedDeductions: [],
  };
}

// resaleBaseCost: sólo para "reventa con receta" (artículo que se compra y se vende tal
// cual, con insumos extra). El costo suma la compra del artículo y el propio artículo
// también descuenta inventario. Para el resto de productos se deja en null.
function evaluateRecipeGuardrails({
  product,
  draftItems = [],
  componentMap = new Map(),
  recipeGraph = new Map(),
  resaleBaseCost = null,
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
      deductFull: row.deductFull === true || row.deductFull === 1,
    }));

  const hasCycle = normalizedDraft.length > 0 && detectRecipeCycle(recipeGraph, pid, normalizedDraft);
  if (hasCycle) {
    alerts.push({
      code: 'cycle_detected',
      severity: 'error',
      message: 'Referencia circular detectada: un producto no puede depender de sí mismo directa ni indirectamente.',
    });
  } else {
    const isResale = resaleBaseCost !== null && resaleBaseCost !== undefined;
    // Las aristas llevan lo que se descuenta (con "descontar completa" son piezas enteras);
    // el costo de abajo sigue usando la cantidad real, decimales incluidos.
    const deductEdges = normalizedDraft.map((item) => ({
      componentId: item.componentId,
      quantity: deductQuantity(item.quantity, item.deductFull),
      notes: item.notes,
    }));
    tempGraph.set(pid, isResale && deductEdges.length
      ? [{ componentId: pid, quantity: 1 }, ...deductEdges]
      : deductEdges);
  }

  const resaleBase = resaleBaseCost !== null && resaleBaseCost !== undefined ? preciseCost(resaleBaseCost) : null;
  let draftCost = resaleBase !== null ? resaleBase : 0;
  if (resaleBase !== null && !(resaleBase > 0)) {
    alerts.push({
      code: 'resale_no_cost',
      severity: 'warning',
      message: 'Sin costo de compra del artículo: captúralo en Compras o en el producto para costear la venta.',
    });
  }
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

  if (normalizedDraft.length > 0 && salePrice > 0.05 && draftCost > salePrice * 0.65 && draftCost <= salePrice) {
    alerts.push({
      code: 'cost_ratio_high',
      severity: 'warning',
      message: `El costo ($${draftCost.toFixed(2)}) es el ${Math.round((draftCost / salePrice) * 100)}% del precio; en alimentos lo normal es 30–40%. Revisa cantidades y costos.`,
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
 * Order per segment: a base product that already has a recipe, then supplies, then an
 * equivalent product. Anything left is reported as missing instead of forcing a lookalike.
 */
function suggestRecipeForProduct(product, indexedComponents, recipeGraph = new Map()) {
  const pid = Number(product.id);
  const componentMap = new Map(indexedComponents.map((c) => [c.id, c]));
  const segments = splitComboSegments(product.name);
  const suggestedMap = new Map();
  const missingDetails = [];
  let needsReview = false;
  let packagingInferred = false;
  // Sólo se pide un empaque faltante a quien ya controla empaques en su catálogo.
  const trackedPackaging = indexedComponents.some((comp) => comp.isPackaging);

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

    const segment = { tokens: segTokens, pieceCount: parsed.pieceCount, grams: parsed.grams };
    const head = headToken(segTokens);
    const family = familyOf(head);
    const drink = isDrinkSegment(segTokens, head);
    const inCombo = segments.length > 1;
    const segSize = extractSize(segTokens);
    const segVol = extractVolume(segTokens);
    const isMultiOrCombo = segments.length > 1 || parsed.multiplier > 1 || Boolean(parsed.promoRatio);
    const minProdScore = segVol ? 0.65 : (isMultiOrCombo ? 0.68 : 0.92);

    const bestProduct = (withRecipe) => {
      let best = null;
      for (const cand of indexedComponents) {
        if (cand.id === pid || cand.itemType !== 'product' || Boolean(cand.hasRecipe) !== withRecipe) continue;
        // Avoid matching another multi-item combo when looking for a single segment
        if (cand.name.includes('+') && !rawSeg.includes('+')) continue;
        const ratio = fitRatio(segment, cand);
        if (!ratio) continue;
        const sim = tokenSimilarity(segTokens, cand.coreTokens);
        if (sim <= 0) continue;
        const score = sim + (withRecipe ? 0.08 : 0);
        if (score >= minProdScore && (!best || score > best.score)) best = { cand, ratio, score };
      }
      return best;
    };

    const addProduct = ({ cand, ratio }) => {
      const reason = ratio > 1
        ? `${ratio}× ${cand.name} para completar ${parsed.pieceCount} piezas`
        : parsed.promoRatio
          ? `Promo ${parsed.promoRatio} → ${parsed.multiplier}× ${cand.name}`
          : parsed.multiplier > 1
            ? `Detectado ${parsed.multiplier}× ${cand.name}`
            : `Coincidencia exacta con ${cand.name}`;
      const unsure = ratio > 1 || Boolean(parsed.pieceCount && !cand.count);
      addSuggestion(cand, parsed.multiplier * ratio, reason, unsure);
    };

    // 1. A base product that already has its own recipe brings its supplies with it.
    const base = bestProduct(true);
    if (base) {
      addProduct(base);
      continue;
    }

    // 2a. Packaging: the size in the name or, for counted dishes, the size their pieces call for
    //     (8 piezas → plato chico, 12 → mediano, 17 → grande). One container per combo.
    const packSize = segSize || (!drink && !packagingInferred ? inferPackagingSize(parsed, head) : '');
    if (packSize && (segSize || family)) {
      const pack = pickPackaging(indexedComponents, packSize, drink);
      if (pack) {
        const why = segSize ? `Empaque tamaño ${packSize} (×${parsed.multiplier})` : `Empaque ${packSize} para ${parsed.pieceCount ? `${parsed.pieceCount} piezas` : grams(parsed.grams)}`;
        addSuggestion(pack, parsed.multiplier, why, false);
        if (!segSize) packagingInferred = true;
      } else if (!segSize && trackedPackaging) {
        missingDetails.push({ name: `plato ${packSize}`, quantity: parsed.multiplier, unit: 'pcs' });
        packagingInferred = true;
      }
    }

    // 2b. Ingredient supplies matching this segment (e.g. pollo, papa, alitas, boneless)
    const supplyMatches = [];
    for (const cand of indexedComponents) {
      if (cand.itemType !== 'supply' || cand.isPackaging) continue;
      const ratio = fitRatio(segment, cand);
      if (!ratio) continue;
      const sim = tokenSimilarity(segTokens, cand.coreTokens);
      // Also allow single strong keyword match (e.g. supply "Pollo congelado" matching "papas con pollo")
      const coreKeywordMatch = cand.coreTokens.some(
        (ct) => ct.length >= 4 && !SIZE_ALIASES.has(ct) && segTokens.some((st) => similarWord(st, ct))
      );
      if (sim >= 0.45 || coreKeywordMatch) {
        supplyMatches.push({ cand, ratio, score: Math.max(sim, coreKeywordMatch ? 0.52 : 0) });
      }
    }
    supplyMatches.sort((a, b) => b.score - a.score);
    const hasMainSupply = supplyMatches.some(({ cand }) => !cand.coreTokens.some((t) => CONDIMENT_WORDS.has(t)));

    // 3. Without a supply for the main item, an equivalent product (drinks, resale) stands in.
    if (!hasMainSupply) {
      const equivalent = bestProduct(false);
      if (equivalent) {
        addProduct(equivalent);
        continue;
      }
    }

    const usedRoots = new Set();
    let coversHead = false;
    for (const { cand, ratio } of supplyMatches) {
      const root = cand.coreTokens[0] || String(cand.id);
      if (usedRoots.has(root)) continue;
      usedRoots.add(root);

      const isHead = cand.coreTokens.some((token) => sameWord(token, head));
      if (isHead) coversHead = true;
      const deduced = supplyQuantity({ cand, ratio, parsed, isHead, inCombo });
      addSuggestion(cand, deduced.qty, deduced.reason || `Insumo detectado en "${rawSeg}"`, deduced.review);
    }

    // 4. Say what is missing: nothing matched, only condiments, or the counted item has no supply.
    if (!hasMainSupply || ((parsed.pieceCount || parsed.grams) && !coversHead)) {
      const name = missingName(parsed.coreText);
      const pieces = parsed.pieceCount || (family && parsed.grams ? Math.round(piecesForGrams(family, parsed.grams)) : 1);
      if (name) missingDetails.push({ name, quantity: n(pieces * parsed.multiplier), unit: 'pcs' });
    }
  }

  const items = [...suggestedMap.values()];
  const missingComponents = missingDetails.map((entry) => entry.name);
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

  const base = {
    productId: pid,
    productName: product.name,
    categoryId: product.categoryId ? Number(product.categoryId) : null,
    categoryName: product.categoryName || 'Sin categoría',
    hasExistingRecipe: Boolean(product.hasRecipe),
    confidence,
    items,
    missingComponents,
    missingDetails,
    source: 'rules',
    ...guardrails,
  };

  if (!items.length) {
    const resale = detectResaleSignals(product);
    if (resale.candidate) {
      return { ...base, confidence: 'review', resale: { saved: false, signals: resale.signals }, ...evaluateResaleCost(product) };
    }
  }
  return base;
}

function suggestRecipesForCatalog(products = [], components = [], recipeGraph = new Map()) {
  const indexed = buildComponentIndex(components);
  return products.map((product) => suggestRecipeForProduct(product, indexed, recipeGraph));
}

// Cada componente de más en la consulta es costo de IA: van los insumos y sólo los
// productos que comparten alguna palabra con lo que se está analizando.
function selectAiComponents(targetNames = [], components = [], limit = 150) {
  const words = new Set(targetNames.flatMap((name) => tokenizeCanonical(name))
    .filter((token) => token.length >= 4 && !SIZE_ALIASES.has(token)));
  const related = (comp) => tokenizeCanonical(comp.name).some((token) => words.has(token));
  const supplies = components.filter((c) => c.itemType === 'supply')
    .sort((a, b) => Number(related(b)) - Number(related(a)));
  const products = components.filter((c) => c.itemType !== 'supply' && related(c));
  // Los productos relacionados conservan su lugar aunque haya muchos insumos.
  return [...supplies.slice(0, Math.max(0, limit - Math.min(products.length, 40))), ...products].slice(0, limit);
}

// Revisa un componente propuesto contra el nombre del producto. Cuando es la pieza contada
// ("12 alitas"), la cantidad sale del nombre y no del criterio del modelo.
function checkComponentForProduct(productName, component) {
  const [candidate] = buildComponentIndex([component]);
  const segments = splitComboSegments(productName).map(parseSegmentQuantity).filter((s) => s.tokens.length);
  const related = segments.filter((s) => s.tokens.some((t) => candidate.coreTokens.some((c) => similarWord(c, t))));
  if (!segments.length) return { fits: true, quantity: null, review: false };
  for (const segment of (related.length ? related : segments)) {
    const ratio = fitRatio(segment, candidate);
    if (!ratio) continue;
    const head = headToken(segment.tokens);
    const isHead = candidate.coreTokens.some((t) => similarWord(t, head));
    // Si hay porción conocida o piezas en el nombre, la cantidad sale de ahí y no del modelo.
    if (related.length && !candidate.isPackaging) {
      const deduced = supplyQuantity({ cand: candidate, ratio, parsed: segment, isHead, inCombo: segments.length > 1 });
      const known = deduced.reason && !/^Confirmar/.test(deduced.reason);
      if (known) return { fits: true, quantity: deduced.qty, review: deduced.review };
    }
    return { fits: true, quantity: null, review: false };
  }
  return { fits: false, quantity: null, review: false };
}

const MISSING_UNITS = new Map(['pcs', 'g', 'kg', 'ml', 'L'].map((unit) => [unit.toLowerCase(), unit]));

function normalizeMissing(list) {
  return (Array.isArray(list) ? list : []).map((entry) => {
    const name = String((typeof entry === 'string' ? entry : entry?.name) || '').trim().slice(0, 80);
    if (!name) return null;
    return {
      name,
      quantity: n(entry?.quantity) > 0 ? n(entry.quantity) : 1,
      unit: MISSING_UNITS.get(String(entry?.unit || '').toLowerCase()) || 'pcs',
    };
  }).filter(Boolean).slice(0, 8);
}

function mergeMissing(primary, extra) {
  const heads = new Set(primary.map((entry) => headToken(tokenizeCanonical(entry.name))));
  return [...primary, ...extra.filter((entry) => !heads.has(headToken(tokenizeCanonical(entry.name))))];
}

// Aplica sobre las sugerencias por reglas lo que devolvió la IA, descartando lo que no cuadre.
function applyAiRows({ suggestions = [], aiRows = [], componentMap = new Map(), recipeGraph = new Map(), productsById = new Map() }) {
  const aiByPid = new Map(aiRows.map((row) => [Number(row?.productId), row]));
  let enrichedCount = 0;
  for (const s of suggestions) {
    const aiRow = aiByPid.get(Number(s.productId));
    if (!aiRow || !Array.isArray(aiRow.items)) continue;
    const items = [];
    const seen = new Set();
    let rejected = 0;
    for (const item of aiRow.items) {
      const cid = Number(item?.componentId || 0);
      const comp = componentMap.get(cid);
      if (!comp || cid === s.productId || seen.has(cid)) continue;
      const check = checkComponentForProduct(s.productName, comp);
      if (!check.fits) { rejected += 1; continue; }
      const quantity = check.quantity ?? n(item?.quantity || 0);
      if (quantity <= 0) continue;
      if (detectRecipeCycle(recipeGraph, s.productId, [...items, { componentId: cid, quantity }])) continue;
      seen.add(cid);
      items.push({
        componentId: cid,
        componentName: comp.name,
        itemType: comp.itemType,
        unit: comp.unit,
        unitCost: comp.unitCost,
        quantity,
        reason: String(item?.reason || 'Sugerido por IA').slice(0, 120),
        needsQtyReview: Boolean(item?.needsQtyReview) || WEIGHT_OR_VOLUME_UNITS.has(comp.unit) || check.review,
      });
    }

    const fromRules = s.missingDetails || [];
    let missing = normalizeMissing(aiRow.missing || aiRow.missingComponents);
    // Sin componentes válidos se conserva lo de reglas y sólo se suman los faltantes de la IA.
    const keepRules = !items.length && s.items.length > 0;
    if (keepRules || rejected || (!items.length && !missing.length)) missing = mergeMissing(missing, fromRules);
    s.missingDetails = missing;
    s.missingComponents = missing.map((entry) => entry.name);
    if (!keepRules) {
      s.items = items;
      s.source = 'ai';
      Object.assign(s, evaluateRecipeGuardrails({
        product: productsById.get(s.productId) || { id: s.productId, name: s.productName, price: s.salePrice },
        draftItems: items,
        componentMap,
        recipeGraph,
      }));
    }
    s.confidence = !s.items.length
      ? 'missing'
      : (missing.length > 0 || s.items.some((i) => i.needsQtyReview) || (s.alerts || []).some((a) => a.severity === 'error'))
        ? 'review'
        : 'high';
    enrichedCount += 1;
  }
  return enrichedCount;
}

module.exports = {
  detectResaleSignals,
  evaluateResaleCost,
  similarWord,
  estimatePortion,
  selectAiComponents,
  checkComponentForProduct,
  applyAiRows,
  normalizePhrase,
  tokenizeCanonical,
  splitComboSegments,
  parseSegmentQuantity,
  buildComponentIndex,
  evaluateRecipeGuardrails,
  suggestRecipeForProduct,
  suggestRecipesForCatalog,
};
