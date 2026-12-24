const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const kardex = require('../src/utils/cutsKardex');

test('la brecha de apertura distingue de menos, de más, coincide y sin cierre previo', () => {
  assert.equal(kardex.classifyOpening(null), 'none');
  assert.equal(kardex.classifyOpening(undefined), 'none');
  assert.equal(kardex.classifyOpening(0), 'match');
  assert.equal(kardex.classifyOpening(0.004), 'match', 'menos de un centavo cuenta como coincidencia');
  assert.equal(kardex.classifyOpening(-50), 'short');
  assert.equal(kardex.classifyOpening(0.01), 'over');
  assert.equal(kardex.classifyOpening(100), 'over');
});

test('openingCheck compara el fondo inicial contra lo contado al cierre anterior', () => {
  const short = kardex.openingCheck({ opening_amount: 1450, prev_id: 2, prev_closing_amount: 1500, prev_closed_at: '11 Dec 2026, 21:30', prev_closed_by: 'ana' });
  assert.deepEqual(short, { status: 'short', gap: -50, prevId: 2, prevClosing: 1500, prevClosedAt: '11 Dec 2026, 21:30', prevClosedBy: 'ana' });

  const over = kardex.openingCheck({ opening_amount: 1900, prev_id: 3, prev_closing_amount: 1800 });
  assert.equal(over.status, 'over');
  assert.equal(over.gap, 100);

  // 0.1 + 0.2 no debe producir una alerta falsa por punto flotante
  assert.equal(kardex.openingCheck({ opening_amount: 0.3, prev_id: 1, prev_closing_amount: 0.1 + 0.2 }).status, 'match');

  const first = kardex.openingCheck({ opening_amount: 500, prev_id: null, prev_closing_amount: null });
  assert.deepEqual(first, { status: 'none', gap: null, prevId: null, prevClosing: null, prevClosedAt: null, prevClosedBy: null });
  // un turno previo sin conteo no se puede comparar
  assert.equal(kardex.openingCheck({ opening_amount: 500, prev_id: 4, prev_closing_amount: null }).status, 'none');
});

test('filtros y periodos desconocidos caen en el valor seguro', () => {
  assert.equal(kardex.normalizeFocus('short'), 'short');
  assert.equal(kardex.normalizeFocus("x'; DROP TABLE orders; --"), 'all');
  assert.equal(kardex.normalizePeriod('30d'), '30d');
  assert.equal(kardex.normalizePeriod('ayer'), 'all');
  for (const focus of kardex.CUT_FOCUS) assert.ok(focus in kardex.FOCUS_SQL, `falta SQL para ${focus}`);
});

test('el resumen convierte la fila SQL en números y redondea montos', () => {
  const summary = kardex.cleanSummary({ total: '8', open_count: 2, compared_count: 5, mismatch_count: 3, short_count: 2, over_count: 1, short_amount: -79.999, over_amount: 100, difference_count: 1, difference_short_amount: -20, difference_over_amount: 0 });
  assert.deepEqual(summary, { total: 8, open: 2, compared: 5, mismatch: 3, short: 2, over: 1, shortAmount: -80, overAmount: 100, difference: 1, differenceShortAmount: -20, differenceOverAmount: 0 });
  assert.equal(kardex.cleanSummary(undefined).total, 0);
});

test('la consulta ata cada corte a su turno anterior de la misma sucursal en una sola pasada', () => {
  const sql = kardex.CUTS_CHAIN_CTE;
  // ventana (no subconsulta por fila) sobre los turnos con actividad de la misma sucursal
  assert.match(sql, /COALESCE\(s\.branch_id, 0\) AS chain_key/);
  assert.match(sql, /PARTITION BY f\.chain_key ORDER BY f\.opened_at, f\.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING/);
  assert.match(sql, /NOT p\.is_empty AND p\.before_count = c\.before_count - 1/);
  assert.match(sql, /prev_status = 'closed' AND c\.prev_closing_amount IS NOT NULL/);
  assert.match(sql, /\{s\}\.pos_sessions/);
  assert.doesNotMatch(sql, /\$\d/, 'sin parámetros: se filtra afuera de la CTE');
});

