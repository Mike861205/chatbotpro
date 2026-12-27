// Motor del chatbot: máquina de estados con flujos guiados (botones) para
// tomar pedidos. Si hay OPENAI_API_KEY, responde preguntas libres con IA.
const crypto = require('crypto');
const config = require('../config');
const OpenAI = require('openai');
const { q, getSetting, getSuperAdminSetting } = require('../db');
const { getSettings } = require('../utils/settings');
const benefitsKit = require('../utils/benefits');
const { salesRankingRead: readSalesRanking } = require('../utils/salesRanking');
const { encrypt, decrypt, lookupHash } = require('../utils/crypto');
const { emitNewOrder, emitSessionUpdate } = require('../notifications');
const { ensurePurchasingSchema } = require('../utils/purchasing');
const { ensureBranchStockSchema, initializeBranchStock, applyBranchSaleStock } = require('../utils/branchStock');
const { itemsCost, preciseCost } = require('../utils/costing');
const { attachStockDeductionsToItems } = require('../utils/recipes');
const { parseCustomPaymentMethods } = require('../utils/paymentMethods');
const { resolveCurrencyConversion, convertedMoney, formatCurrencyAmount, conversionRateLabel } = require('../utils/currencyConversion');
const { loadProductTaxConfig, applyProductTaxToCatalogProduct, productTaxLineSnapshot } = require('../utils/productTax');
const { applyPromotions, getActivePromotions, decorateCatalogProducts } = require('../utils/promotions');
const { isProductAvailableToday } = require('../utils/productAvailability');
const { parseDistancePlan, pointInPolygon, quoteByDistance, withActiveBranches } = require('../utils/deliveryDistance');
const {
  DAY_NAMES,
  businessDateKey,
  businessStatusAt,
  formatBusinessDate,
  formatBusinessDateTime,
  normalizeBusinessHours,
  parseRequestedDateTime,
  validateScheduledDate,
  closedEntry,
  normalizeClosedDays,
} = require('../utils/businessHours');

let aiConfigCache = { expiresAt: 0, value: null };
const aiClientCache = new Map();
const reverseGeoCache = new Map();
let aiKeyDecryptWarningShown = false;

function normalizeBranchId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

const SPANISH_STOPWORDS = new Set([
  'de', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'por', 'para', 'con', 'sin', 'que',
  'quiero', 'quisiera', 'puedo', 'puedes', 'tienen', 'tienes', 'hay', 'me', 'mi', 'del', 'al',
  'porfavor', 'favor', 'hola', 'buenas', 'gracias', 'menu', 'menú', 'ver', 'pedir', 'pedido',
]);

function normalizeSearchText(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function keywordTokens(raw) {
  return normalizeSearchText(raw)
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !SPANISH_STOPWORDS.has(t));
}

function findProductByNaturalInput(products, userInput) {
  const inputNorm = normalizeSearchText(userInput);
  if (!inputNorm || inputNorm.length < 3) return null;

  // Fast path: full product name appears in user text.
  const direct = products.find((p) => {
    const nameNorm = normalizeSearchText(p.name);
    return nameNorm && inputNorm.includes(nameNorm);
  });
  if (direct) return direct;

  const inputTokens = keywordTokens(userInput);
  if (!inputTokens.length) return null;

  let best = null;
  let bestScore = 0;
  for (const p of products) {
    const haystack = `${normalizeSearchText(p.name)} ${normalizeSearchText(p.description)} ${normalizeSearchText(p.category)}`;
    if (!haystack.trim()) continue;

    let score = 0;
    for (const token of inputTokens) {
      if (haystack.includes(token)) score += 1;
    }

    if (score >= 2 && score > bestScore) {
      bestScore = score;
      best = p;
    }
  }

  return best;
}

function pushAiHistory(state, role, content) {
  if (!state || !role || !content) return;
  if (!Array.isArray(state.aiHistory)) state.aiHistory = [];
  state.aiHistory.push({ role, content: String(content).slice(0, 500) });
  if (state.aiHistory.length > 8) {
    state.aiHistory = state.aiHistory.slice(-8);
  }
}

function buildAiMenuText(products, maxChars = 4200) {
  if (!Array.isArray(products) || !products.length) return 'Sin productos cargados.';
  const lines = [];
  let used = 0;
  for (const p of products) {
    const price = p.promotionalPrice ?? p.price;
    const promo = p.activePromotion ? ` Promoción: ${p.activePromotion.label || p.activePromotion.name}.` : '';
    const unit = p.grocery_unit === 'kg' ? ' / kg' : p.grocery_unit === 'liter' ? ' / litro' : '';
    const groceryDetails = [p.grocery_brand, p.grocery_presentation].filter(Boolean).join(' · ');
    const line = `- ${p.name} (${p.category || 'General'}): ${money(price, 'MXN')}${unit}.${promo} ${groceryDetails} ${String(p.description || '').trim()}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n') || 'Sin productos cargados.';
}

function normalizeDeliveryToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDeliveryFeeRules(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [zoneNameRaw, feeRaw, aliasesRaw = ''] = line.split('|').map((part) => part.trim());
      const fee = Number(feeRaw);
      if (!zoneNameRaw || !Number.isFinite(fee) || fee < 0) return null;
      const aliases = [zoneNameRaw, ...aliasesRaw.split(',').map((part) => part.trim())]
        .map(normalizeDeliveryToken)
        .filter(Boolean);
      return { zoneName: zoneNameRaw, fee, aliases };
    })
    .filter(Boolean);
}

function parseDeliveryZones(raw) {
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    if (!Array.isArray(parsed)) return [];

    const normalizePoint = (point) => {
      if (!Array.isArray(point) || point.length < 2) return null;
      const a = Number(point[0]);
      const b = Number(point[1]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
      // Prefer [lat,lng], fallback from [lng,lat] (GeoJSON)
      if (Math.abs(a) <= 90 && Math.abs(b) <= 180) return [a, b];
      if (Math.abs(a) <= 180 && Math.abs(b) <= 90) return [b, a];
      return null;
    };

    const extractPoints = (zone) => {
      if (Array.isArray(zone?.points)) return zone.points.map(normalizePoint).filter(Boolean);
      const coordinates = zone?.geometry?.coordinates;
      if (Array.isArray(coordinates) && Array.isArray(coordinates[0]) && Array.isArray(coordinates[0][0])) {
        // GeoJSON polygon format: [ [ [lng, lat], ... ] ]
        return coordinates[0].map(normalizePoint).filter(Boolean);
      }
      return [];
    };

    return parsed
      .map((zone, i) => {
        const props = zone?.properties && typeof zone.properties === 'object' ? zone.properties : zone;
        const points = extractPoints(zone);
        const fee = Number(props?.fee);
        const name = String(props?.name || '').trim();
        if (!name || !Number.isFinite(fee) || fee < 0 || points.length < 3) return null;
        return {
          id: String(props?.id || zone?.id || `zone-${i + 1}`),
          name,
          fee,
          color: String(props?.color || zone?.color || '#0ea5e9'),
          branchId: normalizeBranchId(props?.branchId ?? zone?.branchId),
          branchName: String(props?.branchName || zone?.branchName || '').trim(),
          points,
          active: props?.active !== false,
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function extractColonyLabel(reverseGeo) {
  const source = reverseGeo?.address || {};
  return String(
    source.neighbourhood ||
      source.suburb ||
      source.city_district ||
      source.residential ||
      source.quarter ||
      ''
  ).trim();
}

async function reverseGeocodeLocation(lat, lng) {
  const cacheKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = reverseGeoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const resp = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
      {
        headers: {
          'User-Agent': 'ChatBotPro/1.0 (delivery-zones)',
          Accept: 'application/json',
        },
        signal: controller.signal,
      }
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    reverseGeoCache.set(cacheKey, { expiresAt: Date.now() + 6 * 60 * 60 * 1000, value: data });
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function buildLocationCandidates(geo, address, reverseGeo) {
  const source = reverseGeo?.address || {};
  return {
    resolvedLabel: reverseGeo?.display_name || '',
    candidates: [...new Set([
      geo?.label,
      address,
      reverseGeo?.display_name,
      source.neighbourhood,
      source.suburb,
      source.city_district,
      source.residential,
      source.quarter,
      source.hamlet,
      source.village,
      source.town,
      source.city,
      source.municipality,
      source.county,
      source.state,
    ].map(normalizeDeliveryToken).filter(Boolean))],
  };
}

function matchDeliveryFeeRule(rules, candidates) {
  for (const rule of rules) {
    for (const alias of rule.aliases) {
      if (candidates.some((candidate) => candidate.includes(alias))) {
        return { zoneName: rule.zoneName, fee: rule.fee };
      }
    }
  }
  return null;
}

async function resolveDeliveryFee(geo, address, rules, zones = [], distancePlan = null) {
  if (!Number.isFinite(geo?.lat) || !Number.isFinite(geo?.lng)) {
    return { fee: 0, zoneName: '', branchId: null, branchName: '', resolvedLabel: '' };
  }

  // El negocio eligió cobrar por distancia: las zonas con costo fijo no se usan.
  if (distancePlan) {
    const { fee, zoneName, branchId, branchName, resolvedLabel } = quoteByDistance(distancePlan, geo.lat, geo.lng);
    return { fee, zoneName, branchId, branchName, resolvedLabel };
  }

  const activeZones = Array.isArray(zones) ? zones.filter((zone) => zone.active && Array.isArray(zone.points) && zone.points.length >= 3) : [];

  // Si hay zonas dibujadas, la resolución es 100% por polígono para evitar latencia innecesaria.
  if (activeZones.length) {
    const zoneMatch = activeZones.find((zone) => pointInPolygon([geo.lat, geo.lng], zone.points));
    if (zoneMatch) {
      return {
        fee: zoneMatch.fee,
        zoneName: zoneMatch.name,
        branchId: normalizeBranchId(zoneMatch.branchId),
        branchName: zoneMatch.branchName || '',
        resolvedLabel: zoneMatch.name,
      };
    }
    return { fee: 0, zoneName: '', branchId: null, branchName: '', resolvedLabel: '' };
  }

  if (!rules.length) {
    return { fee: 0, zoneName: '', branchId: null, branchName: '', resolvedLabel: '' };
  }

  const reverseGeo = await reverseGeocodeLocation(geo.lat, geo.lng);
  const { resolvedLabel, candidates } = buildLocationCandidates(geo, address, reverseGeo);
  const match = matchDeliveryFeeRule(rules, candidates);
  if (!match) return { fee: 0, zoneName: '', branchId: null, branchName: '', resolvedLabel };

  return { fee: match.fee, zoneName: match.zoneName, branchId: null, branchName: '', resolvedLabel };
}

function deliveryZoneServiceLabel(customer) {
  const zoneName = String(customer?.deliveryZoneName || '').trim();
  const branchName = String(customer?.deliveryBranchName || '').trim();
  if (zoneName && branchName) return `${zoneName} · sucursal ${branchName}`;
  return zoneName || branchName;
}

function deliveryPendingReview(customer) {
  return Boolean(customer?.deliveryPendingReview);
}

async function getAiRuntimeConfig() {
  const now = Date.now();
  if (aiConfigCache.expiresAt > now && aiConfigCache.value) return aiConfigCache.value;

  const [enabledRaw, modelRaw, baseUrlRaw, keyEncRaw] = await Promise.all([
    getSuperAdminSetting('openai_enabled', ''),
    getSuperAdminSetting('openai_model', ''),
    getSuperAdminSetting('openai_base_url', ''),
    getSuperAdminSetting('openai_api_key_enc', ''),
  ]);

  const keyFromSuperAdmin = decrypt(keyEncRaw || '') || '';
  if (!keyFromSuperAdmin && keyEncRaw && !aiKeyDecryptWarningShown) {
    aiKeyDecryptWarningShown = true;
    console.warn('[openai] Existe una API key cifrada en superadmin_settings, pero no se pudo descifrar. Verifica DATA_ENCRYPTION_KEY del entorno actual.');
  }
  const key = keyFromSuperAdmin || config.OPENAI_API_KEY || '';
  const model = String(modelRaw || 'gpt-4o-mini').trim() || 'gpt-4o-mini';
  const baseUrl = String(baseUrlRaw || '').trim();
  const enabled =
    enabledRaw === ''
      ? Boolean(key)
      : String(enabledRaw) === '1' && Boolean(key);

  aiConfigCache = {
    expiresAt: now + 60 * 1000,
    value: { enabled, key, model, baseUrl },
  };
  return aiConfigCache.value;
}

function getOpenAiClient(key, baseUrl) {
  const cacheKey = `${key}::${baseUrl || ''}`;
  if (aiClientCache.has(cacheKey)) return aiClientCache.get(cacheKey);
  const client = new OpenAI(baseUrl ? { apiKey: key, baseURL: baseUrl } : { apiKey: key });
  aiClientCache.set(cacheKey, client);
  return client;
}

function money(n, currency = 'MXN') {
  return formatCurrencyAmount(n, currency);
}

function moneyWithCurrency(n, currency = 'MXN') {
  const code = String(currency || 'MXN').trim().toUpperCase();
  const formatted = money(n, code);
  return formatted.toUpperCase().includes(code) ? formatted : `${formatted} ${code}`;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseNumericCashAmount(raw) {
  const match = String(raw || '').match(/\d[\d\s.,]*/);
  if (!match) return null;
  let value = match[0].replace(/\s+/g, '');
  const lastDot = value.lastIndexOf('.');
  const lastComma = value.lastIndexOf(',');

  if (lastDot >= 0 && lastComma >= 0) {
    const decimalSeparator = lastDot > lastComma ? '.' : ',';
    const thousandsSeparator = decimalSeparator === '.' ? ',' : '.';
    value = value.split(thousandsSeparator).join('').replace(decimalSeparator, '.');
  } else {
    const separator = lastDot >= 0 ? '.' : (lastComma >= 0 ? ',' : '');
    if (separator) {
      const parts = value.split(separator);
      const looksGrouped = parts.length > 2 || (parts.length === 2 && parts[1].length === 3);
      value = looksGrouped ? parts.join('') : `${parts[0]}.${parts[1] || '0'}`;
    }
  }

  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? roundMoney(amount) : null;
}

function parseSpanishInteger(tokens) {
  const values = {
    cero: 0, un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6,
    siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13, catorce: 14,
    quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20,
    veintiuno: 21, veintiun: 21, veintidos: 22, veintitres: 23, veinticuatro: 24,
    veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
    treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80,
    noventa: 90, cien: 100, ciento: 100, doscientos: 200, trescientos: 300,
    cuatrocientos: 400, quinientos: 500, seiscientos: 600, setecientos: 700,
    ochocientos: 800, novecientos: 900,
  };
  let total = 0;
  let current = 0;
  let recognized = 0;

  for (const token of tokens) {
    if (token === 'y') continue;
    if (Object.hasOwn(values, token)) {
      current += values[token];
      recognized += 1;
      continue;
    }
    if (token === 'mil') {
      total += (current || 1) * 1000;
      current = 0;
      recognized += 1;
      continue;
    }
    if (token === 'millon' || token === 'millones') {
      total = (total + (current || 1)) * 1000000;
      current = 0;
      recognized += 1;
    }
  }

  return recognized ? total + current : null;
}

function parseCashAmount(raw) {
  const numeric = parseNumericCashAmount(raw);
  if (numeric !== null) return numeric;

  const normalized = normalizeSearchText(raw);
  if (!normalized) return null;
  const tokens = normalized.split(' ');
  const decimalIndex = tokens.findIndex((token) => token === 'punto' || token === 'coma');
  const integerTokens = decimalIndex >= 0 ? tokens.slice(0, decimalIndex) : tokens;
  const integer = parseSpanishInteger(integerTokens);
  if (integer === null) return null;

  if (decimalIndex < 0) {
    const centIndex = tokens.findIndex((token) => token === 'centavo' || token === 'centavos');
    if (centIndex > 0) {
      const cents = parseSpanishInteger(tokens.slice(0, centIndex));
      return cents === null ? null : roundMoney(cents / 100);
    }
    return roundMoney(integer);
  }

  const decimalTokens = tokens.slice(decimalIndex + 1);
  const decimal = parseSpanishInteger(decimalTokens);
  if (decimal === null) return roundMoney(integer);
  const decimalDigits = decimal < 10 ? decimal / 10 : decimal / (10 ** String(Math.trunc(decimal)).length);
  return roundMoney(integer + decimalDigits);
}

function cashChangeSummaryLines(customer, total, currency) {
  if (customer?.paymentMethod !== 'cash') return [];
  if (customer.cashChangePreference === 'exact') {
    return ['💵 Cambio / vuelto: No ocupa; pagará exacto.'];
  }
  if (customer.cashChangePreference !== 'change' || !Number.isFinite(Number(customer.cashTendered))) return [];
  const tendered = Number(customer.cashTendered);
  const change = roundMoney(tendered - Number(total || 0));
  if (change < 0) return [];
  return [
    `💵 Pagará con: ${moneyWithCurrency(tendered, currency)}`,
    `↩️ Cambio / vuelto: ${moneyWithCurrency(change, currency)}`,
  ];
}

function conversionSummaryLines(amount, conversion) {
  const label = convertedMoney(amount, conversion);
  if (!label) return [];
  const rate = conversionRateLabel(conversion);
  return [
    `Equivalente informativo: *${label}*`,
    ...(rate ? [`_Tasa de cambio: ${rate}_`] : []),
    ...(conversion?.mode === 'automatic' ? [`_Fuente: ${conversion.providerUrl}_`] : []),
  ];
}

function conversionTotalLine(amount, conversion) {
  const lines = conversionSummaryLines(amount, conversion);
  return lines.length ? `\n${lines.join('\n')}` : '';
}

function paymentMethodLabel(method) {
  return {
    cash: 'Efectivo',
    transfer: 'Transferencia',
    card: 'Tarjeta',
    platform: 'Plataforma',
  }[String(method || '')] || 'Sin definir';
}

function enabledPaymentOptions(settings, customMethods = []) {
  const options = [];
  if (settings.cash) options.push({ label: '💵 Efectivo', value: 'pay_cash', method: 'cash' });
  if (settings.transfer) options.push({ label: '🏦 Transferencia', value: 'pay_transfer', method: 'transfer' });
  if (settings.card) options.push({ label: '💳 Tarjeta', value: 'pay_card', method: 'card' });
  if (settings.platform) options.push({ label: '📱 Plataforma', value: 'pay_platform', method: 'platform' });
  for (const method of customMethods.filter((item) => item.active)) {
    options.push({ label: `📲 ${method.label}`, value: `pay_${method.id}`, method: method.id, plainLabel: method.label });
  }
  return options;
}

function parseBankAccounts(raw) {
  try {
    const accounts = JSON.parse(String(raw || '[]'));
    if (!Array.isArray(accounts)) return [];
    const typeLabels = { account: 'Número de cuenta', clabe: 'CLABE interbancaria', card: 'Número de tarjeta', phone: 'Teléfono', document: 'Documento / identificación', email: 'Correo electrónico', other: 'Dato para el pago' };
    return accounts.map((account) => {
      const sourceFields = Array.isArray(account?.fields) ? account.fields : [
        { label: 'Banco o institución', value: account?.bankName },
        { label: 'Nombre del titular', value: account?.holderName },
        { label: typeLabels[account?.identifierType] || 'Dato para el pago', value: account?.identifier },
      ];
      const fields = sourceFields.filter((field) => field?.label && field?.value).slice(0, 12);
      return fields.length ? { fields } : null;
    }).filter(Boolean).slice(0, 10);
  } catch {
    return [];
  }
}

function bankAccountsFallbackMessage(accounts, paymentLabel = 'Transferencia') {
  const details = accounts.map((account, index) => {
    const heading = accounts.length > 1 ? 'Cuenta ' + String(index + 1) : 'Datos de la cuenta';
    return ['🏦 ' + heading, ...account.fields.map((field) => field.label + ': ' + field.value)].join('\n');
  });
  return `Datos para realizar tu pago con ${paymentLabel}:\n\n${details.join('\n\n')}\n\nConserva tu comprobante de pago.`;
}

const CHAT_SESSION_IDLE_MS = 30 * 60 * 1000;

async function getState(t, sessionId) {
  const row = await t.get('SELECT state, updated_at FROM {s}.chat_sessions WHERE id = $1', [sessionId]);
  if (!row) return null;
  const state = JSON.parse(row.state);
  Object.defineProperty(state, '__sessionUpdatedAt', { value: row.updated_at, enumerable: false, configurable: true });
  return state;
}

async function saveState(t, sessionId, state) {
  await t.run(
    `INSERT INTO {s}.chat_sessions (id, state, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
    [sessionId, JSON.stringify(state)]
  );
}

async function activeProducts(t, promotions = null, availabilityDate = new Date()) {
  const taxConfig = await loadProductTaxConfig(t);
  const rows = await t.all(
    `SELECT p.id, p.category_id, p.name, p.description, p.price::float AS price, p.image, p.sale_days,
            p.grocery_brand, p.grocery_presentation, p.grocery_unit,
            c.name AS category, c.sort AS category_sort
     FROM {s}.products p LEFT JOIN {s}.categories c ON c.id = p.category_id
     WHERE p.active = 1 ORDER BY c.sort, c.name, p.name`
  );
  const catalog = rows
    .filter((product) => isProductAvailableToday(product, availabilityDate, t.timezone))
    .map((p) => applyProductTaxToCatalogProduct({
    ...p,
    name: p.grocery_presentation && !String(p.name).toLocaleLowerCase('es').includes(String(p.grocery_presentation).toLocaleLowerCase('es'))
      ? `${p.name} · ${p.grocery_presentation}` : p.name,
    categoryId: Number(p.category_id || 0),
    image: String(p.image || '').trim()
      ? (String(p.image).startsWith('/') ? String(p.image) : `/${String(p.image).replace(/^\/+/, '')}`)
      : '',
  }, taxConfig));
  const applicablePromotions = Array.isArray(promotions) ? promotions : await getActivePromotions(t, 'chatbot');
  return decorateCatalogProducts(catalog, applicablePromotions);
}

function normalizeCatalogSortMode(mode) {
  const value = String(mode || '').trim();
  return ['top_sold', 'alphabetical', 'category'].includes(value) ? value : 'top_sold';
}

function sortCatalogProducts(products, mode, soldQtyByProduct = new Map()) {
  const sorted = [...(products || [])];
  const normalizedMode = normalizeCatalogSortMode(mode);
  const byName = (a, b) => String(a?.name || '').localeCompare(String(b?.name || ''), 'es', { sensitivity: 'base' });

  if (normalizedMode === 'alphabetical') return sorted.sort(byName);

  if (normalizedMode === 'category') {
    return sorted.sort((a, b) => {
      const sortA = a?.category_sort !== null && a?.category_sort !== undefined && Number.isFinite(Number(a.category_sort))
        ? Number(a.category_sort)
        : Number.MAX_SAFE_INTEGER;
      const sortB = b?.category_sort !== null && b?.category_sort !== undefined && Number.isFinite(Number(b.category_sort))
        ? Number(b.category_sort)
        : Number.MAX_SAFE_INTEGER;
      const categoryDiff = sortA - sortB;
      if (categoryDiff !== 0) return categoryDiff;
      const categoryNameDiff = String(a?.category || '').localeCompare(String(b?.category || ''), 'es', { sensitivity: 'base' });
      return categoryNameDiff || byName(a, b);
    });
  }

  return sorted.sort((a, b) => {
    const soldDiff = Number(soldQtyByProduct.get(Number(b?.id)) || 0) - Number(soldQtyByProduct.get(Number(a?.id)) || 0);
    return soldDiff || byName(a, b);
  });
}

async function orderFullMenuCatalog(t, products, mode) {
  const normalizedMode = normalizeCatalogSortMode(mode);
  let soldQtyByProduct = new Map();
  if (normalizedMode === 'top_sold') {
    const rows = await readSalesRanking(t, 'chatbot-sold-quantities', () => t.all(
      `SELECT product_id, SUM(qty)::float AS sold_qty
       FROM (
         SELECT
           CASE
             WHEN (it.item->>'productId') ~ '^[0-9]+$' THEN (it.item->>'productId')::int
             WHEN (it.item->>'id') ~ '^[0-9]+$' THEN (it.item->>'id')::int
             ELSE NULL
           END AS product_id,
           CASE
             WHEN (it.item->>'qty') ~ '^[0-9]+([.][0-9]{1,3})?$' THEN GREATEST((it.item->>'qty')::numeric, 0)
             ELSE 1
           END AS qty
         FROM {s}.orders o
         CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.items::jsonb, '[]'::jsonb)) AS it(item)
         WHERE o.status <> 'cancelado' AND o.channel IN ('pos', 'chatbot')
       ) sold
       WHERE product_id IS NOT NULL
       GROUP BY product_id`
    ));
    soldQtyByProduct = new Map(rows.map((row) => [Number(row.product_id), Number(row.sold_qty || 0)]));
  }
  return sortCatalogProducts(products, normalizedMode, soldQtyByProduct);
}

function cartTotal(cart) {
  return cart.reduce((sum, item) => sum + cartLineTotal(item), 0);
}

function cartLineTotal(item) {
  const qty = Math.max(1, Number(item.qty || 1));
  // Con un beneficio canjeado el renglón ya trae su parte del descuento.
  if (Number(item.benefitDiscount) > 0 && Number(item.benefitQty) === qty) return Number(item.lineTotal);
  const original = Number(item.originalUnitPrice ?? item.listPrice ?? item.price ?? 0);
  const extras = Math.min(original, Math.max(0, Number(item.modifiersExtraPrice || 0)));
  const base = Math.max(0, original - extras);
  const originalTotal = original * qty;
  const appliedPromotion = item.promotion || null;
  if (appliedPromotion?.type === 'buy_x_pay_y'
      && appliedPromotion.buyPayRule && appliedPromotion.buyPayRule !== 'same_product'
      && Number(appliedPromotion.appliedQty) === qty
      && Number.isFinite(Number(item.lineTotal))) {
    return Number(item.lineTotal);
  }
  const promotions = Array.isArray(item.activePromotions) && item.activePromotions.length
    ? item.activePromotions
    : (item.promotion ? [item.promotion] : []);
  let bestTotal = originalTotal;
  let bestPriority = -1;
  for (const promo of promotions) {
    let candidate = originalTotal;
    if (promo.type === 'percentage') candidate = (base * (1 - Number(promo.value || 0) / 100) + extras) * qty;
    if (promo.type === 'fixed_amount') candidate = (Math.max(0, base - Number(promo.value || 0)) + extras) * qty;
    if (promo.type === 'fixed_price') candidate = (Math.min(base, Number(promo.value || 0)) + extras) * qty;
    if (promo.type === 'buy_x_pay_y') {
      if (promo.buyPayRule && promo.buyPayRule !== 'same_product') continue;
      const buy = Math.max(2, Number(promo.buyQty || 2));
      const pay = Math.max(1, Math.min(buy - 1, Number(promo.payQty || buy - 1)));
      candidate = originalTotal - base * Math.floor(qty / buy) * (buy - pay);
    }
    if (candidate < bestTotal || (candidate === bestTotal && Number(promo.priority || 0) > bestPriority)) {
      bestTotal = candidate;
      bestPriority = Number(promo.priority || 0);
    }
  }
  return bestTotal;
}

function promotionLineSnapshot(product) {
  return {
    categoryId: Number(product.categoryId ?? product.category_id ?? 0),
    originalUnitPrice: Number(product.originalPrice ?? product.price ?? 0),
    ...(product.activePromotion ? { promotion: product.activePromotion } : {}),
    activePromotions: Array.isArray(product.activePromotions) ? product.activePromotions : [],
  };
}

// Los renglones se muestran a su precio y el beneficio aparte, para que el cliente vea cuánto ahorró.
const cartLineShown = (item) => cartLineTotal(item) + Number(item.benefitDiscount || 0);
const benefitLines = (cart, currency) => {
  const discount = benefitsKit.benefitTotal(cart);
  return discount > 0 ? [`🎁 *Beneficio: -${money(discount, currency)}*`] : [];
};

function cartSummary(cart, currency, labels = RESTAURANT_LABELS) {
  if (!cart.length) return labels.emptyCart || 'Tu carrito está vacío 🛒';
  const lines = cart.map((it) => {
    const modNote = it.modifiersLabel ? `\n  _${it.modifiersLabel}_` : '';
    return `• ${it.qty}x ${it.name}${it.variantName ? ` (${it.variantName})` : ''}${modNote} — ${money(cartLineShown(it), currency)}`;
  });
  const title = labels.cartTitle || '🛒 *Tu pedido:*';
  const total = cartTotal(cart);
  return `${title}\n${lines.join('\n')}\n\n${benefitLines(cart, currency).map((line) => `${line}\n`).join('')}*Total: ${money(total, currency)}*${conversionTotalLine(total, cart.currencyConversion)}`;
}

function parseGeoInput(input) {
  const raw = String(input || '').trim();
  if (!raw.toLowerCase().startsWith('geo:')) return null;
  const payload = raw.slice(4);
  const [coordsPart, labelPart] = payload.split('|');
  const [latS, lngS] = String(coordsPart || '').split(',');
  const lat = Number(latS);
  const lng = Number(lngS);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const label = String(labelPart || '').trim().slice(0, 160);
  return { lat, lng, label };
}

function parseUpsellProductIds(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
    }
  } catch {}
  return [...new Set(text.split(',').map((id) => Number(id.trim())).filter((id) => Number.isInteger(id) && id > 0))];
}

