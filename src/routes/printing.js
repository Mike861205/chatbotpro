const fs = require('node:fs');
const express = require('express');
const { requireAuth, requireModules } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/security');
const { signQzRequest } = require('../utils/qzSigning');
const { requestTicketPrint } = require('../utils/ticketPrints');
const { notifyPosActivity } = require('../utils/posActivity');

const router = express.Router();
const reprintPinLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30, message: 'Demasiados intentos. Espera unos minutos.' });

router.use(requireAuth);

// Toda impresión de ticket, comanda o ronda pasa por aquí antes de salir.
router.post(
  '/tickets',
  requireModules('pos', 'pedidos', 'ventas', 'cortes', 'cancelaciones'),
  // Sólo los intentos con NIP consumen el límite; imprimir normal nunca se frena.
  (req, res, next) => (req.body?.pin ? reprintPinLimiter(req, res, next) : next()),
  async (req, res, next) => {
    try {
      const grant = await requestTicketPrint(req.tdb, req.user, req.body || {}, {
        // Cada copia autorizada le avisa al dueño en Pedidos en vivo (sucursal, monto, quién, NIP).
        onReprint: (detail) => notifyPosActivity(req, { kind: 'pos_reprint', ...detail }),
      });
      res.json({ ok: true, ...grant });
    } catch (error) {
      if ([400, 403, 404, 409].includes(error.statusCode)) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code, ...(error.details || {}) });
      }
      next(error);
    }
  }
);

function configuredPem(valueName, pathName) {
  const inlineValue = String(process.env[valueName] || '').replace(/\\n/g, '\n').trim();
  if (inlineValue) return inlineValue;
  const filePath = String(process.env[pathName] || '').trim();
  if (!filePath) return '';
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function qzCredentials() {
  return {
    certificate: configuredPem('QZ_CERTIFICATE', 'QZ_CERTIFICATE_PATH'),
    privateKey: configuredPem('QZ_PRIVATE_KEY', 'QZ_PRIVATE_KEY_PATH'),
  };
}

router.get('/qz-status', (req, res) => {
  const credentials = qzCredentials();
  res.json({ signed: Boolean(credentials.certificate && credentials.privateKey) });
});

router.get('/qz-certificate', (req, res) => {
  const { certificate } = qzCredentials();
  if (!certificate) return res.status(404).type('text/plain').send('Certificado QZ no configurado');
  res.type('text/plain').send(certificate);
});

router.post('/qz-sign', express.text({ type: 'text/plain', limit: '512kb' }), (req, res) => {
  const { privateKey } = qzCredentials();
  if (!privateKey) return res.status(404).json({ error: 'Firma QZ no configurada' });
  const request = String(req.body || '');
  try {
    const signature = signQzRequest(request, privateKey);
    return res.type('text/plain').send(signature);
  } catch (error) {
    if (/Solicitud QZ inválida|Operación QZ no permitida/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    return res.status(500).json({ error: 'No se pudo firmar la solicitud QZ' });
  }
});

module.exports = router;
