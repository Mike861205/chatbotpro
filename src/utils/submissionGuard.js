'use strict';

/* Protección contra envíos duplicados de movimientos de dinero (gastos, retiros, ingresos).

   Un cajero con red lenta que vuelve a tocar "Guardar" no debe registrar el mismo gasto
   dos veces. Hay dos defensas, ambas en el servidor porque el navegador no es confiable:

   1. Clave de idempotencia (`requestId`): el panel genera una clave por intento y la reenvía
      igual si reintenta. Si esa clave ya existe se devuelve el registro original, sin duplicar.
   2. Ventana anti-duplicado: el mismo usuario no puede registrar un movimiento idéntico
      (misma caja/sucursal, monto, concepto, categoría) dentro de unos segundos. Cubre
      navegadores con la versión vieja del panel y varias pestañas/dispositivos.

   Ambas se evalúan dentro de una transacción con un candado de asesoría sobre la huella del
   movimiento: dos envíos simultáneos idénticos se serializan, el segundo ve el registro del
   primero y no inserta. */

const DUPLICATE_WINDOW_SECONDS = 30;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;

function cleanRequestId(value) {
  const text = String(value ?? '').trim();
  return REQUEST_ID_PATTERN.test(text) ? text : null;
}

/* Serializa los envíos con la misma huella hasta que termine la transacción actual.
   La huella incluye el schema del negocio porque los candados de asesoría son de toda la BD. */
async function lockSubmission(tx, parts) {
  const fingerprint = parts.map((part) => String(part ?? '')).join('|');
  await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [fingerprint]);
}

function ageText(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  return value <= 1 ? 'hace un momento' : `hace ${value} segundos`;
}

function duplicateMessage(label, seconds) {
  return `Ya registraste ${label} idéntico ${ageText(seconds)}, por eso no se guardó otra vez. `
    + `Revisa la lista; si de verdad es otro, espera unos segundos y vuelve a registrarlo.`;
}

module.exports = {
  DUPLICATE_WINDOW_SECONDS,
  cleanRequestId,
  lockSubmission,
  duplicateMessage,
};
