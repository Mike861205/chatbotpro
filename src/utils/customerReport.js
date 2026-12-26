/**
 * Clientes de pedidos en línea (chatbot, WhatsApp y tienda web).
 *
 * Lógica pura, sin base de datos: la ruta entrega una fila por ficha de cliente con sus totales y
 * aquí se unen las fichas del mismo teléfono, se separan los nuevos de los que ya volvieron y se
 * arma el resumen. El teléfono es el identificador: la misma persona pudo quedar guardada como
 * "+52 624 128 1869" por un canal y "6241281869" por otro.
 */
const { addDays, diffDays } = require('./cashSemaphore');

const PERIOD_KEYS = ['today', 'yesterday', '7d', '30d', 'month', 'all', 'custom'];
// Sin periodo elegido, "nuevo" es quien hizo su primer pedido en estos últimos días.
const DEFAULT_NEW_DAYS = 30;
// Por número de pedidos y no por importe: el mismo corte sirve en cualquier moneda.
const LEVELS = [
  { key: 'vip', min: 10 },
  { key: 'frequent', min: 4 },
  { key: 'repeat', min: 2 },
  { key: 'new', min: 0 },
];
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const money = (value) => Math.round(num(value) * 100) / 100;

function validDate(value) {
  const text = String(value || '');
  if (!ISO_RE.test(text)) return '';
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : '';
}

/**
 * Clave que identifica a una persona por su teléfono. Vacía cuando no hay un número utilizable
 * (esa ficha se queda sola en vez de juntarse con otras sin teléfono).
 */
function phoneKey(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 7) return '';
  // Centroamérica usa números de 8 dígitos: se quita el código de país (502–507).
  if (digits.length === 11 && /^50[2-7]/.test(digits)) return digits.slice(3);
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** Fechas del periodo en el calendario del negocio; null en ambas = todo el historial. */
function resolveCustomerPeriod(query = {}, today) {
  const start = validDate(query.startDate);
  const end = validDate(query.endDate);
  let key = String(query.period || '');
  if (!PERIOD_KEYS.includes(key)) key = start || end ? 'custom' : 'all';

  if (key === 'today') return { key, start: today, end: today };
  if (key === 'yesterday') return { key, start: addDays(today, -1), end: addDays(today, -1) };
  if (key === '7d') return { key, start: addDays(today, -6), end: today };
  if (key === '30d') return { key, start: addDays(today, -29), end: today };
  if (key === 'month') return { key, start: `${today.slice(0, 8)}01`, end: today };
  if (key === 'custom') return { key, start: start || null, end: end || null };
  return { key: 'all', start: null, end: null };
}

function newWindow(period, today) {
  if (!period.start && !period.end) return { start: addDays(today, -(DEFAULT_NEW_DAYS - 1)), end: today };
  return { start: period.start || '0000-01-01', end: period.end || today };
}

const levelFor = (orders) => LEVELS.find((level) => num(orders) >= level.min).key;

/** Une las fichas que comparten teléfono; el nombre es el de su pedido más reciente. */
function mergeByPhone(rows) {
  const people = new Map();
  for (const row of rows) {
    const key = phoneKey(row.phone) || `id:${row.id}`;
    const person = people.get(key);
    if (!person) {
      people.set(key, {
        ...row,
        total_orders: num(row.total_orders), total_amount: num(row.total_amount),
        orders: num(row.orders), amount: num(row.amount), web_orders: num(row.web_orders),
      });
      continue;
    }
    for (const field of ['total_orders', 'total_amount', 'orders', 'amount', 'web_orders']) person[field] += num(row[field]);
    if (row.first_at && (!person.first_at || row.first_at < person.first_at)) person.first_at = row.first_at;
    if (row.last_at && (!person.last_at || row.last_at > person.last_at)) {
      Object.assign(person, { id: row.id, name: row.name || person.name, phone: row.phone || person.phone, last_at: row.last_at });
    }
  }
  return [...people.values()];
}

/**
 * @param rows  una por ficha: { id, name, phone, total_orders, total_amount, first_at, last_at,
 *              orders, amount, web_orders }. first_at/last_at son 'YYYY-MM-DD HH:MM' del negocio;
 *              orders/amount/web_orders sólo cuentan lo que cae en los filtros.
 */
function buildCustomerReport(rows, { period, today }) {
  const fresh = newWindow(period, today);
  const customers = mergeByPhone(rows)
    .filter((person) => person.orders > 0)
    .map((person) => {
      const firstDay = String(person.first_at || '').slice(0, 10);
      const lastDay = String(person.last_at || '').slice(0, 10);
      return {
        id: Number(person.id),
        name: person.name || 'Cliente',
        phone: person.phone || '',
        orders: person.orders,
        amount: money(person.amount),
        web_orders: person.web_orders,
        chat_orders: person.orders - person.web_orders,
        total_orders: person.total_orders,
        total_amount: money(person.total_amount),
        first_at: person.first_at || '',
        last_at: person.last_at || '',
        is_new: Boolean(firstDay) && firstDay >= fresh.start && firstDay <= fresh.end,
        level: levelFor(person.total_orders),
        every_days: person.total_orders > 1 && firstDay && lastDay
          ? Math.round(diffDays(firstDay, lastDay) / (person.total_orders - 1))
          : null,
        days_since_last: lastDay ? Math.max(0, diffDays(lastDay, today)) : null,
      };
    });

  const sum = (list, field) => list.reduce((total, item) => total + item[field], 0);
  const orders = sum(customers, 'orders');
  const amount = money(sum(customers, 'amount'));
  const fresher = customers.filter((customer) => customer.is_new);
  return {
    newWindow: fresh,
    summary: {
      customers: customers.length,
      newCustomers: fresher.length,
      newAmount: money(sum(fresher, 'amount')),
      repeatCustomers: customers.filter((customer) => customer.total_orders >= 2).length,
      orders,
      webOrders: sum(customers, 'web_orders'),
      amount,
      avgTicket: orders ? money(amount / orders) : 0,
    },
    customers,
  };
}

module.exports = {
  DEFAULT_NEW_DAYS,
  buildCustomerReport,
  levelFor,
  phoneKey,
  resolveCustomerPeriod,
};