test('/api/pos/cuts entrega resumen, periodo, pestaña y la comparación por fila sin romper el alcance de cajas', () => {
  const pos = read('src/routes/pos.js');
  const cuts = pos.slice(pos.indexOf("router.get('/cuts'"));
  assert.match(cuts, /opening_amount::float AS opening_amount/);
  assert.match(cuts, /CUTS_CHAIN_CTE/);
  assert.match(cuts, /opening_check: cutOpeningCheck\(row\)/);
  assert.match(cuts, /summary, historyTotal, page, pageSize, total, totalPages, search, branchId, period, focus/);
  // cada caja sigue limitada a su sucursal
  assert.match(cuts, /isCashier\s*\n?\s*\? \(req\.user\?\.branchId \? String\(req\.user\.branchId\) : 'general'\)/);
  // los contadores ignoran la pestaña activa; las filas sí la aplican
  assert.match(cuts, /FROM cut_base ps \$\{whereSql\}/);
  assert.match(cuts, /FROM cut_base ps \$\{rowWhereSql\}/);
  // las columnas internas de la cadena no se filtran al cliente
  assert.match(cuts, /const \{ prev_id, prev_closing_amount, prev_closed_by, prev_closed_at, \.\.\.session \} = row/);
  // validación de fechas del rango
  assert.match(cuts, /La fecha inicial no puede ser mayor que la fecha final/);
});

test('la vista de cortes tiene KPIs, alerta, pestañas, periodo y conserva los ids existentes', () => {
  const html = read('public/app.html');
  const view = html.slice(html.indexOf('id="view-cortes"'), html.indexOf('</section>', html.indexOf('id="view-cortes"')));
  for (const id of ['cutsKpis', 'cutsAlert', 'cutsTabs', 'cutsPeriodFilter', 'cutsCustomRange', 'cutsStartDate', 'cutsEndDate', 'cutsApplyRange', 'cutsBranchFilter', 'cutsSearch', 'cutsPageSize', 'cutsResultSummary', 'cutsHistoryTable', 'cutsPagination']) {
    assert.match(view, new RegExp(`id="${id}"`), `falta #${id}`);
  }
  for (const focus of kardex.CUT_FOCUS) assert.match(view, new RegExp(`data-cuts-focus="${focus}"`), `falta pestaña ${focus}`);
  assert.match(html, /\/static\/css\/cuts-kardex\.css\?v=/);
  const css = read('public/css/cuts-kardex.css');
  for (const cls of ['.ck-kpi', '.ck-alert', '.ck-tab', '.ck-table', '.ck-chip.short', '.ck-chip.over', '.ck-chip.match', '.ck-ledger', '.ck-line.total']) {
    assert.ok(css.includes(cls), `falta estilo ${cls}`);
  }
});

test('el libro de cortes ordena Cierre anterior → Fondo inicial → Diferencia y no usa el etiquetado automático por columnas', () => {
  const app = read('public/js/app.js');
  const head = app.match(/<table class="ck-table">[\s\S]*?<\/thead>/)[0];
  const order = ['Cierre anterior', 'Fondo inicial', 'Diferencia', 'Esperado', 'Contado'].map((label) => head.indexOf(`>${label}</th>`));
  assert.ok(order.every((index) => index > 0), 'todas las columnas existen');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'orden de columnas');
  const row = app.slice(app.indexOf('function renderCutRow(row)'), app.indexOf('function historicalCutResult'));
  const labels = ['Corte', 'Turno', 'Cierre anterior', 'Fondo inicial', 'Dif. apertura', 'Ventas', 'Esperado', 'Contado', 'Dif. cierre', 'Acciones'].map((label) => row.indexOf(`data-label="${label}"`));
  assert.ok(labels.every((index) => index > 0) && [...labels].sort((a, b) => a - b).join() === labels.join(), 'celdas en el orden del encabezado');
  // enhanceResponsiveTables reescribiría data-label por posición de <th> y desalinearía el encabezado agrupado
  assert.match(app, /\.table-wrap table:not\(\.branch-stock-table\):not\(\.ck-table\)/);
  assert.match(app, /data-print-cut/);
  assert.match(app, /printPosCloseReport\(historicalCutResult/);
});

function clientHelpers() {
  const app = read('public/js/app.js');
  const pick = (from, to) => app.slice(app.indexOf(from), app.indexOf(to));
  const code = [
    pick('function cutsSigned', 'function renderCutsKpis'),
    pick('function renderCutRow(row)', 'function historicalCutResult'),
    pick('function cutsLedgerHtml', 'function openCutDetail'),
  ].join('\n');
  const context = {
    fmtMoney: (n) => `$${Number(n || 0).toFixed(2)}`,
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  };
  vm.runInNewContext(`${code}\nthis.cutsSigned = cutsSigned; this.renderCutRow = renderCutRow; this.cutsLedgerHtml = cutsLedgerHtml;`, context);
  return context;
}

