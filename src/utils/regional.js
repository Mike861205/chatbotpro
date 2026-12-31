// perUsd es un valor aproximado que sólo decide cuál moneda vale más, para expresar el tipo de
// cambio como «1 USD = 18 MXN» y no al revés. Nunca se usa para convertir importes.
const CURRENCIES = Object.freeze([
  { code: 'MXN', flag: '🇲🇽', name: 'Peso mexicano', perUsd: 18 },
  { code: 'USD', flag: '🇺🇸', name: 'Dólar estadounidense', perUsd: 1 },
  { code: 'GTQ', flag: '🇬🇹', name: 'Quetzal guatemalteco', perUsd: 7.7 },
  { code: 'BZD', flag: '🇧🇿', name: 'Dólar beliceño', perUsd: 2 },
  { code: 'HNL', flag: '🇭🇳', name: 'Lempira hondureño', perUsd: 26 },
  { code: 'NIO', flag: '🇳🇮', name: 'Córdoba nicaragüense', perUsd: 36.8 },
  { code: 'CRC', flag: '🇨🇷', name: 'Colón costarricense', perUsd: 500 },
  { code: 'PAB', flag: '🇵🇦', name: 'Balboa panameño', perUsd: 1 },
  { code: 'CUP', flag: '🇨🇺', name: 'Peso cubano', perUsd: 24 },
  { code: 'DOP', flag: '🇩🇴', name: 'Peso dominicano', perUsd: 60 },
  { code: 'HTG', flag: '🇭🇹', name: 'Gourde haitiano', perUsd: 131 },
  { code: 'JMD', flag: '🇯🇲', name: 'Dólar jamaiquino', perUsd: 160 },
  { code: 'BSD', flag: '🇧🇸', name: 'Dólar bahameño', perUsd: 1 },
  { code: 'BBD', flag: '🇧🇧', name: 'Dólar barbadense', perUsd: 2 },
  { code: 'TTD', flag: '🇹🇹', name: 'Dólar de Trinidad y Tobago', perUsd: 6.8 },
  { code: 'XCD', flag: '🏝️', name: 'Dólar del Caribe Oriental', perUsd: 2.7 },
  { code: 'COP', flag: '🇨🇴', name: 'Peso colombiano', perUsd: 4000 },
  { code: 'VES', flag: '🇻🇪', name: 'Bolívar venezolano', perUsd: 400 },
  { code: 'GYD', flag: '🇬🇾', name: 'Dólar guyanés', perUsd: 209 },
  { code: 'SRD', flag: '🇸🇷', name: 'Dólar surinamés', perUsd: 38 },
  { code: 'PEN', flag: '🇵🇪', name: 'Sol peruano', perUsd: 3.5 },
  { code: 'BOB', flag: '🇧🇴', name: 'Boliviano', perUsd: 6.9 },
  { code: 'PYG', flag: '🇵🇾', name: 'Guaraní paraguayo', perUsd: 7300 },
  { code: 'CLP', flag: '🇨🇱', name: 'Peso chileno', perUsd: 950 },
  { code: 'ARS', flag: '🇦🇷', name: 'Peso argentino', perUsd: 1450 },
  { code: 'UYU', flag: '🇺🇾', name: 'Peso uruguayo', perUsd: 40 },
  { code: 'BRL', flag: '🇧🇷', name: 'Real brasileño', perUsd: 5.5 },
  { code: 'EUR', flag: '🇪🇺', name: 'Euro', perUsd: 0.86 },
]);

