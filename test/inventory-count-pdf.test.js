const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const invRouteJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'inventory.js'), 'utf8');

function extractSnippet(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('inventory UI exposes branch selector in physical count modal and direct filtered PDF button', () => {
  assert.match(appHtml, /id="invCountBranch"/);
  assert.match(appHtml, /id="invCountBranchBadge"/);
  assert.match(appHtml, /id="invCountTypeFilter"/);
  assert.match(appHtml, /id="invPdfBtn"/);
  assert.match(appHtml, /id="invExportFiltersSummary"/);
});

test('backend inventory export route includes branchName in scope and movement branch_name', () => {
  assert.match(invRouteJs, /COALESCE\(b\.name,\s*''\)\s*AS\s*branch_name/);
  assert.match(invRouteJs, /branchName:\s*selectedBranchRow\?\.name/);
});

test('invFilterExportData filters summary & movements by type, search, onlyDiff and sort order, and exportInvPDF builds jsPDF document', () => {
  const helpersSnippet = extractSnippet(
    appJs,
    'function invSelectedBranchLabel()',
    '/* ── Botón directo de PDF en el toolbar'
  );
  const pdfSnippet = extractSnippet(
    appJs,
    'function exportInvPDF(summary, movements, opts = {})',
    '/* ── helpers para abrir/cerrar modales ── */'
  );

  const savedFiles = [];
  const textCalls = [];
  const autoTableCalls = [];
  const toasts = [];

  class FakeJsPDF {
    constructor(opts) {
      this.opts = opts;
      this.pages = 1;
      this.lastAutoTable = { finalY: 95 };
      this.internal = {
        pageSize: { getWidth: () => 279.4, getHeight: () => 215.9 },
        getNumberOfPages: () => this.pages,
      };
    }
    setFontSize() {}
    setTextColor() {}
    setFont() {}
    setFillColor() {}
    setDrawColor() {}
    roundedRect() {}
    text(str) { textCalls.push(String(str)); }
    autoTable(cfg) { autoTableCalls.push(cfg); this.lastAutoTable = { finalY: (cfg.startY || 40) + 40 }; }
    addPage() { this.pages += 1; }
    setPage() {}
    save(filename) { savedFiles.push(filename); }
  }

  const sandbox = {
    INV_BRANCH: '7',
    INV_BRANCHES: [
      { id: 7, name: 'Suc Lomas del Sol', active: 1 },
      { id: 9, name: 'Suc Guadalajara', active: 1 },
    ],
    INV_TYPE_FILTER: 'supply',
    INV_PERIOD: 'today',
    INV_START_DATE: '',
    INV_END_DATE: '',
    INV_SEARCH: 'plato',
    ME: { tenant: { businessName: 'Daddy Pollo' } },
    SETTINGS: {},
    globalThis: { jspdf: { jsPDF: FakeJsPDF } },
    fmtBusinessDateTime: () => '15/12/2026 01:30',
    invFmt: (v) => String(v),
    compareInvRows: (a, b) => String(a.product_name).localeCompare(String(b.product_name), 'es'),
    esc: (s) => String(s),
    $: () => null,
    toast: (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) }),
    api: async () => ({}),
    Date,
    Set,
    Number,
    String,
    Array,
    Boolean,
  };

  vm.createContext(sandbox);
  vm.runInContext(`${helpersSnippet}\n${pdfSnippet}`, sandbox);

  const sampleData = {
    summary: [
      { product_id: 1, product_name: 'plato mediano', item_type: 'supply', unit: 'pcs', initial_stock: 400, entradas: 0, compras: 100, traslados: 0, mermas: 0, ventas: 0, fisico_sistema: 500, fisico_real: 495, diferencia: -5 },
      { product_id: 2, product_name: 'plato chico', item_type: 'supply', unit: 'pcs', initial_stock: 100, entradas: 0, compras: 0, traslados: 0, mermas: 0, ventas: 1, fisico_sistema: 99, fisico_real: 99, diferencia: 0 },
      { product_id: 3, product_name: 'Alitas 12 pza', item_type: 'product', unit: 'pcs', initial_stock: 10, entradas: 0, compras: 0, traslados: 0, mermas: 0, ventas: 2, fisico_sistema: 8, fisico_real: null, diferencia: null },
      { product_id: 4, product_name: 'Pollo congelado', item_type: 'supply', unit: 'kg', initial_stock: 20, entradas: 5, compras: 0, traslados: 0, mermas: 0, ventas: 1, fisico_sistema: 24, fisico_real: 24, diferencia: 0 },
    ],
    movements: [
      { product_id: 1, product_name: 'plato mediano', type: 'entrada', source_type: 'purchase', branch_name: 'Suc Lomas del Sol', quantity: 100, created_by: 'mike', notes: 'OC-2', created_at: '15/12/2026 00:47' },
      { product_id: 3, product_name: 'Alitas 12 pza', type: 'merma', source_type: 'manual', branch_name: 'Suc Lomas del Sol', quantity: 1, created_by: 'mike', notes: '', created_at: '15/12/2026 00:50' },
    ],
  };

  const filtered = sandbox.invFilterExportData(sampleData, { onlyDiff: false });
  assert.equal(filtered.summary.length, 2, 'only supplies matching search "plato" should remain');
  assert.deepEqual(filtered.summary.map((r) => r.product_name), ['plato chico', 'plato mediano']);
  assert.equal(filtered.movements.length, 1, 'movements should be filtered to matching product_ids');
  assert.equal(filtered.movements[0].product_id, 1);

  const onlyDiffFiltered = sandbox.invFilterExportData(sampleData, { onlyDiff: true });
  assert.equal(onlyDiffFiltered.summary.length, 1);
  assert.equal(onlyDiffFiltered.summary[0].product_name, 'plato mediano');

  sandbox.exportInvPDF(filtered.summary, filtered.movements, { includeSummary: true, includeMovements: true, onlyDiff: false });
  assert.equal(savedFiles.length, 1);
  assert.match(savedFiles[0], /^inventario_suc-lomas-del-sol_insumos_today_\d{4}-\d{2}-\d{2}\.pdf$/);
  assert.ok(textCalls.some((line) => line.includes('Sucursal: Suc Lomas del Sol') && line.includes('Tipo: Solo insumos') && line.includes('Periodo: Hoy') && line.includes('Búsqueda: "plato"')));
  assert.equal(autoTableCalls.length, 2, 'should render both summary and movements tables');
  assert.equal(autoTableCalls[0].body.length, 2);
  assert.equal(autoTableCalls[1].body.length, 1);
  assert.equal(toasts[0]?.isErr, false);
});

test('physical count modal posts selected branch_id and requires branch selection when multiple active branches exist', () => {
  assert.match(appJs, /#invCountBranch'\)\?\.addEventListener\('change'/);
  assert.match(appJs, /Selecciona la sucursal donde realizas el conteo físico/);
  assert.match(appJs, /branch_id:\s*targetBranchId/);
  assert.match(appJs, /Conteo guardado en \$\{branchLabel\}/);
});