test('cada fila marca de menos / de más / coincide con su color y monto', () => {
  const { renderCutRow, cutsSigned } = clientHelpers();
  assert.equal(cutsSigned(-50), '−$50.00');
  assert.equal(cutsSigned(100), '+$100.00');
  assert.equal(cutsSigned(0), '$0.00');

  const base = { id: 9, status: 'closed', branch_name: 'Centro', opened_by: 'ana', closed_by: 'luis', opened_at: '12 Dec 2026, 09:00', closed_at: '12 Dec 2026, 21:30', closing_amount: 1800, expected_amount: 1820, expected_cash: 1820, difference_amount: -20, totals: { totalSales: 900, tickets: 1 } };
  const short = renderCutRow({ ...base, opening_amount: 1450, opening_check: { status: 'short', gap: -50, prevId: 8, prevClosing: 1500, prevClosedAt: '11 Dec 2026, 21:30' } });
  assert.match(short, /ck-row\s+is-short/);
  assert.match(short, /ck-chip short[^>]*>.*−\$50\.00<small>de menos</s);
  assert.match(short, /\$1500\.00<\/span><small>Corte #8/);
  assert.match(short, /ck-chip short.*−\$20\.00<small>faltante/s, 'el arqueo del cierre también se marca');
  assert.match(short, /1 ticket</);

  const over = renderCutRow({ ...base, opening_amount: 1900, difference_amount: 0, opening_check: { status: 'over', gap: 100, prevId: 8, prevClosing: 1800, prevClosedAt: 'x' } });
  assert.match(over, /ck-row\s+is-over/);
  assert.match(over, /\+\$100\.00<small>de más/);
  assert.match(over, /Cuadra/);

  const match = renderCutRow({ ...base, opening_amount: 1500, difference_amount: 0, opening_check: { status: 'match', gap: 0, prevId: 8, prevClosing: 1500, prevClosedAt: 'x' } });
  assert.match(match, /is-match/);
  assert.match(match, /Coincide/);

  const open = renderCutRow({ ...base, status: 'open', closed_at: null, closing_amount: null, difference_amount: null, opening_amount: 500, opening_check: { status: 'none', gap: null } });
  assert.match(open, /is-none/);
  assert.match(open, /Sin cierre previo/);
  assert.match(open, /Sin turno anterior/);
  assert.match(open, /En curso/);
});

test('el nombre del usuario se escapa en la tabla', () => {
  const { renderCutRow } = clientHelpers();
  const html = renderCutRow({ id: 1, status: 'closed', branch_name: '<img src=x>', opened_by: '"><script>1</script>', closed_by: 'x', opening_amount: 0, closing_amount: 0, expected_cash: 0, difference_amount: 0, totals: {}, opening_check: { status: 'none' } });
  assert.doesNotMatch(html, /<img src=x>|<script>1/);
});

test('el kárdex del detalle suma de apertura a esperado y expone cualquier ajuste', () => {
  const { cutsLedgerHtml } = clientHelpers();
  const row = {
    id: 5, status: 'closed', opening_amount: 1000, closing_amount: 1500, difference_amount: 0, expected_cash: 1500,
    totals: { collected: { cash: 700 }, movements: { income: 100, withdrawal: 200, expense: 100 } },
    opening_check: { status: 'short', gap: -20, prevId: 4, prevClosing: 1020, prevClosedAt: '10 Dec 2026, 21:00', prevClosedBy: 'ana' },
  };
  const html = cutsLedgerHtml(row);
  for (const text of ['Cierre anterior', 'Corte #4', 'cerró ana', 'Fondo inicial', '+ Efectivo cobrado', '− Retiros', '= Efectivo esperado', 'Efectivo contado', 'Diferencia al cierre']) {
    assert.ok(html.includes(text), `falta «${text}»`);
  }
  assert.doesNotMatch(html, /Otros ajustes/, '1000 + 700 + 100 − 200 − 100 = 1500: sin ajuste');
  // si el esperado guardado no cuadra con los movimientos, el kárdex lo muestra en vez de esconderlo
  assert.match(cutsLedgerHtml({ ...row, expected_cash: 1550 }), /Otros ajustes[\s\S]*\+\$50\.00/);
});

test('abrir Cortes muestra todo el historial; un periodo vacío avisa que hay cortes en otras fechas', () => {
  const app = read('public/js/app.js');
  const html = read('public/app.html');
  assert.match(app, /let CUTS_PERIOD = 'all';/, 'por defecto no esconde cortes antiguos');
  assert.match(html, /<option value="all" selected>Todo el historial<\/option>/);
  assert.doesNotMatch(html, /<option value="30d" selected>/);
  // el servidor cuenta lo que queda fuera del periodo solo cuando la vista quedó vacía
  const pos = read('src/routes/pos.js');
  const cuts = pos.slice(pos.indexOf("router.get('/cuts'"));
  assert.match(cuts, /summary\.total === 0 && period !== 'all'/);
  assert.match(cuts, /historyTotal/);
  // el cliente ofrece volver al historial completo y no pinta verde un periodo sin cortes
  assert.match(app, /hiddenByPeriod/);
  assert.match(app, /data-cuts-all/);
  assert.match(app, /kpi\('idle'/);
});