function parseUpsellOffers(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((offer, idx) => {
        const question = String(offer?.question || '').trim();
        const productIds = parseUpsellProductIds(offer?.productIds || []);
        if (!question || !productIds.length) return null;
        return {
          id: String(offer?.id || `upsell_offer_${idx + 1}`),
          question,
          productIds,
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function normalizeInfoUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^[\w.-]+\.[a-z]{2,}(\/.*)?$/i.test(text)) return `https://${text}`;
  return '';
}

function parseChatbotInfoOptions(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const used = new Set();
    return parsed
      .map((item, idx) => {
        const label = String(item?.label || '').trim().slice(0, 42);
        const message = String(item?.message || '').trim().slice(0, 300);
        const url = normalizeInfoUrl(item?.url || '');
        let id = String(item?.id || `info_${idx + 1}`)
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, '')
          .slice(0, 48);
        if (!id) id = `info_${idx + 1}`;
        while (used.has(id)) id = `${id}_${Math.random().toString(36).slice(2, 5)}`;
        used.add(id);
        if (!label || (!message && !url)) return null;
        return { id, label, message, url };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function mapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${lat},${lng}`;
}

function locationSummary(customer) {
  const hasCoords = Number.isFinite(customer?.locationLat) && Number.isFinite(customer?.locationLng);
  if (!hasCoords && !customer?.locationResolved) return '';

  const lines = [];
  if (hasCoords) lines.push(`🗺️ Abrir en Maps: ${mapsUrl(customer.locationLat, customer.locationLng)}`);
  if (customer?.locationResolved) lines.push(`🏘️ Referencia Maps: ${customer.locationResolved}`);
  return lines.join('\n');
}

function pricingSummary(state, currency, labels = RESTAURANT_LABELS) {
  const subtotal = cartTotal(state.cart);
  const deliveryFee = Number(state.customer?.deliveryFee || 0);
  const deliveryLabel = deliveryZoneServiceLabel(state.customer);
  const orderNote = String(state.customer?.orderNote || '').trim();
  const lines = state.cart.map((it) => {
    const hasVariantInName = it.variantName
      ? String(it.name || '').toLowerCase().includes(String(it.variantName || '').toLowerCase())
      : false;
    const variantLabel = it.variantName && !hasVariantInName ? ` (${it.variantName})` : '';
    const modifiersText = it.modifiersLabel ? `\n  Opciones: ${it.modifiersLabel}` : '';
    return `• ${it.qty}x ${it.name}${variantLabel}${modifiersText} — ${money(cartLineShown(it), currency)}`;
  });
  return [
    labels.cartTitle || '🛒 *Tu pedido:*',
    ...lines,
    '',
    `*Subtotal: ${money(subtotal + benefitsKit.benefitTotal(state.cart), currency)}*`,
    ...benefitLines(state.cart, currency),
    ...(deliveryFee > 0 ? [`*Envío${deliveryLabel ? ` (${deliveryLabel})` : ''}: ${money(deliveryFee, currency)}*`] : []),
    ...(deliveryPendingReview(state.customer)
      ? ['*Servicio a domicilio: pendiente de validar por el restaurante (costo por confirmar)*']
      : []),
    `*Total: ${money(subtotal + deliveryFee, currency)}*`,
    ...conversionSummaryLines(subtotal + deliveryFee, state.currencyConversion),
    ...(orderNote ? [`*🧾 Nota del pedido: ${orderNote}*`] : []),
  ].join('\n');
}

function normalizeWhatsappNumber(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';

  // Si viene en formato internacional con 00...
  digits = digits.replace(/^00+/, '');

  // México con prefijo antiguo 521XXXXXXXXXX -> 52XXXXXXXXXX
  if (digits.length === 13 && digits.startsWith('521')) {
    digits = `52${digits.slice(3)}`;
  }

  // Si solo capturaron 10 dígitos locales, asumimos MX por defecto
  if (digits.length === 10) {
    digits = `52${digits}`;
  }

  if (digits.length < 11 || digits.length > 15) return '';
  return digits;
}

function mainOptions(cart, infoOptions = [], labels = RESTAURANT_LABELS) {
  const opts = [{ label: labels.browseButton || '📋 Ver menú', value: 'menu' }];
  if (labels.promotionsAvailable) opts.push({ label: '🔥 Promociones', value: 'promotions' });
  (infoOptions || []).forEach((item) => {
    if (!item?.label || !item?.id) return;
    opts.push({ label: item.label, value: `info_${item.id}` });
  });
  if (cart.length) {
    opts.push({ label: labels.cartButton || '🛒 Ver carrito', value: 'cart' });
    opts.push({ label: labels.checkoutButton || '✅ Sería todo, gracias.', value: 'checkout' });
  }
  return opts;
}

function returningAddressText(profile) {
  const lines = [];
  if (profile.address) lines.push(`📍 Dirección: ${profile.address}`);
  if (profile.neighborhood) lines.push(`🏘️ Urbanización / sector / colonia / barrio: ${profile.neighborhood}`);
  if (Number.isFinite(profile.locationLat) && Number.isFinite(profile.locationLng)) {
    lines.push(`🗺️ Maps: ${mapsUrl(profile.locationLat, profile.locationLng)}`);
  }
  if (profile.locationResolved) lines.push(`🏷️ Referencia Maps: ${profile.locationResolved}`);
  if (profile.reference) lines.push(`📝 Referencia cliente: ${profile.reference}`);
  if (profile.lastDeliveryAt) lines.push(`🕒 Último pedido a domicilio: ${profile.lastDeliveryAt}`);
  return lines.join('\n');
}

function phoneHashCandidates(digits) {
  const last10 = digits.slice(-10);
  const variants = new Set([digits, last10, `52${last10}`, `521${last10}`, `1${last10}`]);
  return [...variants].map((value) => lookupHash(value));
}

async function findReturningCustomerByPhone(t, phoneRaw) {
  const digits = String(phoneRaw || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const phoneHashes = phoneHashCandidates(digits);
  const row = await t.get(
    `SELECT
       c.id,
       c.name_enc,
       c.phone_enc,
       c.address_enc,
       o.customer_location_lat::float AS location_lat,
       o.customer_location_lng::float AS location_lng,
       o.customer_location_text,
       o.customer_location_resolved,
      o.delivery_address,
       o.delivery_neighborhood,
       COALESCE(NULLIF(o.delivery_reference, ''), o.notes) AS customer_reference,
       o.delivery_fee::float AS delivery_fee,
       o.delivery_zone_name,
      o.service_branch_id,
      o.service_branch_name,
       to_char(o.created_at AT TIME ZONE 'America/Mexico_City', 'DD Mon YYYY, HH24:MI') AS last_delivery_at
     FROM {s}.customers c
     JOIN {s}.orders o ON o.customer_id = c.id
     WHERE c.phone_hash = ANY($1::text[])
       AND (o.receiving_mode_behavior = 'delivery' OR o.delivery = 'domicilio')
     ORDER BY o.id DESC
     LIMIT 1`,
    [phoneHashes]
  );
  const lastOrder = await t.get(
    `SELECT o.id, o.delivery, o.receiving_mode_label, o.receiving_mode_behavior, o.pickup_branch_id, o.pickup_branch_name
     FROM {s}.orders o
     JOIN {s}.customers c ON c.id = o.customer_id
     WHERE c.phone_hash = ANY($1::text[])
       AND o.channel IN ('chatbot', 'whatsapp', 'pos')
     ORDER BY o.id DESC
     LIMIT 1`,
    [phoneHashes]
  );
  const lastPickup = lastOrder && lastOrder.receiving_mode_behavior === 'branch' && normalizeBranchId(lastOrder.pickup_branch_id)
    ? {
      lastMode: 'branch',
      lastModeId: String(lastOrder.delivery || ''),
      lastModeLabel: String(lastOrder.receiving_mode_label || ''),
      lastBranchId: normalizeBranchId(lastOrder.pickup_branch_id),
      lastBranchName: String(lastOrder.pickup_branch_name || ''),
    }
    : { lastMode: 'delivery' };
  if (!row) {
    const customer = await t.get(
      `SELECT c.id, c.name_enc, c.phone_enc
       FROM {s}.customers c
       WHERE c.phone_hash = ANY($1::text[])
         AND EXISTS (SELECT 1 FROM {s}.orders o WHERE o.customer_id = c.id)
       ORDER BY c.id DESC
       LIMIT 1`,
      [phoneHashes]
    );
    if (!customer) return null;
    return {
      id: Number(customer.id),
      name: decrypt(customer.name_enc) || '',
      phone: decrypt(customer.phone_enc) || digits,
      hasDeliveryHistory: false,
      ...lastPickup,
    };
  }
  const name = decrypt(row.name_enc) || '';
  const phone = decrypt(row.phone_enc) || digits;
  const address = row.delivery_address || decrypt(row.address_enc) || row.customer_location_text || '';
  return {
    id: Number(row.id),
    name,
    phone,
    hasDeliveryHistory: true,
    ...lastPickup,
    address,
    locationLat: Number.isFinite(Number(row.location_lat)) ? Number(row.location_lat) : null,
    locationLng: Number.isFinite(Number(row.location_lng)) ? Number(row.location_lng) : null,
    locationText: row.customer_location_text || '',
    locationResolved: row.customer_location_resolved || '',
    neighborhood: row.delivery_neighborhood || '',
    reference: String(row.customer_reference || '').trim(),
    deliveryFee: Number(row.delivery_fee || 0),
    deliveryZoneName: row.delivery_zone_name || '',
    deliveryBranchId: normalizeBranchId(row.service_branch_id),
    deliveryBranchName: row.service_branch_name || '',
    lastDeliveryAt: row.last_delivery_at || '',
  };
}

async function showMenu(t, state, labels = RESTAURANT_LABELS, activePromotions = null, showFullMenu = false, catalogSortMode = 'top_sold') {
  const cats = await t.all('SELECT * FROM {s}.categories ORDER BY sort, name');
  const products = await activeProducts(t, activePromotions);
  if (!products.length) {
    return { messages: [labels.emptyCatalog || 'Por ahora no tenemos productos en el menú. ¡Vuelve pronto! 🙏'], options: [] };
  }
  if (showFullMenu) {
    const normalizedMode = normalizeCatalogSortMode(catalogSortMode);
    const orderedProducts = await orderFullMenuCatalog(t, products, normalizedMode);
    return showProducts(t, state, null, labels, { catalogProducts: orderedProducts, catalogSortMode: normalizedMode });
  }
  const catsWithProducts = cats.filter((c) => products.some((p) => p.category === c.name));
  if (catsWithProducts.length > 1) {
    state.step = 'choosing_category';
    return {
      messages: [labels.chooseCategory || '¿Qué categoría te gustaría ver? 😋'],
      options: catsWithProducts.map((c) => ({ label: c.name, value: `cat_${c.id}` })),
    };
  }
  return showProducts(t, state, null, labels, { catalogProducts: products });
}

async function showPromotions(t, state, labels = RESTAURANT_LABELS, activePromotions = null) {
  const promotedProducts = (await activeProducts(t, activePromotions)).filter((product) => (product.activePromotions || []).length);
  if (!promotedProducts.length) {
    state.step = 'start';
    return {
      messages: ['Por ahora no hay promociones vigentes. Puedes consultar el menú completo.'],
      options: mainOptions(state.cart, [], labels),
    };
  }
  const cats = await t.all('SELECT * FROM {s}.categories ORDER BY sort, name');
  const catsWithPromotions = cats.filter((category) => promotedProducts.some((product) => Number(product.categoryId) === Number(category.id)));
  if (catsWithPromotions.length > 1) {
    state.step = 'choosing_promotion_category';
    state.currentCategoryId = null;
    return {
      messages: ['🔥 Estas categorías tienen promociones vigentes. ¿Cuál quieres ver?'],
      options: [
        { label: 'Todas las promociones', value: 'promo_cat_all' },
        ...catsWithPromotions.map((category) => ({ label: category.name, value: `promo_cat_${category.id}` })),
        { label: '⬅️ Volver', value: 'start' },
      ],
    };
  }
  return showProducts(t, state, catsWithPromotions[0]?.id || null, labels, { promotionsOnly: true, catalogProducts: promotedProducts });
}

async function showProducts(t, state, categoryId, labels = RESTAURANT_LABELS, { promotionsOnly = false, activePromotions = null, catalogProducts = null, catalogSortMode = '' } = {}) {
  let products = Array.isArray(catalogProducts) ? catalogProducts : await activeProducts(t, activePromotions);
  if (promotionsOnly) products = products.filter((product) => (product.activePromotions || []).length);
  state.currentCategoryId = Number.isFinite(Number(categoryId)) ? Number(categoryId) : null;
  let categoryName = '';
  if (categoryId) {
    const cat = await t.get('SELECT name FROM {s}.categories WHERE id = $1', [categoryId]);
    if (cat) {
      categoryName = cat.name;
      products = products.filter((p) => p.category === cat.name);
    }
  }
  state.step = 'choosing_product';
  state.browseMode = promotionsOnly ? 'promotions' : 'menu';
  const currency = state.currency;
  const qtyById = new Map((state.cart || []).map((it) => [Number(it.id), Number(it.qty || 0)]));
  const productIds = products.map((product) => Number(product.id)).filter((id) => Number.isInteger(id) && id > 0);
  const variantRows = productIds.length
    ? await t.all(
      'SELECT product_id, name, price::float AS price FROM {s}.product_variants WHERE product_id = ANY($1::int[]) AND active = 1 ORDER BY product_id, sort, id',
      [productIds]
    )
    : [];
  const variantsByProduct = new Map();
  for (const variant of variantRows) {
    const id = Number(variant.product_id);
    if (!variantsByProduct.has(id)) variantsByProduct.set(id, []);
    variantsByProduct.get(id).push({ name: variant.name, price: Number(variant.price) });
  }
  return {
    messages: [promotionsOnly ? '🔥 Elige una promoción para agregarla a tu pedido:' : (labels.browseTitle || 'Elige un producto para agregarlo a tu pedido:')],
    products: products.map((p) => ({
      id: p.id,
      name: p.name,
      description: [p.grocery_brand, p.grocery_presentation, p.description].filter(Boolean).join(' · '),
      price: p.promotionalPrice ?? p.price,
      originalPrice: p.originalPrice,
      priceLabel: `${money(p.promotionalPrice ?? p.price, currency)}${p.grocery_unit === 'kg' ? ' / kg' : p.grocery_unit === 'liter' ? ' / litro' : ''}`,
      originalPriceLabel: p.activePromotion && Number(p.promotionalPrice) < Number(p.originalPrice) ? money(p.originalPrice, currency) : '',
      promotion: p.activePromotion,
      image: p.image,
      category: p.category || '',
      variants: variantsByProduct.get(Number(p.id)) || [],
      qty: qtyById.get(Number(p.id)) || 0,
    })),
    catalogSortMode: catalogSortMode ? normalizeCatalogSortMode(catalogSortMode) : '',
    categoryName: promotionsOnly ? 'Promociones' : categoryName,
    options: [{ label: '⬅️ Volver', value: promotionsOnly ? (state.currentCategoryId ? 'promotions' : 'start') : (state.currentCategoryId ? 'menu' : 'start') }, ...(state.cart.length ? mainOptions(state.cart, [], labels).slice(1) : [])],
  };
}

// ── Variantes / Modificadores: helpers ──
function addPendingProductToCart(state) {
  const prod = state.pendingProduct;
  if (!prod) return;
  const variantId = state.pendingVariantId || null;
  const variantName = state.pendingVariantName || null;
  let finalPrice = variantId ? (state.pendingVariantPrice ?? prod.price) : prod.price;

  const modifiersDetail = [];
  const modifiersLabelParts = [];
  let modifiersExtra = 0;
  for (const g of (prod.groups || [])) {
    const selIds = state.pendingModifiers[g.id] || [];
    if (!selIds.length) continue;
    const chosenOpts = (g.options || []).filter((o) => selIds.includes(o.id));
    modifiersDetail.push({ groupId: g.id, groupName: g.name, options: chosenOpts.map((o) => ({ id: o.id, name: o.name, extraPrice: Number(o.extra_price) })) });
    modifiersExtra += chosenOpts.reduce((s, o) => s + Number(o.extra_price), 0);
    modifiersLabelParts.push(chosenOpts.map((o) => o.name).join('/'));
  }
  finalPrice += modifiersExtra;
  const modifiersLabel = modifiersLabelParts.join(' · ');
  const displayName = [prod.name, variantName].filter(Boolean).join(' · ');
  const cartKey = `${prod.id}_${variantId || 'base'}_${modifiersLabel}`;

  const existing = state.cart.find((it) => it._cartKey === cartKey);
  const qtyToAdd = Math.max(1, Number(state.pendingAddQty || 1));
  if (existing) {
    existing.qty += qtyToAdd;
  } else {
    state.cart.push({
      id: prod.id,
      name: displayName,
      price: finalPrice,
      qty: qtyToAdd,
      ...productTaxLineSnapshot(finalPrice, prod),
      _cartKey: cartKey,
      variantId,
      variantName,
      modifiers: modifiersDetail,
      modifiersLabel,
      modifiersExtraPrice: modifiersExtra,
      ...promotionLineSnapshot(prod),
      originalUnitPrice: finalPrice,
    });
  }

  state.pendingProduct = null;
  state.pendingVariantId = null;
  state.pendingVariantName = null;
  state.pendingVariantPrice = null;
  state.pendingAddQty = null;
  state.pendingModifiers = {};
  state.pendingModifierGroupIndex = 0;
}

async function loadProductConfig(t, productId) {
  const taxConfig = await loadProductTaxConfig(t);
  const prod = await t.get('SELECT id, category_id, name, price::float AS price, sale_days FROM {s}.products WHERE id = $1 AND active = 1', [Number(productId)]);
  if (!prod || !isProductAvailableToday(prod, new Date(), t.timezone)) return null;
  const variants = await t.all(
    'SELECT id, name, price::float AS price FROM {s}.product_variants WHERE product_id = $1 AND active = 1 ORDER BY sort, id',
    [prod.id]
  );
  const groups = await t.all(
    'SELECT id, name, min_selections, max_selections FROM {s}.modifier_groups WHERE product_id = $1 ORDER BY sort, id',
    [prod.id]
  );
  for (const g of groups) {
    g.options = await t.all(
      'SELECT id, name, extra_price::float AS extra_price FROM {s}.modifier_options WHERE group_id = $1 AND active = 1 ORDER BY sort, id',
      [g.id]
    );
  }
  const catalogProduct = applyProductTaxToCatalogProduct({
    ...prod,
    categoryId: Number(prod.category_id || 0),
    variants,
    groups,
    hasVariants: variants.length > 1,
    hasModifiers: groups.length > 0,
  }, taxConfig);
  return decorateCatalogProducts([catalogProduct], await getActivePromotions(t, 'chatbot'))[0];
}

function parseCustomReceivingModes(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const used = new Set();
    return parsed.slice(0, 10).map((mode, idx) => {
      const label = String(mode?.label || '').trim().replace(/\s+/g, ' ').slice(0, 42);
      const behavior = ['delivery', 'branch', 'simple'].includes(mode?.behavior) ? mode.behavior : 'simple';
      let id = String(mode?.id || `custom_${idx + 1}`).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 36);
      if (!id || ['domicilio', 'recoger', 'comer_sucursal'].includes(id)) id = `custom_${idx + 1}`;
      while (used.has(id)) id = `${id}_${idx + 1}`.slice(0, 36);
      used.add(id);
      return label ? { id, label, behavior, enabled: mode?.enabled !== false, custom: true } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function receivingModeIcon(behavior) {
  if (behavior === 'delivery') return '🚚';
  if (behavior === 'branch') return '🏪';
  return '🛍️';
}

function setPendingProductConfiguration(state, cfg, qty = 1) {
  state.pendingProduct = {
    id: cfg.id,
    categoryId: Number(cfg.categoryId ?? cfg.category_id ?? 0),
    name: cfg.name,
    price: cfg.price,
    taxEnabled: cfg.taxEnabled,
    taxMode: cfg.taxMode,
    taxRate: cfg.taxRate,
    originalPrice: cfg.originalPrice,
    activePromotion: cfg.activePromotion,
    activePromotions: cfg.activePromotions,
    variants: cfg.variants,
    groups: cfg.groups,
  };
  state.pendingAddQty = Math.max(1, Number(qty || 1));
  state.pendingVariantId = null;
  state.pendingVariantName = null;
  state.pendingVariantPrice = null;
  state.pendingModifiers = {};
  state.pendingModifierGroupIndex = 0;
}

function pendingConfigurationHeading(state, productName = state.pendingProduct?.name) {
  const total = Math.max(0, Number(state.pendingConfigurationTotal) || 0);
  const current = Math.max(0, Number(state.pendingConfigurationCurrent) || 0);
  if (total <= 1 || current < 1) return '';
  const qty = Math.max(1, Number(state.pendingAddQty) || 1);
  const product = state.pendingProduct || {};
  const hasVariants = Array.isArray(product.variants) && product.variants.length > 1;
  const hasModifiers = Array.isArray(product.groups) && product.groups.length > 0;
  const configurationType = hasVariants && hasModifiers
    ? 'Variante e ingredientes'
    : hasVariants
      ? 'Variante'
      : 'Ingredientes';
  return (
    `*Producto ${current} de ${total}*\n` +
    `🍽️ *Nombre: ${productName || 'Producto'}*\n` +
    `🔢 Cantidad: *${qty}*\n` +
    `⚙️ Configuración: *${configurationType}*\n\n`
  );
}

function clearPendingConfigurationQueue(state) {
  state.pendingConfigurationQueue = [];
  state.pendingConfigurationTotal = 0;
  state.pendingConfigurationCurrent = 0;
}

function cancelPendingProductConfiguration(state) {
  clearPendingConfigurationQueue(state);
  state.pendingProduct = null;
  state.pendingVariantId = null;
  state.pendingVariantName = null;
  state.pendingVariantPrice = null;
  state.pendingAddQty = null;
  state.pendingModifiers = {};
  state.pendingModifierGroupIndex = 0;
}

async function presentNextQueuedProductConfiguration(state, reply, currency, t, finish, labels = RESTAURANT_LABELS) {
  const queue = Array.isArray(state.pendingConfigurationQueue) ? state.pendingConfigurationQueue : [];
  while (queue.length) {
    const next = queue.shift();
    const cfg = await loadProductConfig(t, next.productId);
    if (!cfg) continue;

    state.pendingConfigurationCurrent = Math.max(1, Number(state.pendingConfigurationTotal) - queue.length);
    setPendingProductConfiguration(state, cfg, next.qty);
    const heading = pendingConfigurationHeading(state, cfg.name);

    if (cfg.hasVariants) {
      state.step = 'choosing_variant';
      reply.messages = [
        `${heading}¿Cómo lo quieres? Elige una variante de *${cfg.name}* para ${state.pendingAddQty} unidad(es):`,
      ];
      reply.options = cfg.variants.map((variant) => ({
        label: `${variant.name} — ${money(variant.price, currency)}`,
        value: `variant_${variant.id}`,
      }));
      return finish();
    }

    if (cfg.hasModifiers) {
      state.step = 'choosing_modifiers';
      return replyNextModifierGroup(state, reply, currency, t, finish, false, labels);
    }

    addPendingProductToCart(state);
  }

  clearPendingConfigurationQueue(state);
  state.step = 'start';
  reply.messages = [
    `✅ Todos los productos quedaron configurados.\n\n${cartSummary(state.cart, currency, labels)}`,
    '¿Deseas agregar más productos o finalizar tu pedido?',
  ];
  reply.products = null;
  reply.options = [
    { label: '➕ Agregar otro', value: 'more_products' },
    { label: labels.checkoutButton, value: 'checkout' },
    { label: labels.cartButton, value: 'cart' },
  ];
  return finish();
}

async function finishPendingProductConfiguration(state, reply, currency, t, finish, labels = RESTAURANT_LABELS) {
  const configuredProductName = state.pendingProduct?.name || 'producto';
  addPendingProductToCart(state);

  if (Array.isArray(state.pendingConfigurationQueue) && state.pendingConfigurationQueue.length) {
    reply.messages = [`✅ *${configuredProductName}* configurado. Continuamos con el siguiente producto.`];
    return presentNextQueuedProductConfiguration(state, reply, currency, t, finish, labels);
  }

  const completedBatch = Number(state.pendingConfigurationTotal) > 1;
  clearPendingConfigurationQueue(state);
  const summary = cartSummary(state.cart, currency, labels);
  state.step = 'start';
  reply.messages = [
    `${completedBatch ? '✅ Todos los productos quedaron configurados.' : '✅ Agregado con tus opciones.'}\n\n${summary}`,
    '¿Deseas agregar más productos o finalizar tu pedido?',
  ];
  reply.products = null;
  reply.options = [
    { label: '➕ Agregar otro', value: 'more_products' },
    { label: labels.checkoutButton, value: 'checkout' },
    { label: labels.cartButton, value: 'cart' },
  ];
  return finish();
}

function toggleModifierOptionSelection(state, group, optionId) {
  const validOption = (group.options || []).find((option) => Number(option.id) === Number(optionId));
  const max = Math.max(1, Number(group.max_selections) || 1);
  if (!validOption) return { valid: false, reachedMax: false, selected: [] };

  const groupId = group.id;
  const selected = Array.isArray(state.pendingModifiers[groupId])
    ? state.pendingModifiers[groupId].filter((id) => (group.options || []).some((option) => Number(option.id) === Number(id)))
    : [];
  const selectedIndex = selected.findIndex((id) => Number(id) === Number(validOption.id));
  let added = false;

  if (selectedIndex >= 0) {
    selected.splice(selectedIndex, 1);
  } else if (max === 1) {
    selected.splice(0, selected.length, validOption.id);
    added = true;
  } else if (selected.length < max) {
    selected.push(validOption.id);
    added = true;
  }

  state.pendingModifiers[groupId] = selected;
  return {
    valid: true,
    reachedMax: added && selected.length >= max,
    selected,
    max,
  };
}

async function replyNextModifierGroup(
  state,
  reply,
  currency,
  t,
  finish,
  keepMessages = false,
  labels = RESTAURANT_LABELS,
  silentProgress = false
) {
  const prod = state.pendingProduct;
  if (!prod) { state.step = 'start'; return finish(); }
  const groups = prod.groups || [];
  const gi = state.pendingModifierGroupIndex || 0;
  const group = groups[gi];

  if (!group) {
    return finishPendingProductConfiguration(state, reply, currency, t, finish, labels);
  }

  const sel = state.pendingModifiers[group.id] || [];
  const maxSel = Number(group.max_selections) || 1;
  const minSel = Number(group.min_selections) || 0;
  const reqLabel = group.min_selections > 0 ? ` _(obligatorio, mín ${group.min_selections})_` : ' _(opcional)_';
  const checkedLabel = (o) => sel.includes(o.id) ? '✅ ' : '';
  const optOptions = (group.options || []).map((o) => ({
    label: `${checkedLabel(o)}${o.name}${Number(o.extra_price) > 0 ? ` +${money(o.extra_price, currency)}` : ''}`,
    value: `mod_opt_${o.id}`,
  }));

  const nextLabel = gi < groups.length - 1 ? '➡️ Siguiente grupo' : '✅ Enviar selección';
  optOptions.push({ label: nextLabel, value: 'mod_next' });
  if (sel.length) optOptions.push({ label: '🧹 Limpiar selección', value: 'mod_clear' });
  if (group.min_selections === 0) optOptions.push({ label: '⏭️ Omitir', value: 'mod_skip' });

  const selText = sel.length
    ? `\nSeleccionados: ${(group.options || []).filter((o) => sel.includes(o.id)).map((o) => o.name).join(', ')}`
    : '';
  if (keepMessages && silentProgress) {
    reply.messages = [];
  } else if (keepMessages) {
    const progress = `(${sel.length}/${maxSel})`;
    if (sel.length < minSel) {
      reply.messages = [`*${group.name}* ${progress}: falta seleccionar ${minSel - sel.length} para continuar.${selText}`];
    } else {
      reply.messages = [`*${group.name}* ${progress}: puedes elegir más o tocar *${nextLabel}*.${selText}`];
    }
  } else {
    reply.messages = [`${pendingConfigurationHeading(state)}*${group.name}*${reqLabel} — elige hasta ${maxSel} y después toca *${nextLabel}*.${selText}`];
  }
  reply.options = optOptions;
  reply.modifierGroup = {
    id: group.id,
    name: group.name,
    minSelections: minSel,
    maxSelections: maxSel,
    submitLabel: nextLabel,
    options: (group.options || []).map((option) => ({
      id: option.id,
      name: option.name,
      label: `${option.name}${Number(option.extra_price) > 0 ? ` +${money(option.extra_price, currency)}` : ''}`,
      selected: sel.some((id) => Number(id) === Number(option.id)),
    })),
  };
  return finish();
}

function buildOrderText(businessName, cart, customer, delivery, currency, labels = RESTAURANT_LABELS, orderId = null, conversion = null) {
  const subtotal = cartTotal(cart);
  const deliveryFee = Number(customer?.deliveryFee || 0);
  const total = subtotal + deliveryFee;
  const deliveryLabel = deliveryZoneServiceLabel(customer);
  const orderNote = String(customer?.orderNote || '').trim();
  const headerTitle = labels.newOrderHeader || 'Nuevo pedido';
  const normalizedOrderId = Number(orderId);
  const orderNumber = Number.isInteger(normalizedOrderId) && normalizedOrderId > 0 ? ` #${normalizedOrderId}` : '';
  const addressLbl = labels.addressLabel || '📍 Entrega a domicilio';
  const pickupLbl = labels.pickupLabel || '🏪 Recoger en sucursal';
  const isAddressDelivery = customer?.receivingModeBehavior === 'delivery' || delivery === 'domicilio';
  const receivingLabel = customer?.receivingModeLabel || (isAddressDelivery ? addressLbl : pickupLbl);
  const lines = [
    `🧾 *${headerTitle}${orderNumber} — ${businessName}*`,
    '',
    ...cart.map((it) => {
      const varLine = it.variantName ? ` (${it.variantName})` : '';
      const modLine = it.modifiersLabel ? `\n  Opciones: ${it.modifiersLabel}` : '';
      return `• ${it.qty}x ${it.name}${varLine}${modLine} — ${money(cartLineShown(it), currency)}`;
    }),
    '',
    `*Subtotal: ${money(subtotal + benefitsKit.benefitTotal(cart), currency)}*`,
    ...benefitLines(cart, currency),
    ...(deliveryFee > 0 ? [`*Envío${deliveryLabel ? ` (${deliveryLabel})` : ''}: ${money(deliveryFee, currency)}*`] : []),
    ...(deliveryPendingReview(customer)
      ? ['*Servicio a domicilio: pendiente de validar por el restaurante (costo por confirmar)*']
      : []),
    `*Total: ${money(total, currency)}*`,
    ...conversionSummaryLines(total, conversion),
    ...(orderNote ? [`*🧾 Nota del pedido: ${orderNote}*`] : []),
    '',
    `👤 ${customer.name}`,
    `📞 ${customer.phone}`,
    `💳 Pago: ${customer.paymentMethodLabel || paymentMethodLabel(customer.paymentMethod)}`,
    ...cashChangeSummaryLines(customer, total, currency),
    ...(customer?.scheduledForLabel ? [`🗓️ Programado para: ${customer.scheduledForLabel}`] : []),
    isAddressDelivery
      ? `${addressLbl}: ${customer.address}`
      : `${receivingLabel}${customer.branchName ? `: ${customer.branchName}` : ''}`,
    ...(isAddressDelivery && customer?.neighborhood ? [`🏘️ Urbanización / sector / colonia / barrio: ${customer.neighborhood}`] : []),
    ...(isAddressDelivery && customer?.deliveryBranchName ? [`🏪 Atiende: Sucursal ${customer.deliveryBranchName}`] : []),
    ...(isAddressDelivery && customer?.reference ? [`📝 Referencia cliente: ${customer.reference}`] : []),
  ];
  const locationDetails = locationSummary(customer);
  if (locationDetails) lines.push(locationDetails);
  return lines.join('\n');
}

// Modelos de negocio soportados. `restaurant` es el flujo por defecto y NO se altera.
// Cada modelo aporta contexto de dominio al system prompt y etiquetas visibles del flujo guiado
// para que el chatbot atienda al cliente de forma coherente con el giro seleccionado por el tenant.
const RESTAURANT_LABELS = {
  browseButton: '📋 Ver menú',
  cartButton: '🛒 Ver carrito',
  checkoutButton: '✅ Sería todo, gracias.',
  browseTitle: 'Elige un producto para agregarlo a tu pedido:',
  chooseCategory: '¿Qué categoría te gustaría ver? 😋',
  emptyCatalog: 'Por ahora no tenemos productos en el menú. ¡Vuelve pronto! 🙏',
  cartTitle: '🛒 *Tu pedido:*',
  emptyCart: 'Tu carrito está vacío 🛒',
  askDeliveryMode: '¿Cómo quieres recibir tu pedido?',
  deliveryButton: '🛵 A domicilio',
  pickupButton: '🏪 Recoger en sucursal',
  dineInButton: '🍽️ Comer en sucursal',
  askAddress: '¿Cuál es tu *dirección* de entrega? 📍',
  askBranch: '¿En qué sucursal pasarás a recoger tu pedido?',
  askPayment: '¿Cómo pagarás tu pedido?',
  addressLabel: '📍 Entrega a domicilio',
  pickupLabel: '🏪 Recoger en sucursal',
  newOrderHeader: 'Nuevo pedido',
  confirmQuestion: '¿Confirmamos tu pedido?',
  confirmYes: '✅ Sí, confirmar',
  editNote: '📝 Editar nota',
  confirmBack: '❌ No, regresar',
  welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 👋`,
};

const BUSINESS_MODELS = {
  grocery: {
    label: 'Tienda / abarrotes',
    catalogWord: 'catálogo de tienda',
    catalogButton: 'Ver artículos',
    domainInstructions: 'Actúas como asistente de una tienda de abarrotes, licores, frutas y verduras. Ayudas a encontrar artículos por categoría, marca, presentación y precio. Distingue piezas, kilogramos y litros; no inventes existencias ni promociones. Ofrece entrega o recolección en sucursal.',
    labels: {
      browseButton: '🛒 Ver artículos', cartButton: '🛒 Ver compra', checkoutButton: '✅ Finalizar compra',
      browseTitle: 'Elige un artículo para agregar a tu compra:', chooseCategory: '¿Qué sección de la tienda te interesa?',
      emptyCatalog: 'Por ahora no tenemos artículos publicados.', cartTitle: '🛒 *Tu compra:*',
      emptyCart: 'Tu carrito está vacío.', askDeliveryMode: '¿Cómo prefieres recibir tu compra?',
      deliveryButton: '🚚 Entrega a domicilio', pickupButton: '🏪 Recoger en tienda',
      askAddress: '¿Cuál es tu *dirección* de entrega?', askBranch: '¿En qué sucursal pasarás a recoger?',
      askPayment: '¿Cómo pagarás tu compra?', addressLabel: 'Entrega a domicilio', pickupLabel: 'Recoger en tienda',
      newOrderHeader: 'Nueva compra', confirmQuestion: '¿Confirmamos tu compra?', confirmYes: '✅ Sí, confirmar compra',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz}. ¿Qué artículos necesitas?`,
    },
  },
  restaurant: {
    label: 'Restaurante / cafetería',
    catalogWord: 'menú',
    catalogButton: 'Ver menú',
    domainInstructions:
      'Actúas como asistente de pedidos de un restaurante o cafetería. ' +
      'Ayudas a elegir platillos, bebidas, combos y a tomar el pedido para domicilio o recoger en sucursal.',
    supportsDineIn: true,
    labels: {}, // usa restaurant defaults
  },
  furniture: {
    label: 'Mueblería',
    catalogWord: 'catálogo',
    catalogButton: 'Ver catálogo',
    domainInstructions:
      'Actúas como asesor de una mueblería. Orientas sobre modelos, medidas, materiales, ' +
      'colores, disponibilidad, tiempos de entrega y opciones de envío o recolección. ' +
      'Puedes sugerir combinaciones (sala + mesa, recámara completa). ' +
      'No inventes garantías, promociones ni tiempos que no estén confirmados.',
    labels: {
      browseButton: '🛋️ Ver catálogo',
      cartButton: '🧾 Ver mi selección',
      checkoutButton: '✅ Finalizar cotización',
      browseTitle: 'Elige un mueble para agregarlo a tu cotización:',
      chooseCategory: '¿Qué categoría de muebles te gustaría ver? 🛋️',
      emptyCatalog: 'Por ahora no tenemos muebles publicados. ¡Vuelve pronto! 🙏',
      cartTitle: '🧾 *Tu selección:*',
      emptyCart: 'Aún no has agregado muebles a tu selección 🛋️',
      askDeliveryMode: '¿Cómo prefieres recibir tus muebles?',
      deliveryButton: '🚚 Envío a domicilio',
      pickupButton: '🏪 Recoger en tienda',
      askAddress: '¿Cuál es la *dirección de entrega*? 📍',
      askBranch: '¿En qué tienda pasarás a recoger?',
      askPayment: '¿Cómo pagarás tu compra?',
      addressLabel: '📍 Envío a domicilio',
      pickupLabel: '🏪 Recoger en tienda',
      newOrderHeader: 'Nueva solicitud de cotización',
      confirmQuestion: '¿Enviamos tu solicitud de cotización?',
      confirmYes: '✅ Sí, enviar solicitud',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 🛋️ Estoy aquí para ayudarte a elegir tus muebles.`,
    },
  },
  travel_agency: {
    label: 'Agencia de viajes',
    catalogWord: 'catálogo de paquetes',
    catalogButton: 'Ver paquetes',
    domainInstructions:
      'Actúas como asesor de una agencia de viajes. Presentas paquetes, destinos, hoteles, ' +
      'tours y traslados con sus precios. Recopilas datos del cliente (fechas tentativas, ' +
      'número de viajeros, presupuesto) para cotizar y confirmar reservas. ' +
      'No inventes disponibilidad, itinerarios ni vuelos que no estén en el catálogo.',
    labels: {
      browseButton: '✈️ Ver paquetes',
      cartButton: '🧳 Ver mi reservación',
      checkoutButton: '✅ Continuar con la reserva',
      browseTitle: 'Elige un paquete o servicio de viaje:',
      chooseCategory: '¿Qué tipo de viaje te interesa? ✈️',
      emptyCatalog: 'Aún no tenemos paquetes publicados. ¡Escríbenos para armar uno a la medida! 🙏',
      cartTitle: '🧳 *Tu reservación:*',
      emptyCart: 'Aún no has agregado paquetes 🧳',
      askDeliveryMode: '¿Cómo prefieres recibir tus documentos de viaje?',
      deliveryButton: '📧 Envío digital / a domicilio',
      pickupButton: '🏢 Recoger en la agencia',
      askAddress: '¿A qué *dirección* enviamos tus documentos? 📍',
      askBranch: '¿En qué sucursal de la agencia pasarás a recoger?',
      askPayment: '¿Cómo pagarás tu reservación?',
      addressLabel: '📧 Envío a domicilio',
      pickupLabel: '🏢 Recoger en la agencia',
      newOrderHeader: 'Nueva solicitud de reservación',
      confirmQuestion: '¿Enviamos tu solicitud de reservación?',
      confirmYes: '✅ Sí, solicitar reservación',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} ✈️ ¿A dónde te gustaría viajar?`,
    },
  },
  office_services: {
    label: 'Oficina / servicios profesionales',
    catalogWord: 'catálogo de servicios',
    catalogButton: 'Ver servicios',
    domainInstructions:
      'Actúas como asistente de una oficina de servicios profesionales (consultoría, contabilidad, legal, arquitectura, etc.). ' +
      'Explicas cada servicio, tarifas o rangos de honorarios, tiempos de respuesta y ' +
      'ayudas a agendar una cita o reunión. Solicitas datos básicos del cliente y el motivo de consulta. ' +
      'No brindes asesoría profesional específica ni prometas resultados; siempre canaliza con un especialista.',
    labels: {
      browseButton: '💼 Ver servicios',
      cartButton: '🧾 Ver mi solicitud',
      checkoutButton: '✅ Enviar solicitud',
      browseTitle: 'Elige un servicio para agregarlo a tu solicitud:',
      chooseCategory: '¿Qué área de servicio te interesa? 💼',
      emptyCatalog: 'Aún no tenemos servicios publicados. ¡Escríbenos para más información! 🙏',
      cartTitle: '🧾 *Tu solicitud de servicios:*',
      emptyCart: 'Aún no has agregado servicios 💼',
      askDeliveryMode: '¿Cómo prefieres recibir el servicio?',
      deliveryButton: '🏠 Servicio a domicilio',
      pickupButton: '🏢 En la oficina',
      askAddress: '¿En qué *dirección* brindaremos el servicio? 📍',
      askBranch: '¿A qué oficina te presentarás?',
      askPayment: '¿Cómo pagarás el servicio?',
      addressLabel: '📍 Servicio a domicilio',
      pickupLabel: '🏢 En la oficina',
      newOrderHeader: 'Nueva solicitud de servicio',
      confirmQuestion: '¿Enviamos tu solicitud de servicio?',
      confirmYes: '✅ Sí, enviar solicitud',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 💼 ¿En qué puedo ayudarte?`,
    },
  },
  screen_printing: {
    label: 'Serigrafía / estampado',
    catalogWord: 'catálogo de estampados',
    catalogButton: 'Ver catálogo',
    domainInstructions:
      'Actúas como asistente de una serigrafía o taller de estampado. ' +
      'Orientas sobre técnicas (serigrafía, DTF, vinil, sublimación), prendas disponibles, ' +
      'tallas, colores, tirajes mínimos, número de tintas y tiempos de entrega. ' +
      'Recopilas: cantidad de piezas, tipo de prenda, medidas del diseño, número de tintas y fecha requerida. ' +
      'No cierres cotizaciones que requieran arte gráfico sin confirmar con el equipo.',
    labels: {
      browseButton: '👕 Ver catálogo',
      cartButton: '🧾 Ver mi pedido',
      checkoutButton: '✅ Enviar pedido',
      browseTitle: 'Elige la prenda o estampado para agregarlo a tu pedido:',
      chooseCategory: '¿Qué categoría de estampado te interesa? 👕',
      emptyCatalog: 'Aún no tenemos productos publicados. ¡Escríbenos para cotizar! 🙏',
      cartTitle: '🧾 *Tu pedido de estampado:*',
      emptyCart: 'Aún no has agregado prendas 👕',
      askDeliveryMode: '¿Cómo prefieres recibir tu pedido?',
      deliveryButton: '🚚 Envío a domicilio',
      pickupButton: '🏪 Recoger en el taller',
      askAddress: '¿Cuál es tu *dirección* de entrega? 📍',
      askBranch: '¿En qué taller pasarás a recoger?',
      askPayment: '¿Cómo pagarás tu pedido?',
      addressLabel: '📍 Envío a domicilio',
      pickupLabel: '🏪 Recoger en el taller',
      newOrderHeader: 'Nuevo pedido de estampado',
      confirmQuestion: '¿Confirmamos tu pedido de estampado?',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 👕 Cotizamos tu diseño en minutos.`,
    },
  },
  carpentry: {
    label: 'Carpintería',
    catalogWord: 'catálogo de muebles',
    catalogButton: 'Ver catálogo',
    domainInstructions:
      'Actúas como asistente de una carpintería. Orientas sobre muebles de línea y a la medida, ' +
      'maderas (pino, cedro, encino, MDF, aglomerado), acabados (barniz, laca, tinta), ' +
      'tiempos de fabricación y anticipos requeridos. ' +
      'Recopilas medidas, uso, estilo y presupuesto para cotizar. ' +
      'No prometas fechas de entrega en trabajos a medida sin confirmación del taller.',
    labels: {
      browseButton: '🪚 Ver catálogo',
      cartButton: '🧾 Ver mi cotización',
      checkoutButton: '✅ Enviar cotización',
      browseTitle: 'Elige un mueble o trabajo para agregarlo a tu cotización:',
      chooseCategory: '¿Qué tipo de mueble te interesa? 🪚',
      emptyCatalog: 'Aún no tenemos trabajos publicados. ¡Escríbenos para cotizar a la medida! 🙏',
      cartTitle: '🧾 *Tu cotización:*',
      emptyCart: 'Aún no has agregado muebles a tu cotización 🪚',
      askDeliveryMode: '¿Cómo prefieres recibir tu mueble?',
      deliveryButton: '🚚 Envío a domicilio',
      pickupButton: '🏪 Recoger en el taller',
      askAddress: '¿Cuál es la *dirección* de entrega? 📍',
      askBranch: '¿En qué taller pasarás a recoger?',
      askPayment: '¿Cómo pagarás tu compra?',
      addressLabel: '📍 Envío a domicilio',
      pickupLabel: '🏪 Recoger en el taller',
      newOrderHeader: 'Nueva solicitud de cotización',
      confirmQuestion: '¿Enviamos tu solicitud de cotización?',
      confirmYes: '✅ Sí, enviar solicitud',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 🪚 Cotizamos tu mueble a la medida.`,
    },
  },
  health: {
    label: 'Salud / clínica',
    catalogWord: 'catálogo de servicios médicos',
    catalogButton: 'Ver servicios',
    domainInstructions:
      'Actúas como asistente de una clínica u organización de salud. ' +
      'Explicas servicios y especialidades disponibles, requisitos previos (ayuno, estudios), ' +
      'costos y horarios, y ayudas a agendar citas. ' +
      'IMPORTANTE: nunca ofrezcas diagnósticos, tratamientos ni recomendaciones médicas específicas; ' +
      'siempre indica que un profesional debe valorar al paciente. En urgencias, sugiere acudir al servicio de emergencias.',
    labels: {
      browseButton: '🏥 Ver servicios',
      cartButton: '🧾 Ver mi solicitud',
      checkoutButton: '✅ Agendar / enviar solicitud',
      browseTitle: 'Elige un servicio o estudio para agregarlo a tu solicitud:',
      chooseCategory: '¿Qué especialidad te interesa? 🏥',
      emptyCatalog: 'Aún no tenemos servicios publicados. ¡Escríbenos para más información! 🙏',
      cartTitle: '🧾 *Tu solicitud de servicios médicos:*',
      emptyCart: 'Aún no has agregado servicios 🏥',
      askDeliveryMode: '¿Cómo prefieres tu atención?',
      deliveryButton: '🏠 Visita a domicilio',
      pickupButton: '🏥 Acudir a la clínica',
      askAddress: '¿En qué *dirección* haremos la visita? 📍',
      askBranch: '¿A qué sucursal / clínica te presentarás?',
      askPayment: '¿Cómo pagarás la consulta?',
      addressLabel: '📍 Visita a domicilio',
      pickupLabel: '🏥 Acudir a la clínica',
      newOrderHeader: 'Nueva solicitud de cita',
      confirmQuestion: '¿Enviamos tu solicitud de cita?',
      confirmYes: '✅ Sí, solicitar cita',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 🏥 ¿En qué podemos ayudarte hoy?`,
    },
  },
  dentist: {
    label: 'Consultorio dental',
    catalogWord: 'catálogo de tratamientos',
    catalogButton: 'Ver tratamientos',
    domainInstructions:
      'Actúas como asistente de un consultorio dental. Explicas tratamientos ' +
      '(limpieza, resinas, endodoncia, ortodoncia, blanqueamiento, implantes, prótesis), ' +
      'costos aproximados si están en el catálogo, sesiones estimadas y ayudas a agendar cita. ' +
      'IMPORTANTE: no ofrezcas diagnósticos ni planes de tratamiento; siempre indica que el odontólogo debe valorar al paciente. ' +
      'Ante dolor intenso, trauma o sangrado, sugiere acudir cuanto antes al consultorio o urgencias.',
    labels: {
      browseButton: '🦷 Ver tratamientos',
      cartButton: '🧾 Ver mi solicitud',
      checkoutButton: '✅ Agendar cita',
      browseTitle: 'Elige un tratamiento para agregarlo a tu solicitud:',
      chooseCategory: '¿Qué tipo de tratamiento te interesa? 🦷',
      emptyCatalog: 'Aún no tenemos tratamientos publicados. ¡Escríbenos para más información! 🙏',
      cartTitle: '🧾 *Tratamientos seleccionados:*',
      emptyCart: 'Aún no has agregado tratamientos 🦷',
      askDeliveryMode: '¿Cómo prefieres tu atención?',
      deliveryButton: '🏠 Visita a domicilio',
      pickupButton: '🦷 Acudir al consultorio',
      askAddress: '¿En qué *dirección* haremos la visita? 📍',
      askBranch: '¿A qué consultorio te presentarás?',
      askPayment: '¿Cómo pagarás tu tratamiento?',
      addressLabel: '📍 Visita a domicilio',
      pickupLabel: '🦷 Acudir al consultorio',
      newOrderHeader: 'Nueva solicitud de cita dental',
      confirmQuestion: '¿Enviamos tu solicitud de cita dental?',
      confirmYes: '✅ Sí, solicitar cita',
      welcomeDefault: (biz) => `¡Hola! Bienvenido a ${biz} 🦷 Con gusto te ayudamos a agendar tu cita.`,
    },
  },
};

function getBusinessModel(businessType) {
  const key = String(businessType || 'restaurant').toLowerCase().trim();
  return BUSINESS_MODELS[key] || BUSINESS_MODELS.restaurant;
}

function getLabels(businessType) {
  const model = getBusinessModel(businessType);
  return { ...RESTAURANT_LABELS, ...(model.labels || {}) };
}

function defaultReceivingModes(businessType, labels, { deliveryEnabled, pickupEnabled, dineInEnabled }) {
  const model = getBusinessModel(businessType);
  return [
    ...(deliveryEnabled ? [{ id: 'domicilio', label: labels.deliveryButton, behavior: 'delivery' }] : []),
    ...(pickupEnabled ? [{ id: 'recoger', label: labels.pickupButton, behavior: 'branch' }] : []),
    ...(dineInEnabled && model.supportsDineIn
      ? [{ id: 'comer_sucursal', label: labels.dineInButton, behavior: 'branch' }]
      : []),
  ];
}

function buildBusinessSystemPrompt(businessType, businessName, menuText) {
  const model = getBusinessModel(businessType);
  if (!businessType || businessType === 'restaurant') {
    // Prompt original — se preserva TAL CUAL para el flujo de restaurantes.
    return (
      `Eres el asistente de pedidos del restaurante "${businessName}".\n` +
      'Responde SIEMPRE en español claro, breve y coherente con el mensaje del cliente.\n' +
      'No inventes productos ni precios. Si no estás seguro, dilo y sugiere tocar "Ver menú".\n' +
      'Si el cliente quiere comprar, guía a acciones concretas con frases cortas.\n' +
      'No expliques políticas internas ni menciones que eres una IA.\n\n' +
      `Menú disponible:\n${menuText}`
    );
  }
  return (
    `Eres el asistente virtual de "${businessName}" (giro: ${model.label}).\n` +
    `${model.domainInstructions}\n` +
    'Responde SIEMPRE en español claro, breve y coherente con el mensaje del cliente.\n' +
    'No inventes productos, precios, servicios ni promociones. Usa SOLO la información del catálogo cargado; ' +
    `si algo no está listado, dilo y sugiere tocar "${model.catalogButton}" o hablar con una persona.\n` +
    'Si el cliente quiere comprar, cotizar o agendar, guía a acciones concretas con frases cortas.\n' +
    'No expliques políticas internas ni menciones que eres una IA.\n\n' +
    `${model.catalogWord.charAt(0).toUpperCase() + model.catalogWord.slice(1)} disponible:\n${menuText}`
  );
}

async function aiFallback(t, businessName, userText, state, businessType) {
  const aiCfg = await getAiRuntimeConfig();
  if (!aiCfg.enabled || !aiCfg.key) return null;
  try {
    const openaiClient = getOpenAiClient(aiCfg.key, aiCfg.baseUrl);
    const products = await activeProducts(t);
    const menuText = buildAiMenuText(products);
    const history = Array.isArray(state?.aiHistory) ? state.aiHistory.slice(-6) : [];
    const completion = await openaiClient.chat.completions.create({
      model: aiCfg.model || 'gpt-4o-mini',
      temperature: 0.2,
      max_tokens: 280,
      messages: [
        {
          role: 'system',
          content: buildBusinessSystemPrompt(businessType, businessName, menuText) +
            '\nNunca afirmes que agregaste, quitaste, confirmaste o registraste un pedido mediante una respuesta de texto. ' +
            'Si el cliente pide cambios concretos en su pedido, usa la herramienta update_cart. ' +
            'Usa solo IDs del catálogo indicado abajo. Para quitar una variante o línea concreta, indica line_index de la línea del carrito. ' +
            'Solicita aclaración si un producto no es identificable.\nCatálogo:\n' +
            products.map((p) => `${p.id}: ${p.name}`).join('\n') +
            '\nCarrito actual (índice de línea, ID, nombre, cantidad):\n' +
            (state.cart || []).map((item, index) => `${index}, ${item.id}, ${item.name}, ${item.qty}`).join('\n'),
        },
        ...history,
        { role: 'user', content: userText },
      ],
      tools: [{ type: 'function', function: {
        name: 'update_cart',
        description: 'Agregar o quitar productos concretos del pedido en curso. No confirma ni crea el pedido.',
        parameters: { type: 'object', properties: {
          changes: { type: 'array', items: { type: 'object', properties: {
            product_id: { type: 'integer' }, action: { type: 'string', enum: ['add', 'remove'] }, quantity: { type: 'integer', minimum: 1, maximum: 50 }, line_index: { type: 'integer', minimum: 0 },
          }, required: ['product_id', 'action', 'quantity'], additionalProperties: false } },
        }, required: ['changes'], additionalProperties: false },
      } }],
      tool_choice: 'auto',
    });
    const message = completion.choices[0]?.message;
    const call = message?.tool_calls?.find((item) => item.function?.name === 'update_cart');
    if (call) {
      try { return { changes: JSON.parse(call.function.arguments || '{}').changes || [] }; }
      catch { return { changes: [] }; }
    }
    return { text: String(message?.content || '').trim() };
  } catch (e) {
    console.error('[openai]', e.message);
    return null;
  }
}

const NATURAL_FINISH_INTENTS = new Set([
  'es todo', 'eso es todo', 'es todo gracias', 'eso es todo gracias',
  'seria todo', 'seria todo gracias', 'eso seria todo', 'eso seria todo gracias',
  'ya es todo', 'ya seria todo', 'ya no quiero mas', 'no quiero nada mas',
  'finalizar', 'finalizar pedido', 'finalizar mi pedido', 'terminar pedido',
]);

function guidedCommandForText(state, rawInput) {
  const normalized = normalizeSearchText(rawInput);
  if (!normalized) return '';
  if (state.step === 'order_complete' && ['otro pedido', 'hacer otro pedido', 'nuevo pedido'].includes(normalized)) return 'start';
  if (state.step === 'confirm' && rawInput === 'checkout') return 'confirm_yes';
  if (state.step === 'confirm' && NATURAL_FINISH_INTENTS.has(normalized)) return 'confirm_yes';
  if (['start', 'choosing_category', 'choosing_promotion_category', 'choosing_product', 'upsell_offer'].includes(state.step)
      && NATURAL_FINISH_INTENTS.has(normalized)) return 'checkout';
  if (state.step === 'confirm' && ['si', 'si confirmo', 'si confirmo mi pedido', 'confirmo', 'confirmo mi pedido', 'confirmar', 'confirmar pedido', 'confirmar mi pedido', 'asi esta bien', 'todo correcto', 'lo confirmo', 'si esta bien', 'esta bien', 'adelante'].includes(normalized)) return 'confirm_yes';
  if (state.step === 'confirm' && ['no', 'regresar', 'quiero cambiarlo'].includes(normalized)) return 'confirm_no';
  if (state.step === 'ask_order_note_choice' && ['no gracias', 'no quiero nota', 'sin nota por favor'].includes(normalized)) return 'order_note_no';
  if (state.step === 'ask_order_note_choice' && ['si', 'no', 'sin nota', 'continuar', 'agregar nota'].includes(normalized)) return normalized === 'si' || normalized === 'agregar nota' ? 'order_note_yes' : 'order_note_no';
  if (state.step === 'checkout_identity_choice' && ['primera vez', 'nuevo cliente', 'soy nuevo'].includes(normalized)) return 'checkout_new_customer';
  const options = Array.isArray(state.lastOptions) ? state.lastOptions : [];
  const exactLabel = options.find((option) => normalizeSearchText(option.label) === normalized);
  if (exactLabel?.value) return exactLabel.value;

  // Some WhatsApp providers return the compact button title instead of the
  // complete label saved by the engine (for example "Horarios" for
  // "Horarios de atención"). Only accept a boundary-safe prefix match so a
  // short title cannot accidentally select a different option.
  const compactLabel = options.find((option) => {
    const label = normalizeSearchText(option.label);
    return label && (label.startsWith(`${normalized} `) || normalized.startsWith(`${label} `));
  });
  return compactLabel?.value || '';
}

async function aiGuidedOption(state, rawInput) {
  const options = Array.isArray(state.lastOptions) ? state.lastOptions : [];
  if (!options.length || options.length > 30 || String(rawInput).length > 100) return '';
  const aiCfg = await getAiRuntimeConfig();
  if (!aiCfg.enabled || !aiCfg.key) return '';
  try {
    const completion = await getOpenAiClient(aiCfg.key, aiCfg.baseUrl).chat.completions.create({
      model: aiCfg.model || 'gpt-4o-mini', temperature: 0, max_tokens: 80,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Interpreta el texto del cliente como una de las opciones visibles del asistente. Responde SOLO JSON: {"value":"valor"} si la intención es clara, o {"value":null} si hay dudas, correcciones no representadas por una opción, datos nuevos o una pregunta. Nunca inventes una opción. No confirmes un pedido si el mensaje incluye condiciones o correcciones.' },
        { role: 'user', content: JSON.stringify({ step: state.step, text: rawInput, options: options.map((option) => ({ label: option.label, value: option.value })) }) },
      ],
    });
    const value = JSON.parse(completion.choices[0]?.message?.content || '{}').value;
    return options.some((option) => option.value === value) ? value : '';
  } catch (error) {
    console.error('[openai][guided-option]', error.message);
    return '';
  }
}

