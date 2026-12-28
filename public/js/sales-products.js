/* ===== Ventas por producto ===== */
(() => {
  let SBP_DATA = null;
  let SBP_PERIOD = 'day';
  let SBP_START = '';
  let SBP_END = '';
  let SBP_BRANCH = 'all';
  let SBP_CATEGORY = 'all';
  let SBP_SEARCH = '';
  let SBP_SORT_KEY = 'sales';
  let SBP_SORT_DIR = 'desc';
  let SBP_LOADED_ONCE = false;

  function sbpFmtQty(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num)) return '0';
    return num.toLocaleString('es-MX', { maximumFractionDigits: 3 });
  }

  function sbpFmtDateShort(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  function sbpPeriodLabel(period) {
    const p = period || SBP_DATA?.period || { key: SBP_PERIOD, startDate: SBP_START, endDate: SBP_END };
    if (p.key === 'day') return `Hoy · ${sbpFmtDateShort(p.startDate)}`;
    if (p.key === 'week') return `Semana · ${sbpFmtDateShort(p.startDate)} al ${sbpFmtDateShort(p.endDate)}`;
    if (p.key === 'month') return `Mes · ${sbpFmtDateShort(p.startDate)} al ${sbpFmtDateShort(p.endDate)}`;
    return p.startDate === p.endDate
      ? `Día · ${sbpFmtDateShort(p.startDate)}`
      : `Del ${sbpFmtDateShort(p.startDate)} al ${sbpFmtDateShort(p.endDate)}`;
  }

  function sbpFilteredProducts() {
    const list = Array.isArray(SBP_DATA?.products) ? SBP_DATA.products : [];
    const q = SBP_SEARCH.trim().toLowerCase();
    const filtered = !q
      ? [...list]
      : list.filter((row) =>
          String(row.name || '').toLowerCase().includes(q)
          || String(row.categoryName || '').toLowerCase().includes(q)
        );
    filtered.sort((a, b) => {
      if (SBP_SORT_KEY === 'name' || SBP_SORT_KEY === 'categoryName') {
        const cmp = String(a[SBP_SORT_KEY] || '').localeCompare(String(b[SBP_SORT_KEY] || ''), 'es-MX');
        return SBP_SORT_DIR === 'asc' ? cmp : -cmp;
      }
      const va = Number(a[SBP_SORT_KEY] || 0);
      const vb = Number(b[SBP_SORT_KEY] || 0);
      const cmp = va - vb;
      if (cmp !== 0) return SBP_SORT_DIR === 'asc' ? cmp : -cmp;
      return String(a.name || '').localeCompare(String(b.name || ''), 'es-MX');
    });
    return filtered;
  }

  function sbpFilteredTotals(rows) {
    const totalSales = rows.reduce((s, r) => s + Number(r.sales || 0), 0);
    const totalCogs = rows.reduce((s, r) => s + Number(r.cogs || 0), 0);
    const totalCommission = rows.reduce((s, r) => s + Number(r.commission || 0), 0);
    const totalProfit = totalSales - totalCogs - totalCommission;
    const totalUnits = rows.reduce((s, r) => s + Number(r.quantity || 0), 0);
    const marginPercent = totalSales > 0 ? (totalProfit / totalSales) * 100 : 0;
    return { totalSales, totalCogs, totalCommission, totalProfit, totalUnits, marginPercent };
  }

  // Comisiones de plataformas y terminales como costo (interruptor del dueño).
  const sbpWithCommissions = () => Boolean(SBP_DATA?.commissions?.enabled);

  function sbpCommissionNotes(row) {
    const count = Number(row.commissionUnits || 0);
    if (!count) return [];
    const plain = Number(row.quantity || 0) - count;
    const unit = Number(row.unitCost || 0);
    const notes = [];
    if (plain > 0.0001) notes.push(`${sbpFmtQty(plain)} a ${fmtMoney(unit)}`);
    notes.push(`${sbpFmtQty(count)} a ${fmtMoney(unit + Number(row.unitCommission || 0))}${Number(row.commissionEstimated || 0) > 0 ? ' · estimado' : ''}`);
    return notes;
  }

  function renderSbpCommissionBox() {
    const box = $('#sbpCommissionBox');
    const info = SBP_DATA?.commissions;
    if (!box) return;
    box.hidden = !info;
    if (!info) return;
    const toggle = $('#sbpCommissionSwitch');
    toggle.checked = Boolean(info.enabled);
    toggle.disabled = !info.canManage;
    $('#sbpCommissionBtn').hidden = !info.canManage;
    let hint;
    if (!info.enabled) {
      hint = 'Apagado: el costo es sólo el de la receta. Enciéndelo para sumar lo que te cobran por lo vendido en plataformas y con terminal.';
    } else if (info.total > 0) {
      const parts = [];
      if (info.platform > 0) parts.push(`plataformas ${fmtMoney(info.platform)}`);
      if (info.terminal > 0) parts.push(`terminales ${fmtMoney(info.terminal)}`);
      hint = `Se sumaron ${fmtMoney(info.total)} (${parts.join(' · ')}) sólo a lo vendido por esos medios.`;
      if (info.estimated > 0) hint += ` De eso, ${fmtMoney(info.estimated)} es estimado con la conciliación más cercana porque esos días aún no se concilian.`;
    } else {
      hint = info.reconciled
        ? 'No hay comisión para las ventas de este periodo y filtro.'
        : 'Todavía no hay conciliaciones cercanas a este periodo. Concilia aquí o en Bancos para que aparezcan.';
    }
    if (info.enabled && info.unallocated > 0) hint += ` ${fmtMoney(info.unallocated)} conciliados no tienen ventas a las cuales asignarse.`;
    $('#sbpCommissionHint').textContent = hint;
  }

  async function saveSbpCommissionSwitch(input) {
    const includeCommissions = input.checked;
    input.disabled = true;
    try {
      await api('/api/sales/by-product/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ includeCommissions }) });
      toast(includeCommissions ? 'Las comisiones se suman al costo' : 'El costo vuelve a ser sólo el de la receta');
      await loadSalesByProduct();
    } catch (error) {
      input.checked = !includeCommissions;
      toast(error.message || 'No se pudo guardar el cambio', true);
    } finally {
      input.disabled = !SBP_DATA?.commissions?.canManage;
    }
  }

  function syncSbpPeriodButtons() {
    document.querySelectorAll('#sbpPeriodFilter [data-sbp-period]').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.sbpPeriod === SBP_PERIOD);
    });
    const rangeWrap = $('#sbpCustomDates');
    if (rangeWrap) rangeWrap.hidden = SBP_PERIOD !== 'custom';
  }

  function populateSbpFilters() {
    const branchSel = $('#sbpBranchFilter');
    if (branchSel && Array.isArray(SBP_DATA?.branches)) {
      branchSel.innerHTML = '<option value="all">Todas las sucursales (General)</option>'
        + SBP_DATA.branches.map((b) => `<option value="${b.id}">${esc(b.name)}${b.active ? '' : ' · Inactiva'}</option>`).join('')
        + '<option value="general">Sin sucursal asignada</option>';
      branchSel.value = SBP_BRANCH;
    }
    const catSel = $('#sbpCategoryFilter');
    if (catSel && Array.isArray(SBP_DATA?.categories)) {
      catSel.innerHTML = '<option value="all">Todas las categorías</option>'
        + SBP_DATA.categories.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')
        + '<option value="none">Sin categoría</option>';
      catSel.value = SBP_CATEGORY;
    }
    if (SBP_DATA?.period) {
      if ($('#sbpStartDate')) $('#sbpStartDate').value = SBP_DATA.period.startDate || '';
      if ($('#sbpEndDate')) $('#sbpEndDate').value = SBP_DATA.period.endDate || '';
      SBP_START = SBP_DATA.period.startDate || SBP_START;
      SBP_END = SBP_DATA.period.endDate || SBP_END;
    }
    const scopeBadge = $('#sbpScopeBadge');
    if (scopeBadge && SBP_DATA) {
      scopeBadge.textContent = `${SBP_DATA.scope?.branchName || 'General'} · ${sbpPeriodLabel(SBP_DATA.period)}`;
    }
  }

  function renderSbpStats(rows) {
    const host = $('#sbpStats');
    if (!host || !SBP_DATA) return;
    const isSearchFiltered = Boolean(SBP_SEARCH.trim());
    const totals = isSearchFiltered ? sbpFilteredTotals(rows) : {
      totalSales: Number(SBP_DATA.summary?.totalSales || 0),
      totalCogs: Number(SBP_DATA.summary?.totalCogs || 0),
      totalCommission: Number(SBP_DATA.summary?.totalCommission || 0),
      totalProfit: Number(SBP_DATA.summary?.totalProfit || 0),
      totalUnits: Number(SBP_DATA.summary?.totalUnits || 0),
      marginPercent: Number(SBP_DATA.summary?.marginPercent || 0),
    };
    const distinctProducts = isSearchFiltered ? rows.length : Number(SBP_DATA.summary?.distinctProducts || 0);
    const tickets = Number(SBP_DATA.summary?.totalTickets || 0);
    const top = rows[0] || SBP_DATA.summary?.topProduct || null;

    host.innerHTML = `
      <div class="card sbp-stat">
        <div class="sbp-stat-ic ic-blue"><i class="ph-bold ph-currency-dollar"></i></div>
        <div><small>Ventas de productos</small><strong>${fmtMoney(totals.totalSales)}</strong><span>${tickets} ticket${tickets === 1 ? '' : 's'} en el periodo</span></div>
      </div>
      <div class="card sbp-stat">
        <div class="sbp-stat-ic ic-violet"><i class="ph-bold ph-package"></i></div>
        <div><small>Unidades vendidas</small><strong>${sbpFmtQty(totals.totalUnits)}</strong><span>${distinctProducts} producto${distinctProducts === 1 ? '' : 's'} distintos</span></div>
      </div>
      <div class="card sbp-stat">
        <div class="sbp-stat-ic ic-amber"><i class="ph-bold ph-coins"></i></div>
        <div><small>${sbpWithCommissions() ? 'Costo con comisiones' : 'Costo de venta (COGS)'}</small><strong>${fmtMoney(totals.totalCogs + totals.totalCommission)}</strong><span>${sbpWithCommissions() ? `Receta ${fmtMoney(totals.totalCogs)} + comisiones ${fmtMoney(totals.totalCommission)} · ` : ''}Margen bruto: ${totals.marginPercent.toFixed(1)}%</span></div>
      </div>
      <div class="card sbp-stat ${totals.totalProfit < 0 ? 'is-loss' : ''}">
        <div class="sbp-stat-ic ic-emerald"><i class="ph-bold ph-trend-up"></i></div>
        <div><small>Utilidad bruta</small><strong>${fmtMoney(totals.totalProfit)}</strong><span>${top ? `Top: ${esc(top.name)}` : 'Sin ventas en el periodo'}</span></div>
      </div>
    `;
  }

  function renderSbpBranchCards() {
    const wrap = $('#sbpBranchesWrap');
    const host = $('#sbpBranchesGrid');
    if (!wrap || !host) return;
    const branches = Array.isArray(SBP_DATA?.branchTotals) ? SBP_DATA.branchTotals : [];
    if (SBP_BRANCH !== 'all' || branches.length < 2) {
      wrap.hidden = true;
      host.innerHTML = '';
      return;
    }
    wrap.hidden = false;
    host.innerHTML = branches.map((b) => `
      <button type="button" class="card sbp-branch-card" data-sbp-jump-branch="${b.branchId ? b.branchId : 'general'}" title="Filtrar solo ${esc(b.branchName)}">
        <div class="sbp-branch-card-top">
          <b><i class="ph-bold ph-storefront"></i> ${esc(b.branchName)}</b>
          <span>${Number(b.salesSharePercent || 0).toFixed(1)}%</span>
        </div>
        <strong>${fmtMoney(b.sales)}</strong>
        <small>${sbpFmtQty(b.quantity)} uds · ${b.distinctProducts} prod. · ${b.tickets} tickets · Utilidad ${fmtMoney(b.grossProfit)}</small>
      </button>
    `).join('');

    host.querySelectorAll('[data-sbp-jump-branch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        SBP_BRANCH = btn.dataset.sbpJumpBranch || 'all';
        if ($('#sbpBranchFilter')) $('#sbpBranchFilter').value = SBP_BRANCH;
        loadSalesByProduct();
      });
    });
  }

  function renderSbpTable() {
    const tbody = $('#sbpTbody');
    const tfoot = $('#sbpTfoot');
    if (!tbody || !tfoot) return;

    const rows = sbpFilteredProducts();
    renderSbpCommissionBox();
    renderSbpStats(rows);
    renderSbpBranchCards();
    const withCommissions = sbpWithCommissions();
    $('#sbpCommissionTh').hidden = !withCommissions;
    if (!withCommissions && SBP_SORT_KEY === 'commission') SBP_SORT_KEY = 'sales';

    document.querySelectorAll('#sbpTable th.sbp-sortable').forEach((th) => {
      th.classList.remove('sort-asc', 'sort-desc');
      if (th.dataset.sbpSort === SBP_SORT_KEY) {
        th.classList.add(SBP_SORT_DIR === 'asc' ? 'sort-asc' : 'sort-desc');
      }
    });

    const hasRows = rows.length > 0;
    if ($('#sbpPdfBtn')) $('#sbpPdfBtn').disabled = !hasRows;
    if ($('#sbpPrintBtn')) $('#sbpPrintBtn').disabled = !hasRows;
    if ($('#sbpExcelBtn')) $('#sbpExcelBtn').disabled = !hasRows;

    if (!hasRows) {
      tbody.innerHTML = `<tr><td colspan="${withCommissions ? 11 : 10}"><div class="empty-cell">No hay ventas de productos registradas para <b>${esc(sbpPeriodLabel())}</b> en <b>${esc(SBP_DATA?.scope?.branchName || 'esta selección')}</b>.</div></td></tr>`;
      tfoot.innerHTML = '';
      return;
    }

    const showBranchChips = SBP_BRANCH === 'all';
    tbody.innerHTML = rows.map((row, idx) => {
      const tone = row.grossProfit < 0 ? 'loss' : row.grossProfit > 0 ? 'profit' : 'neutral';
      const branchChips = showBranchChips && Array.isArray(row.branches) && row.branches.length > 1
        ? `<div class="sbp-branch-chips">${row.branches.map((b) => `<span>${esc(b.branchName)}: <b>${sbpFmtQty(b.quantity)}</b></span>`).join('')}</div>`
        : '';
      return `<tr>
        <td class="num sbp-rank">${idx + 1}</td>
        <td>
          <b>${esc(row.name)}</b>
          ${branchChips}
        </td>
        <td><span class="costing-category-pill">${esc(row.categoryName)}</span></td>
        <td class="num"><b>${sbpFmtQty(row.quantity)}</b></td>
        <td class="num">${row.tickets}</td>
        <td class="num">${fmtMoney(row.avgPrice)}</td>
        <td class="num"><b>${fmtMoney(row.sales)}</b></td>
        <td class="num">
          <div class="sbp-share-cell" title="Costo actual de la receta × unidades vendidas">
            <span>${fmtMoney(row.cogs)}</span>
            ${Number(row.unitCost || 0) > 0 ? `<small>${sbpFmtQty(row.quantity)} × ${fmtMoney(row.unitCost)}</small>` : ''}
          </div>
        </td>
        ${withCommissions ? `<td class="num">
          <div class="sbp-share-cell" title="Unidades sin comisión a costo de receta y unidades cobradas por plataforma o terminal a costo de receta más su comisión promedio">
            <span class="${Number(row.commission) > 0 ? 'sbp-commission' : ''}">${fmtMoney(row.commission)}</span>
            ${sbpCommissionNotes(row).map((note) => `<small>${note}</small>`).join('')}
          </div>
        </td>` : ''}
        <td class="num"><strong class="costing-profit-value ${tone}">${fmtMoney(row.grossProfit)}</strong></td>
        <td class="num">
          <div class="sbp-share-cell">
            <strong class="costing-margin-value ${tone}">${Number(row.marginPercent || 0).toFixed(1)}%</strong>
            <small>${Number(row.salesSharePercent || 0).toFixed(1)}% del total</small>
          </div>
        </td>
      </tr>`;
    }).join('');

    const totals = sbpFilteredTotals(rows);
    const totalTone = totals.totalProfit < 0 ? 'loss' : 'profit';
    tfoot.innerHTML = `<tr>
      <td colspan="3"><b>TOTALES (${rows.length} producto${rows.length === 1 ? '' : 's'})</b></td>
      <td class="num"><b>${sbpFmtQty(totals.totalUnits)}</b></td>
      <td class="num"><b>${Number(SBP_DATA?.summary?.totalTickets || 0)}</b></td>
      <td class="num">—</td>
      <td class="num"><b>${fmtMoney(totals.totalSales)}</b></td>
      <td class="num"><b>${fmtMoney(totals.totalCogs)}</b></td>
      ${withCommissions ? `<td class="num"><b>${fmtMoney(totals.totalCommission)}</b></td>` : ''}
      <td class="num"><strong class="costing-profit-value ${totalTone}">${fmtMoney(totals.totalProfit)}</strong></td>
      <td class="num"><strong class="costing-margin-value ${totalTone}">${totals.marginPercent.toFixed(1)}%</strong></td>
    </tr>`;
  }

  async function loadSalesByProduct({ resetToToday = false } = {}) {
    if (resetToToday && !SBP_LOADED_ONCE) {
      SBP_PERIOD = 'day';
      SBP_BRANCH = 'all';
      SBP_CATEGORY = 'all';
      SBP_SEARCH = '';
      if ($('#sbpSearch')) $('#sbpSearch').value = '';
    }
    syncSbpPeriodButtons();

    const params = new URLSearchParams({
      period: SBP_PERIOD,
      branch: SBP_BRANCH,
      category: SBP_CATEGORY,
    });
    if (SBP_PERIOD === 'custom') {
      const start = $('#sbpStartDate')?.value || SBP_START;
      const end = $('#sbpEndDate')?.value || SBP_END;
      if (start) params.set('startDate', start);
      if (end) params.set('endDate', end);
    }

    try {
      SBP_DATA = await api(`/api/sales/by-product?${params.toString()}`);
      SBP_LOADED_ONCE = true;
      populateSbpFilters();
      renderSbpTable();
    } catch (error) {
      toast(error.message || 'No se pudieron cargar las ventas por producto', true);
    }
  }

  function sbpFileBase() {
    const branchSlug = String(SBP_DATA?.scope?.branchName || 'general')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const p = SBP_DATA?.period || {};
    const range = p.startDate === p.endDate ? (p.startDate || 'hoy') : `${p.startDate}_a_${p.endDate}`;
    return `ventas_por_producto_${branchSlug || 'general'}_${range}`;
  }

  function exportSalesByProductPdf() {
    const rows = sbpFilteredProducts();
    if (!rows.length) return toast('No hay ventas de productos para exportar', true);
    if (!globalThis.jspdf?.jsPDF) return toast('No se pudo preparar la librería PDF', true);

    const doc = new globalThis.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'letter' });
    const businessName = ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';
    const scopeName = SBP_DATA?.scope?.branchName || 'Todas las sucursales (General)';
    const periodText = sbpPeriodLabel(SBP_DATA?.period);
    const totals = sbpFilteredTotals(rows);
    // Con comisiones encendidas cada tabla lleva su columna después del costo.
    const withCommissions = sbpWithCommissions();
    const extra = (value) => (withCommissions ? [value] : []);

    doc.setFontSize(16);
    doc.setTextColor(15, 23, 42);
    doc.text(String(businessName), 14, 15);
    doc.setFontSize(11.5);
    doc.setTextColor(79, 70, 229);
    doc.text('Reporte de Ventas por Producto', 14, 21.5);
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(`Sucursal: ${scopeName}   |   Periodo: ${periodText}`, 14, 27);
    doc.text(`Generado: ${fmtBusinessDateTime()}${SBP_SEARCH.trim() ? `   |   Filtro: "${SBP_SEARCH.trim()}"` : ''}`, 14, 31.8);

    // Executive KPI summary band
    doc.autoTable({
      startY: 35,
      theme: 'grid',
      head: [['Ventas totales', 'Unidades vendidas', 'Productos distintos', 'Tickets', 'Costo de venta', ...extra('Comisiones'), 'Utilidad bruta', 'Margen']],
      body: [[
        fmtMoney(totals.totalSales),
        sbpFmtQty(totals.totalUnits),
        String(rows.length),
        String(Number(SBP_DATA?.summary?.totalTickets || 0)),
        fmtMoney(totals.totalCogs),
        ...extra(fmtMoney(totals.totalCommission)),
        fmtMoney(totals.totalProfit),
        `${totals.marginPercent.toFixed(1)}%`,
      ]],
      styles: { fontSize: 8.5, halign: 'center', cellPadding: 2.5 },
      headStyles: { fillColor: [30, 27, 75], textColor: 255, fontStyle: 'bold' },
      bodyStyles: { fontStyle: 'bold', textColor: [15, 23, 42] },
      margin: { left: 14, right: 14 },
    });

    const tableBody = rows.map((row, idx) => [
      String(idx + 1),
      row.name,
      row.categoryName,
      sbpFmtQty(row.quantity),
      String(row.tickets),
      fmtMoney(row.avgPrice),
      fmtMoney(row.sales),
      fmtMoney(row.cogs),
      ...extra(fmtMoney(row.commission)),
      fmtMoney(row.grossProfit),
      `${Number(row.marginPercent || 0).toFixed(1)}%`,
      `${Number(row.salesSharePercent || 0).toFixed(1)}%`,
    ]);
    tableBody.push([
      '',
      `TOTALES (${rows.length} productos)`,
      '',
      sbpFmtQty(totals.totalUnits),
      String(Number(SBP_DATA?.summary?.totalTickets || 0)),
      '—',
      fmtMoney(totals.totalSales),
      fmtMoney(totals.totalCogs),
      ...extra(fmtMoney(totals.totalCommission)),
      fmtMoney(totals.totalProfit),
      `${totals.marginPercent.toFixed(1)}%`,
      '100%',
    ]);

    doc.autoTable({
      startY: (doc.lastAutoTable?.finalY || 52) + 5,
      theme: 'striped',
      head: [['#', 'Producto', 'Categoría', 'Unidades', 'Tickets', 'Precio prom.', 'Venta total', 'Costo', ...extra('Comisión'), 'Utilidad', 'Margen', '% Part.']],
      body: tableBody,
      styles: { fontSize: 7.8, cellPadding: 2.1, overflow: 'linebreak' },
      headStyles: { fillColor: [79, 70, 229], textColor: 255, fontStyle: 'bold' },
      columnStyles: {
        0: { halign: 'right', cellWidth: 9 },
        3: { halign: 'right' },
        4: { halign: 'right' },
        5: { halign: 'right' },
        6: { halign: 'right', fontStyle: 'bold' },
        7: { halign: 'right' },
        8: { halign: 'right', fontStyle: withCommissions ? 'normal' : 'bold' },
        9: { halign: 'right', fontStyle: withCommissions ? 'bold' : 'normal' },
        10: { halign: 'right' },
        11: { halign: 'right' },
      },
      didParseCell: (hookData) => {
        if (hookData.section === 'body' && hookData.row.index === tableBody.length - 1) {
          hookData.cell.styles.fillColor = [238, 242, 255];
          hookData.cell.styles.fontStyle = 'bold';
          hookData.cell.styles.textColor = [30, 27, 75];
        }
      },
      margin: { left: 14, right: 14, bottom: 14 },
    });

    const branchTotals = Array.isArray(SBP_DATA?.branchTotals) ? SBP_DATA.branchTotals : [];
    if (SBP_BRANCH === 'all' && branchTotals.length > 1) {
      const nextY = (doc.lastAutoTable?.finalY || 140) + 8;
      doc.setFontSize(10.5);
      doc.setTextColor(15, 23, 42);
      doc.text('Resumen por sucursal', 14, nextY);
      doc.autoTable({
        startY: nextY + 3,
        theme: 'striped',
        head: [['Sucursal', 'Unidades', 'Productos', 'Tickets', 'Venta total', 'Costo', ...extra('Comisiones'), 'Utilidad', '% Part.']],
        body: branchTotals.map((b) => [
          b.branchName,
          sbpFmtQty(b.quantity),
          String(b.distinctProducts),
          String(b.tickets),
          fmtMoney(b.sales),
          fmtMoney(b.cogs),
          ...extra(fmtMoney(b.commission)),
          fmtMoney(b.grossProfit),
          `${Number(b.salesSharePercent || 0).toFixed(1)}%`,
        ]),
        styles: { fontSize: 8, cellPadding: 2.1 },
        headStyles: { fillColor: [15, 118, 110], textColor: 255, fontStyle: 'bold' },
        margin: { left: 14, right: 14, bottom: 14 },
      });
    }

    const totalPages = doc.internal.getNumberOfPages();
    for (let page = 1; page <= totalPages; page += 1) {
      doc.setPage(page);
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text(`Página ${page} de ${totalPages}`, doc.internal.pageSize.getWidth() - 14, doc.internal.pageSize.getHeight() - 7, { align: 'right' });
    }
    doc.save(`${sbpFileBase()}.pdf`);
    toast(`PDF descargado (${rows.length} producto${rows.length === 1 ? '' : 's'})`);
  }

  function printSalesByProduct() {
    const rows = sbpFilteredProducts();
    if (!rows.length) return toast('No hay ventas de productos para imprimir', true);
    const businessName = ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio';
    const scopeName = SBP_DATA?.scope?.branchName || 'Todas las sucursales (General)';
    const periodText = sbpPeriodLabel(SBP_DATA?.period);
    const totals = sbpFilteredTotals(rows);
    const branchTotals = Array.isArray(SBP_DATA?.branchTotals) ? SBP_DATA.branchTotals : [];
    const withCommissions = sbpWithCommissions();
    const commissionTh = withCommissions ? '<th class="num">Comisión</th>' : '';
    const commissionTd = (value) => (withCommissions ? `<td class="num">${fmtMoney(value)}</td>` : '');

    const w = window.open('', '_blank', 'width=980,height=740');
    if (!w) return toast('Permite ventanas emergentes para imprimir el reporte', true);
    w.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8" /><title>Ventas por producto · ${esc(businessName)}</title>
      <style>
        body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;margin:24px;font-size:12px}
        h1{margin:0;font-size:20px} h2{margin:4px 0 8px;font-size:14px;color:#4f46e5}
        .meta{color:#475569;margin-bottom:14px;font-size:11.5px}
        .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:16px}
        .kpi{border:1px solid #cbd5e1;border-radius:10px;padding:10px 12px;background:#f8fafc}
        .kpi small{display:block;color:#64748b;font-size:10.5px;font-weight:700}
        .kpi b{font-size:16px}
        table{width:100%;border-collapse:collapse;margin-bottom:18px}
        th,td{border-bottom:1px solid #e2e8f0;padding:7px 8px;text-align:left}
        th{background:#f1f5f9;font-size:11px;text-transform:uppercase;letter-spacing:.3px}
        .num{text-align:right}
        tfoot td{background:#eef2ff;font-weight:800;border-top:2px solid #4f46e5}
        @media print { body{margin:10mm} }
      </style></head><body>
      <h1>${esc(businessName)}</h1>
      <h2>Reporte de Ventas por Producto</h2>
      <div class="meta"><b>Sucursal:</b> ${esc(scopeName)} &nbsp;·&nbsp; <b>Periodo:</b> ${esc(periodText)} &nbsp;·&nbsp; <b>Generado:</b> ${esc(fmtBusinessDateTime())}</div>
      <div class="kpis">
        <div class="kpi"><small>Ventas totales</small><b>${fmtMoney(totals.totalSales)}</b></div>
        <div class="kpi"><small>Unidades vendidas</small><b>${sbpFmtQty(totals.totalUnits)} (${rows.length} prod.)</b></div>
        <div class="kpi"><small>${withCommissions ? 'Costo con comisiones' : 'Costo de venta'}</small><b>${fmtMoney(totals.totalCogs + totals.totalCommission)}</b></div>
        <div class="kpi"><small>Utilidad bruta</small><b>${fmtMoney(totals.totalProfit)} (${totals.marginPercent.toFixed(1)}%)</b></div>
      </div>
      <table>
        <thead><tr><th class="num">#</th><th>Producto</th><th>Categoría</th><th class="num">Unidades</th><th class="num">Tickets</th><th class="num">Precio prom.</th><th class="num">Venta total</th><th class="num">Costo</th>${commissionTh}<th class="num">Utilidad</th><th class="num">Margen</th></tr></thead>
        <tbody>${rows.map((r, i) => `<tr><td class="num">${i + 1}</td><td><b>${esc(r.name)}</b></td><td>${esc(r.categoryName)}</td><td class="num">${sbpFmtQty(r.quantity)}</td><td class="num">${r.tickets}</td><td class="num">${fmtMoney(r.avgPrice)}</td><td class="num"><b>${fmtMoney(r.sales)}</b></td><td class="num">${fmtMoney(r.cogs)}</td>${commissionTd(r.commission)}<td class="num"><b>${fmtMoney(r.grossProfit)}</b></td><td class="num">${Number(r.marginPercent || 0).toFixed(1)}%</td></tr>`).join('')}</tbody>
        <tfoot><tr><td colspan="3">TOTALES</td><td class="num">${sbpFmtQty(totals.totalUnits)}</td><td class="num">${Number(SBP_DATA?.summary?.totalTickets || 0)}</td><td class="num">—</td><td class="num">${fmtMoney(totals.totalSales)}</td><td class="num">${fmtMoney(totals.totalCogs)}</td>${commissionTd(totals.totalCommission)}<td class="num">${fmtMoney(totals.totalProfit)}</td><td class="num">${totals.marginPercent.toFixed(1)}%</td></tr></tfoot>
      </table>
      ${SBP_BRANCH === 'all' && branchTotals.length > 1 ? `
        <h3>Resumen por sucursal</h3>
        <table><thead><tr><th>Sucursal</th><th class="num">Unidades</th><th class="num">Tickets</th><th class="num">Venta total</th><th class="num">Costo</th>${commissionTh}<th class="num">Utilidad</th><th class="num">% Part.</th></tr></thead>
        <tbody>${branchTotals.map((b) => `<tr><td><b>${esc(b.branchName)}</b></td><td class="num">${sbpFmtQty(b.quantity)}</td><td class="num">${b.tickets}</td><td class="num"><b>${fmtMoney(b.sales)}</b></td><td class="num">${fmtMoney(b.cogs)}</td>${commissionTd(b.commission)}<td class="num"><b>${fmtMoney(b.grossProfit)}</b></td><td class="num">${Number(b.salesSharePercent || 0).toFixed(1)}%</td></tr>`).join('')}</tbody></table>
      ` : ''}
      <script>window.onload = () => { window.focus(); window.print(); };<\/script>
    </body></html>`);
    w.document.close();
  }

  function exportSalesByProductExcel() {
    const rows = sbpFilteredProducts();
    if (!rows.length) return toast('No hay ventas de productos para exportar', true);
    if (!globalThis.XLSX) return toast('No se pudo preparar la librería de Excel', true);

    const totals = sbpFilteredTotals(rows);
    const wb = XLSX.utils.book_new();
    const summarySheet = XLSX.utils.aoa_to_sheet([
      ['Reporte', 'Ventas por producto'],
      ['Negocio', ME?.tenant?.businessName || SETTINGS?.business_name || 'Negocio'],
      ['Sucursal', SBP_DATA?.scope?.branchName || 'Todas las sucursales (General)'],
      ['Periodo', sbpPeriodLabel(SBP_DATA?.period)],
      ['Generado', fmtBusinessDateTime()],
      [],
      ['Ventas totales', Number(totals.totalSales.toFixed(2))],
      ['Unidades vendidas', Number(totals.totalUnits.toFixed(4))],
      ['Productos distintos', rows.length],
      ['Tickets', Number(SBP_DATA?.summary?.totalTickets || 0)],
      ['Costo de venta', Number(totals.totalCogs.toFixed(2))],
      ...(sbpWithCommissions() ? [['Comisiones de plataformas y terminales', Number(totals.totalCommission.toFixed(2))]] : []),
      ['Utilidad bruta', Number(totals.totalProfit.toFixed(2))],
      ['Margen %', Number(totals.marginPercent.toFixed(1))],
    ]);
    const productSheet = XLSX.utils.json_to_sheet(rows.map((r, i) => ({
      '#': i + 1,
      Producto: r.name,
      Categoría: r.categoryName,
      Unidades: r.quantity,
      Tickets: r.tickets,
      'Precio prom.': r.avgPrice,
      'Venta total': r.sales,
      Costo: r.cogs,
      ...(sbpWithCommissions() ? { Comisión: r.commission, 'Unidades con comisión': r.commissionUnits } : {}),
      Utilidad: r.grossProfit,
      'Margen %': r.marginPercent,
      'Participación %': r.salesSharePercent,
    })));
    XLSX.utils.book_append_sheet(wb, summarySheet, 'Resumen');
    XLSX.utils.book_append_sheet(wb, productSheet, 'Ventas por producto');

    const branchTotals = Array.isArray(SBP_DATA?.branchTotals) ? SBP_DATA.branchTotals : [];
    if (branchTotals.length) {
      const branchSheet = XLSX.utils.json_to_sheet(branchTotals.map((b) => ({
        Sucursal: b.branchName,
        Unidades: b.quantity,
        'Productos distintos': b.distinctProducts,
        Tickets: b.tickets,
        'Venta total': b.sales,
        Costo: b.cogs,
        ...(sbpWithCommissions() ? { Comisiones: b.commission } : {}),
        Utilidad: b.grossProfit,
        'Participación %': b.salesSharePercent,
      })));
      XLSX.utils.book_append_sheet(wb, branchSheet, 'Por sucursal');
    }

    XLSX.writeFile(wb, `${sbpFileBase()}.xlsx`);
    toast(`Excel descargado (${rows.length} producto${rows.length === 1 ? '' : 's'})`);
  }

  document.querySelectorAll('#sbpPeriodFilter [data-sbp-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      SBP_PERIOD = btn.dataset.sbpPeriod || 'day';
      syncSbpPeriodButtons();
      if (SBP_PERIOD !== 'custom') loadSalesByProduct();
    });
  });

  $('#sbpApplyRangeBtn')?.addEventListener('click', () => {
    SBP_PERIOD = 'custom';
    loadSalesByProduct();
  });
  $('#sbpBranchFilter')?.addEventListener('change', (e) => {
    SBP_BRANCH = e.target.value || 'all';
    loadSalesByProduct();
  });
  $('#sbpCategoryFilter')?.addEventListener('change', (e) => {
    SBP_CATEGORY = e.target.value || 'all';
    loadSalesByProduct();
  });
  $('#sbpSearch')?.addEventListener('input', (e) => {
    SBP_SEARCH = String(e.target.value || '');
    renderSbpTable();
  });
  $('#sbpRefreshBtn')?.addEventListener('click', () => loadSalesByProduct());
  $('#sbpCommissionSwitch')?.addEventListener('change', (e) => saveSbpCommissionSwitch(e.currentTarget));
  $('#sbpCommissionBtn')?.addEventListener('click', () => window.openCommissionModal?.({ onSaved: () => loadSalesByProduct() }));
  $('#sbpPdfBtn')?.addEventListener('click', exportSalesByProductPdf);
  $('#sbpPrintBtn')?.addEventListener('click', printSalesByProduct);
  $('#sbpExcelBtn')?.addEventListener('click', exportSalesByProductExcel);

  document.querySelectorAll('#sbpTable th.sbp-sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sbpSort;
      if (!key) return;
      if (SBP_SORT_KEY === key) {
        SBP_SORT_DIR = SBP_SORT_DIR === 'asc' ? 'desc' : 'asc';
      } else {
        SBP_SORT_KEY = key;
        SBP_SORT_DIR = key === 'name' || key === 'categoryName' ? 'asc' : 'desc';
      }
      renderSbpTable();
    });
  });

  window.loadSalesByProduct = () => loadSalesByProduct({ resetToToday: true });
})();