const TIME_ZONES = Object.freeze([
  { value: 'America/Mexico_City', label: 'México · Centro' },
  { value: 'America/Chihuahua', label: 'México · Chihuahua' },
  { value: 'America/Tijuana', label: 'México · Tijuana' },
  { value: 'America/Hermosillo', label: 'México · Sonora' },
  { value: 'America/Mazatlan', label: 'México · Pacífico' },
  { value: 'America/Cancun', label: 'México · Quintana Roo' },
  { value: 'America/Matamoros', label: 'México · Frontera norte' },
  { value: 'America/Ojinaga', label: 'México · Ojinaga' },
  { value: 'America/Guatemala', label: 'Guatemala' },
  { value: 'America/Belize', label: 'Belice' },
  { value: 'America/El_Salvador', label: 'El Salvador' },
  { value: 'America/Tegucigalpa', label: 'Honduras' },
  { value: 'America/Managua', label: 'Nicaragua' },
  { value: 'America/Costa_Rica', label: 'Costa Rica' },
  { value: 'America/Panama', label: 'Panamá' },
  { value: 'America/Havana', label: 'Cuba' },
  { value: 'America/Santo_Domingo', label: 'República Dominicana' },
  { value: 'America/Puerto_Rico', label: 'Puerto Rico' },
  { value: 'America/Port-au-Prince', label: 'Haití' },
  { value: 'America/Jamaica', label: 'Jamaica' },
  { value: 'America/Nassau', label: 'Bahamas' },
  { value: 'America/Barbados', label: 'Barbados y Caribe Oriental' },
  { value: 'America/Port_of_Spain', label: 'Trinidad y Tobago' },
  { value: 'America/Bogota', label: 'Colombia' },
  { value: 'America/Caracas', label: 'Venezuela' },
  { value: 'America/Guyana', label: 'Guyana' },
  { value: 'America/Paramaribo', label: 'Surinam' },
  { value: 'America/Guayaquil', label: 'Ecuador continental' },
  { value: 'Pacific/Galapagos', label: 'Ecuador · Galápagos' },
  { value: 'America/Lima', label: 'Perú' },
  { value: 'America/La_Paz', label: 'Bolivia' },
  { value: 'America/Asuncion', label: 'Paraguay' },
  { value: 'America/Santiago', label: 'Chile continental' },
  { value: 'Pacific/Easter', label: 'Chile · Isla de Pascua' },
  { value: 'America/Argentina/Buenos_Aires', label: 'Argentina' },
  { value: 'America/Montevideo', label: 'Uruguay' },
  { value: 'America/Sao_Paulo', label: 'Brasil · São Paulo / Brasilia' },
  { value: 'America/Fortaleza', label: 'Brasil · Nordeste' },
  { value: 'America/Recife', label: 'Brasil · Recife' },
  { value: 'America/Belem', label: 'Brasil · Belém' },
  { value: 'America/Manaus', label: 'Brasil · Amazonas' },
  { value: 'America/Cuiaba', label: 'Brasil · Mato Grosso' },
  { value: 'America/Rio_Branco', label: 'Brasil · Acre' },
  { value: 'America/Argentina/Cordoba', label: 'Argentina · Córdoba' },
  { value: 'America/Argentina/Mendoza', label: 'Argentina · Mendoza' },
  { value: 'America/New_York', label: 'Estados Unidos · Este' },
  { value: 'America/Chicago', label: 'Estados Unidos · Centro' },
  { value: 'America/Denver', label: 'Estados Unidos · Montaña' },
  { value: 'America/Los_Angeles', label: 'Estados Unidos · Pacífico' },
  { value: 'Europe/Madrid', label: 'España' },
]);

const COUNTRY_DEFAULTS = Object.freeze({
  MX: ['MXN', 'America/Mexico_City'], GT: ['GTQ', 'America/Guatemala'], BZ: ['BZD', 'America/Belize'],
  SV: ['USD', 'America/El_Salvador'], HN: ['HNL', 'America/Tegucigalpa'], NI: ['NIO', 'America/Managua'],
  CR: ['CRC', 'America/Costa_Rica'], PA: ['PAB', 'America/Panama'], CU: ['CUP', 'America/Havana'],
  DO: ['DOP', 'America/Santo_Domingo'], PR: ['USD', 'America/Puerto_Rico'], HT: ['HTG', 'America/Port-au-Prince'],
  JM: ['JMD', 'America/Jamaica'], BS: ['BSD', 'America/Nassau'], BB: ['BBD', 'America/Barbados'],
  TT: ['TTD', 'America/Port_of_Spain'], CO: ['COP', 'America/Bogota'], VE: ['VES', 'America/Caracas'],
  GY: ['GYD', 'America/Guyana'], SR: ['SRD', 'America/Paramaribo'], EC: ['USD', 'America/Guayaquil'],
  PE: ['PEN', 'America/Lima'], BO: ['BOB', 'America/La_Paz'], PY: ['PYG', 'America/Asuncion'],
  CL: ['CLP', 'America/Santiago'], AR: ['ARS', 'America/Argentina/Buenos_Aires'], UY: ['UYU', 'America/Montevideo'],
  BR: ['BRL', 'America/Sao_Paulo'], US: ['USD', 'America/New_York'], ES: ['EUR', 'Europe/Madrid'],
});

const CURRENCY_CODES = new Set(CURRENCIES.map((item) => item.code));
const TIME_ZONE_IDS = new Set(TIME_ZONES.map((item) => item.value));

function regionalDefaults(country) {
  const [currency, timezone] = COUNTRY_DEFAULTS[String(country || '').trim().toUpperCase()] || ['USD', 'America/New_York'];
  return { currency, timezone };
}

function isSupportedCurrency(value) {
  return CURRENCY_CODES.has(String(value || '').trim().toUpperCase());
}

function isSupportedTimeZone(value) {
  return TIME_ZONE_IDS.has(String(value || '').trim());
}

function normalizeTimeZone(value, fallback = 'America/Mexico_City') {
  const timezone = String(value || '').trim();
  return isSupportedTimeZone(timezone) ? timezone : fallback;
}

module.exports = {
  CURRENCIES,
  TIME_ZONES,
  regionalDefaults,
  isSupportedCurrency,
  isSupportedTimeZone,
  normalizeTimeZone,
};