async function handleMessage(t, slug, sessionId, rawInput, runtime = {}) {
  let input = String(rawInput || '').trim();
  const currencyConversionPromise = resolveCurrencyConversion(t, { scope: 'chatbot' }).catch((error) => {
    console.warn('[currency-conversion] No se pudo obtener la tasa automática:', error.message);
    return null;
  });
  const {
    business_name: businessName,
    business_type: businessType,
    currency: currency,
    delivery_fee_rules: deliveryFeeRulesRaw,
    delivery_zones_geojson: deliveryZonesRaw,
    delivery_mode: deliveryModeRaw,
    delivery_distance_json: deliveryDistanceRaw,
    whatsapp: whatsappRaw,
    delivery_enabled: deliveryEnabledRaw,
    pickup_enabled: pickupEnabledRaw,
    dine_in_enabled: dineInEnabledRaw,
    location_enabled: locationEnabledRaw,
    chatbot_full_menu_enabled: showFullMenuRaw,
    pos_catalog_sort_mode: catalogSortModeRaw,
    timezone: timeZone,
    business_hours_enabled: businessHoursEnabledRaw,
    chatbot_preorders_enabled: preordersEnabledRaw,
    business_hours_json: businessHoursRaw,
    business_closed_days_json: closedDaysRaw,
    chatbot_receiving_modes_json: customReceivingModesRaw,
    chatbot_payment_delivery_cash: deliveryCashRaw,
    chatbot_payment_delivery_transfer: deliveryTransferRaw,
    chatbot_payment_delivery_card: deliveryCardRaw,
    chatbot_payment_pickup_cash: pickupCashRaw,
    chatbot_payment_pickup_transfer: pickupTransferRaw,
    chatbot_payment_pickup_card: pickupCardRaw,
    chatbot_payment_pickup_platform: pickupPlatformRaw,
    custom_payment_methods_json: customPaymentMethodsRaw,
    chatbot_bank_accounts_json: bankAccountsRaw,
    chatbot_upsell_enabled: upsellEnabledRaw,
    chatbot_upsell_question: legacyUpsellQuestionRaw,
    chatbot_upsell_product_ids: legacyUpsellProductIdsRaw,
    chatbot_upsell_offers_json: upsellOffersRaw,
    chatbot_extra_options_json: chatbotInfoOptionsRaw,
    benefits_config_json: benefitsRaw,
  } = await getSettings(t, {
    business_name: slug,
    business_type: 'restaurant',
    currency: 'MXN',
    delivery_fee_rules: '',
    delivery_zones_geojson: '[]',
    delivery_mode: 'zones',
    delivery_distance_json: '',
    whatsapp: '',
    delivery_enabled: '1',
    pickup_enabled: '1',
    dine_in_enabled: '1',
    location_enabled: '1',
    chatbot_full_menu_enabled: '0',
    pos_catalog_sort_mode: 'top_sold',
    timezone: t.timezone || 'America/Mexico_City',
    business_hours_enabled: '0',
    chatbot_preorders_enabled: '0',
    business_hours_json: '[]',
    business_closed_days_json: '[]',
    chatbot_receiving_modes_json: '[]',
    chatbot_payment_delivery_cash: '1',
    chatbot_payment_delivery_transfer: '0',
    chatbot_payment_delivery_card: '0',
    chatbot_payment_pickup_cash: '1',
    chatbot_payment_pickup_transfer: '0',
    chatbot_payment_pickup_card: '0',
    chatbot_payment_pickup_platform: '0',
    custom_payment_methods_json: '[]',
    chatbot_bank_accounts_json: '[]',
    chatbot_upsell_enabled: '0',
    chatbot_upsell_question: '¿Deseas agregar alguno de estos productos a tu pedido?',
    chatbot_upsell_product_ids: '[]',
    chatbot_upsell_offers_json: '[]',
    chatbot_extra_options_json: '[]',
    benefits_config_json: '{}',
  });
  const currencyConversion = await currencyConversionPromise;
  const deliveryFeeRules = parseDeliveryFeeRules(deliveryFeeRulesRaw);
  const deliveryZones = parseDeliveryZones(deliveryZonesRaw);
  const distancePlan = parseDistancePlan(deliveryModeRaw, deliveryDistanceRaw);
  let whatsapp = normalizeWhatsappNumber(whatsappRaw);
  if (!whatsapp) {
    const tenantRow = await q('SELECT phone_enc FROM tenants WHERE slug = $1 LIMIT 1', [slug]);
    const tenantPhone = decrypt(tenantRow.rows[0]?.phone_enc || '');
    whatsapp = normalizeWhatsappNumber(tenantPhone);
  }
  const deliveryEnabled = deliveryEnabledRaw === '1';
  const pickupEnabled = pickupEnabledRaw === '1';
  const dineInEnabled = dineInEnabledRaw !== '0';
  const locationEnabled = locationEnabledRaw === '1';
  const showFullMenu = showFullMenuRaw === '1';
  const catalogSortMode = showFullMenu
    ? normalizeCatalogSortMode(catalogSortModeRaw)
    : 'category';
  const businessHoursEnabled = businessHoursEnabledRaw === '1';
  const preordersEnabled = preordersEnabledRaw === '1';
  const businessHours = normalizeBusinessHours(businessHoursRaw);
  const closedDays = normalizeClosedDays(closedDaysRaw);
  const closedToday = closedEntry(closedDays, businessDateKey(new Date(), timeZone));
  const closedTodayText = closedToday ? `Hoy estamos cerrados${closedToday.label ? ` por *${closedToday.label}*` : ''}.` : '';
  const scheduledHoursForDate = (dateKey) => {
    const weekday = new Date(`${dateKey}T00:00:00.000Z`).getUTCDay();
    return businessHours[weekday];
  };
  const timeFormatHelp = 'Puedes escribir la hora como *9*, *9.30 am*, *1 pm* o *13:00*; debe estar dentro del horario indicado.';
  const customSchedulePrompt = () => {
    const enabledDays = businessHours.filter((entry) => entry.enabled);
    const availability = enabledDays
      .map((entry) => `${DAY_NAMES[entry.day]}: ${entry.open} a ${entry.close}`)
      .join(' · ');
    const firstDay = enabledDays[0];
    const example = firstDay ? `${DAY_NAMES[firstDay.day]} a las ${firstDay.open}` : 'día y hora';
    return `Días y horarios disponibles: *${availability || 'no hay días abiertos configurados'}*. Escribe el día y la hora, por ejemplo: *${example}*. ${timeFormatHelp}`;
  };
  const selectedDatePrompt = (dateKey, dateLabel) => {
    const hours = scheduledHoursForDate(dateKey);
    const range = hours?.enabled ? ` Ese día atendemos de *${hours.open} a ${hours.close}*.` : '';
    return `Elegiste el *${dateLabel}*. ¿A qué hora quieres tu pedido?${range} ${timeFormatHelp}`;
  };
  let labels = getLabels(businessType);
  const customReceivingModes = parseCustomReceivingModes(customReceivingModesRaw);
  const receivingModes = [
    ...defaultReceivingModes(businessType, labels, { deliveryEnabled, pickupEnabled, dineInEnabled }),
    ...customReceivingModes.filter((mode) => mode.enabled).map((mode) => ({
      ...mode,
      label: `${receivingModeIcon(mode.behavior)} ${mode.label}`,
    })),
  ].filter((mode) => !runtime.whatsappBot || ['delivery', 'branch'].includes(mode.behavior));
  const chatPaymentDeliverySettings = {
    cash: runtime.whatsappBot || deliveryCashRaw === '1',
    transfer: runtime.whatsappBot || deliveryTransferRaw === '1',
    card: deliveryCardRaw === '1',
  };
  const chatPaymentPickupSettings = {
    cash: runtime.whatsappBot || pickupCashRaw === '1',
    transfer: runtime.whatsappBot || pickupTransferRaw === '1',
    card: pickupCardRaw === '1',
    platform: pickupPlatformRaw === '1',
  };
  const customPaymentMethods = parseCustomPaymentMethods(customPaymentMethodsRaw);
  const bankAccounts = parseBankAccounts(bankAccountsRaw);
  const upsellEnabled = upsellEnabledRaw === '1';
  const legacyUpsellQuestion = String(
    legacyUpsellQuestionRaw
  ).trim() || '¿Deseas agregar alguno de estos productos a tu pedido?';
  const legacyUpsellProductIds = parseUpsellProductIds(legacyUpsellProductIdsRaw);
  const upsellOffersRawParsed = parseUpsellOffers(upsellOffersRaw);
  const chatbotInfoOptions = parseChatbotInfoOptions(chatbotInfoOptionsRaw);
  const benefitsConfig = benefitsKit.normalizeBenefits(benefitsRaw);
  const benefitsOn = Boolean(t?.schema) && !runtime.previewOrder && benefitsKit.isActive(benefitsConfig, 'chatbot');
  if (benefitsOn) {
    const info = await benefitsKit.publicBenefits(t, benefitsConfig, currency, 'chatbot');
    chatbotInfoOptions.push({ id: 'beneficios', label: '🎁 Beneficios', message: benefitsKit.programText(info, currency), url: '' });
  }
  const upsellOffersConfig = upsellOffersRawParsed.length
    ? upsellOffersRawParsed
    : (legacyUpsellProductIds.length
      ? [{ id: 'legacy_offer_1', question: legacyUpsellQuestion, productIds: legacyUpsellProductIds }]
      : []);
  const upsellCatalog = upsellEnabled && upsellOffersConfig.length ? await activeProducts(t) : [];
  const upsellById = new Map(upsellCatalog.map((p) => [Number(p.id), p]));
  const upsellOffers = upsellOffersConfig
    .map((offer) => {
      const products = offer.productIds
        .map((id) => upsellById.get(Number(id)))
        .filter(Boolean);
      if (!products.length) return null;
      return {
        id: String(offer.id),
        question: String(offer.question || legacyUpsellQuestion).trim() || legacyUpsellQuestion,
        products,
      };
    })
    .filter(Boolean);

  const activeChatbotPromotions = await getActivePromotions(t, 'chatbot');
  labels = { ...labels, promotionsAvailable: activeChatbotPromotions.length > 0 };
  const storedState = await getState(t, sessionId);
  let state = storedState || { step: 'start', cart: [], customer: {}, currency, aiHistory: [] };
  const isWhatsappChannel = String(runtime.sourceChannel || '').toLowerCase() === 'whatsapp';
  const whatsappFirstContact = isWhatsappChannel && !storedState;
  const sessionUpdatedAt = state.__sessionUpdatedAt ? new Date(state.__sessionUpdatedAt).getTime() : 0;
  const completedAt = state.lastOrderCompletedAt ? new Date(state.lastOrderCompletedAt).getTime() : sessionUpdatedAt;
  const orderSessionExpired = state.step === 'order_complete'
    && Number.isFinite(completedAt)
    && completedAt > 0
    && (isWhatsappChannel
      ? Date.now() - completedAt >= CHAT_SESSION_IDLE_MS
      : Date.now() - completedAt >= 60 * 60 * 1000);
  const whatsappIdleExpired = isWhatsappChannel
    && state.step !== 'start'
    && state.step !== 'order_complete'
    && sessionUpdatedAt > 0
    && Date.now() - sessionUpdatedAt >= CHAT_SESSION_IDLE_MS;
  if (orderSessionExpired || whatsappIdleExpired || whatsappFirstContact) {
    // WhatsApp conserva la misma conversación externa indefinidamente. Tras 30
    // minutos sin actividad (o al terminar un pedido) la siguiente entrada abre
    // un pedido nuevo con la bienvenida, conservando sólo la identidad básica.
    state = { step: 'start', cart: [], customer: {}, currency, aiHistory: [] };
    input = 'start';
  }
  if (!Array.isArray(state.aiHistory)) state.aiHistory = [];
  // Los canales externos pueden aportar identidad básica ya verificada por el
  // proveedor (por ejemplo, el número del remitente de WhatsApp). Se guarda
  // en la sesión para no volver a preguntarla y se vuelve a validar al crear
  // el pedido.
  if (runtime.customerPhone && !state.customer?.phone) state.customer.phone = String(runtime.customerPhone).slice(0, 40);
  if (runtime.customerName && !state.customer?.name) state.customer.name = String(runtime.customerName).slice(0, 160);
  if (isWhatsappChannel && runtime.customerPhone && !state.knownProfileChecked) {
    // El número verificado de WhatsApp identifica al cliente que ya pidió antes.
    state.knownProfileChecked = true;
    state.knownProfile = await findReturningCustomerByPhone(t, runtime.customerPhone).catch(() => null);
    if (state.knownProfile?.name) state.customer.name = state.knownProfile.name;
  }
  state.currency = currency;
  state.currencyConversion = currencyConversion?.enabled ? currencyConversion : null;
  state.cart.currencyConversion = state.currencyConversion;
  // Promociones y, encima, el beneficio que eligió: se recalcula si cambia el carrito.
  const priceCart = (cart) => {
    const priced = applyPromotions(cart, activeChatbotPromotions).map(({ benefitDiscount, benefitQty, ...item }) => item);
    if (!state.benefit) return priced;
    if (!benefitsOn || !benefitsConfig[state.benefit.program]?.enabled || state.benefit.hash !== benefitsKit.memberHash(state.customer?.phone)) {
      state.benefit = null;
      return priced;
    }
    const quote = benefitsKit.redeemQuote(benefitsConfig, state.benefit.program, state.benefit.balance, priced);
    Object.assign(state.benefit, { cost: quote.cost, discount: quote.discount });
    return quote.discount > 0 ? benefitsKit.applyBenefitDiscount(priced, quote.discount) : priced;
  };
  state.cart = priceCart(state.cart);
  state.cart.currencyConversion = state.currencyConversion;

  const guided = guidedCommandForText(state, input);
  const choiceSteps = new Set(['ask_order_note_choice', 'ask_scheduled_order', 'checkout_identity_choice', 'confirm_returning_address', 'ask_delivery', 'ask_branch', 'ask_payment_method', 'ask_cash_change_choice', 'confirm', 'choosing_variant', 'upsell_offer']);
  const machineCommand = /^[a-z0-9_|-]+$/.test(input) && (input.includes('_') || input.includes('|') || ['menu', 'cart', 'checkout', 'start', 'promotions'].includes(input));
  const normalizedChoiceText = normalizeSearchText(input);
  const handledByStep = (state.step === 'ask_delivery' && /(domicilio|entrega|envio|recoger|recojo|paso por|para llevar|comer|consumir)/.test(normalizedChoiceText))
    || (state.step === 'ask_payment_method' && /^(efectivo|cash|transferencia|transfer|tarjeta|card)$/.test(normalizedChoiceText))
    || (state.step === 'ask_cash_change_choice' && /\b(exacto|cambio|vuelto)\b/.test(normalizedChoiceText))
    || (state.step === 'ask_scheduled_order' && /\b(proxima|apertura|otra fecha|otro horario|programar)\b/.test(normalizedChoiceText))
    || (state.step === 'ask_branch' && (state.branchOptions || []).some((branch) => normalizeSearchText(branch.name) === normalizedChoiceText))
    || (state.step === 'checkout_identity_choice' && /\b(ya pedi|ya he pedido|cliente frecuente|cliente nuevo|soy nuevo|es mi primera vez)\b/.test(normalizedChoiceText));
  const conditionalConfirmation = state.step === 'confirm' && /\b(pero|sin|cambia|cambiar|quita|elimina|agrega|anade|mas|menos|nota)\b/.test(normalizedChoiceText);
  const courtesyOnly = /^(gracias|muchas gracias|ok gracias)$/.test(normalizedChoiceText);
  if (guided) input = guided;
  else if (choiceSteps.has(state.step) && Array.isArray(state.lastOptions) && state.lastOptions.length
      && !machineCommand && !handledByStep && !conditionalConfirmation && !courtesyOnly && !NATURAL_FINISH_INTENTS.has(normalizedChoiceText)
      && !state.lastOptions.some((option) => option.value === input)) {
    const chosen = await (runtime.guidedChoice || aiGuidedOption)(state, input);
    if (chosen && state.lastOptions.some((option) => option.value === chosen)) input = chosen;
  }

  const reply = { messages: [], options: [], products: null, cart: null, order: null, bankAccounts: null, bankAccountTitle: null, modifierGroup: null };
  const lower = input.toLowerCase();
  const checkoutSteps = ['start', 'choosing_category', 'choosing_promotion_category', 'choosing_product', 'choosing_variant', 'choosing_modifiers', 'upsell_offer'];
  const checkoutRequested = checkoutSteps.includes(state.step) && (lower === 'checkout' || NATURAL_FINISH_INTENTS.has(normalizeSearchText(input)));

  const attachBankAccounts = (accounts = bankAccounts, paymentLabel = 'Transferencia') => {
    if (!accounts.length) return;
    reply.bankAccounts = accounts;
    reply.bankAccountTitle = `Datos para ${paymentLabel}`;
    reply.messages.push(bankAccountsFallbackMessage(accounts, paymentLabel));
  };

  const attachAccountsForPayment = (paymentMethod) => {
    if (paymentMethod === 'transfer') return attachBankAccounts();
    const customMethod = customPaymentMethods.find((method) => method.id === paymentMethod);
    if (customMethod?.accountDetailsEnabled) attachBankAccounts(customMethod.accounts, customMethod.label);
  };

  // El remitente de WhatsApp ya está verificado; en el chat web se pide el número de un pedido anterior.
  const benefitMember = () => {
    const phone = state.customer?.phone;
    const hash = benefitsKit.memberHash(phone);
    if (!hash) return null;
    const trusted = state.benefitProof === hash || (isWhatsappChannel && benefitsKit.memberHash(runtime.customerPhone) === hash);
    return benefitsKit.trustedMember(t, benefitsConfig, { phone, trusted });
  };

  /** En la confirmación: qué gana con esta compra y qué puede canjear. */
  const showBenefits = async () => {
    const net = cartTotal(state.cart);
    const promoNet = state.cart.filter((item) => item.promotion).reduce((sum, item) => sum + cartLineTotal(item), 0);
    const earned = benefitsKit.earnText(benefitsKit.earnFor(benefitsConfig, { net, promoNet, weekday: benefitsKit.weekdayIn(new Date(), timeZone) }), currency);
    const options = [];
    let hint = '';
    if (state.benefit) options.push({ label: '↩️ Quitar beneficio', value: 'benefit_remove' });
    else {
      const member = await benefitMember();
      if (member) {
        const available = await benefitsKit.redeemOptions(t, benefitsConfig, member, state.cart);
        if (available.stamps?.discount > 0) options.push({ label: `🎁 Canjear mi tarjeta (-${money(available.stamps.discount, currency)})`, value: 'benefit_stamps' });
        else if (available.stamps?.reason === 'product') hint = `🎉 *¡Felicidades!* Completaste tu tarjeta y ganaste: *${benefitsKit.rewardLabel(benefitsConfig.stamps, currency)}*. Toca «Editar productos», agrégalo a tu pedido y te sale gratis.`;
        if (available.stamps?.discount > 0 || available.cashback?.discount > 0) {
          const won = [available.stamps?.discount > 0 && `ganaste tu premio: *${benefitsKit.rewardLabel(benefitsConfig.stamps, currency)}*`, available.cashback?.discount > 0 && `tienes *${money(available.cashback.balance, currency)}* de cashback`].filter(Boolean).join(' y ');
          hint = [hint, `🎉 *¡Felicidades!* ${won[0].toUpperCase()}${won.slice(1)}. Úsalo en este pedido con los botones de abajo, o confirma y se queda guardado para el siguiente.`].filter(Boolean).join('\n');
        }
        if (available.cashback?.discount > 0) options.push({ label: `💰 Usar ${money(available.cashback.discount, currency)} de mi saldo`, value: 'benefit_cashback' });
      } else if (benefitsConfig.askProof && !state.benefitProof && !isWhatsappChannel) options.push({ label: '🎁 Usar mis beneficios', value: 'benefit_proof' });
    }
    reply.options.splice(1, 0, ...options);
    const note = [earned && `🎁 Con esta compra ganas *${earned}* al recibir tu pedido.`, hint].filter(Boolean).join('\n');
    if (note) reply.messages.splice(Math.max(0, reply.messages.length - 1), 0, note);
  };

  const finish = async () => {
    state.cart = priceCart(state.cart);
    state.cart.currencyConversion = state.currencyConversion;
    if (benefitsOn && state.step === 'confirm' && reply.options.some((option) => option.value === 'confirm_yes')) {
      await showBenefits().catch((error) => console.error('[beneficios][chatbot]', error?.message || error));
    }
    state.lastOptions = reply.options.slice(0, 30).map((option) => ({ label: option.label, value: option.value }));
    if (reply.messages.length) state.lastPrompt = reply.messages[reply.messages.length - 1];
    await saveState(t, sessionId, state);
    reply.cart = {
      items: state.cart,
      total: cartTotal(state.cart),
      totalLabel: money(cartTotal(state.cart), currency),
      convertedTotalLabel: convertedMoney(cartTotal(state.cart), state.currencyConversion),
      exchangeRateLabel: conversionRateLabel(state.currencyConversion),
    };
    reply.orderComplete = state.step === 'order_complete';
    // Notificar al tenant el estado en vivo de esta sesión
    emitSessionUpdate(slug, {
      sessionId: sessionId.slice(0, 10),
      step: state.step,
      cart: state.cart.map(i => ({ name: i.name, qty: i.qty, price: i.price })),
      cartTotal: cartTotal(state.cart),
      cartTotalLabel: money(cartTotal(state.cart), currency),
      customerName: state.customer?.name || '',
      delivery: state.delivery || '',
      ts: Date.now(),
    });
    return reply;
  };

  const resetUpsellProgress = () => {
    state.upsellDoneOfferIds = [];
    state.upsellCurrentOfferId = '';
  };

  const isAddressDelivery = () => state.receivingMode?.behavior === 'delivery' || state.delivery === 'domicilio';
  const activeDeliveryZones = deliveryZones.filter((zone) => zone.active && Array.isArray(zone.points) && zone.points.length >= 3);
  const deliveryCoordinatesRequired = activeDeliveryZones.length > 0 || Boolean(distancePlan);

  const refreshDeliveryQuote = async () => {
    if (!isAddressDelivery()) return { valid: true, changed: false, reason: '' };
    const rawLat = state.customer?.locationLat;
    const rawLng = state.customer?.locationLng;
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    const hasCoordinates = rawLat !== null && rawLat !== undefined && rawLat !== ''
      && rawLng !== null && rawLng !== undefined && rawLng !== ''
      && Number.isFinite(lat) && Number.isFinite(lng);
    if (!hasCoordinates) {
      const changed = !state.customer.deliveryPendingReview
        || Number(state.customer.deliveryFee || 0) !== 0
        || String(state.customer.deliveryZoneName || '') !== '';
      state.customer.deliveryPendingReview = deliveryCoordinatesRequired;
      state.customer.deliveryFee = 0;
      state.customer.deliveryZoneName = deliveryCoordinatesRequired ? 'Pendiente de validar' : '';
      state.customer.deliveryBranchId = null;
      state.customer.deliveryBranchName = '';
      return { valid: true, changed, pendingReview: deliveryCoordinatesRequired, reason: deliveryCoordinatesRequired ? 'missing_coordinates' : '' };
    }

    const previous = {
      fee: Number(state.customer.deliveryFee || 0),
      zoneName: String(state.customer.deliveryZoneName || ''),
      branchId: normalizeBranchId(state.customer.deliveryBranchId),
      branchName: String(state.customer.deliveryBranchName || ''),
      pendingReview: Boolean(state.customer.deliveryPendingReview),
    };
    const feeInfo = await resolveDeliveryFee(
      { lat, lng, label: state.customer.locationText || '' },
      state.customer.address || '',
      deliveryFeeRules,
      deliveryZones,
      distancePlan && withActiveBranches(distancePlan, await t.all('SELECT id, name FROM {s}.branches WHERE active = 1'))
    );
    state.customer.deliveryFee = Number(feeInfo.fee || 0);
    state.customer.deliveryZoneName = feeInfo.zoneName || '';
    state.customer.deliveryBranchId = normalizeBranchId(feeInfo.branchId);
    state.customer.deliveryBranchName = feeInfo.branchName || '';
    state.customer.locationResolved = feeInfo.resolvedLabel || '';

    // A location outside the configured polygons is still a valid customer
    // request. Leave the order in a reviewable state instead of forcing the
    // customer into an endless location loop.
    state.customer.deliveryPendingReview = deliveryCoordinatesRequired && !feeInfo.zoneName;
    if (state.customer.deliveryPendingReview) state.customer.deliveryZoneName = 'Pendiente de validar';
    const valid = true;
    const changed = previous.fee !== state.customer.deliveryFee
      || previous.zoneName !== state.customer.deliveryZoneName
      || previous.branchId !== state.customer.deliveryBranchId
      || previous.branchName !== state.customer.deliveryBranchName
      || previous.pendingReview !== Boolean(state.customer.deliveryPendingReview);
    return { valid, changed, pendingReview: Boolean(state.customer.deliveryPendingReview), reason: state.customer.deliveryPendingReview ? 'outside_delivery_zones' : '' };
  };

  const requestValidDeliveryLocation = (reason = 'missing_coordinates') => {
    if (reason === 'outside_delivery_zones') {
      // Fuera de una zona no significa que el cliente no pueda terminar.
      // Se registra el envío para revisión manual del restaurante.
      state.customer.deliveryPendingReview = true;
      state.customer.deliveryZoneName = 'Pendiente de validar';
      state.step = 'ask_reference';
      reply.messages = [
        businessType === 'grocery' ? 'La ubicación está fuera de las zonas configuradas. La tienda validará el servicio y su costo antes de enviarlo.' : 'La ubicación está fuera de las zonas configuradas. El restaurante validará el servicio y su costo antes de enviarlo.',
        '¿Alguna referencia de tu domicilio? (ejemplo: portón negro, casa esquina).',
      ];
      reply.options = [{ label: 'Omitir referencia', value: 'skip_reference' }];
      return;
    }
    state.step = 'ask_location_optional';
    reply.messages = [reason === 'outside_delivery_zones'
      ? 'La ubicación compartida está fuera de las zonas de entrega configuradas por el negocio. Comparte una ubicación dentro de la cobertura para continuar.'
      : 'Para calcular el servicio a domicilio, necesitamos tu ubicación exacta porque el negocio cobra el envío según sus zonas de entrega.'];
    reply.options = [{ label: '📍 Comparte tu ubicación', value: 'share_location' }];
  };

  const askCashChange = () => {
    const total = cartTotal(state.cart) + Number(state.customer?.deliveryFee || 0);
    state.step = 'ask_cash_change_choice';
    reply.messages.push(`El total de tu pedido es *${moneyWithCurrency(total, currency)}*.\n\n¿Pagarás exacto o ocupas vuelto (cambio)?`);
    reply.options = [
      { label: '💵 Sí, ocupo vuelto (cambio)', value: 'cash_change_needed' },
      { label: '✅ Pagaré exacto', value: 'cash_exact' },
    ];
  };

  const goToPaymentOrConfirm = () => {
    const chatPaymentOptions = isAddressDelivery()
      ? enabledPaymentOptions(chatPaymentDeliverySettings, customPaymentMethods)
      : enabledPaymentOptions(chatPaymentPickupSettings, customPaymentMethods);
    if (!chatPaymentOptions.length) {
      state.customer.paymentMethod = 'cash';
      state.customer.paymentMethodLabel = paymentMethodLabel('cash');
      delete state.customer.cashChangePreference;
      delete state.customer.cashTendered;
      askCashChange();
      return;
    }
    state.step = 'ask_payment_method';
    reply.messages.push(labels.askPayment);
    reply.options = chatPaymentOptions.map((opt) => ({ label: opt.label, value: opt.value }));
  };

  const receivingModeOptions = () => receivingModes.map((mode) => ({
    label: mode.label,
    value: `receiving_mode_${mode.id}`,
  }));

  const startReceivingMode = async (mode) => {
    const modeLabel = mode.label.replace(/^[^\p{L}\p{N}]+/u, '').trim() || mode.label;
    state.delivery = mode.id;
    state.receivingMode = { id: mode.id, label: modeLabel, behavior: mode.behavior };
    state.customer.receivingModeLabel = modeLabel;
    state.customer.receivingModeBehavior = mode.behavior;
    state.customer.branchId = null;
    state.customer.branchName = '';
    state.customer.branchAddress = '';
    state.customer.branchReference = '';
    state.customer.deliveryPendingReview = false;
    if (mode.behavior !== 'delivery') {
      state.customer.address = '';
      state.customer.neighborhood = '';
      state.customer.reference = '';
      state.customer.deliveryFee = 0;
      state.customer.deliveryZoneName = '';
      state.customer.deliveryBranchId = null;
      state.customer.deliveryBranchName = '';
      state.customer.locationLat = null;
      state.customer.locationLng = null;
      state.customer.locationText = '';
      state.customer.locationResolved = '';
    }
    if (mode.behavior === 'delivery') {
      if (runtime.whatsappBot) {
        state.step = 'ask_required_location';
        reply.messages = ['Comparte tu ubicación actual de WhatsApp para calcular el costo de entrega.'];
        reply.options = [{ label: '📍 Comparte tu ubicación', value: 'share_location' }];
        return;
      }
      state.step = 'ask_address';
      reply.messages = ['¿Cuál es tu *domicilio* de entrega? Incluye calle/edificio 📍'];
      if (locationEnabled || deliveryCoordinatesRequired) reply.options = [{ label: '📍 Comparte tu ubicación', value: 'share_location' }];
      return;
    }
    if (mode.behavior === 'branch') {
      const branches = await t.all('SELECT id, name, address, reference FROM {s}.branches WHERE active = 1 ORDER BY name');
      if (branches.length) {
        state.step = 'ask_branch';
        state.branchOptions = branches;
        reply.messages = [mode.id === 'comer_sucursal'
          ? '¿En qué sucursal deseas comer?'
          : `¿En qué sucursal usarás la modalidad “${modeLabel}”?`];
        reply.options = branches.map((branch) => ({ label: `🏪 ${branch.name}`, value: `branch_${branch.id}` }));
        return;
      }
    }
    goToPaymentOrConfirm();
  };

  const availableUpsellOffer = () => {
    if (!upsellEnabled || !upsellOffers.length) return null;
    const cartIds = new Set((state.cart || []).map((it) => Number(it.id)));
    const doneIds = new Set((state.upsellDoneOfferIds || []).map((id) => String(id)));

    for (const offer of upsellOffers) {
      if (doneIds.has(String(offer.id))) continue;
      const products = (offer.products || []).filter((p) => !cartIds.has(Number(p.id))).slice(0, 6);
      if (!products.length) continue;
      return { id: String(offer.id), question: offer.question, products };
    }
    return null;
  };

  const upsellOptions = (offer) => {
    const opts = (offer?.products || []).map((p) => ({
      label: `➕ ${p.name} (${money(p.price, currency)})`,
      value: `upsell_add|${offer.id}|${p.id}`,
    }));
    opts.push({ label: '➡️ Siguiente ofrecimiento', value: `upsell_next|${offer.id}` });
    opts.push({ label: '✅ Sería todo, gracias.', value: 'upsell_continue' });
    return opts;
  };

  const continueCustomerFlowCore = () => {
    if (runtime.whatsappBot) {
      state.step = 'ask_name';
      reply.messages = ['Para registrar tu pedido, ¿cuál es tu *nombre*?'];
      return;
    }
    const hasReturningData =
      Boolean(state.customer?.name) &&
      Boolean(state.customer?.phone) &&
      Boolean(state.receivingMode?.behavior || state.delivery) &&
      (!isAddressDelivery() || Boolean(state.customer?.address));

    if (hasReturningData) {
      reply.messages = ['Usaré tus datos guardados del último pedido para agilizar ✅'];
      goToPaymentOrConfirm();
      return;
    }

    const known = isWhatsappChannel ? state.knownProfile : null;
    if (known) {
      const greeting = `¡Qué gusto verte de nuevo${known.name ? `, *${known.name}*` : ''}! 🙌`;
      const pickupMode = receivingModes.find((mode) => mode.behavior === 'branch');
      if (known.lastMode === 'branch' && pickupMode && known.lastBranchId) {
        state.returningProfile = known;
        state.step = 'confirm_returning_address';
        reply.messages = [`${greeting}
La última vez recogiste en *${known.lastBranchName || 'nuestra sucursal'}*.

¿Quieres lo mismo en este pedido?`];
        reply.options = [
          { label: `✅ Sí, recoger en ${known.lastBranchName || 'la sucursal'}`.slice(0, 60), value: 'returning_pickup_same' },
          ...(known.hasDeliveryHistory && deliveryEnabled ? [{ label: '🚚 A mi último domicilio', value: 'returning_address_yes' }] : []),
          { label: '🔄 Cambiar sucursal o modalidad', value: 'returning_other_mode' },
        ];
        return;
      }
      if (known.hasDeliveryHistory && deliveryEnabled) {
        state.returningProfile = known;
        state.step = 'confirm_returning_address';
        reply.messages = [
          `${greeting}
Encontré tu último pedido a domicilio.`,
          `${returningAddressText(known)}

¿Lo enviamos a esta misma dirección?`,
        ];
        reply.options = [
          { label: '✅ Sí, usar este domicilio', value: 'returning_address_yes' },
          { label: '✏️ Capturar nueva dirección de entrega', value: 'returning_address_no' },
          { label: '🏪 Usar para recoger en sucursal', value: 'returning_address_pickup' },
        ];
        return;
      }
    }

    state.step = 'checkout_identity_choice';
    reply.messages = ['Antes de finalizar, ¿ya habías pedido con nosotros por este chatbot?'];
    reply.options = [
      { label: '🔁 Ya he pedido', value: 'returning_customer' },
      { label: '👤 Soy cliente nuevo', value: 'checkout_new_customer' },
    ];
  };

  const continueCheckoutFlowCore = () => {
    // Sin horario semanal no hay a qué hora programar: un día cerrado sólo se avisa.
    if (!businessHoursEnabled && closedToday) {
      state.step = 'start';
      reply.messages = [`${closedTodayText} Puedes seguir viendo el catálogo y pedir otro día.`];
      reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
      return;
    }
    if (businessHoursEnabled && !state.customer?.scheduledFor) {
      const status = businessStatusAt(businessHours, new Date(), timeZone, closedDays);
      if (!status.open) {
        if (!preordersEnabled) {
          state.step = 'start';
          reply.messages = [status.nextOpening
            ? `${closedTodayText || 'En este momento estamos cerrados.'} Nuestra próxima apertura es el *${formatBusinessDateTime(status.nextOpening, timeZone)}*.`
            : 'En este momento estamos cerrados y no hay una próxima apertura configurada.'];
          reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
          return;
        }
        state.step = 'ask_scheduled_order';
        state.nextBusinessOpening = status.nextOpening?.toISOString() || '';
        reply.messages = [status.nextOpening
          ? `${closedTodayText ? `${closedTodayText} Puedes` : 'En este momento estamos cerrados, pero puedes'} dejar tu pedido anticipado. La próxima apertura es el *${formatBusinessDateTime(status.nextOpening, timeZone)}*.`
          : 'En este momento estamos cerrados. Puedes indicar otro día y hora dentro del horario de atención.'];
        reply.options = [
          ...(status.nextOpening ? [{ label: '🕒 Próxima apertura', value: 'schedule_next_open' }] : []),
          { label: '📅 Elegir otro día y hora', value: 'schedule_custom' },
        ];
        return;
      }
    }
    continueCustomerFlowCore();
  };

  const continueCheckoutFlow = () => {
    const offerable = availableUpsellOffer();
    if (offerable) {
      state.step = 'upsell_offer';
      state.upsellCurrentOfferId = offerable.id;
      reply.messages = [offerable.question];
      reply.options = upsellOptions(offerable);
      return;
    }
    continueCheckoutFlowCore();
  };

  const markUpsellOfferDone = (offerId) => {
    if (!offerId) return;
    const done = new Set((state.upsellDoneOfferIds || []).map((id) => String(id)));
    done.add(String(offerId));
    state.upsellDoneOfferIds = [...done];
    if (String(state.upsellCurrentOfferId || '') === String(offerId)) {
      state.upsellCurrentOfferId = '';
    }
  };

  const showPostSendOptions = () => {
    state.step = 'start';
    if (!state.cart.length) {
      reply.messages.push(businessType === 'grocery' ? 'Tu carrito está vacío. ¿Deseas elegir artículos del catálogo?' : 'Tu carrito está vacío. ¿Deseas elegir productos del menú?');
      reply.options = [{ label: labels.browseButton || '📋 Ver menú', value: 'menu' }];
      return;
    }
    reply.messages.push('¿Deseas agregar más productos o finalizar tu pedido?');
    reply.options = [
      { label: '➕ Agregar otro', value: 'more_products' },
      { label: labels.cartButton, value: 'cart' },
      { label: labels.checkoutButton, value: 'checkout' },
    ];
  };

  const showConfirm = (...before) => {
    state.step = 'confirm';
    state.cart = priceCart(state.cart);
    reply.messages = [...before, confirmText(state, businessName, currency, labels)];
    reply.options = confirmOptions(labels);
    return finish();
  };
  if (benefitsOn && state.step === 'confirm' && lower === 'benefit_remove') {
    state.benefit = null;
    return showConfirm('Listo, tu beneficio queda guardado para otra compra.');
  }
  if (benefitsOn && state.step === 'confirm' && ['benefit_cashback', 'benefit_stamps'].includes(lower)) {
    const program = lower.slice('benefit_'.length);
    const member = await benefitMember();
    const found = member ? (await benefitsKit.redeemOptions(t, benefitsConfig, member, state.cart))[program] : null;
    if (!found?.discount) return showConfirm('Ese beneficio ya no está disponible para este pedido.');
    state.benefit = { program, memberId: Number(member.id), hash: benefitsKit.memberHash(state.customer.phone), balance: found.balance };
    return showConfirm(`✅ Aplicamos tu beneficio: ahorras *${money(found.discount, currency)}*.`);
  }
  if (benefitsOn && state.step === 'confirm' && lower === 'benefit_proof') {
    state.step = 'benefit_proof';
    reply.messages = ['Para cuidar tu saldo, escribe el *número de un pedido tuyo que ya recibiste*. Viene en tu ticket o en tu WhatsApp; por ejemplo: *125*.'];
    reply.options = [{ label: 'Continuar sin usarlos', value: 'benefit_skip' }];
    return finish();
  }
  if (benefitsOn && state.step === 'benefit_proof' && (lower === 'benefit_skip' || !machineCommand || /^\d+$/.test(input))) {
    if (lower === 'benefit_skip') return showConfirm();
    try {
      await benefitsKit.proveMember(t, benefitsConfig, state.customer.phone, input);
      state.benefitProof = benefitsKit.memberHash(state.customer.phone);
      return showConfirm('✅ ¡Eres tú! Estos son tus beneficios para este pedido.');
    } catch (error) {
      if (!error.status) throw error;
      reply.messages = [error.message];
      reply.options = [{ label: 'Continuar sin usarlos', value: 'benefit_skip' }];
      return finish();
    }
  }

  // Comandos globales
  if (state.step === 'order_complete' && !['start', 'hola', 'inicio'].includes(lower)) {
    reply.messages = ['¡Gracias! Tu pedido ya quedó registrado. Si deseas pedir otra vez, inicia un pedido nuevo.'];
    reply.options = [{ label: '🆕 Hacer otro pedido', value: 'start' }];
    return finish();
  }
  const formSteps = new Set(['ask_order_note_choice', 'ask_order_note_text', 'ask_scheduled_order', 'ask_scheduled_time', 'ask_scheduled_datetime', 'checkout_identity_choice', 'ask_returning_phone', 'confirm_returning_address', 'ask_name', 'ask_phone', 'ask_delivery', 'ask_branch', 'ask_required_location', 'ask_address', 'ask_address_after_location', 'ask_neighborhood', 'ask_location_optional', 'ask_reference', 'ask_payment_method', 'ask_cash_change_choice', 'ask_cash_payment_amount', 'confirm_edit_note_text', 'benefit_proof']);
  if (formSteps.has(state.step) && (lower === 'checkout' || NATURAL_FINISH_INTENTS.has(normalizeSearchText(input)))) {
    reply.messages = [state.lastPrompt || 'Para terminar, responde primero la pregunta actual.'];
    reply.options = state.lastOptions || [];
    return finish();
  }
  if (!input || lower === 'start' || lower === 'hola' || lower === 'inicio') {
    cancelPendingProductConfiguration(state);
    state.step = 'start';
    state.returningProfile = null;
    delete state.customer.scheduledFor;
    delete state.customer.scheduledForLabel;
    delete state.nextBusinessOpening;
    delete state.scheduledDateKey;
    delete state.scheduledDateLabel;
    state.aiHistory = [];
    resetUpsellProgress();
    const defaultWelcome = typeof labels.welcomeDefault === 'function'
      ? labels.welcomeDefault(businessName)
      : `¡Hola! Bienvenido a ${businessName} 👋`;
    reply.messages = [runtime.welcomeMessage || await getSetting(t, 'welcome_message', defaultWelcome)];
    if (businessHoursEnabled) {
      const status = businessStatusAt(businessHours, new Date(), timeZone, closedDays);
      if (status.open) reply.messages.push('🟢 En este momento estamos abiertos.');
      else if (status.nextOpening) {
        reply.messages.push(`🔴 En este momento estamos cerrados. Próxima apertura: *${formatBusinessDateTime(status.nextOpening, timeZone)}*.${preordersEnabled ? ' Puedes armar tu pedido y programarlo.' : ''}`);
      } else {
        reply.messages.push('🔴 En este momento estamos cerrados.');
      }
      if (closedToday) reply.messages.push(`📅 ${closedTodayText}`);
    } else if (closedToday) reply.messages.push(`🔴 ${closedTodayText}`);
    reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
    return finish();
  }
  if (lower.startsWith('info_')) {
    const selectedId = String(lower.slice('info_'.length)).trim();
    const selected = chatbotInfoOptions.find((item) => String(item.id) === selectedId);
    if (!selected) {
      reply.messages = ['Esa opción ya no está disponible.'];
      reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
      return finish();
    }
    if (selected.message) reply.messages.push(selected.message);
    if (selected.url) reply.messages.push(`🔗 ${selected.url}`);
    reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
    return finish();
  }
  if (lower === 'returning_customer') {
    if (!deliveryEnabled) {
      reply.messages = [businessType === 'grocery' ? 'En este momento la tienda no tiene entregas a domicilio activas. Puedes comprar normalmente desde el catálogo.' : 'En este momento el negocio no tiene entregas a domicilio activas, así que no puedo recuperar dirección automática. Puedes pedir normalmente desde el menú.'];
      reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
      return finish();
    }
    state.step = 'ask_returning_phone';
    reply.messages = ['¡Claro! Si ya has pedido, escribe tu *número de teléfono* para buscar tu última dirección a domicilio 📱'];
    return finish();
  }
  if (lower === 'menu' || lower === 'menú') {
    cancelPendingProductConfiguration(state);
    Object.assign(reply, await showMenu(t, state, labels, activeChatbotPromotions, showFullMenu, catalogSortMode));
    return finish();
  }
  const productPageMatch = lower.match(/^prods_page_(\d+)$/);
  if (productPageMatch && ['choosing_product', 'start'].includes(state.step) && state.currentCategoryId !== undefined) {
    // Paginación de catálogos largos para WhatsApp (las listas nativas admiten 10 filas).
    Object.assign(reply, await showProducts(t, state, state.currentCategoryId, labels, {
      promotionsOnly: state.browseMode === 'promotions',
      activePromotions: activeChatbotPromotions,
    }));
    reply.productPage = Math.max(1, Number(productPageMatch[1]));
    return finish();
  }
  if (lower === 'more_products' || lower === 'add_more_products') {
    // "Agregar otro" vuelve a todas las categorías para elegir de la misma u otra.
    cancelPendingProductConfiguration(state);
    state.browseMode = 'menu';
    Object.assign(reply, await showMenu(t, state, labels, activeChatbotPromotions, showFullMenu, catalogSortMode));
    return finish();
  }
  if (state.step === 'ask_scheduled_order') {
    if (lower === 'schedule_next_open' && state.nextBusinessOpening) {
      const nextOpening = new Date(state.nextBusinessOpening);
      if (nextOpening.getTime() > Date.now() && validateScheduledDate(businessHours, nextOpening, timeZone, closedDays).valid) {
        state.scheduledDateKey = businessDateKey(nextOpening, timeZone);
        state.scheduledDateLabel = formatBusinessDate(nextOpening, timeZone);
        state.step = 'ask_scheduled_time';
        delete state.nextBusinessOpening;
        reply.messages = [selectedDatePrompt(state.scheduledDateKey, state.scheduledDateLabel)];
        return finish();
      }
    }
    if (lower === 'schedule_custom') {
      state.step = 'ask_scheduled_datetime';
      delete state.scheduledDateKey;
      delete state.scheduledDateLabel;
      reply.messages = [customSchedulePrompt()];
      return finish();
    }
    const parsed = parseRequestedDateTime(input, new Date(), timeZone);
    if (!parsed.error) {
      const availability = validateScheduledDate(businessHours, parsed.date, timeZone, closedDays);
      if (availability.valid) {
        state.customer.scheduledFor = parsed.date.toISOString();
        state.customer.scheduledForLabel = formatBusinessDateTime(parsed.date, timeZone);
        delete state.nextBusinessOpening;
        delete state.scheduledDateKey;
        delete state.scheduledDateLabel;
        reply.messages = [`Perfecto. Prepararemos tu pedido para el *${state.customer.scheduledForLabel}*.`];
        continueCustomerFlowCore();
        return finish();
      }
      reply.messages = [`${availability.error} ${customSchedulePrompt()}`];
      return finish();
    }
    reply.messages = ['Elige la próxima apertura o indica que deseas otro día y hora.'];
    reply.options = [
      ...(state.nextBusinessOpening ? [{ label: '🕒 Próxima apertura', value: 'schedule_next_open' }] : []),
      { label: '📅 Elegir otro día y hora', value: 'schedule_custom' },
    ];
    return finish();
  }
  if (state.step === 'ask_scheduled_time' && state.scheduledDateKey) {
    const parsed = parseRequestedDateTime(input, new Date(), timeZone, { fixedDateKey: state.scheduledDateKey });
    if (parsed.error) {
      reply.messages = [parsed.error, selectedDatePrompt(state.scheduledDateKey, state.scheduledDateLabel)];
      return finish();
    }
    const availability = validateScheduledDate(businessHours, parsed.date, timeZone, closedDays);
    if (!availability.valid) {
      reply.messages = [`${availability.error} ${selectedDatePrompt(state.scheduledDateKey, state.scheduledDateLabel)}`];
      return finish();
    }
    state.customer.scheduledFor = parsed.date.toISOString();
    state.customer.scheduledForLabel = formatBusinessDateTime(parsed.date, timeZone);
    delete state.scheduledDateKey;
    delete state.scheduledDateLabel;
    reply.messages = [`Perfecto. Prepararemos tu pedido para el *${state.customer.scheduledForLabel}*.`];
    continueCustomerFlowCore();
    return finish();
  }
  if (state.step === 'ask_scheduled_datetime') {
    const parsed = parseRequestedDateTime(input, new Date(), timeZone);
    if (parsed.error) {
      reply.messages = [`${parsed.error} ${customSchedulePrompt()}`];
      return finish();
    }
    const availability = validateScheduledDate(businessHours, parsed.date, timeZone, closedDays);
    if (!availability.valid) {
      reply.messages = [`${availability.error} ${customSchedulePrompt()}`];
      return finish();
    }
    state.customer.scheduledFor = parsed.date.toISOString();
    state.customer.scheduledForLabel = formatBusinessDateTime(parsed.date, timeZone);
    delete state.nextBusinessOpening;
    delete state.scheduledDateKey;
    delete state.scheduledDateLabel;
    reply.messages = [`Perfecto. Prepararemos tu pedido para el *${state.customer.scheduledForLabel}*.`];
    continueCustomerFlowCore();
    return finish();
  }
  if (lower === 'promotions' || lower === 'promociones' || lower === 'promoción' || lower === 'promocion') {
    cancelPendingProductConfiguration(state);
    Object.assign(reply, await showPromotions(t, state, labels, activeChatbotPromotions));
    return finish();
  }
  if (lower === 'cart' || lower === 'carrito') {
    reply.messages = [cartSummary(state.cart, currency, labels)];
    reply.editCart = state.cart.length > 0;
    reply.options = state.cart.length
      ? [
          { label: labels.checkoutButton, value: 'checkout' },
          { label: '➕ Agregar más', value: 'menu' },
          { label: '🗑️ Vaciar carrito', value: 'clear_cart' },
        ]
      : [{ label: labels.browseButton, value: 'menu' }];
    return finish();
  }
  if (lower === 'confirm_edit_cart' && state.step === 'confirm') {
    reply.messages = ['Puedes cambiar la cantidad de cada producto o quitarlo antes de confirmar.'];
    reply.editCart = true;
    reply.options = [
      { label: '➕ Agregar productos', value: 'menu' },
      { label: '⬅️ Volver a confirmar', value: 'review_order' },
    ];
    return finish();
  }
  if (lower === 'review_order' && state.cart.length && state.customer?.name && state.customer?.phone) {
    state.step = 'confirm';
    reply.messages = [confirmText(state, businessName, currency, labels)];
    reply.options = confirmOptions(labels);
    return finish();
  }
  if (lower.startsWith('cart_line_')) {
    const match = /^cart_line_(\d+)_(\d+)$/.exec(lower);
    const index = match ? Number(match[1]) : -1;
    const qty = match ? Number(match[2]) : -1;
    if (index < 0 || index >= state.cart.length || !Number.isInteger(qty) || qty < 0 || qty > 50) {
      reply.messages = ['No pude aplicar ese cambio. Abre el carrito e inténtalo otra vez.'];
      reply.options = [{ label: labels.cartButton, value: 'cart' }];
      return finish();
    }
    const name = state.cart[index].name;
    if (qty === 0) state.cart.splice(index, 1);
    else state.cart[index].qty = qty;
    cancelPendingProductConfiguration(state);
    resetUpsellProgress();
    if (state.step === 'confirm' && state.cart.length) {
      reply.messages = [`✅ ${qty ? `Ahora llevas ${qty}x ${name}.` : `Quité ${name} del pedido.`}`, confirmText(state, businessName, currency, labels)];
      reply.options = confirmOptions(labels);
    } else {
      state.step = 'start';
      reply.messages = [`✅ ${qty ? `Ahora llevas ${qty}x ${name}.` : `Quité ${name} del pedido.`}`, cartSummary(state.cart, currency, labels)];
      showPostSendOptions();
    }
    reply.editCart = state.cart.length > 0;
    return finish();
  }
  if (lower === 'clear_cart') {
    cancelPendingProductConfiguration(state);
    state.cart = [];
    state.step = 'start';
    resetUpsellProgress();
    reply.messages = ['Listo, vacié tu carrito. ¿Empezamos de nuevo? 😊'];
    reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
    return finish();
  }

  // Selección de categoría
  if (lower.startsWith('cat_')) {
    Object.assign(reply, await showProducts(t, state, Number(lower.slice(4)), labels, { activePromotions: activeChatbotPromotions }));
    return finish();
  }
  if (lower.startsWith('promo_cat_')) {
    const selectedCategory = lower.slice('promo_cat_'.length);
    Object.assign(reply, await showProducts(t, state, selectedCategory === 'all' ? null : Number(selectedCategory), labels, { promotionsOnly: true, activePromotions: activeChatbotPromotions }));
    return finish();
  }

  // Selección de producto
  if (lower.startsWith('prod_apply_')) {
    const raw = lower.slice('prod_apply_'.length).trim();
    const parts = raw ? raw.split(',').filter(Boolean) : [];
    const parsed = parts
      .map((part) => {
        const [idStr, qtyStr] = part.split('-');
        return { id: Number(idStr), qty: Number(qtyStr) };
      })
      .filter((it) => Number.isFinite(it.id) && Number.isFinite(it.qty) && it.qty >= 0 && it.qty <= 50)
      .map((it) => ({ id: it.id, qty: Math.floor(it.qty) }));

    if (parsed.length) {
      const resolvedItems = [];
      const configurableItems = [];
      for (const item of parsed) {
        const cfg = await loadProductConfig(t, item.id);
        if (!cfg) continue;
        resolvedItems.push({ item, cfg });
        if (item.qty > 0 && (cfg.hasVariants || cfg.hasModifiers)) configurableItems.push({ item, cfg });
      }

      const lines = [];
      for (const { item, cfg } of resolvedItems) {
        const existing = state.cart.find((it) => Number(it.id) === Number(cfg.id) && !it._cartKey);
        if (item.qty <= 0) {
          state.cart = state.cart.filter((it) => Number(it.id) !== Number(cfg.id));
          lines.push(`• Quitado: *${cfg.name}*`);
        } else if (!cfg.hasVariants && !cfg.hasModifiers) {
          if (existing) existing.qty = item.qty;
          else state.cart.push({ id: cfg.id, name: cfg.name, price: cfg.price, qty: item.qty, ...productTaxLineSnapshot(cfg.price, cfg), ...promotionLineSnapshot(cfg) });
          lines.push(`• *${item.qty}x ${cfg.name}* = *${money(cartLineTotal({ ...cfg, qty: item.qty, ...promotionLineSnapshot(cfg) }), currency)}*`);
        }
      }

      resetUpsellProgress();

      if (configurableItems.length) {
        state.pendingConfigurationQueue = configurableItems.map(({ item }) => ({
          productId: item.id,
          qty: item.qty,
        }));
        state.pendingConfigurationTotal = configurableItems.length;
        state.pendingConfigurationCurrent = 0;
        return presentNextQueuedProductConfiguration(state, reply, currency, t, finish, labels);
      }

      state.step = 'start';
      const summary = cartSummary(state.cart, currency, labels);
      reply.messages = [
        lines.length
          ? `✅ Productos agregados a tu pedido:\n${lines.join('\n')}`
          : 'No se pudo aplicar la selección.',
        summary,
      ];
      showPostSendOptions();
      return finish();
    }
  }

  if (lower.startsWith('prod_set_')) {
    const parts = lower.split('_');
    const id = Number(parts[2]);
    const qty = Number(parts[3]);
    if (Number.isFinite(id) && Number.isFinite(qty) && qty >= 0 && qty <= 50) {
      const cfg = await loadProductConfig(t, id);
      const prod = cfg;
      if (prod) {
        if ((cfg.hasVariants || cfg.hasModifiers) && Math.floor(qty) > 0) {
          clearPendingConfigurationQueue(state);
          setPendingProductConfiguration(state, cfg, Math.floor(qty));
          if (cfg.hasVariants) {
            state.step = 'choosing_variant';
            reply.messages = [`¿Cómo lo quieres? Elige una opción de *${cfg.name}* para ${state.pendingAddQty} unidad(es):`];
            reply.options = cfg.variants.map((v) => ({ label: `${v.name} — ${money(v.price, currency)}`, value: `variant_${v.id}` }));
            return finish();
          }
          state.step = 'choosing_modifiers';
          return replyNextModifierGroup(state, reply, currency, t, finish);
        }

        const existing = state.cart.find((it) => it.id === prod.id);
        const finalQty = Math.floor(qty);
        if (finalQty <= 0) {
          state.cart = state.cart.filter((it) => it.id !== prod.id);
        } else if (existing) {
          existing.qty = finalQty;
        } else {
          state.cart.push({ id: prod.id, name: prod.name, price: prod.price, qty: finalQty, ...productTaxLineSnapshot(prod.price, prod), ...promotionLineSnapshot(prod) });
        }

        resetUpsellProgress();

        state.step = 'start';
        const lineTotal = money(cartLineTotal({ ...prod, qty: Math.max(1, finalQty), ...promotionLineSnapshot(prod) }), currency);
        if (finalQty <= 0) {
          reply.messages = [`🗑️ Quité *${prod.name}* de tu pedido.`, cartSummary(state.cart, currency, labels)];
          showPostSendOptions();
        } else {
          reply.messages = [`✅ Agregado a tu pedido: *${finalQty}x ${prod.name}* = *${lineTotal}*.`, cartSummary(state.cart, currency, labels)];
          showPostSendOptions();
        }
        return finish();
      }
    }
  }

  if (state.step === 'ask_order_note_after_send_choice') {
    if (lower === 'order_note_yes') {
      state.step = 'ask_order_note_after_send_text';
      reply.messages = ['Perfecto, escribe tus instrucciones para tu pedido (Ej. salsa de soya, salsa agridulce...).'];
      reply.options = [{ label: 'Omitir nota', value: 'order_note_skip' }];
      return finish();
    }
    if (lower === 'order_note_no') {
      state.customer.orderNote = '';
      reply.messages = ['Listo, continuamos sin nota.'];
      showPostSendOptions();
      return finish();
    }
    reply.messages = ['Elige una opción para continuar:'];
    reply.options = [
      { label: '✅ Sí', value: 'order_note_yes' },
      { label: '❌ No', value: 'order_note_no' },
    ];
    return finish();
  }

  if (state.step === 'ask_order_note_after_send_text') {
    if (lower === 'order_note_skip') {
      state.customer.orderNote = '';
      state.step = 'start';
      reply.messages = ['Listo, continuamos sin nota.'];
      showPostSendOptions();
      return finish();
    }

    const note = String(input || '').trim();
    if (note.length < 3) {
      reply.messages = ['Escribe una instrucción más clara o toca "Omitir nota".'];
      reply.options = [{ label: 'Omitir nota', value: 'order_note_skip' }];
      return finish();
    }

    state.customer.orderNote = note.slice(0, 220);
    state.step = 'start';
    reply.messages = [`✅ Nota agregada: ${state.customer.orderNote}`, cartSummary(state.cart, currency, labels)];
    showPostSendOptions();
    return finish();
  }

  if (lower.startsWith('prod_dec_')) {
    const id = Number(lower.slice('prod_dec_'.length));
    if (Number.isFinite(id)) {
      const existing = state.cart.find((it) => it.id === id);
      if (existing) {
        existing.qty -= 1;
        if (existing.qty <= 0) {
          state.cart = state.cart.filter((it) => it.id !== id);
        }
      }
      resetUpsellProgress();
      state.step = 'choosing_product';
      Object.assign(reply, await showProducts(t, state, state.currentCategoryId, labels, {
        promotionsOnly: state.browseMode === 'promotions',
        activePromotions: activeChatbotPromotions,
      }));
      return finish();
    }
  }

  if (lower.startsWith('prod_')) {
    const prod = await loadProductConfig(t, Number(lower.slice(5)));
    if (prod) {
      const hasVariants = prod.hasVariants;
      const hasModifiers = prod.hasModifiers;

      if (hasVariants || hasModifiers) {
        clearPendingConfigurationQueue(state);
        setPendingProductConfiguration(state, prod, 1);

        if (hasVariants) {
          state.step = 'choosing_variant';
          const varOptions = prod.variants.map((v) => ({ label: `${v.name} — ${money(v.price, currency)}`, value: `variant_${v.id}` }));
          reply.messages = [`¿Cómo lo quieres? Elige una opción de *${prod.name}*:`];
          reply.options = varOptions;
          return finish();
        }
        // No variants, go straight to modifiers
        state.step = 'choosing_modifiers';
        return replyNextModifierGroup(state, reply, currency, t, finish);
      }

      const existing = state.cart.find((it) => it.id === prod.id && !it._cartKey);
      if (existing) existing.qty += 1;
      else state.cart.push({ id: prod.id, name: prod.name, price: prod.price, qty: 1, ...productTaxLineSnapshot(prod.price, prod), ...promotionLineSnapshot(prod) });
      resetUpsellProgress();

      const currentQty = state.cart.find((it) => it.id === prod.id && !it._cartKey)?.qty || 0;
      reply.messages = [
        `✅ Llevas *${currentQty}x ${prod.name}* en tu pedido.`,
        cartSummary(state.cart, currency, labels),
      ];
      showPostSendOptions();
      return finish();
    }
  }

  // Elegir variante
  if (state.step === 'choosing_variant' && lower.startsWith('variant_')) {
    const variantId = Number(lower.slice('variant_'.length));
    const prod = state.pendingProduct;
    if (prod) {
      const variant = prod.variants.find((v) => v.id === variantId);
      if (variant) {
        state.pendingVariantId = variantId;
        state.pendingVariantName = variant.name;
        state.pendingVariantPrice = variant.price;
        if (prod.groups && prod.groups.length > 0) {
          state.pendingModifierGroupIndex = 0;
          state.step = 'choosing_modifiers';
          return replyNextModifierGroup(state, reply, currency, t, finish);
        }
        // No modifiers — add to cart
        return finishPendingProductConfiguration(state, reply, currency, t, finish, labels);
      }
    }
    reply.messages = ['Por favor elige una de las opciones disponibles.'];
    return finish();
  }

  // Elegir modificadores
  if (state.step === 'choosing_modifiers') {
    const prod = state.pendingProduct;
    if (!prod) {
      state.step = 'start';
      return finish();
    }
    const groups = prod.groups || [];
    const gi = state.pendingModifierGroupIndex || 0;
    const group = groups[gi];
    if (!group) {
      return finishPendingProductConfiguration(state, reply, currency, t, finish, labels);
    }

    if (lower.startsWith('mod_opt_')) {
      const optId = Number(lower.slice('mod_opt_'.length));
      const result = toggleModifierOptionSelection(state, group, optId);
      if (!result.valid) {
        reply.messages = [`Esa opción ya no está disponible en *${group.name}*.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true);
      }
      if (result.reachedMax) {
        state.pendingModifierGroupIndex = gi + 1;
        return replyNextModifierGroup(state, reply, currency, t, finish);
      }
      if (result.selected.length >= result.max) {
        reply.messages = [`Ya llegaste al máximo (${result.max}) en *${group.name}*. Desmarca una opción o confirma.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true);
      }
      return replyNextModifierGroup(state, reply, currency, t, finish, true, labels, true);
    }

    if (lower.startsWith('mod_apply_')) {
      const rawIds = lower.slice('mod_apply_'.length).trim();
      const requestedIds = [...new Set(rawIds.split(',').filter(Boolean).map(Number))];
      const validOptions = new Map((group.options || []).map((option) => [Number(option.id), option]));
      const min = Math.max(0, Number(group.min_selections) || 0);
      const max = Math.max(1, Number(group.max_selections) || 1);

      if (requestedIds.some((id) => !Number.isFinite(id) || !validOptions.has(id))) {
        reply.messages = [`Una de las opciones ya no está disponible en *${group.name}*. Vuelve a elegir.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true, labels);
      }
      if (requestedIds.length < min) {
        reply.messages = [`Selecciona al menos ${min} opción${min === 1 ? '' : 'es'} de *${group.name}* para continuar.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true, labels);
      }
      if (requestedIds.length > max) {
        reply.messages = [`Puedes seleccionar máximo ${max} opción${max === 1 ? '' : 'es'} de *${group.name}*.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true, labels);
      }

      state.pendingModifiers[group.id] = requestedIds.map((id) => validOptions.get(id).id);
      state.pendingModifierGroupIndex = gi + 1;
      return replyNextModifierGroup(state, reply, currency, t, finish, false, labels);
    }

    if (lower === 'mod_clear') {
      state.pendingModifiers[group.id] = [];
      reply.messages = [`Limpié tu selección en *${group.name}*.`];
      return replyNextModifierGroup(state, reply, currency, t, finish, true);
    }

    if (lower === 'mod_next') {
      const sel = state.pendingModifiers[group.id] || [];
      if (group.min_selections > 0 && sel.length < group.min_selections) {
        reply.messages = [`Por favor selecciona al menos ${group.min_selections} opción de *${group.name}*.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true);
      }
      state.pendingModifierGroupIndex = gi + 1;
      return replyNextModifierGroup(state, reply, currency, t, finish);
    }

    if (lower === 'mod_skip') {
      if (group.min_selections > 0) {
        reply.messages = [`La sección *${group.name}* es obligatoria. Por favor elige al menos una opción.`];
        return replyNextModifierGroup(state, reply, currency, t, finish, true);
      }
      state.pendingModifierGroupIndex = gi + 1;
      return replyNextModifierGroup(state, reply, currency, t, finish);
    }
  }

  // Cantidad
  if (state.step === 'awaiting_qty') {
    const qty = lower.startsWith('qty_') ? Number(lower.slice(4)) : parseInt(input, 10);
    if (qty > 0 && qty <= 50 && state.pendingProduct) {
      const existing = state.cart.find((it) => it.id === state.pendingProduct.id);
      if (existing) existing.qty += qty;
      else state.cart.push({ ...state.pendingProduct, qty, ...productTaxLineSnapshot(state.pendingProduct.price, state.pendingProduct), ...promotionLineSnapshot(state.pendingProduct) });
      resetUpsellProgress();
      const name = state.pendingProduct.name;
      state.pendingProduct = null;
      reply.messages = [`¡Agregado! ${qty}x *${name}* 🎉\n\n${cartSummary(state.cart, currency, labels)}`];
      showPostSendOptions();
      return finish();
    }
    reply.messages = ['Puedes tocar el botón + del producto para agregar más unidades, o elegir "➕ Agregar más".'];
    showPostSendOptions();
    return finish();
  }

  if (state.step === 'ask_returning_phone') {
    const profile = await findReturningCustomerByPhone(t, input);
    if (!profile) {
      reply.messages = ['No encontré pedidos previos con ese teléfono. Verifica el número o continúa como cliente nuevo.'];
      reply.options = [
        { label: '🔁 Intentar de nuevo', value: 'returning_customer' },
        { label: labels.browseButton || '📋 Ver menú', value: 'menu' },
      ];
      state.step = 'start';
      return finish();
    }

    if (!profile.hasDeliveryHistory) {
      state.returningProfile = null;
      state.customer.name = profile.name || state.customer.name || '';
      state.customer.phone = String(profile.phone || input).replace(/\D/g, '') || state.customer.phone || '';
      reply.messages = [
        `Encontré tus pedidos anteriores, *${profile.name || 'cliente'}* 🙌`,
        'Conservaré tu nombre y teléfono. Como aún no tienes un domicilio guardado, te pediré los datos necesarios para este pedido.',
      ];
      if (receivingModes.length > 1) {
        state.step = 'ask_delivery';
        reply.messages.push(labels.askDeliveryMode || '¿Cómo quieres recibir tu pedido?');
        reply.options = receivingModeOptions();
      } else if (receivingModes.length === 1) {
        await startReceivingMode(receivingModes[0]);
      } else {
        state.step = 'ask_delivery';
        reply.messages.push('El negocio no tiene modalidades activas para recibir pedidos. Intenta nuevamente más tarde.');
      }
      return finish();
    }

    state.returningProfile = profile;
    state.step = 'confirm_returning_address';
    reply.messages = [
      `Encontré tu último pedido, *${profile.name || 'cliente'}* 🙌`,
      `${returningAddressText(profile)}\n\n¿Esta es tu dirección para este nuevo pedido?`,
    ];
    reply.options = [
      { label: '✅ Sí, usar este domicilio', value: 'returning_address_yes' },
      { label: '✏️ Capturar nueva dirección de entrega', value: 'returning_address_no' },
      { label: '🏪 Usar para recoger en sucursal', value: 'returning_address_pickup' },
    ];
    return finish();
  }

  if (state.step === 'confirm_returning_address') {
    if (lower === 'returning_address_yes') {
      const p = state.returningProfile || {};
      state.customer.name = p.name || state.customer.name || '';
      state.customer.phone = String(p.phone || '').replace(/\D/g, '') || state.customer.phone || '';
      state.customer.address = p.address || p.locationText || '';
      state.customer.neighborhood = p.neighborhood || '';
      state.customer.locationLat = p.locationLat;
      state.customer.locationLng = p.locationLng;
      state.customer.locationText = p.locationText || '';
      state.customer.locationResolved = p.locationResolved || '';
      state.customer.deliveryFee = Number(p.deliveryFee || 0);
      state.customer.deliveryZoneName = p.deliveryZoneName || '';
      state.customer.deliveryBranchId = Number.isFinite(Number(p.deliveryBranchId)) ? Number(p.deliveryBranchId) : null;
      state.customer.deliveryBranchName = p.deliveryBranchName || '';
      state.customer.reference = p.reference || '';
      state.delivery = 'domicilio';
      state.receivingMode = { id: 'domicilio', label: 'A domicilio', behavior: 'delivery' };
      state.customer.receivingModeLabel = state.receivingMode.label;
      state.customer.receivingModeBehavior = 'delivery';
      const deliveryQuote = await refreshDeliveryQuote();
      if (!deliveryQuote.valid) {
        requestValidDeliveryLocation(deliveryQuote.reason);
        return finish();
      }
      if (state.cart.length) {
        reply.messages = ['¡Perfecto! Ya usaré tus mismos datos de ubicación para este pedido 🚀'];
        goToPaymentOrConfirm();
      } else {
        state.step = 'start';
        const quickMessages = ['¡Perfecto! Ya usaré tus mismos datos de ubicación para este pedido 🚀', businessType === 'grocery' ? 'Ahora elige artículos del catálogo y será más rápido.' : 'Ahora solo elige del menú y será más rápido.'];
        const menuReply = await showMenu(t, state, labels, null, showFullMenu, catalogSortMode);
        Object.assign(reply, menuReply);
        reply.messages = [...quickMessages, ...(menuReply.messages || [])];
      }
      return finish();
    }

    if (lower === 'returning_pickup_same') {
      const p = state.returningProfile || {};
      const branches = await t.all('SELECT id, name, address, reference FROM {s}.branches WHERE active = 1 ORDER BY name');
      const branch = branches.find((b) => Number(b.id) === Number(p.lastBranchId));
      const mode = receivingModes.find((m) => m.id === p.lastModeId && m.behavior === 'branch') || receivingModes.find((m) => m.behavior === 'branch');
      if (!branch || !mode) {
        reply.messages = ['Esa sucursal ya no está disponible. Elige cómo quieres recibir tu pedido:'];
        state.step = 'ask_delivery';
        reply.options = receivingModeOptions();
        return finish();
      }
      state.customer.name = p.name || state.customer.name || '';
      state.customer.phone = String(p.phone || '').replace(/\D/g, '') || state.customer.phone || '';
      await startReceivingMode(mode);
      state.returningProfile = null;
      state.customer.branchId = branch.id;
      state.customer.branchName = branch.name;
      state.customer.branchAddress = branch.address;
      state.customer.branchReference = branch.reference;
      reply.messages = [`Perfecto, ${mode.id === 'comer_sucursal' ? 'comerás' : 'te atenderemos'} en *${branch.name}* ✅
${branch.address || ''}${branch.reference ? `
Referencia: ${branch.reference}` : ''}`.trim()];
      reply.options = [];
      goToPaymentOrConfirm();
      return finish();
    }

    if (lower === 'returning_other_mode') {
      const p = state.returningProfile || {};
      state.customer.name = p.name || state.customer.name || '';
      state.customer.phone = String(p.phone || '').replace(/\D/g, '') || state.customer.phone || '';
      state.returningProfile = null;
      state.step = 'ask_delivery';
      reply.messages = [labels.askDeliveryMode || '¿Cómo quieres recibir tu pedido?'];
      reply.options = receivingModeOptions();
      return finish();
    }

    if (lower === 'returning_address_no') {
      const p = state.returningProfile || {};
      // El cliente ya fue identificado por su teléfono y por su pedido previo.
      // Al capturar otra dirección no debemos volver a pedir nombre ni teléfono.
      state.customer.name = p.name || state.customer.name || '';
      state.customer.phone = String(p.phone || '').replace(/\D/g, '') || state.customer.phone || '';
      state.delivery = 'domicilio';
      state.receivingMode = { id: 'domicilio', label: 'A domicilio', behavior: 'delivery' };
      state.customer.receivingModeLabel = state.receivingMode.label;
      state.customer.receivingModeBehavior = 'delivery';
      state.customer.address = '';
      state.customer.neighborhood = '';
      state.customer.reference = '';
      state.customer.locationLat = null;
      state.customer.locationLng = null;
      state.customer.locationText = '';
      state.customer.locationResolved = '';
      state.customer.deliveryFee = 0;
      state.customer.deliveryZoneName = '';
      state.customer.deliveryPendingReview = false;
      state.customer.deliveryBranchId = null;
      state.customer.deliveryBranchName = '';
      state.returningProfile = null;
      state.step = 'ask_address';
      reply.messages = ['Perfecto. Conservamos tu nombre y teléfono. Comparte tu nueva ubicación y después indícame el domicilio de entrega. 📍'];
      if (locationEnabled || deliveryCoordinatesRequired) reply.options = [{ label: '📍 Comparte tu ubicación', value: 'share_location' }];
      return finish();
    }

    if (lower === 'returning_address_pickup') {
      if (!pickupEnabled) {
        reply.messages = ['En este momento solo está activa la entrega a domicilio. ¿Deseas usar la dirección guardada?'];
        reply.options = [
          { label: '✅ Sí, usar este domicilio', value: 'returning_address_yes' },
          { label: '✏️ Capturar nueva dirección de entrega', value: 'returning_address_no' },
        ];
        return finish();
      }

      const p = state.returningProfile || {};
      state.customer.name = p.name || state.customer.name || '';
      state.customer.phone = String(p.phone || '').replace(/\D/g, '') || state.customer.phone || '';
      state.delivery = 'recoger';
      state.receivingMode = { id: 'recoger', label: 'Recoger en sucursal', behavior: 'branch' };
      state.customer.receivingModeLabel = state.receivingMode.label;
      state.customer.receivingModeBehavior = 'branch';
      state.customer.address = '';
      state.customer.neighborhood = '';
      state.customer.locationLat = null;
      state.customer.locationLng = null;
      state.customer.locationText = '';
      state.customer.locationResolved = '';
      state.customer.deliveryFee = 0;
      state.customer.deliveryZoneName = '';
      state.customer.deliveryPendingReview = false;
      state.customer.deliveryBranchId = null;
      state.customer.deliveryBranchName = '';
      state.customer.reference = '';

      const branches = await t.all('SELECT id, name, address, reference FROM {s}.branches WHERE active = 1 ORDER BY name');
      if (branches.length) {
        state.step = 'ask_branch';
        state.branchOptions = branches;
        reply.messages = ['Perfecto, usaremos tus datos y ahora elige la sucursal para recoger 🏪'];
        reply.options = branches.map((b) => ({ label: `🏪 ${b.name}`, value: `branch_${b.id}` }));
        return finish();
      }

      state.step = locationEnabled ? 'ask_location_optional' : 'confirm';
      if (locationEnabled) {
        reply.messages = ['Perfecto, no hay sucursales configuradas. ¿Quieres compartir tu ubicación para ubicarte más fácil? (Opcional)'];
        reply.options = [
          { label: '📍 Comparte tu ubicación', value: 'share_location' },
          { label: 'Omitir', value: 'skip_location' },
        ];
      } else {
        goToPaymentOrConfirm();
      }
      return finish();
    }

    reply.messages = ['Confírmame si usarás la misma dirección del último pedido:'];
    reply.options = [
      { label: '✅ Sí, usar este domicilio', value: 'returning_address_yes' },
      { label: '✏️ Capturar nueva dirección de entrega', value: 'returning_address_no' },
      { label: '🏪 Usar para recoger en sucursal', value: 'returning_address_pickup' },
    ];
    return finish();
  }

  // Checkout
  if (checkoutRequested) {
    if (state.pendingProduct && state.step === 'choosing_variant') {
      const heading = pendingConfigurationHeading(state);
      reply.messages = [`${heading}Antes de finalizar, elige una variante de *${state.pendingProduct.name}*:`];
      reply.options = (state.pendingProduct.variants || []).map((variant) => ({
        label: `${variant.name} — ${money(variant.price, currency)}`,
        value: `variant_${variant.id}`,
      }));
      return finish();
    }
    if (state.pendingProduct && state.step === 'choosing_modifiers') {
      reply.messages = ['Antes de finalizar, completa las opciones del producto actual.'];
      return replyNextModifierGroup(state, reply, currency, t, finish, true, labels);
    }

    if (!state.cart.length) {
      reply.messages = [businessType === 'grocery' ? 'Tu carrito está vacío. ¡Mira nuestro catálogo! 😊' : 'Tu carrito está vacío. ¡Mira nuestro menú! 😊'];
      reply.options = [{ label: labels.browseButton || '📋 Ver menú', value: 'menu' }];
      return finish();
    }

    // La barra fija del carrito envía "checkout" incluso dentro del upsell.
    // En ese estado equivale a "Sería todo" y debe cerrar los ofrecimientos.
    if (state.step === 'upsell_offer') {
      state.upsellDoneOfferIds = upsellOffers.map((offer) => String(offer.id));
      state.upsellCurrentOfferId = '';
      continueCheckoutFlowCore();
      return finish();
    }

    if (String(state.customer.orderNote || '').trim()) {
      continueCheckoutFlow();
      return finish();
    }

    state.step = 'ask_order_note_choice';
    reply.messages = ['¿Deseas agregar una nota a tu pedido? (Ej. salsa de soya, salsa agridulce...)'];
    reply.options = [
      { label: '✅ Sí, agregar nota', value: 'order_note_yes' },
      { label: '❌ No, continuar', value: 'order_note_no' },
    ];
    return finish();
  }

  if (state.step === 'ask_order_note_choice') {
    if (lower === 'order_note_yes' || ['si', 'si quiero', 'agregar nota'].includes(normalizeSearchText(input))) {
      state.step = 'ask_order_note_text';
      reply.messages = ['Perfecto. Escribe tus instrucciones para el pedido 📝'];
      reply.options = [{ label: 'Omitir nota', value: 'order_note_skip' }];
      return finish();
    }
    if (lower === 'order_note_no' || ['no', 'sin nota', 'continuar'].includes(normalizeSearchText(input))) {
      state.customer.orderNote = '';
      continueCheckoutFlow();
      return finish();
    }
    reply.messages = ['Elige una opción para continuar:'];
    reply.options = [
      { label: '✅ Sí, agregar nota', value: 'order_note_yes' },
      { label: '❌ No, continuar', value: 'order_note_no' },
    ];
    return finish();
  }

  if (state.step === 'ask_order_note_text') {
    if (lower === 'order_note_skip') {
      state.customer.orderNote = '';
      continueCheckoutFlow();
      return finish();
    }

    const note = String(input || '').trim();
    if (note.length < 3) {
      reply.messages = ['Escribe una nota un poco más clara o toca "Omitir nota".'];
      reply.options = [{ label: 'Omitir nota', value: 'order_note_skip' }];
      return finish();
    }

    state.customer.orderNote = note.slice(0, 220);
    continueCheckoutFlow();
    return finish();
  }

  if (state.step === 'upsell_offer') {
    if (lower === 'upsell_continue') {
      state.upsellDoneOfferIds = upsellOffers.map((offer) => String(offer.id));
      state.upsellCurrentOfferId = '';
      continueCheckoutFlowCore();
      return finish();
    }

    if (lower.startsWith('upsell_next|')) {
      const offerId = String(lower.split('|')[1] || '').trim();
      markUpsellOfferDone(offerId);
      const nextOffer = availableUpsellOffer();
      if (nextOffer) {
        state.step = 'upsell_offer';
        state.upsellCurrentOfferId = nextOffer.id;
        reply.messages = [nextOffer.question];
        reply.options = upsellOptions(nextOffer);
      } else {
        state.step = 'upsell_offer';
        reply.messages = ['Ya revisaste todos los ofrecimientos. Cuando estés listo, finaliza el upsell.'];
        reply.options = [{ label: '✅ Sería todo, gracias.', value: 'upsell_continue' }];
      }
      return finish();
    }

    if (lower.startsWith('upsell_add|')) {
      const parts = lower.split('|');
      const offerId = String(parts[1] || '').trim();
      const productId = Number(parts[2]);
      const offer = upsellOffers.find((item) => String(item.id) === offerId);
      const product = offer?.products?.find((item) => Number(item.id) === productId);
      if (!offer || !product) {
        const fallback = availableUpsellOffer();
        reply.messages = ['Ese ofrecimiento ya no está disponible, intenta con otra opción.'];
        if (fallback) reply.options = upsellOptions(fallback);
        else reply.options = [{ label: '✅ Sería todo, gracias.', value: 'upsell_continue' }];
        return finish();
      }

      const existing = state.cart.find((item) => Number(item.id) === Number(product.id));
      if (existing) existing.qty += 1;
      else state.cart.push({ id: product.id, name: product.name, price: product.price, qty: 1, ...productTaxLineSnapshot(product.price, product), ...promotionLineSnapshot(product) });

      reply.messages = [
        `✅ Excelente elección: agregué *${product.name}* a tu pedido.`,
        cartSummary(state.cart, currency, labels),
      ];

      const cartIds = new Set((state.cart || []).map((item) => Number(item.id)));
      const remainingProducts = (offer.products || [])
        .filter((item) => !cartIds.has(Number(item.id)))
        .slice(0, 6);

      if (remainingProducts.length) {
        state.step = 'upsell_offer';
        state.upsellCurrentOfferId = offer.id;
        reply.messages.push('Puedes elegir otro producto de este ofrecimiento o continuar cuando quieras.');
        reply.options = upsellOptions({ ...offer, products: remainingProducts });
      } else {
        markUpsellOfferDone(offerId);
        const nextOffer = availableUpsellOffer();
        if (nextOffer) {
          state.step = 'upsell_offer';
          state.upsellCurrentOfferId = nextOffer.id;
          reply.messages.push(nextOffer.question);
          reply.options = upsellOptions(nextOffer);
        } else {
          state.step = 'upsell_offer';
          reply.messages.push('Ya agregaste los productos disponibles del upsell.');
          reply.options = [{ label: '✅ Sería todo, gracias.', value: 'upsell_continue' }];
        }
      }
      return finish();
    }

    const offerables = availableUpsellOffer();
    reply.messages = ['Elige una opción para continuar:'];
    reply.options = offerables ? upsellOptions(offerables) : [{ label: '✅ Sería todo, gracias.', value: 'upsell_continue' }];
    return finish();
  }

  if (state.step === 'checkout_identity_choice') {
    if (lower === 'returning_customer' || /\b(ya pedi|ya he pedido|cliente frecuente)\b/.test(normalizeSearchText(input))) {
      if (!deliveryEnabled) {
        state.step = 'ask_name';
        reply.messages = ['En este momento solo está activo el flujo normal. ¿Cuál es tu *nombre*?'];
        return finish();
      }
      state.step = 'ask_returning_phone';
      reply.messages = ['¡Claro! Si ya has pedido, escribe tu *número de teléfono* para recuperar tus datos 📱'];
      return finish();
    }
    if (lower === 'checkout_new_customer' || /\b(cliente nuevo|soy nuevo|es mi primera vez)\b/.test(normalizeSearchText(input))) {
      state.step = 'ask_name';
      reply.messages = ['¡Perfecto! Para completar tu pedido, ¿cuál es tu *nombre*?'];
      return finish();
    }
    reply.messages = ['Elige una opción para continuar:'];
    reply.options = [
      { label: '🔁 Ya he pedido', value: 'returning_customer' },
      { label: '👤 Soy cliente nuevo', value: 'checkout_new_customer' },
    ];
    return finish();
  }

  if (state.step === 'ask_name') {
    if (input.length < 2) {
      reply.messages = ['¿Me compartes tu nombre, por favor?'];
      return finish();
    }
    state.customer.name = input.slice(0, 80);
    state.step = 'ask_phone';
    reply.messages = [`Gracias, ${state.customer.name} 🙌 ¿Cuál es tu *número de teléfono* (10 dígitos)?`];
    return finish();
  }

  if (state.step === 'ask_phone') {
    const digits = input.replace(/\D/g, '');
    if (digits.length < 10) {
      reply.messages = ['Ese número no parece válido. Escríbelo con 10 dígitos, por favor 📞'];
      return finish();
    }
    state.customer.phone = digits;
    if (receivingModes.length > 1) {
      state.step = 'ask_delivery';
      reply.messages = [labels.askDeliveryMode || '¿Cómo quieres recibir tu pedido?'];
      reply.options = receivingModeOptions();
    } else if (receivingModes.length === 1) {
      await startReceivingMode(receivingModes[0]);
    } else {
      state.step = 'ask_delivery';
      reply.messages = ['El negocio no tiene modalidades activas para recibir pedidos. Intenta nuevamente más tarde.'];
    }
    return finish();
  }

  if (state.step === 'ask_delivery') {
    const legacyModeId = lower === 'delivery_domicilio' ? 'domicilio' : (lower === 'delivery_recoger' ? 'recoger' : '');
    const selectedModeId = legacyModeId || (lower.startsWith('receiving_mode_') ? lower.slice(15) : '');
    const modeText = normalizeSearchText(input);
    const selectedMode = receivingModes.find((mode) => mode.id === selectedModeId)
      || receivingModes.find((mode) => normalizeSearchText(mode.label) === modeText)
      || (/(domicilio|entrega|envio)/.test(modeText) ? receivingModes.find((mode) => mode.behavior === 'delivery') : null)
      || (/(recoger|recojo|paso por|para llevar)/.test(modeText) ? receivingModes.find((mode) => mode.id === 'recoger') : null)
      || (/(comer|consumir)/.test(modeText) ? receivingModes.find((mode) => mode.id === 'comer_sucursal') : null);
    if (selectedMode) {
      await startReceivingMode(selectedMode);
      return finish();
    }
    reply.messages = ['Elige una opción, por favor:'];
    reply.options = receivingModeOptions();
    return finish();
  }

  if (state.step === 'ask_branch') {
    const branchId = lower.startsWith('branch_') ? Number(lower.slice(7)) : null;
    const chosenByName = (state.branchOptions || []).filter((b) => normalizeSearchText(b.name) === normalizeSearchText(input));
    if (lower.startsWith('branch_') || chosenByName.length === 1) {
      const chosen = chosenByName.length === 1 ? chosenByName[0] : (state.branchOptions || []).find((b) => Number(b.id) === branchId);
      if (!chosen) {
        reply.messages = ['Selecciona una sucursal válida, por favor.'];
        reply.options = (state.branchOptions || []).map((b) => ({ label: `🏪 ${b.name}`, value: `branch_${b.id}` }));
        return finish();
      }
      state.customer.branchId = chosen.id;
      state.customer.branchName = chosen.name;
      state.customer.branchAddress = chosen.address;
      state.customer.branchReference = chosen.reference;
      const isDineIn = state.receivingMode?.id === 'comer_sucursal';
      reply.messages = [
        `Perfecto, ${isDineIn ? 'comerás' : 'te atenderemos'} en *${chosen.name}* ✅\n${chosen.address}${chosen.reference ? `\nReferencia: ${chosen.reference}` : ''}`,
      ];
      goToPaymentOrConfirm();
      return finish();
    }
    reply.messages = ['Elige una sucursal para continuar:'];
    reply.options = (state.branchOptions || []).map((b) => ({ label: `🏪 ${b.name}`, value: `branch_${b.id}` }));
    return finish();
  }

  if (state.step === 'ask_required_location') {
    const geo = parseGeoInput(input);
    if (!geo) {
      reply.messages = ['Para calcular el servicio de tu zona necesito que envíes tu ubicación actual desde WhatsApp: clip o + → Ubicación → Enviar ubicación actual.'];
      reply.options = [{ label: '📍 Comparte tu ubicación', value: 'share_location' }];
      return finish();
    }
    state.customer.locationLat = geo.lat;
    state.customer.locationLng = geo.lng;
    state.customer.locationText = geo.label || `${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}`;
    const deliveryQuote = await refreshDeliveryQuote();
    if (!deliveryQuote.valid) {
      requestValidDeliveryLocation(deliveryQuote.reason);
      return finish();
    }
    state.step = 'ask_address_after_location';
    reply.messages = [
      `Ubicación recibida: ${mapsUrl(geo.lat, geo.lng)}${Number(state.customer.deliveryFee || 0) > 0 ? `\nEnvío estimado: ${money(state.customer.deliveryFee, currency)}${state.customer.deliveryZoneName ? ` (${state.customer.deliveryZoneName})` : ''}` : ''}`,
      deliveryQuote.pendingReview ? 'El negocio revisará la cobertura y confirmará el costo antes de preparar el pedido.' : '',
      'Ahora escribe tu domicilio y una referencia para encontrar tu casa.',
    ].filter(Boolean);
    return finish();
  }

  if (state.step === 'ask_address') {
    if (lower === 'share_location') {
      reply.messages = ['Activa la ubicación en tu celular para compartirla 📍'];
      reply.options = [
        { label: '📍 Comparte tu ubicación', value: 'share_location' },
        { label: 'Omitir por ahora', value: 'skip_location' },
      ];
      return finish();
    }
    if (lower === 'location_error') {
      reply.messages = [
        'No pude obtener tu ubicación automáticamente. Activa el permiso del navegador o escribe tu dirección/coordenadas para continuar.',
      ];
      reply.options = (locationEnabled || deliveryCoordinatesRequired)
        ? [
            { label: '📍 Comparte tu ubicación', value: 'share_location' },
            { label: 'Omitir por ahora', value: 'skip_location' },
          ]
        : [];
      return finish();
    }

    const geo = parseGeoInput(input);
    if (geo) {
      state.customer.locationLat = geo.lat;
      state.customer.locationLng = geo.lng;
      state.customer.locationText = geo.label || `${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}`;
      let deliveryQuote = null;
      if (isAddressDelivery()) {
        deliveryQuote = await refreshDeliveryQuote();
        if (!deliveryQuote.valid) {
          requestValidDeliveryLocation(deliveryQuote.reason);
          state.step = 'ask_address';
          return finish();
        }
      }
      state.step = 'ask_address_after_location';
      reply.messages = [
        `🗺️ Ubicación recibida. Abrir en Maps: ${mapsUrl(geo.lat, geo.lng)}${Number(state.customer.deliveryFee || 0) > 0 ? `\n🛵 Envío detectado: ${money(state.customer.deliveryFee, currency)}${state.customer.deliveryZoneName ? ` (${state.customer.deliveryZoneName})` : ''}` : ''}`,
        deliveryQuote?.pendingReview ? (businessType === 'grocery' ? '🚚 El servicio a domicilio y su costo quedan pendientes de validar por la tienda.' : '🚚 El servicio a domicilio y su costo quedan pendientes de validar por el restaurante.') : '',
        'Ahora escribe el *domicilio*: calle/edificio.',
      ].filter(Boolean);
      return finish();
    }

    if (input.length < 5) {
      reply.messages = ['Necesito una dirección un poco más completa 🙏'];
      if (locationEnabled || deliveryCoordinatesRequired) reply.options = [{ label: '📍 Comparte tu ubicación', value: 'share_location' }];
      return finish();
    }
    state.customer.address = input.slice(0, 200);
    state.step = 'ask_neighborhood';
    reply.messages = ['¿En qué urbanización, sector, colonia o barrio está el domicilio?'];
    return finish();
  }

  if (state.step === 'ask_address_after_location') {
    const address = String(input || '').trim();
    if (address.length < 5) {
      reply.messages = ['Escribe un domicilio más completo: calle/edificio.'];
      return finish();
    }
    state.customer.address = address.slice(0, 200);
    state.step = 'ask_neighborhood';
    reply.messages = ['¿En qué urbanización, sector, colonia o barrio está el domicilio?'];
    return finish();
  }

  if (state.step === 'ask_neighborhood') {
    const neighborhood = String(input || '').trim();
    if (neighborhood.length < 2) {
      reply.messages = ['Escribe la urbanización, sector, colonia o barrio para identificar correctamente el domicilio.'];
      return finish();
    }
    state.customer.neighborhood = neighborhood.slice(0, 160);
    const rawLocationLat = state.customer.locationLat;
    const rawLocationLng = state.customer.locationLng;
    const alreadyHasLocation = rawLocationLat !== null && rawLocationLat !== undefined && rawLocationLat !== ''
      && rawLocationLng !== null && rawLocationLng !== undefined && rawLocationLng !== ''
      && Number.isFinite(Number(rawLocationLat)) && Number.isFinite(Number(rawLocationLng));
    if ((locationEnabled || deliveryCoordinatesRequired) && !alreadyHasLocation) {
      state.step = 'ask_location_optional';
      reply.messages = [deliveryCoordinatesRequired
        ? (businessType === 'grocery' ? 'Puedes compartir tu ubicación exacta para calcular el costo del servicio. Si no está dentro de una zona configurada, la tienda validará el envío manualmente.' : 'Puedes compartir tu ubicación exacta para calcular el costo del servicio. Si no está dentro de una zona configurada, el restaurante validará el envío manualmente.')
        : '¿Quieres compartir también tu ubicación exacta? (Opcional)'];
      reply.options = [
        { label: '📍 Comparte tu ubicación', value: 'share_location' },
        { label: 'Omitir por ahora', value: 'skip_location' },
      ];
    } else {
      state.step = 'ask_reference';
      reply.messages = ['¿Alguna referencia de tu domicilio? (ejemplo: portón negro, casa esquina).'];
      reply.options = [{ label: 'Omitir referencia', value: 'skip_reference' }];
    }
    return finish();
  }

  if (state.step === 'ask_location_optional') {
    if (lower === 'skip_location') {
      if (isAddressDelivery()) {
        if (deliveryCoordinatesRequired) {
          state.customer.deliveryPendingReview = true;
          state.customer.deliveryZoneName = 'Pendiente de validar';
        }
        state.step = 'ask_reference';
        reply.messages = ['¿Alguna referencia de tu domicilio? (ejemplo: portón negro, casa esquina).'];
        reply.options = [{ label: 'Omitir referencia', value: 'skip_reference' }];
      } else {
        goToPaymentOrConfirm();
      }
      return finish();
    }
    if (lower === 'location_error') {
      reply.messages = [
        'No pude obtener tu ubicación automáticamente. Activa el permiso del navegador o escribe tu dirección/coordenadas para continuar.',
      ];
      reply.options = [
        { label: '📍 Comparte tu ubicación', value: 'share_location' },
        { label: 'Omitir por ahora', value: 'skip_location' },
      ];
      return finish();
    }
    if (lower === 'share_location') {
      reply.messages = ['Activa la ubicación en tu celular para compartirla 📍'];
      reply.options = [
        { label: '📍 Comparte tu ubicación', value: 'share_location' },
        { label: 'Omitir por ahora', value: 'skip_location' },
      ];
      return finish();
    }
    const geo = parseGeoInput(input);
    if (geo) {
      state.customer.locationLat = geo.lat;
      state.customer.locationLng = geo.lng;
      state.customer.locationText = geo.label || `${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}`;
      let deliveryQuote = null;
      if (isAddressDelivery()) {
        deliveryQuote = await refreshDeliveryQuote();
        if (!deliveryQuote.valid) {
          requestValidDeliveryLocation(deliveryQuote.reason);
          return finish();
        }
      }
      if (isAddressDelivery()) {
        state.step = 'ask_reference';
        reply.messages = [
          `🗺️ Ubicación recibida. Abrir en Maps: ${mapsUrl(geo.lat, geo.lng)}${Number(state.customer.deliveryFee || 0) > 0 ? `\n🛵 Envío detectado: ${money(state.customer.deliveryFee, currency)}${state.customer.deliveryZoneName ? ` (${state.customer.deliveryZoneName})` : ''}` : ''}`,
          deliveryQuote?.pendingReview ? (businessType === 'grocery' ? '🚚 El servicio a domicilio y su costo quedan pendientes de validar por la tienda.' : '🚚 El servicio a domicilio y su costo quedan pendientes de validar por el restaurante.') : '',
          '¿Alguna referencia de tu domicilio? (ejemplo: portón negro, casa esquina).',
        ].filter(Boolean);
        reply.options = [{ label: 'Omitir referencia', value: 'skip_reference' }];
      } else {
        reply.messages = [
          `🗺️ Ubicación recibida. Abrir en Maps: ${mapsUrl(geo.lat, geo.lng)}${Number(state.customer.deliveryFee || 0) > 0 ? `\n🛵 Envío detectado: ${money(state.customer.deliveryFee, currency)}${state.customer.deliveryZoneName ? ` (${state.customer.deliveryZoneName})` : ''}` : ''}`,
        ];
        goToPaymentOrConfirm();
      }
      return finish();
    }
    reply.messages = ['Elige una opción para continuar:'];
    reply.options = [
      { label: '📍 Comparte tu ubicación', value: 'share_location' },
      { label: 'Omitir por ahora', value: 'skip_location' },
    ];
    return finish();
  }

  if (state.step === 'ask_reference') {
    if (lower === 'skip_reference') {
      if (runtime.whatsappBot) {
        reply.messages = ['Para que el repartidor encuentre tu casa, escribe una referencia breve (por ejemplo: portón negro o casa esquina).'];
        return finish();
      }
      state.customer.reference = '';
      goToPaymentOrConfirm();
      return finish();
    }

    const ref = String(input || '').trim();
    if (ref.length < 3) {
      reply.messages = ['Puedes escribirme una referencia más clara o tocar "Omitir referencia".'];
      reply.options = [{ label: 'Omitir referencia', value: 'skip_reference' }];
      return finish();
    }

    state.customer.reference = ref.slice(0, 180);
    goToPaymentOrConfirm();
    return finish();
  }

  if (state.step === 'ask_payment_method') {
    const chatPaymentOptions = isAddressDelivery()
      ? enabledPaymentOptions(chatPaymentDeliverySettings, customPaymentMethods)
      : enabledPaymentOptions(chatPaymentPickupSettings, customPaymentMethods);
    const selected = {
      pay_cash: 'cash',
      pay_transfer: 'transfer',
      pay_card: 'card',
      pay_platform: 'platform',
    }[lower] || (lower.startsWith('pay_custom_') ? lower.slice(4) : '')
      || ({ efectivo: 'cash', cash: 'cash', transferencia: 'transfer', transfer: 'transfer', tarjeta: 'card', card: 'card', plataforma: 'platform', platform: 'platform' }[normalizeSearchText(input)] || '')
      || chatPaymentOptions.find((option) => normalizeSearchText(option.plainLabel || option.label) === normalizeSearchText(input))?.method;
    if (!selected || !chatPaymentOptions.some((opt) => opt.method === selected)) {
      reply.messages = ['Elige una opción de pago válida para continuar:'];
      reply.options = chatPaymentOptions.map((opt) => ({ label: opt.label, value: opt.value }));
      return finish();
    }
    state.customer.paymentMethod = selected;
    state.customer.paymentMethodLabel = chatPaymentOptions.find((opt) => opt.method === selected)?.plainLabel || paymentMethodLabel(selected);
    delete state.customer.cashChangePreference;
    delete state.customer.cashTendered;
    if (selected === 'cash') {
      askCashChange();
      return finish();
    }
    state.step = 'confirm';
    const selectedCustomMethod = customPaymentMethods.find((method) => method.id === selected);
    const hasAccountDetails = selected === 'transfer'
      ? bankAccounts.length > 0
      : Boolean(selectedCustomMethod?.accountDetailsEnabled && selectedCustomMethod.accounts.length);
    if (hasAccountDetails) {
      attachAccountsForPayment(selected);
      reply.messages.push(confirmText(state, businessName, currency, labels));
    } else {
      reply.messages = [confirmText(state, businessName, currency, labels)];
    }
    reply.options = confirmOptions(labels);
    return finish();
  }

  if (state.step === 'ask_cash_change_choice') {
    const normalized = normalizeSearchText(input);
    const exact = lower === 'cash_exact'
      || /\b(pagare|pago|pagar|sera) exacto\b/.test(normalized)
      || /\b(no|sin) (necesito |ocupo |quiero )?(cambio|vuelto)\b/.test(normalized);
    const needsChange = lower === 'cash_change_needed'
      || (!exact && /\b(cambio|vuelto)\b/.test(normalized));

    if (exact) {
      state.customer.cashChangePreference = 'exact';
      delete state.customer.cashTendered;
      state.step = 'confirm';
      reply.messages = [confirmText(state, businessName, currency, labels)];
      reply.options = confirmOptions(labels);
      return finish();
    }
    if (needsChange) {
      state.customer.cashChangePreference = 'change';
      delete state.customer.cashTendered;
      state.step = 'ask_cash_payment_amount';
      reply.messages = [`¿Con cuánto pagarás? Escríbeme el monto con números o letras.\n\nEjemplo: *50* o *cincuenta*.`];
      reply.options = [{ label: '✅ Pagaré exacto', value: 'cash_exact' }];
      return finish();
    }

    askCashChange();
    return finish();
  }

  if (state.step === 'ask_cash_payment_amount') {
    if (lower === 'cash_exact' || /\b(pagare|pago|pagar|sera) exacto\b/.test(normalizeSearchText(input))) {
      state.customer.cashChangePreference = 'exact';
      delete state.customer.cashTendered;
      state.step = 'confirm';
      reply.messages = [confirmText(state, businessName, currency, labels)];
      reply.options = confirmOptions(labels);
      return finish();
    }

    const total = roundMoney(cartTotal(state.cart) + Number(state.customer?.deliveryFee || 0));
    const tendered = parseCashAmount(input);
    if (tendered === null || tendered <= 0) {
      reply.messages = [`No pude identificar el monto. Escríbelo con números o letras; por ejemplo: *50* o *cincuenta*.`];
      reply.options = [{ label: '✅ Pagaré exacto', value: 'cash_exact' }];
      return finish();
    }
    if (tendered <= total) {
      reply.messages = [tendered === total
        ? `Ese monto es exacto: *${moneyWithCurrency(total, currency)}*. Puedes elegir “Pagaré exacto” o escribir un monto mayor.`
        : `El monto debe ser mayor al total de *${moneyWithCurrency(total, currency)}* para poder calcular el cambio.`];
      reply.options = [{ label: '✅ Pagaré exacto', value: 'cash_exact' }];
      return finish();
    }

    state.customer.cashChangePreference = 'change';
    state.customer.cashTendered = tendered;
    state.step = 'confirm';
    reply.messages = [
      `Tu cambio (vuelto) será de *${moneyWithCurrency(roundMoney(tendered - total), currency)}*.`,
      confirmText(state, businessName, currency, labels),
    ];
    reply.options = confirmOptions(labels);
    return finish();
  }

  if (state.step === 'confirm') {
    if (lower === 'confirm_yes') {
      const deliveryQuote = await refreshDeliveryQuote();
      if (!deliveryQuote.valid) {
        requestValidDeliveryLocation(deliveryQuote.reason);
        return finish();
      }
      if (deliveryQuote.changed) {
        state.step = 'confirm';
        reply.messages = [
          `Actualizamos el costo de envío según tu ubicación${state.customer.deliveryZoneName ? ` en *${state.customer.deliveryZoneName}*` : ''}.`,
          confirmText(state, businessName, currency, labels),
        ];
        reply.options = confirmOptions(labels);
        return finish();
      }
      const currentTotal = roundMoney(cartTotal(state.cart) + Number(state.customer?.deliveryFee || 0));
      if (state.customer?.paymentMethod === 'cash'
          && state.customer.cashChangePreference === 'change'
          && Number(state.customer.cashTendered) < currentTotal) {
        delete state.customer.cashTendered;
        state.step = 'ask_cash_payment_amount';
        reply.messages = [`El total cambió a *${moneyWithCurrency(currentTotal, currency)}*. Indica nuevamente con cuánto pagarás para calcular el cambio.`];
        reply.options = [{ label: '✅ Pagaré exacto', value: 'cash_exact' }];
        return finish();
      }
      if (state.customer?.scheduledFor) {
        const scheduledDate = new Date(state.customer.scheduledFor);
        const scheduleValidation = validateScheduledDate(businessHours, scheduledDate, timeZone, closedDays);
        if (!Number.isFinite(scheduledDate.getTime()) || scheduledDate.getTime() <= Date.now() || !scheduleValidation.valid) {
          delete state.customer.scheduledFor;
          delete state.customer.scheduledForLabel;
          state.step = 'ask_scheduled_datetime';
          reply.messages = ['Ese horario ya no está disponible. Indica una nueva fecha y hora dentro del horario de atención.'];
          return finish();
        }
      }
      if (t?.schema) {
        const availabilityDate = state.customer?.scheduledFor ? new Date(state.customer.scheduledFor) : new Date();
        const productsAvailableNow = await activeProducts(t, activeChatbotPromotions, availabilityDate);
        const availableProductIds = new Set(productsAvailableNow.map((product) => Number(product.id)));
        const unavailableLines = state.cart.filter((item) => !availableProductIds.has(Number(item.id)));
        if (unavailableLines.length) {
          state.cart = state.cart.filter((item) => availableProductIds.has(Number(item.id)));
          state.step = 'start';
          reply.messages = [
            `Al cambiar el día, ${unavailableLines.map((item) => `*${item.name}*`).join(', ')} dejó de estar disponible. Lo retiré del carrito para evitar cobrarte un producto fuera de su día de venta.`,
          ];
          reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
          return finish();
        }
      }
      if (runtime.previewOrder) {
        state.cart = priceCart(state.cart);
        const subtotal = cartTotal(state.cart);
        const deliveryFee = Number(state.customer.deliveryFee || 0);
        const total = subtotal + deliveryFee;
        const previewCode = `PRUEBA-${String(sessionId || '').replace(/[^a-z0-9]/gi, '').slice(0, 8).toUpperCase() || crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        const orderSummary = buildOrderText(
          businessName,
          state.cart,
          state.customer,
          state.delivery,
          currency,
          labels,
          null,
          state.currencyConversion
        );
        const orderText = `🧪 *PEDIDO DE PRUEBA ${previewCode}*\n_Este pedido proviene de la demostración pública de ChatBotPro._\n\n${orderSummary}`;
        const waLink = whatsapp ? `https://wa.me/${whatsapp}?text=${encodeURIComponent(orderText)}` : null;
        reply.messages = [
          '🎉 *¡Tu pedido de prueba está listo!*',
          waLink
            ? 'Envíalo por WhatsApp para completar la experiencia real. Así podremos recibirlo, identificarlo como prueba y atenderte personalmente.'
            : 'Así de fácil tus clientes podrán pedir desde el asistente virtual de tu negocio. Crea tu cuenta gratis para configurarlo con tus productos, colores y WhatsApp.',
        ];
        reply.order = {
          id: null,
          total,
          totalLabel: money(total, currency),
          convertedTotalLabel: convertedMoney(total, state.currencyConversion),
          exchangeRateLabel: conversionRateLabel(state.currencyConversion),
          whatsappLink: waLink,
          summary: orderText,
          preview: true,
          previewCode,
        };
        reply.previewComplete = true;
        reply.registrationUrl = runtime.registrationUrl || '/register?source=chatbot-demo';
        state = { step: 'order_complete', cart: [], customer: {}, currency, previewComplete: true, lastOrderCompletedAt: new Date().toISOString() };
        reply.options = [{ label: '🔄 Hacer otro pedido de prueba', value: 'start' }];
        return finish();
      }
      if (state.benefit) {
        // El saldo pudo gastarse en otro pedido mientras confirmaba.
        const member = await benefitMember();
        const balance = member ? (await benefitsKit.memberBalances(t, member.id))[state.benefit.program].balance : 0;
        const before = state.benefit.discount;
        state.benefit = member ? { ...state.benefit, balance } : null;
        state.cart = priceCart(state.cart);
        if (!state.benefit?.discount || Math.abs(state.benefit.discount - before) > 0.001) {
          if (!state.benefit?.discount) state.benefit = null;
          return showConfirm('Tu saldo cambió. Revisa el nuevo total antes de confirmar.');
        }
      }
      await ensurePurchasingSchema(t);
      await ensureBranchStockSchema(t);
      await initializeBranchStock(t, 'chatbot');
      // Guarda cliente CIFRADO y crea el pedido en el schema aislado del tenant
      const phoneHash = lookupHash(state.customer.phone);
      let customer = await t.get('SELECT id FROM {s}.customers WHERE phone_hash = $1', [phoneHash]);
      if (!customer) {
        customer = await t.get(
          'INSERT INTO {s}.customers (name_enc, phone_enc, phone_hash, address_enc) VALUES ($1,$2,$3,$4) RETURNING id',
          [encrypt(state.customer.name), encrypt(state.customer.phone), phoneHash, encrypt(state.customer.address || '')]
        );
      } else {
        // Mantiene la ficha del cliente actualizada para métricas y fidelidad.
        await t.run(
          'UPDATE {s}.customers SET name_enc = $1, phone_enc = $2, address_enc = $3 WHERE id = $4',
          [encrypt(state.customer.name), encrypt(state.customer.phone), encrypt(state.customer.address || ''), customer.id]
        );
      }
      state.cart = priceCart(state.cart);
      let cogsTotal = null;
      if (t?.schema) {
        const cartProductIds = [...new Set(state.cart.map((item) => Number(item?.id || item?.product_id || 0)).filter((id) => id > 0))];
        if (cartProductIds.length) {
          const costRows = await t.all('SELECT id, COALESCE(unit_cost, 0)::float AS unit_cost FROM {s}.products WHERE id = ANY($1::int[])', [cartProductIds]);
          const costMap = new Map(costRows.map((row) => [Number(row.id), preciseCost(row.unit_cost)]));
          state.cart = state.cart.map((item) => {
            const qty = Math.max(0, Number(item?.qty || item?.quantity || 0));
            const unitCost = costMap.get(Number(item?.id || item?.product_id || 0)) || 0;
            return { ...item, unitCost, lineCost: preciseCost(unitCost * qty) };
          });
          state.cart = await attachStockDeductionsToItems(t, state.cart);
        }
        cogsTotal = itemsCost(state.cart);
      }
      const subtotal = cartTotal(state.cart);
      const deliveryFee = Number(state.customer.deliveryFee || 0);
      const total = subtotal + deliveryFee;
      let serviceBranchId = isAddressDelivery()
        ? normalizeBranchId(state.customer.deliveryBranchId)
        : normalizeBranchId(state.customer.branchId);
      let serviceBranchName = isAddressDelivery()
        ? (state.customer.deliveryBranchName || null)
        : (state.customer.branchName || null);
      if (!serviceBranchId) {
        const activeBranches = await t.all('SELECT id, name FROM {s}.branches WHERE active = 1 ORDER BY id LIMIT 2');
        if (activeBranches.length === 1) {
          serviceBranchId = Number(activeBranches[0].id);
          serviceBranchName = activeBranches[0].name || serviceBranchName;
        }
      }
      let benefitMove = null;
      if (state.benefit?.discount > 0) {
        const note = benefitsKit.benefitNote(state.benefit.program, state.benefit.discount, currency, benefitsKit.rewardLabel(benefitsConfig.stamps, currency));
        try {
          benefitMove = await t.tx((tx) => benefitsKit.claimBenefit(tx, benefitsConfig, state.benefit.memberId, { ...state.benefit, note }));
        } catch (error) {
          if (!error.status) throw error;
          state.benefit = null;
          return showConfirm(error.message);
        }
        state.customer.orderNote = [String(state.customer.orderNote || '').trim(), note].filter(Boolean).join('. ');
      }
      const orderRow = await t.get(
        `INSERT INTO {s}.orders
         (customer_id, items, subtotal, total, status, channel, source_channel, delivery, receiving_mode_label, receiving_mode_behavior, notes, order_notes, pickup_branch_id, pickup_branch_name, customer_location_lat, customer_location_lng, customer_location_text, customer_location_resolved, delivery_fee, delivery_zone_name, service_branch_id, service_branch_name, delivery_address, delivery_neighborhood, delivery_reference, scheduled_for)
         VALUES ($1,$2,$3,$4,$5,$6,'chatbot',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`,
        [
          customer.id,
          JSON.stringify(state.cart),
          subtotal,
          total,
          'pendiente',
          ['chatbot', 'whatsapp'].includes(String(runtime.sourceChannel || '').toLowerCase())
            ? String(runtime.sourceChannel).toLowerCase()
            : 'chatbot',
          state.delivery || 'recoger',
          state.receivingMode?.label || state.customer.receivingModeLabel || '',
          state.receivingMode?.behavior || state.customer.receivingModeBehavior || (state.delivery === 'domicilio' ? 'delivery' : 'branch'),
          isAddressDelivery() ? (state.customer.reference || null) : null,
          String(state.customer.orderNote || '').trim().slice(0, 220),
          state.customer.branchId || null,
          state.customer.branchName || null,
          Number.isFinite(state.customer.locationLat) ? state.customer.locationLat : null,
          Number.isFinite(state.customer.locationLng) ? state.customer.locationLng : null,
          state.customer.locationText || null,
          state.customer.locationResolved || null,
          deliveryFee,
          state.customer.deliveryZoneName || null,
          serviceBranchId,
          serviceBranchName,
          isAddressDelivery() ? (state.customer.address || '') : '',
          isAddressDelivery() ? (state.customer.neighborhood || '') : '',
          isAddressDelivery() ? (state.customer.reference || '') : '',
          state.customer.scheduledFor || null,
        ]
      );
      if (benefitMove) await t.run('UPDATE {s}.benefit_moves SET order_id=$1 WHERE id=$2', [orderRow.id, benefitMove.id]);
      const paymentBreakdown = String(state.customer.paymentMethod || '').startsWith('custom_')
        ? { customLabel: state.customer.paymentMethodLabel || 'Medio personalizado' }
        : {};
      if (cogsTotal !== null) {
        await t.run('UPDATE {s}.orders SET payment_method = $1, payment_breakdown = $2, cogs_total = $3 WHERE id = $4', [
          state.customer.paymentMethod || '',
          JSON.stringify(paymentBreakdown),
          cogsTotal,
          orderRow.id,
        ]);
      } else {
        await t.run('UPDATE {s}.orders SET payment_method = $1, payment_breakdown = $2 WHERE id = $3', [
          state.customer.paymentMethod || '',
          JSON.stringify(paymentBreakdown),
          orderRow.id,
        ]);
      }
      if (await applyBranchSaleStock(t, serviceBranchId, state.cart)) {
        await t.run('UPDATE {s}.orders SET branch_stock_applied=1 WHERE id=$1', [orderRow.id]);
      }

      const cardText = benefitsOn ? benefitsKit.cardLinkText(benefitsConfig, benefitsKit.cardUrl(runtime.publicOrigin || config.WHATSAPP_PUBLIC_URL, slug, orderRow.id, state.customer.phone)) : '';
      const orderText = [buildOrderText(businessName, state.cart, state.customer, state.delivery, currency, labels, orderRow.id, state.currencyConversion), cardText].filter(Boolean).join('\n\n');
      const waLink = whatsapp ? `https://wa.me/${whatsapp}?text=${encodeURIComponent(orderText)}` : null;

      // Notificar al tenant (Socket.io + Web Push)
      emitNewOrder(slug, {
        id: orderRow.id,
        total,
        totalLabel: money(total, currency),
        delivery: state.delivery || 'recoger',
        receivingModeLabel: state.receivingMode?.label || state.customer.receivingModeLabel || '',
        receivingModeBehavior: state.receivingMode?.behavior || state.customer.receivingModeBehavior || '',
        customerName: state.customer.name || '',
        items: state.cart.map(i => `${i.qty}x ${i.name}`).join(', '),
        summary: orderText,
        businessName,
        branchId: Number(serviceBranchId) || null,
        paymentMethod: state.customer.paymentMethodLabel || state.customer.paymentMethod || '',
        scheduledFor: state.customer.scheduledFor || null,
        scheduledForLabel: state.customer.scheduledForLabel || '',
      }).catch(() => {});

      reply.messages = [
        state.customer.scheduledForLabel
          ? `🎉 *¡Pedido #${orderRow.id} programado!*\n\nLo prepararemos para el *${state.customer.scheduledForLabel}*. ¡Gracias por tu preferencia! 🙏`
          : `🎉 *¡Pedido #${orderRow.id} recibido!*\n\nEn breve lo confirmamos. ¡Gracias por tu preferencia! 🙏`,
      ];
      attachAccountsForPayment(state.customer.paymentMethod);
      if (cardText) reply.messages.push(cardText);
      reply.order = { id: orderRow.id, total, totalLabel: money(total, currency), convertedTotalLabel: convertedMoney(total, state.currencyConversion), exchangeRateLabel: conversionRateLabel(state.currencyConversion), scheduledFor: state.customer.scheduledFor || null, scheduledForLabel: state.customer.scheduledForLabel || '', whatsappLink: waLink, summary: orderText };
      if (waLink && String(runtime.sourceChannel || '').toLowerCase() !== 'whatsapp') {
        reply.messages.push('👇 Toca el botón para enviar el resumen de tu pedido por WhatsApp y agilizar la atención.');
      }
      if (!waLink) reply.messages.push('⚠️ El negocio aún no tiene un WhatsApp válido para envío automático. Tu pedido ya quedó registrado.');
      state = { step: 'order_complete', cart: [], customer: {}, currency, lastOrderId: orderRow.id, lastOrderCompletedAt: new Date().toISOString() };
      reply.options = [{ label: '🆕 Hacer otro pedido', value: 'start' }];
      return finish();
    }
    if (lower === 'confirm_edit_note') {
      state.step = 'confirm_edit_note_text';
      reply.messages = ['Escribe la nota de tu pedido. Ej. salsa de soya, salsa agridulce...'];
      reply.options = [{ label: '🗑️ Quitar nota', value: 'confirm_remove_note' }];
      return finish();
    }
    if (lower === 'confirm_remove_note') {
      state.customer.orderNote = '';
      state.step = 'confirm';
      reply.messages = ['✅ Nota eliminada.', confirmText(state, businessName, currency, labels)];
      reply.options = confirmOptions(labels);
      return finish();
    }
    if (lower === 'confirm_no') {
      state.step = 'start';
      reply.messages = ['Sin problema, tu carrito sigue guardado. ¿Qué deseas hacer?'];
      reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
      return finish();
    }
  }

  if (state.step === 'confirm_edit_note_text') {
    if (lower === 'confirm_remove_note') {
      state.customer.orderNote = '';
      state.step = 'confirm';
      reply.messages = ['✅ Nota eliminada.', confirmText(state, businessName, currency, labels)];
      reply.options = confirmOptions(labels);
      return finish();
    }

    const note = String(input || '').trim();
    if (note.length < 3) {
      reply.messages = ['Escribe una nota más clara o toca "Quitar nota".'];
      reply.options = [{ label: '🗑️ Quitar nota', value: 'confirm_remove_note' }];
      return finish();
    }

    state.customer.orderNote = note.slice(0, 220);
    state.step = 'confirm';
    reply.messages = ['✅ Nota actualizada.', confirmText(state, businessName, currency, labels)];
    reply.options = confirmOptions(labels);
    return finish();
  }

  if (choiceSteps.has(state.step) && !/\b(quiero|quisiera|necesito|agrega|agregar|quita|quitar|elimina|eliminar)\b/.test(normalizeSearchText(input))) {
    reply.messages = [state.step === 'confirm' ? confirmText(state, businessName, currency, labels) : 'Elige una de estas opciones para continuar:'];
    reply.options = state.step === 'confirm' ? confirmOptions(labels) : (state.lastOptions || []);
    return finish();
  }

  // El texto libre de compra debe modificar el carrito real, nunca solo responder que se tomó el pedido.
  const normalizedInput = normalizeSearchText(input);
  const orderIntent = /\b(quiero|quisiera|necesito|gustaria|dame|das|ponme|agrega|agregar|anade|quita|quitar|elimina|eliminar|pido|pedir|llevo|ordenar|compro|pedido)\b/.test(normalizedInput)
    || /^(\d+|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s/.test(normalizedInput);
  const ai = await (runtime.aiFallback || aiFallback)(t, businessName, input, state, businessType);
  if (orderIntent && Array.isArray(ai?.changes)) {
    const lines = [];
    const configurable = [];
    const warnings = [];
    const originalCartLines = [...state.cart];
    for (const change of ai.changes.slice(0, 20)) {
      const id = Number(change.product_id);
      const qty = Number(change.quantity);
      if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 50) continue;
      const cfg = await loadProductConfig(t, id);
      if (!cfg) continue;
      if (change.action === 'remove') {
        const lineIndex = Number(change.line_index);
        const selectedLine = originalCartLines[lineIndex];
        if (change.line_index != null && Number.isInteger(lineIndex) && Number(selectedLine?.id) === id && state.cart.includes(selectedLine)) {
          const line = selectedLine;
          line.qty -= qty;
          if (line.qty <= 0) state.cart.splice(state.cart.indexOf(line), 1);
          lines.push(`• Reducido o quitado: *${line.name}*`);
        } else {
          const matchingLines = state.cart.filter((item) => Number(item.id) === id);
          if (matchingLines.length === 1) {
            matchingLines[0].qty -= qty;
            if (matchingLines[0].qty <= 0) state.cart = state.cart.filter((item) => item !== matchingLines[0]);
            lines.push(`• Reducido o quitado: *${matchingLines[0].name}*`);
          } else if (matchingLines.length > 1) {
            warnings.push(`Hay varias presentaciones de *${cfg.name}* en tu pedido. Abre el carrito y elige cuál quieres quitar.`);
          }
        }
      } else if (change.action === 'add') {
        if (cfg.hasVariants || cfg.hasModifiers) configurable.push({ productId: id, qty });
        else {
          const existing = state.cart.find((item) => Number(item.id) === id && !item._cartKey);
          if (existing) existing.qty = Math.min(50, existing.qty + qty);
          else state.cart.push({ id, name: cfg.name, price: cfg.price, qty, ...productTaxLineSnapshot(cfg.price, cfg), ...promotionLineSnapshot(cfg) });
          lines.push(`• Agregado: *${qty}x ${cfg.name}*`);
        }
      }
    }
    if (lines.length || configurable.length) {
      resetUpsellProgress();
      if (configurable.length) {
        state.pendingConfigurationQueue = configurable;
        state.pendingConfigurationTotal = configurable.length;
        state.pendingConfigurationCurrent = 0;
        reply.messages = lines.length ? [`✅ Cambios en tu pedido:\n${lines.join('\n')}`, ...warnings] : warnings;
        return presentNextQueuedProductConfiguration(state, reply, currency, t, finish, labels);
      }
      state.step = 'start';
      reply.messages = [`✅ Cambios en tu pedido:\n${lines.join('\n')}`, ...warnings, cartSummary(state.cart, currency, labels)];
      showPostSendOptions();
      return finish();
    }
    if (warnings.length) {
      reply.messages = [...warnings, cartSummary(state.cart, currency, labels)];
      reply.options = [{ label: labels.cartButton, value: 'cart' }, { label: '➕ Agregar productos', value: 'menu' }];
      return finish();
    }
  }
  // Respaldo sin IA para un producto sencillo mencionado de forma explícita.
  if (orderIntent && !ai?.changes && !/\b(quita|quitar|elimina|eliminar)\b/.test(normalizeSearchText(input)) && !/\b([2-9]|[1-9]\d+)\b/.test(normalizeSearchText(input))) {
    const products = await activeProducts(t);
    const mentioned = products.filter((product) => normalizeSearchText(input).includes(normalizeSearchText(product.name)));
    const match = mentioned.length === 1 ? mentioned[0] : null;
    if (match) {
      const cfg = await loadProductConfig(t, match.id);
      if (cfg && !cfg.hasVariants && !cfg.hasModifiers) {
        const existing = state.cart.find((it) => it.id === match.id && !it._cartKey);
        if (existing) existing.qty += 1;
        else state.cart.push({ id: match.id, name: match.name, price: match.price, qty: 1, ...productTaxLineSnapshot(match.price, match), ...promotionLineSnapshot(match) });
        resetUpsellProgress();
        reply.messages = [`¡Agregado! 1x *${match.name}* 🎉\n\n${cartSummary(state.cart, currency, labels)}`];
        showPostSendOptions();
        return finish();
      }
    }
  }

  // IA opcional para preguntas libres
  pushAiHistory(state, 'user', input);
  if (ai?.text) pushAiHistory(state, 'assistant', ai.text);
  reply.messages = [orderIntent ? (businessType === 'grocery' ? 'Para preparar tu compra, elige artículos del catálogo o dime sus nombres y cantidades. Aún no he agregado nada nuevo.' : 'Para tomar tu pedido, elige los productos del menú o dime sus nombres y cantidades. Aún no he agregado nada nuevo.') : (ai?.text || 'No estoy seguro de haber entendido 🤔 ¿Te ayudo con alguna de estas opciones?')];
  reply.options = mainOptions(state.cart, chatbotInfoOptions, labels);
  return finish();
}

