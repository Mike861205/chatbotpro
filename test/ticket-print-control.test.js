const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const { documentVersion, requestTicketPrint } = require('../src/utils/ticketPrints');

const root = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const sale = {
  items: JSON.stringify([{ id: 1, name: 'Alitas 17 pza', qty: 1, price: 99 }]),
  total: 99, status: 'confirmado', payment_status: 'paid', created_at: '2026-12-16T16:01:00Z', branch_id: 3,
};

function fakeDb(settings = {}) {
  const prints = new Map();
  const audit = [];
  const db = {
    audit,
    run: async (sql, params) => { if (sql.includes('INSERT INTO {s}.sales_audit_log')) audit.push(params); },
    all: async () => Object.entries(settings).map(([key, value]) => ({ key, value })),
    get: async (sql, params) => {
      if (sql.includes('FROM {s}.orders')) return sale;
      const key = params.slice(0, 3).join('|');
      if (sql.includes('INSERT INTO {s}.ticket_prints')) {
        if (prints.has(key)) return undefined;
        prints.set(key, 1);
        return { print_count: 1 };
      }
      if (sql.includes('UPDATE {s}.ticket_prints')) prints.set(key, prints.get(key) + 1);
      return { print_count: prints.get(key), first_printed_by: 'mike', first_printed_at: '16/12/2026 16:01' };
    },
    tx: async (callback) => callback(db),
  };
  return db;
}

const request = (db, extra = {}) => requestTicketPrint(db, { username: 'cajero', role: 'cashier' }, { docType: 'sale', refId: 119, ...extra });

test('cambiar el medio de pago no regala otro original; corregir o liquidar sí', () => {
  const version = documentVersion('sale', sale);
  assert.equal(documentVersion('sale', { ...sale, payment_method: 'transfer', status: 'enviado' }), version);
  assert.notEqual(documentVersion('sale', { ...sale, payment_status: 'pending' }), version);
  assert.notEqual(documentVersion('sale', { ...sale, total: 198 }), version);
});

test('por defecto cada ticket se imprime una sola vez', async () => {
  const db = fakeDb();
  assert.deepEqual(await request(db), { reprint: false, copy: 0 });
  await assert.rejects(() => request(db, { confirmReprint: true }), { code: 'PRINT_LIMIT', message: 'Máximo una impresión por ticket' });
  assert.equal(db.audit.length, 0);
});

test('la reimpresión habilitada exige confirmación, NIP y queda en bitácora', async () => {
  const db = fakeDb({
    pos_reprint_enabled: '1', pos_reprint_require_pin: '1', pos_authorization_pin_hash: await bcrypt.hash('4321', 4),
  });
  await request(db);
  await assert.rejects(() => request(db), { code: 'REPRINT_CONFIRM' });
  await assert.rejects(() => request(db, { confirmReprint: true, pin: '0000' }), { statusCode: 403 });
  assert.equal(db.audit.length, 0);
  assert.deepEqual(await request(db, { confirmReprint: true, pin: '4321', reason: 'Papel atorado' }), { reprint: true, copy: 1 });
  assert.equal(db.audit.length, 1);
});

test('las impresiones de tickets y comandas pasan por el control', () => {
  const app = read('public', 'js', 'app.js');
  for (const name of ['printPosSaleOutputs', 'printSaleTicket', 'printTableRoundTicket']) {
    assert.match(app, new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]{0,1400}?controlledPrint\\(`), name);
  }
  assert.match(app, /docType: 'comanda', refId: order\.id, source: 'pedidos'/);
});

test('el dueño configura reimpresión y cambios de pago, y auditoría los separa', () => {
  const html = read('public', 'app.html');
  const pos = read('src', 'routes', 'pos.js');
  assert.match(html, /id="cfgReprintEnabled"/);
  assert.match(html, /id="cfgPaymentChangeRequirePin"/);
  assert.match(html, /data-audit-tab="reprints"/);
  assert.match(html, /data-audit-tab="payments"/);
  assert.match(pos, /!settlingCredit && policy\.paymentChangeRequirePin/);
  assert.match(read('src', 'routes', 'settings.js'), /Solo el dueño puede configurar reimpresiones y cambios de pago/);
});

test('en computadora se imprime desde la misma pestaña, sin ventanas que bloqueen la caja', () => {
  const app = read('public', 'js', 'app.js');
  assert.match(app, /function openBrowserPrintDocument\([^)]*\) \{\s*if \(printsInPage\(\)\) \{\s*printFromHiddenFrame\(html\);/);
  assert.match(app, /function reserveBrowserPrintWindow\([^)]*\) \{\s*if \(printsInPage\(\)\) return IN_PAGE_PRINT;/);
  for (const name of ['printPosCloseReport', 'printAuditEvent']) {
    const body = app.slice(app.indexOf(`function ${name}(`)).split(/\r?\n\}/)[0];
    assert.match(body, /openBrowserPrintDocument\(/, name);
    assert.doesNotMatch(body, /window\.open\(/, name);
  }
});

test('el navegador no ofrece guardar los NIP como contraseña', () => {
  assert.match(read('public', 'app.html'), /data-pin id="ticketReprintPin"/);
  assert.match(read('public', 'js', 'app.js'), /input\[type="password"\]\[data-pin\][\s\S]{0,200}?input\.type = 'text'/);
  assert.match(read('public', 'css', 'styles.css'), /input\.pin-mask \{ -webkit-text-security: disc; \}/);
});
