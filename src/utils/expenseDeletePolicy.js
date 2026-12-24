/**
 * Interruptor del dueño (Mi negocio → Seguridad): ¿las cajas pueden borrar gastos y retiros de días anteriores?
 *
 * Encendido (por defecto): todo sigue como siempre.
 * Apagado: una caja sólo borra gastos y retiros de HOY (fecha en la zona horaria del negocio) y siempre con
 * NIP. El dueño no tiene este límite. Cada borrado permitido queda en el historial de gastos borrados.
 */
const PAST_EXPENSE_DELETE_KEY = 'pos_cashier_delete_past_expenses';
const PAST_EXPENSE_DELETE_MESSAGE = 'Las cajas sólo pueden borrar gastos y retiros de hoy. Pide al dueño que borre este.';

// Sin valor guardado cuenta como encendido: ningún negocio cambia de comportamiento sin decidirlo.
const pastExpenseDeleteAllowed = (value) => String(value ?? '') !== '0';

module.exports = { PAST_EXPENSE_DELETE_KEY, PAST_EXPENSE_DELETE_MESSAGE, pastExpenseDeleteAllowed };