function confirmText(state, businessName, currency, labels = RESTAURANT_LABELS) {
  const c = state.customer;
  const total = cartTotal(state.cart) + Number(c?.deliveryFee || 0);
  const cashLines = cashChangeSummaryLines(c, total, currency);
  const locationDetails = locationSummary(c);
  const pickupLbl = labels.pickupLabel || '🏪 Recoger en sucursal';
  const isAddressDelivery = state.receivingMode?.behavior === 'delivery' || state.delivery === 'domicilio';
  const receivingLabel = state.receivingMode?.label || c.receivingModeLabel || pickupLbl;
  return (
    `${pricingSummary(state, currency, labels)}\n\n` +
    `👤 ${c.name}\n📞 ${c.phone}\n` +
    `💳 Pago: ${c.paymentMethodLabel || paymentMethodLabel(c.paymentMethod)}\n` +
    (cashLines.length ? `${cashLines.join('\n')}\n` : '') +
    (c.scheduledForLabel ? `🗓️ Programado para: ${c.scheduledForLabel}\n` : '') +
    (isAddressDelivery
      ? `📍 ${c.address}`
      : `${receivingLabel}${c.branchName ? `: ${c.branchName}` : ''}`) +
    (isAddressDelivery && c.deliveryBranchName ? `\n🏪 Atiende: Sucursal ${c.deliveryBranchName}` : '') +
    (isAddressDelivery && c.reference ? `\n📝 Referencia: ${c.reference}` : '') +
    (locationDetails ? `\n${locationDetails}` : '') +
    `\n\n${labels.confirmQuestion || RESTAURANT_LABELS.confirmQuestion}`
  );
}

function confirmOptions(labels = RESTAURANT_LABELS) {
  return [
    { label: labels.confirmYes || RESTAURANT_LABELS.confirmYes, value: 'confirm_yes' },
    { label: '✏️ Editar productos', value: 'confirm_edit_cart' },
    { label: labels.editNote || RESTAURANT_LABELS.editNote, value: 'confirm_edit_note' },
    { label: labels.confirmBack || RESTAURANT_LABELS.confirmBack, value: 'confirm_no' },
  ];
}

function newSessionId() {
  return crypto.randomUUID();
}

module.exports = {
  buildBusinessSystemPrompt,
  buildOrderText,
  cartTotal,
  defaultReceivingModes,
  findReturningCustomerByPhone,
  getLabels,
  handleMessage,
  newSessionId,
  normalizeCatalogSortMode,
  normalizeBranchId,
  normalizeWhatsappNumber,
  parseBankAccounts,
  parseCashAmount,
  parseDeliveryFeeRules,
  parseDeliveryZones,
  phoneHashCandidates,
  pointInPolygon,
  resolveDeliveryFee,
  sortCatalogProducts,
  toggleModifierOptionSelection,
};
