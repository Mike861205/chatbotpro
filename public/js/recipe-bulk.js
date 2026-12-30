/* ===== Centro de Recetas y Autoligado Masivo ===== */
(() => {
  let RB_OVERVIEW = null;
  let RB_ACTIVE_TAB = 'auto';
  let RB_AUTO_ROWS = [];
  const RB_AUTO_CHECKED = new Set();
  const RB_BATCH_SELECTED = new Set();
  let RB_BATCH_DRAFT_ITEMS = [];
  const RB_CLONE_TARGETS = new Set();
  let RB_CLONE_MULT = 1;
  let RB_BOUND = false;
  // La IA cuesta: sólo analiza lo marcado por el negocio o la categoría elegida.
  let RB_SELECTION_TOUCHED = false;
  let RB_AI_RUNNING = false;
  const RB_AI_CHUNK = 20;

  function rbFmtQty(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num)) return '0';
    return Number(num.toFixed(4)).toString();
  }

  function rbFmtCost(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num)) return fmtMoney(0);
    return Math.abs(num) > 0 && Math.abs(num) < 1 ? `$${num.toFixed(4)}` : fmtMoney(num);
  }

  // Costos para auditar: cada insumo muestra cantidad × costo unitario y el total los suma.
  function rbFmtLine(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num)) return fmtMoney(0);
    return num > 0 && num < 0.01 ? `$${num.toFixed(4)}` : fmtMoney(num);
  }

  function rbFmtUnitCost(v) {
    const num = Number(v || 0);
    return `$${Number((Number.isFinite(num) ? num : 0).toFixed(4))}`;
  }

  function rbItemUnitCost(item) {
    const comp = rbComponentById(item.componentId);
    return Number(comp?.unitCost ?? item.unitCost ?? 0);
  }

  function rbLineCost(item) {
    return Number((Number(item.quantity || 0) * rbItemUnitCost(item)).toFixed(4));
  }

  function rbLineTitle(item) {
    return `${rbFmtQty(item.quantity)} ${item.unit} × ${rbFmtUnitCost(rbItemUnitCost(item))}/${item.unit} = ${rbFmtLine(rbLineCost(item))}`;
  }

  // "Descontar completa": el decimal (0.4 hamburguesa) sólo reparte el costo del combo;
  // el inventario baja la pieza entera con toda su receta.
  function rbIsFractional(quantity) {
    const value = Number(quantity || 0);
    return value > 0 && Math.abs(value - Math.round(value)) > 1e-9;
  }

  function rbDeductQty(item) {
    const qty = Number(item.quantity || 0);
    return item.deductFull ? Math.max(1, Math.ceil(qty - 1e-9)) : qty;
  }

  function rbFullToggleHtml(row, item, idx) {
    const comp = rbComponentById(item.componentId);
    if ((comp?.itemType || item.itemType) === 'supply') return '';
    if (!item.deductFull && !rbIsFractional(item.quantity)) return '';
    const label = item.deductFull
      ? `Descuenta ${rbFmtQty(rbDeductQty(item))} completa · costea ${rbFmtQty(item.quantity)}`
      : `Descuenta sólo ${rbFmtQty(item.quantity)} · marca para descontar completa`;
    const tip = rw('El decimal sirve para repartir el costo dentro de este producto (por ejemplo 0.4 de una hamburguesa). Con la casilla, el inventario descuenta la pieza completa con toda su receta y sólo el costo usa el decimal.');
    return `<label class="rb-full-toggle${item.deductFull ? ' on' : ''}" title="${esc(tip)}"><input type="checkbox" data-rb-full="${row.productId}:${idx}" ${item.deductFull ? 'checked' : ''}> ${label}</label>`;
  }

  // Descuento de una fila editada: los componentes que son productos con receta se
  // desglosan en sus insumos (lo que realmente baja del almacén al vender).
  function rbClientDeductions(row) {
    const totals = new Map();
    const add = (key, name, unit, quantity, full) => {
      const entry = totals.get(key) || { name, unit, quantity: 0, full: false };
      entry.quantity = Number((entry.quantity + quantity).toFixed(4));
      entry.full = entry.full || full;
      totals.set(key, entry);
    };
    for (const it of row.items) {
      const deduct = rbDeductQty(it);
      const sub = rbProductById(it.componentId);
      if (sub?.hasRecipe && sub.expandedDeductions?.length) {
        for (const d of sub.expandedDeductions) add(d.componentId, d.componentName, d.unit, Number(d.quantity) * deduct, it.deductFull);
      } else {
        add(it.componentId, it.componentName, it.unit, deduct, it.deductFull);
      }
    }
    return [...totals.values()];
  }

  // Reventa: el costo de compra del propio artículo (los extras se suman aparte).
  function rbResaleBase(row) {
    const saved = row.resale?.baseCost;
    if (saved !== null && saved !== undefined && Number.isFinite(Number(saved))) return Number(saved);
    const prod = rbProductById(row.productId);
    if (prod && prod.resaleBaseCost !== null && prod.resaleBaseCost !== undefined) return Number(prod.resaleBaseCost);
    return Number(prod?.unitCost ?? row.draftCost ?? 0);
  }

  function rbExtrasCost(row) {
    return Number((row.items || []).reduce((sum, it) => sum + rbLineCost(it), 0).toFixed(4));
  }

  function rbCostCellHtml(row) {
    const price = Number(row.salePrice || 0);
    const total = Number(row.draftCost || 0);
    const share = price > 0 ? Math.round((total / price) * 100) : null;
    const withExtras = Boolean(row.resale && row.items?.length);
    const breakdown = (row.items || []).map((it) => `${it.componentName}: ${rbLineTitle(it)}`).join('\n');
    const tip = esc(row.resale && !row.items?.length
      ? `Costo de compra del artículo: ${rbFmtLine(total)}`
      : withExtras
        ? `Compra del artículo: ${rbFmtLine(rbResaleBase(row))}\n${breakdown}\nTotal: ${rbFmtLine(total)}`
        : `${breakdown}${breakdown ? '\n' : ''}Total: ${rbFmtLine(total)}`);
    if (row.resale && !row.items?.length && !(total > 0)) {
      return `<div><b>${fmtMoney(0)}</b></div>
        <div class="rb-cost-share high" title="Captura el costo de compra para saber el margen real">Sin costo de compra</div>`;
    }
    if (!row.resale && row.missingComponents?.length) {
      return `<div title="${tip}"><b>${rbFmtCost(total)}</b></div>
        <div style="font-size:11.5px;color:var(--ink-3)" title="Falta costear lo que no tiene insumo">incompleto</div>`;
    }
    const marginClass = row.margin < 0 ? 'inv-diff-neg' : 'inv-diff-pos';
    const splitHtml = withExtras
      ? (rbResaleBase(row) > 0
        ? `<div class="rb-cost-split" title="${tip}">Compra ${rbFmtLine(rbResaleBase(row))} + extras ${rbFmtLine(rbExtrasCost(row))}</div>`
        : '<div class="rb-cost-share high" title="Captura el costo de compra para saber el margen real">Sin costo de compra</div>')
      : '';
    return `<div title="${tip}"><b>${rbFmtCost(total)}</b></div>
      ${splitHtml}
      <div class="${marginClass}" style="font-size:11.5px">${price > 0 ? `Margen ${row.marginPercent}%` : '—'}</div>
      ${share === null ? '' : `<div class="rb-cost-share${share > 65 ? ' high' : ''}" title="En alimentos lo normal es 30–40% del precio">Costo ${share}% del precio</div>`}`;
  }

  // Refresca importes sin redibujar la tabla (así no se pierde el cursor al teclear).
  function rbRefreshRowCosts(row) {
    const tr = document.querySelector(`#rbAutoTbody tr[data-rb-pid="${row.productId}"]`);
    if (!tr) return;
    row.items.forEach((item, idx) => {
      const el = tr.querySelector(`[data-rb-line="${row.productId}:${idx}"]`);
      if (!el) return;
      el.textContent = rbFmtLine(rbLineCost(item));
      el.title = rbLineTitle(item);
    });
    const sumEl = tr.querySelector('[data-rb-sum]');
    if (sumEl) sumEl.textContent = rbFmtLine(row.resale ? rbExtrasCost(row) : row.draftCost);
    const cell = tr.querySelector('[data-rb-cost-cell]');
    if (cell) cell.innerHTML = rbCostCellHtml(row);
  }

  function rbComponentById(id) {
    return (RB_OVERVIEW?.components || []).find((c) => Number(c.id) === Number(id)) || null;
  }

  function rbProductById(id) {
    return (RB_OVERVIEW?.products || []).find((p) => Number(p.id) === Number(id)) || null;
  }

  function rbBuildComponentOptionsHtml(excludeProductId = 0) {
    const comps = (RB_OVERVIEW?.components || []).filter((c) => Number(c.id) !== Number(excludeProductId));
    const supplies = comps.filter((c) => c.itemType === 'supply');
    const products = comps.filter((c) => c.itemType !== 'supply');
    let html = '<option value="">Selecciona insumo o producto…</option>';
    if (supplies.length) {
      html += `<optgroup label="Insumos">${supplies.map((c) => `<option value="${c.id}">${esc(c.name)} (${esc(c.unit)} · ${rbFmtCost(c.unitCost)})</option>`).join('')}</optgroup>`;
    }
    if (products.length) {
      html += `<optgroup label="Productos base / bebidas">${products.map((c) => `<option value="${c.id}">${esc(c.name)}${c.hasRecipe ? rw(' ★ Receta') : ''} (${esc(c.unit)} · ${rbFmtCost(c.unitCost)})</option>`).join('')}</optgroup>`;
    }
    return html;
  }

  function rbPopulateCategorySelects() {
    const cats = RB_OVERVIEW?.categories || [];
    const options = '<option value="0">Todas las categorías</option>'
      + cats.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
    ['#rbAutoCategory', '#rbBatchCategory'].forEach((sel) => {
      const el = $(sel);
      if (!el) return;
      const prev = el.value || '0';
      el.innerHTML = options;
      el.value = cats.some((c) => String(c.id) === prev) ? prev : '0';
    });
  }

  function rbRenderCoverage() {
    const cov = RB_OVERVIEW?.coverage || { totalProducts: 0, withRecipe: 0, resale: 0, withoutRecipe: 0, coveragePercent: 0, alertsCount: 0 };
    const resaleCount = Number(cov.resale || 0);
    const text = $('#rbCoverageText');
    const sub = $('#rbCoverageSub');
    const fill = $('#rbCoverageFill');
    if (text) {
      text.textContent = rw(`Cobertura de recetas: ${cov.withRecipe + resaleCount} / ${cov.totalProducts} productos (${cov.coveragePercent}%)`);
    }
    if (sub) {
      sub.textContent = `${cov.withoutRecipe} pendiente${cov.withoutRecipe === 1 ? '' : 's'} de ligar${resaleCount ? ` · ${resaleCount} de reventa` : ''}${cov.alertsCount ? ` · ⚠ ${cov.alertsCount} con alerta de costo` : ' · Sin alertas críticas'}`;
    }
    if (fill) {
      fill.style.width = `${Math.max(0, Math.min(100, cov.coveragePercent))}%`;
    }
  }

  function rbSwitchTab(tab) {
    RB_ACTIVE_TAB = tab || 'auto';
    document.querySelectorAll('#rbTabs [data-rb-tab]').forEach((btn) => {
      const on = btn.dataset.rbTab === RB_ACTIVE_TAB;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const autoP = $('#rbPanelAuto');
    const batchP = $('#rbPanelBatch');
    const cloneP = $('#rbPanelClone');
    if (autoP) autoP.hidden = RB_ACTIVE_TAB !== 'auto';
    if (batchP) batchP.hidden = RB_ACTIVE_TAB !== 'batch';
    if (cloneP) cloneP.hidden = RB_ACTIVE_TAB !== 'clone';
  }

  async function rbLoadOverview() {
    RB_OVERVIEW = await api('/api/supplies/recipes/overview');
    rbRenderCoverage();
    rbPopulateCategorySelects();
    rbPopulateBatchControls();
    rbPopulateCloneAndSimControls();
  }

  /* ── TAB 1: Autoligar por nombre ── */
  // Reventa: el costo es el de compra del propio artículo (sin receta).
  function rbRecalcResaleRowLocal(row) {
    const prod = rbProductById(row.productId);
    const salePrice = Number(prod?.price ?? row.salePrice ?? 0);
    const cost = rbResaleBase(row);
    const alerts = [];
    if (!(cost > 0)) {
      alerts.push({ severity: 'warning', message: 'Sin costo de compra: captúralo en Compras o en el producto para costear la venta.' });
    } else if (salePrice > 0.05 && cost > salePrice) {
      alerts.push({ severity: 'error', message: `El costo de compra (${rbFmtCost(cost)}) supera el precio de venta (${fmtMoney(salePrice)}).` });
    } else if (salePrice > 0.05 && cost > salePrice * 0.65) {
      alerts.push({ severity: 'warning', message: `El costo es el ${Math.round((cost / salePrice) * 100)}% del precio; revisa el margen de este artículo.` });
    }
    row.draftCost = Number(cost.toFixed(4));
    row.salePrice = salePrice;
    row.margin = Number((salePrice - cost).toFixed(2));
    row.marginPercent = salePrice > 0 ? Number(((row.margin / salePrice) * 100).toFixed(1)) : 0;
    row.alerts = alerts;
    row.confidence = row.resale.saved ? 'saved' : (row.resale.confirmed ? 'high' : 'review');
  }

  function rbRecalcAutoRowLocal(row) {
    if (row.resale && !row.items.length) return rbRecalcResaleRowLocal(row);
    const prod = rbProductById(row.productId);
    const salePrice = Number(prod?.price ?? row.salePrice ?? 0);
    // Reventa con receta: el costo de compra del artículo + los extras.
    const resaleBase = row.resale ? rbResaleBase(row) : 0;
    let draftCost = resaleBase;
    const alerts = [];
    if (row.resale && !(resaleBase > 0)) {
      alerts.push({ severity: 'warning', message: 'Sin costo de compra del artículo: captúralo en Compras o en el producto para costear la venta.' });
    }

    for (const item of row.items) {
      const comp = rbComponentById(item.componentId);
      const uCost = Number(comp?.unitCost ?? item.unitCost ?? 0);
      const qty = Number(item.quantity || 0);
      draftCost += qty * uCost;
      if (uCost <= 0) {
        alerts.push({ severity: 'warning', message: `${item.componentName} tiene costo $0.00` });
      }
      if ((item.unit === 'kg' || item.unit === 'L') && qty > 5) {
        alerts.push({ severity: 'error', message: `${item.componentName}: ${qty} ${item.unit} parece demasiado alto` });
      }
    }
    draftCost = Number(draftCost.toFixed(4));
    if (row.items.length > 0 && salePrice > 0.05 && draftCost > salePrice) {
      alerts.push({ severity: 'error', message: `Costo (${rbFmtCost(draftCost)}) supera el precio (${fmtMoney(salePrice)})` });
    } else if (row.items.length > 0 && salePrice > 0.05 && draftCost > salePrice * 0.65) {
      alerts.push({ severity: 'warning', message: `El costo (${rbFmtCost(draftCost)}) es el ${Math.round((draftCost / salePrice) * 100)}% del precio; en alimentos lo normal es 30–40%. Revisa cantidades y costos.` });
    }
    row.draftCost = draftCost;
    row.salePrice = salePrice;
    row.margin = Number((salePrice - draftCost).toFixed(2));
    row.marginPercent = salePrice > 0 ? Number(((row.margin / salePrice) * 100).toFixed(1)) : 0;
    row.alerts = alerts;
    row.confidence = !row.items.length
      ? 'missing'
      : (alerts.some((a) => a.severity === 'error') || row.items.some((i) => i.needsQtyReview) || (!row.resale && row.missingComponents?.length > 0))
        ? 'review'
        : row.dirty
          ? 'edited'
          : row.source === 'saved'
            ? 'saved'
            : 'high';
    if (row.resale) {
      row.confidence = alerts.some((a) => a.severity === 'error')
        ? 'review'
        : row.dirty ? 'edited' : row.resale.saved ? 'saved' : row.resale.confirmed ? 'high' : 'review';
    }
  }

  function rbRowIsSaveable(row) {
    return row && (row.items.length > 0 || (row.hasExistingRecipe && row.dirty) || Boolean(row.resale && !row.resale.saved));
  }

  // Una receta a la que le falta un insumo no se marca sola para guardarse.
  function rbRowAutoChecks(row) {
    if (row.resale) return false; // la reventa se confirma a propósito
    return row.items.length > 0 && !row.missingComponents?.length && (row.confidence !== 'saved' || row.replacesExisting);
  }

  function rbAiScope() {
    const marked = RB_AUTO_ROWS.filter((r) => RB_AUTO_CHECKED.has(r.productId) && !r.resale);
    if (RB_SELECTION_TOUCHED && marked.length && marked.length < RB_AUTO_ROWS.length) {
      return { kind: 'marked', ids: marked.map((r) => r.productId) };
    }
    const kind = Number($('#rbAutoCategory')?.value || 0) ? 'category' : 'all';
    // Lo que el negocio ya corrigió a mano no se vuelve a mandar ni se sobrescribe.
    return { kind, ids: RB_AUTO_ROWS.filter((r) => !r.dirty && !r.resale).map((r) => r.productId) };
  }

  function rbUpdateAiButton() {
    const btn = $('#rbRunAiBtn');
    if (!btn || RB_AI_RUNNING) return;
    const { kind, ids } = rbAiScope();
    const category = $('#rbAutoCategory')?.selectedOptions?.[0]?.textContent || 'la categoría';
    const detail = !ids.length ? ''
      : kind === 'marked' ? ` (${ids.length} marcado${ids.length === 1 ? '' : 's'})`
        : kind === 'category' ? ` (${ids.length} de ${category})`
          : ` (todo: ${ids.length})`;
    btn.innerHTML = `<i class="ph-bold ph-sparkle"></i> Analizar con IA${esc(detail)}`;
    btn.disabled = !ids.length;
  }

  function rbUpdateAutoFooter() {
    const validChecked = RB_AUTO_ROWS.filter((r) => RB_AUTO_CHECKED.has(r.productId) && rbRowIsSaveable(r));
    const lbl = $('#rbAutoSelectedLabel');
    const saveBtn = $('#rbAutoSaveBtn');
    const checkAll = $('#rbAutoCheckAll');
    if (lbl) {
      const resaleN = validChecked.filter((r) => r.resale && !r.items.length && !r.hasExistingRecipe).length;
      const resaleRecipeN = validChecked.filter((r) => r.resale && (r.items.length || r.hasExistingRecipe)).length;
      const recipeN = validChecked.length - resaleN - resaleRecipeN;
      const parts = [];
      if (recipeN || (!resaleN && !resaleRecipeN)) parts.push(rw(`${recipeN} receta${recipeN === 1 ? '' : 's'}`));
      if (resaleN) parts.push(`${resaleN} de reventa`);
      if (resaleRecipeN) parts.push(rw(`${resaleRecipeN} de reventa con receta`));
      const joined = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}` : parts[0];
      lbl.textContent = `${joined} seleccionada${validChecked.length === 1 ? '' : 's'} para guardar`;
    }
    if (saveBtn) saveBtn.disabled = validChecked.length === 0;
    if (checkAll) {
      checkAll.checked = RB_AUTO_ROWS.length > 0 && RB_AUTO_ROWS.every((r) => RB_AUTO_CHECKED.has(r.productId));
    }
    rbUpdateAiButton();
  }

  function rbAddManualComponentToRow(pid, cid) {
    if (!cid) return false;
    if (cid === pid) {
      toast('Un producto no puede incluirse a sí mismo', true);
      return false;
    }
    const comp = rbComponentById(cid);
    const row = RB_AUTO_ROWS.find((r) => r.productId === pid);
    if (!comp || !row) return false;
    // Un insumo agregado a una reventa es un extra: sigue siendo reventa (con receta).
    if (row.resale) row.resale.confirmed = true;
    const existing = row.items.find((i) => Number(i.componentId) === cid);
    if (existing) {
      existing.quantity = Number((Number(existing.quantity || 0) + 1).toFixed(4));
    } else {
      const defaultQty = comp.unit === 'kg' || comp.unit === 'L' ? 0.25 : 1;
      row.items.push({
        componentId: comp.id,
        componentName: comp.name,
        itemType: comp.itemType,
        unit: comp.unit,
        unitCost: comp.unitCost,
        quantity: defaultQty,
        reason: 'Agregado manualmente',
        needsQtyReview: false,
      });
    }
    row.dirty = true;
    row.expandedDeductions = [];
    rbRecalcAutoRowLocal(row);
    RB_AUTO_CHECKED.add(row.productId);
    return true;
  }

  function rbRenderAutoTable() {
    const tbody = $('#rbAutoTbody');
    const summaryEl = $('#rbAutoSummary');
    if (!tbody) return;

    if (summaryEl) {
      if (!RB_AUTO_ROWS.length) {
        summaryEl.hidden = true;
      } else {
        const savedCnt = RB_AUTO_ROWS.filter((r) => r.confidence === 'saved').length;
        const editedCnt = RB_AUTO_ROWS.filter((r) => r.confidence === 'edited').length;
        const high = RB_AUTO_ROWS.filter((r) => r.confidence === 'high').length;
        const rev = RB_AUTO_ROWS.filter((r) => r.confidence === 'review').length;
        const miss = RB_AUTO_ROWS.filter((r) => r.confidence === 'missing').length;
        const resaleCnt = RB_AUTO_ROWS.filter((r) => r.resale).length;
        summaryEl.hidden = false;
        summaryEl.innerHTML = `
          <span class="rb-stat-chip">Mostrando: ${RB_AUTO_ROWS.length}</span>
          ${savedCnt ? `<span class="rb-stat-chip saved">✓ Guardadas: ${savedCnt}</span>` : ''}
          ${editedCnt ? `<span class="rb-stat-chip edited">✎ Editadas: ${editedCnt}</span>` : ''}
          <span class="rb-stat-chip high">🟢 Seguros: ${high}</span>
          <span class="rb-stat-chip review">🟡 Por confirmar: ${rev}</span>
          <span class="rb-stat-chip missing">🔴 Sin coincidencia: ${miss}</span>
          ${resaleCnt ? `<span class="rb-stat-chip resale" title="${rw('Se compran y se venden tal cual: sin receta, con su propio costo e inventario')}">🏷 Reventa: ${resaleCnt}</span>` : ''}
        `;
      }
    }

    if (!RB_AUTO_ROWS.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No hay productos pendientes en el filtro actual.</td></tr>';
      rbUpdateAutoFooter();
      return;
    }

    const compSelectTemplate = rbBuildComponentOptionsHtml(0);

    tbody.innerHTML = RB_AUTO_ROWS.map((row) => {
      const isChecked = RB_AUTO_CHECKED.has(row.productId);
      const confBadge = row.resale?.saved
        ? '<span class="rb-conf-pill saved">✓ Reventa</span>'
        : row.confidence === 'saved'
        ? '<span class="rb-conf-pill saved">✓ Guardada</span>'
        : row.confidence === 'edited'
          ? '<span class="rb-conf-pill edited">✎ Editada</span>'
          : row.confidence === 'high'
            ? '<span class="rb-conf-pill high">🟢 Segura</span>'
            : row.confidence === 'review'
              ? `<button type="button" class="rb-conf-pill review is-clickable" data-rb-confirm-row="${row.productId}" title="${row.resale ? 'Clic para confirmar que es el mismo artículo (reventa)' : 'Clic para confirmar cantidades como seguras'}">🟡 Confirmar ✓</button>`
              : '<span class="rb-conf-pill missing">🔴 Pendiente</span>';

      const itemsHtml = row.items.map((it, idx) => `
        <div class="rb-comp-row rb-comp-line${it.needsQtyReview ? ' needs-review' : ''}" title="${esc(rw(it.reason || ''))}">
          <input type="number" class="rb-comp-qty" data-rb-qty="${row.productId}:${idx}" min="0.0001" step="any" value="${rbFmtQty(it.quantity)}" />
          <span class="rb-comp-unit">${esc(it.unit)}</span>
          <span class="rb-comp-name">${esc(it.componentName)}<small class="rb-comp-ucost">${rbFmtUnitCost(rbItemUnitCost(it))} / ${esc(it.unit)}</small>${rbFullToggleHtml(row, it, idx)}</span>
          <span class="rb-comp-cost" data-rb-line="${row.productId}:${idx}" title="${esc(rbLineTitle(it))}">${rbFmtLine(rbLineCost(it))}</span>
          <button type="button" class="rb-comp-del" data-rb-del="${row.productId}:${idx}" title="Quitar"><i class="ph-bold ph-x"></i></button>
        </div>`).join('');

      // El "Falta: …" es de la receta que el motor intentó armar: en una reventa no aplica
      // (se conserva por si el usuario quita la marca y vuelve a pendiente).
      const missingList = row.resale ? [] : (row.missingDetails?.length ? row.missingDetails : (row.missingComponents || []).map((name) => ({ name })));
      const missingHtml = missingList.length
        ? `<div class="rb-missing-chips">${missingList.map((m) => `
            <button type="button" class="rb-missing-btn" data-rb-create-supply="${esc(m.name)}" data-rb-create-unit="${esc(m.unit || 'pcs')}" title="${rw('No hay insumo que corresponda. Créalo y se agrega a la receta')}">
              <i class="ph-bold ph-plus-circle"></i> Falta: ${esc(m.name)}${m.quantity ? ` (${rbFmtQty(m.quantity)} ${esc(m.unit || 'pcs')})` : ''}
            </button>`).join('')}</div>`
        : '';

      const ownTag = row.resale ? `<span class="rb-deduct-tag own" title="Se vende tal cual: también descuenta su propio inventario">-1 ${esc(row.productName)} (propio)</span>` : '';
      const deductHtml = (row.expandedDeductions || []).length
        ? `<div class="rb-deduct-list">${row.expandedDeductions.map((d) => `<span class="rb-deduct-tag">-${rbFmtQty(d.quantity)} ${esc(d.unit)} ${esc(d.componentName)}</span>`).join('')}</div>`
        : row.items.length
          ? `<div class="rb-deduct-list">${ownTag}${rbClientDeductions(row).map((d) => `<span class="rb-deduct-tag"${d.full ? rw(' title="Descuenta la pieza completa con toda su receta; el costo del combo usa el decimal"') : ''}>-${rbFmtQty(d.quantity)} ${esc(d.unit)} ${esc(d.name)}</span>`).join('')}</div>`
          : '<span class="hint" style="margin:0">Descontará stock propio</span>';

      const alertsHtml = (row.alerts || []).map((a) => `
        <div class="rb-alert-line ${a.severity === 'warning' ? 'warning' : ''}">
          <i class="ph-bold ph-warning"></i><span>${esc(a.message)}</span>
        </div>`).join('');

      const isResaleRow = Boolean(row.resale);
      const hasExtras = row.items.length > 0;
      const savedWithExtras = Boolean(row.resale?.saved && row.resale.withRecipe);
      const resaleOffLabel = !row.resale?.saved
        ? rw('No es reventa: armar receta')
        : savedWithExtras ? rw('Quitar reventa (queda sólo la receta)') : 'Quitar marca de reventa';
      const resaleCardHtml = isResaleRow ? `
        <div class="rb-resale-card${row.resale.saved ? ' saved' : ''}">
          <div class="rb-resale-title"><i class="ph-bold ph-tag"></i> ${hasExtras ? rw('Reventa con receta') : 'Es el mismo artículo que se compra y se vende'}</div>
          <p>${hasExtras
            ? 'Se vende tal cual y además lleva insumos extra: descuenta su propio inventario y también los extras de abajo. Su costo es la compra del artículo más los extras.'
            : 'Se vende tal cual: descuenta su propio inventario y su costo es el de compra. Si lleva algo extra (vaso, hielo, empaque), agrégalo abajo.'}</p>
          ${(row.resale.signals || []).length ? `<div class="rb-resale-signals">${row.resale.signals.map((sg) => `<span>${esc(sg)}</span>`).join('')}</div>` : ''}
          <button type="button" class="rb-resale-off" data-rb-resale-off="${row.productId}">${resaleOffLabel}</button>
        </div>
        <div class="rb-extras-head">Insumos extra <small>(opcional: vaso, hielo, empaque…)</small></div>` : '';
      const resaleOfferHtml = (!row.resale && !row.hasExistingRecipe)
        ? `<button type="button" class="rb-resale-on" data-rb-resale-on="${row.productId}" title="${rw('Úsalo para lo que compras y vendes tal cual (refresco, botana) con su propio costo e inventario. Si ya tiene insumos, quedan como extras (reventa con receta)')}"><i class="ph-bold ph-tag"></i> Es el mismo artículo (reventa)</button>`
        : '';
      const selectTemplate = isResaleRow ? compSelectTemplate.replace('Selecciona insumo o producto…', 'Agregar insumo extra…') : compSelectTemplate;

      return `<tr data-rb-pid="${row.productId}">
        <td><input type="checkbox" data-rb-check="${row.productId}" ${isChecked ? 'checked' : ''} aria-label="Marcar ${esc(row.productName)}" /></td>
        <td>
          <b>${esc(row.productName)}</b>
          <div style="font-size:11.5px;color:var(--ink-3)">${esc(row.categoryName)} · Venta ${fmtMoney(row.salePrice)}</div>
          ${row.replacesExisting ? `<span class="rb-replace-badge" title="${rw('Al guardar sustituirá la receta anterior de este producto')}">↻ ${rw('Sustituirá receta actual')} (${row.previousCount || 1} comp.)</span>` : ''}
          ${row.source === 'ai' ? '<span class="item-type-pill recipe">IA</span>' : ''}
          ${row.resale ? `<div><span class="rb-resale-tag" title="Mismo artículo que se compra y se vende, con su propio costo e inventario${row.items.length ? ' más los insumos extra' : ''}">${row.items.length ? rw('Reventa + receta') : 'Reventa'}</span></div>` : ''}
        </td>
        <td>${confBadge}</td>
        <td>
          ${resaleCardHtml}
          <div class="rb-comp-list">${itemsHtml}</div>
          ${row.items.length ? `<div class="rb-comp-total"><span>${isResaleRow ? 'Suma de extras' : 'Suma de insumos'}</span><b data-rb-sum>${rbFmtLine(isResaleRow ? rbExtrasCost(row) : row.draftCost)}</b></div>` : ''}
          <div class="rb-inline-add">
            <select data-rb-add-sel="${row.productId}">${selectTemplate}</select>
            <button type="button" class="btn btn-ghost btn-sm" data-rb-add-btn="${row.productId}"><i class="ph-bold ph-plus"></i></button>
          </div>
          ${isResaleRow ? '' : missingHtml}
          ${resaleOfferHtml}
        </td>
        <td>${deductHtml}${alertsHtml}</td>
        <td class="num" style="white-space:nowrap" data-rb-cost-cell>${rbCostCellHtml(row)}</td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-rb-check]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const pid = Number(cb.dataset.rbCheck);
        if (cb.checked) RB_AUTO_CHECKED.add(pid);
        else RB_AUTO_CHECKED.delete(pid);
        RB_SELECTION_TOUCHED = true;
        rbUpdateAutoFooter();
      });
    });

    tbody.querySelectorAll('[data-rb-confirm-row]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = Number(btn.dataset.rbConfirmRow);
        const row = RB_AUTO_ROWS.find((r) => r.productId === pid);
        if (!row || (!row.items.length && !row.resale)) return;
        if (row.resale) {
          row.resale.confirmed = true;
          rbRecalcAutoRowLocal(row);
        } else {
          row.items.forEach((it) => { it.needsQtyReview = false; });
          row.missingComponents = [];
          row.confidence = 'high';
        }
        RB_AUTO_CHECKED.add(row.productId);
        rbRenderAutoTable();
      });
    });

    tbody.querySelectorAll('[data-rb-qty]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const [pidStr, idxStr] = inp.dataset.rbQty.split(':');
        const row = RB_AUTO_ROWS.find((r) => r.productId === Number(pidStr));
        const item = row?.items?.[Number(idxStr)];
        const val = Number(inp.value);
        if (!item || !Number.isFinite(val) || val <= 0) return;
        item.quantity = Number(val.toFixed(4));
        item.needsQtyReview = false;
        row.dirty = true;
        row.expandedDeductions = [];
        rbRecalcAutoRowLocal(row);
        rbRefreshRowCosts(row);
        RB_AUTO_CHECKED.add(row.productId);
        rbUpdateAutoFooter();
      });
      inp.addEventListener('change', () => {
        const [pidStr, idxStr] = inp.dataset.rbQty.split(':');
        const row = RB_AUTO_ROWS.find((r) => r.productId === Number(pidStr));
        const item = row?.items?.[Number(idxStr)];
        const val = Number(inp.value);
        if (!item || !Number.isFinite(val) || val <= 0) return;
        item.quantity = Number(val.toFixed(4));
        item.needsQtyReview = false;
        row.dirty = true;
        row.expandedDeductions = [];
        rbRecalcAutoRowLocal(row);
        RB_AUTO_CHECKED.add(row.productId);
        rbRenderAutoTable();
      });
    });

    tbody.querySelectorAll('[data-rb-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [pidStr, idxStr] = btn.dataset.rbDel.split(':');
        const row = RB_AUTO_ROWS.find((r) => r.productId === Number(pidStr));
        if (!row) return;
        row.items.splice(Number(idxStr), 1);
        row.dirty = true;
        row.expandedDeductions = [];
        if (!row.items.length && !row.hasExistingRecipe) RB_AUTO_CHECKED.delete(row.productId);
        else RB_AUTO_CHECKED.add(row.productId);
        rbRecalcAutoRowLocal(row);
        rbRenderAutoTable();
      });
    });

    tbody.querySelectorAll('[data-rb-full]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const [pidStr, idxStr] = cb.dataset.rbFull.split(':');
        const row = RB_AUTO_ROWS.find((r) => r.productId === Number(pidStr));
        const item = row?.items?.[Number(idxStr)];
        if (!item) return;
        item.deductFull = cb.checked;
        row.dirty = true;
        row.expandedDeductions = [];
        RB_AUTO_CHECKED.add(row.productId);
        rbRecalcAutoRowLocal(row);
        rbRenderAutoTable();
      });
    });

    // Auto-add immediately when picking a component from the dropdown (so user never forgets clicking "+")
    tbody.querySelectorAll('[data-rb-add-sel]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const pid = Number(sel.dataset.rbAddSel);
        const cid = Number(sel.value || 0);
        if (!cid) return;
        if (rbAddManualComponentToRow(pid, cid)) {
          rbRenderAutoTable();
        } else {
          sel.value = '';
        }
      });
    });

    tbody.querySelectorAll('[data-rb-add-btn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = Number(btn.dataset.rbAddBtn);
        const sel = tbody.querySelector(`[data-rb-add-sel="${pid}"]`);
        const cid = Number(sel?.value || 0);
        if (!cid) return toast('Elige un insumo o producto de la lista', true);
        if (rbAddManualComponentToRow(pid, cid)) {
          rbRenderAutoTable();
        }
      });
    });

    tbody.querySelectorAll('[data-rb-create-supply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const suggestedName = btn.dataset.rbCreateSupply || '';
        if (typeof window.openSupplyModal === 'function') {
          window.openSupplyModal(null, {
            prefillName: suggestedName,
            prefillUnit: btn.dataset.rbCreateUnit || '',
            onCreated: async (supplyId) => {
              await rbLoadOverview();
              rbAttachNewSupply(suggestedName, Number(supplyId));
            },
          });
        }
      });
    });

    tbody.querySelectorAll('[data-rb-resale-on]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (rbMarkRowResale(Number(btn.dataset.rbResaleOn), { keepItems: true })) rbRenderAutoTable();
      });
    });
    tbody.querySelectorAll('[data-rb-resale-off]').forEach((btn) => {
      btn.addEventListener('click', () => rbUnmarkRowResale(Number(btn.dataset.rbResaleOff)));
    });

    rbUpdateAutoFooter();
  }

  // Reventa: lo que se compra y se vende tal cual no lleva receta. Marcar es explícito y
  // reversible hasta guardar; guardar es lo que deja la marca en el negocio.
  // Con `keepItems` los insumos que ya tenía la fila pasan a ser extras (reventa con receta).
  function rbMarkRowResale(pid, { keepItems = false } = {}) {
    const row = RB_AUTO_ROWS.find((r) => r.productId === pid);
    if (!row || row.hasExistingRecipe || (row.items.length && !keepItems)) return false;
    if (!row.resale) row.resale = { saved: false, manual: true, signals: [row.items.length ? 'Reventa con insumos extra (marcado por ti)' : 'Marcado por ti'] };
    row.resale.confirmed = true;
    rbRecalcAutoRowLocal(row);
    RB_AUTO_CHECKED.add(pid);
    RB_SELECTION_TOUCHED = true;
    return true;
  }

  async function rbUnmarkRowResale(pid) {
    const row = RB_AUTO_ROWS.find((r) => r.productId === pid);
    if (!row?.resale) return;
    if (!row.resale.saved) {
      row.resale = null;
      if (!row.items.length) RB_AUTO_CHECKED.delete(pid);
      rbRecalcAutoRowLocal(row);
      rbRenderAutoTable();
      return;
    }
    const keptAsRecipe = Boolean(row.resale.withRecipe);
    if (keptAsRecipe) {
      const ok = await askConfirm(
        '¿Quitar la reventa?',
        rw('Sus insumos extra quedarán como la receta completa del producto: dejará de descontar su propio inventario y su costo será sólo la suma de la receta.'),
        { yesLabel: 'Quitar reventa', tone: 'primary', icon: 'ph-warning' },
      );
      if (!ok) return;
    }
    try {
      await api('/api/supplies/recipes/resale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productIds: [pid], resale: false }),
      });
      toast(keptAsRecipe ? rw('Reventa quitada: ahora es una receta normal con esos insumos') : 'Marca de reventa quitada: el producto vuelve a pendientes');
      await rbLoadOverview();
      await rbRunAutoSuggest({ reanalyzeExisting: false });
    } catch (err) {
      toast(err.message || 'No se pudo quitar la marca', true);
    }
  }

  // El insumo recién creado se agrega a las filas que lo pedían, sin volver a analizar
  // (así no se pierde ni se vuelve a pagar lo que ya hizo la IA).
  function rbAttachNewSupply(name, componentId) {
    const comp = rbComponentById(componentId);
    if (!comp) return;
    const key = String(name).toLowerCase();
    for (const row of RB_AUTO_ROWS) {
      const missing = (row.missingDetails || []).find((m) => m.name.toLowerCase() === key);
      if (!missing) continue;
      row.missingDetails = row.missingDetails.filter((m) => m !== missing);
      row.missingComponents = row.missingDetails.map((m) => m.name);
      if (!row.items.some((i) => Number(i.componentId) === comp.id)) {
        const sameUnit = missing.unit === comp.unit;
        row.items.push({
          componentId: comp.id,
          componentName: comp.name,
          itemType: comp.itemType,
          unit: comp.unit,
          unitCost: comp.unitCost,
          quantity: sameUnit ? missing.quantity : (comp.unit === 'kg' || comp.unit === 'L' ? 0.25 : 1),
          reason: 'Insumo recién creado',
          needsQtyReview: !sameUnit,
        });
      }
      row.dirty = true;
      row.expandedDeductions = [];
      rbRecalcAutoRowLocal(row);
      if (!row.missingComponents.length) RB_AUTO_CHECKED.add(row.productId);
    }
    rbRenderAutoTable();
  }

  function rbRequestSuggestions(payload) {
    return api('/api/supplies/recipes/auto-suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  function rbSetAnalysisBusy(busy) {
    ['#rbRunRulesBtn', '#rbRunAiBtn', '#rbAutoCategory', '#rbAutoOnlyMissing'].forEach((sel) => {
      const el = $(sel);
      if (el) el.disabled = busy;
    });
  }

  // Reglas: gratis e instantáneo, sobre la categoría elegida.
  async function rbRunAutoSuggest({ reanalyzeExisting = false } = {}) {
    const note = $('#rbAutoStatusNote');
    rbSetAnalysisBusy(true);
    if (note) note.textContent = reanalyzeExisting ? 'Analizando por reglas…' : rw('Cargando estado de recetas…');

    try {
      const data = await rbRequestSuggestions({
        onlyWithoutRecipe: Boolean($('#rbAutoOnlyMissing')?.checked),
        categoryId: Number($('#rbAutoCategory')?.value || 0),
        useAi: false,
        reanalyzeExisting: Boolean(reanalyzeExisting),
      });
      RB_AUTO_ROWS = Array.isArray(data.suggestions) ? data.suggestions : [];
      RB_AUTO_CHECKED.clear();
      RB_SELECTION_TOUCHED = false;
      RB_AUTO_ROWS.filter(rbRowAutoChecks).forEach((row) => RB_AUTO_CHECKED.add(row.productId));
      if (note) note.textContent = rw(data.aiNote || '');
    } catch (err) {
      toast(err.message || rw('Error al analizar recetas'), true);
      if (note) note.textContent = '';
    } finally {
      rbSetAnalysisBusy(false);
      rbRenderAutoTable();
    }
  }

  // IA: sólo los productos del alcance que muestra el botón, en consultas pequeñas.
  async function rbRunAi() {
    if (RB_AI_RUNNING) return;
    const { kind, ids } = rbAiScope();
    if (!ids.length) return toast('No hay productos para analizar con IA', true);
    if (kind === 'all') {
      const calls = Math.ceil(ids.length / RB_AI_CHUNK);
      const confirmed = await askConfirm(
        '¿Analizar todo el catálogo con IA?',
        `Son ${ids.length} producto${ids.length === 1 ? '' : 's'} en ${calls} consulta${calls === 1 ? '' : 's'} de IA. Para gastar menos, elige una categoría o marca sólo los productos que quieras.`,
        { yesLabel: '<i class="ph-bold ph-sparkle"></i> Analizar todo', tone: 'primary', icon: 'ph-sparkle' },
      );
      if (!confirmed) return;
    }

    const note = $('#rbAutoStatusNote');
    let done = 0;
    let problem = '';
    RB_AI_RUNNING = true;
    rbSetAnalysisBusy(true);
    try {
      for (let start = 0; start < ids.length; start += RB_AI_CHUNK) {
        // Si se cierra la ventana no se siguen pagando consultas.
        if (!$('#recipeBulkModal')?.classList.contains('show')) break;
        const chunk = ids.slice(start, start + RB_AI_CHUNK);
        if (note) note.textContent = `Analizando con IA ${done} de ${ids.length}…`;
        const data = await rbRequestSuggestions({ productIds: chunk, useAi: true, reanalyzeExisting: true });
        for (const row of data.suggestions || []) {
          const index = RB_AUTO_ROWS.findIndex((r) => r.productId === row.productId);
          if (index < 0) continue;
          RB_AUTO_ROWS[index] = row;
          if (rbRowAutoChecks(row)) RB_AUTO_CHECKED.add(row.productId);
          else RB_AUTO_CHECKED.delete(row.productId);
        }
        rbRenderAutoTable();
        if (!data.usedAi) { problem = rw(data.aiNote); break; }
        done += chunk.length;
      }
      if (note) note.textContent = problem || `IA: ${done} producto${done === 1 ? '' : 's'} analizado${done === 1 ? '' : 's'}.`;
    } catch (err) {
      toast(err.message || 'Error al analizar con IA', true);
      if (note) note.textContent = done ? `IA: ${done} de ${ids.length} analizados.` : '';
    } finally {
      RB_AI_RUNNING = false;
      RB_SELECTION_TOUCHED = false;
      rbSetAnalysisBusy(false);
      rbRenderAutoTable();
    }
  }

  async function rbAfterRecipesMutated(message) {
    toast(message);
    await rbLoadOverview();
    if (typeof window.loadInsumos === 'function') {
      try { await window.loadInsumos(); } catch {}
    }
    if (typeof window.refreshOpenProdModalRecipe === 'function') {
      try { await window.refreshOpenProdModalRecipe(); } catch {}
    }
    if (typeof loadProducts === 'function' && CURRENT_VIEW === 'productos') {
      try { await loadProducts(); } catch {}
    } else if (typeof api === 'function' && typeof PRODUCTS_CACHE !== 'undefined') {
      try { PRODUCTS_CACHE = await api('/api/products'); } catch {}
    }
    if (typeof loadCosting === 'function' && CURRENT_VIEW === 'costos') {
      try { await loadCosting(); } catch {}
    }
    if (typeof loadInventarios === 'function' && CURRENT_VIEW === 'inventarios') {
      try { await loadInventarios(); } catch {}
    }
  }

  /* ── TAB 2: Asignar por lote ── */
  function rbBatchFilteredProducts() {
    const all = RB_OVERVIEW?.products || [];
    const q = String($('#rbBatchSearch')?.value || '').trim().toLowerCase();
    const catId = Number($('#rbBatchCategory')?.value || 0);
    const status = $('#rbBatchStatus')?.value || 'all';
    return all.filter((p) => {
      if (catId > 0 && p.categoryId !== catId) return false;
      if (status === 'missing' && p.hasRecipe) return false;
      if (status === 'with' && !p.hasRecipe) return false;
      if (status === 'alerts' && !p.alerts?.some((a) => a.severity === 'error')) return false;
      if (q && !p.name.toLowerCase().includes(q) && !p.categoryName.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function rbPopulateBatchControls() {
    const sel = $('#rbBatchCompSelect');
    if (sel) sel.innerHTML = rbBuildComponentOptionsHtml(0);
    rbRenderBatchProducts();
    rbRenderBatchDraftItems();
  }

  function rbRenderBatchProducts() {
    const list = $('#rbBatchProductList');
    const countLbl = $('#rbBatchSelectedCount');
    const applyBtn = $('#rbBatchApplyBtn');
    const checkAll = $('#rbBatchCheckAll');
    const rows = rbBatchFilteredProducts();

    if (countLbl) countLbl.textContent = `${RB_BATCH_SELECTED.size} producto${RB_BATCH_SELECTED.size === 1 ? '' : 's'} seleccionado${RB_BATCH_SELECTED.size === 1 ? '' : 's'}`;
    if (applyBtn) applyBtn.disabled = RB_BATCH_SELECTED.size === 0 || RB_BATCH_DRAFT_ITEMS.length === 0;
    if (checkAll) {
      checkAll.checked = rows.length > 0 && rows.every((p) => RB_BATCH_SELECTED.has(p.id));
    }
    if (!list) return;
    if (!rows.length) {
      list.innerHTML = '<div class="empty-cell" style="padding:18px">Sin productos en este filtro</div>';
      return;
    }
    list.innerHTML = rows.map((p) => `
      <label class="rb-prod-pick-row">
        <input type="checkbox" data-rb-batch-pid="${p.id}" ${RB_BATCH_SELECTED.has(p.id) ? 'checked' : ''} />
        <span class="rb-prod-pick-text">
          <b title="${esc(p.name)}">${esc(p.name)}</b>
          <small>${esc(p.categoryName)}</small>
        </span>
        <span class="rb-prod-pick-meta">
          ${p.hasRecipe ? `<span class="item-type-pill recipe">${p.recipeCount} comp.</span>` : `<span class="rb-conf-pill missing">${rw('Sin receta')}</span>`}
          <b class="rb-prod-pick-price">${fmtMoney(p.price)}</b>
        </span>
      </label>`).join('');

    list.querySelectorAll('[data-rb-batch-pid]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const pid = Number(cb.dataset.rbBatchPid);
        if (cb.checked) RB_BATCH_SELECTED.add(pid);
        else RB_BATCH_SELECTED.delete(pid);
        rbRenderBatchProducts();
      });
    });
  }

  function rbRenderBatchDraftItems() {
    const box = $('#rbBatchItemsList');
    const applyBtn = $('#rbBatchApplyBtn');
    if (applyBtn) applyBtn.disabled = RB_BATCH_SELECTED.size === 0 || RB_BATCH_DRAFT_ITEMS.length === 0;
    if (!box) return;
    if (!RB_BATCH_DRAFT_ITEMS.length) {
      box.innerHTML = '<div class="hint" style="margin:4px 0">Agrega uno o más insumos arriba para aplicarlos en bloque.</div>';
      return;
    }
    box.innerHTML = RB_BATCH_DRAFT_ITEMS.map((it, idx) => `
      <div class="rb-comp-row">
        <span class="rb-comp-name">${esc(it.componentName)}</span>
        <b>${rbFmtQty(it.quantity)} ${esc(it.unit)}</b>
        <button type="button" class="rb-comp-del" data-rb-batch-del="${idx}"><i class="ph-bold ph-trash"></i></button>
      </div>`).join('');
    box.querySelectorAll('[data-rb-batch-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        RB_BATCH_DRAFT_ITEMS.splice(Number(btn.dataset.rbBatchDel), 1);
        rbRenderBatchDraftItems();
      });
    });
  }

  /* ── TAB 3: Clonar receta y Simulador ── */
  function rbPopulateCloneAndSimControls() {
    const products = RB_OVERVIEW?.products || [];
    const withRecipe = products.filter((p) => p.hasRecipe);

    const srcSel = $('#rbCloneSource');
    if (srcSel) {
      const prev = srcSel.value;
      srcSel.innerHTML = '<option value="">' + rw('Selecciona producto origen con receta…') + '</option>'
        + withRecipe.map((p) => `<option value="${p.id}">${esc(p.name)} (${p.recipeCount} comp. · ${rbFmtCost(p.recipeCost)})</option>`).join('');
      if (withRecipe.some((p) => String(p.id) === prev)) srcSel.value = prev;
    }

    const extraSel = $('#rbCloneExtraComp');
    if (extraSel) {
      extraSel.innerHTML = rbBuildComponentOptionsHtml(0).replace('Selecciona insumo o producto…', 'Ninguno (opcional)');
    }

    const simSel = $('#rbSimProduct');
    if (simSel) {
      const prev = simSel.value;
      simSel.innerHTML = '<option value="">Selecciona un producto…</option>'
        + products.map((p) => `<option value="${p.id}">${esc(p.name)}${p.hasRecipe ? rw(' ★ Receta') : ' (Stock directo)'}</option>`).join('');
      if (products.some((p) => String(p.id) === prev)) simSel.value = prev;
    }

    rbRenderCloneSourcePreview();
    rbRenderCloneTargets();
    rbRenderSimulator();
  }

  function rbRenderCloneSourcePreview() {
    const box = $('#rbCloneSourcePreview');
    const srcId = Number($('#rbCloneSource')?.value || 0);
    const prod = rbProductById(srcId);
    if (!box) return;
    if (!prod || !prod.hasRecipe) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.innerHTML = `<b>${rw('Receta base')} (${prod.recipeItems.length} comp.) × ${rbFmtQty(RB_CLONE_MULT)}:</b> `
      + prod.recipeItems.map((i) => `${rbFmtQty(Number(i.quantity) * RB_CLONE_MULT)} ${esc(i.unit)} ${esc(i.componentName)}`).join(' + ');
  }

  function rbRenderCloneTargets() {
    const box = $('#rbCloneTargets');
    const btn = $('#rbCloneRunBtn');
    const srcId = Number($('#rbCloneSource')?.value || 0);
    const q = String($('#rbCloneTargetSearch')?.value || '').trim().toLowerCase();
    const products = (RB_OVERVIEW?.products || []).filter((p) => p.id !== srcId && (!q || p.name.toLowerCase().includes(q) || p.categoryName.toLowerCase().includes(q)));

    if (btn) btn.disabled = !srcId || RB_CLONE_TARGETS.size === 0;
    if (!box) return;
    box.innerHTML = products.map((p) => `
      <label class="rb-prod-pick-row">
        <input type="checkbox" data-rb-clone-pid="${p.id}" ${RB_CLONE_TARGETS.has(p.id) ? 'checked' : ''} />
        <span class="rb-prod-pick-text">
          <b title="${esc(p.name)}">${esc(p.name)}</b>
          <small>${esc(p.categoryName)}</small>
        </span>
        <span class="rb-prod-pick-meta">${p.hasRecipe ? `<span class="item-type-pill recipe">${rw('Con receta')}</span>` : `<span class="rb-conf-pill missing">${rw('Sin receta')}</span>`}</span>
      </label>`).join('');

    box.querySelectorAll('[data-rb-clone-pid]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const pid = Number(cb.dataset.rbClonePid);
        if (cb.checked) RB_CLONE_TARGETS.add(pid);
        else RB_CLONE_TARGETS.delete(pid);
        if (btn) btn.disabled = !srcId || RB_CLONE_TARGETS.size === 0;
      });
    });
  }

  function rbRenderSimulator() {
    const box = $('#rbSimResult');
    if (!box) return;
    const pid = Number($('#rbSimProduct')?.value || 0);
    const qtySold = Math.max(1, Number($('#rbSimQty')?.value || 1));
    const prod = rbProductById(pid);
    if (!prod) {
      box.innerHTML = '<div class="rb-sim-empty">Selecciona un producto para ver el desglose exacto de descuento en inventario y rentabilidad.</div>';
      return;
    }

    const totalRevenue = Number((prod.price * qtySold).toFixed(2));
    const unitCost = prod.hasRecipe ? prod.recipeCost : prod.unitCost;
    const totalCost = Number((unitCost * qtySold).toFixed(4));
    const profit = Number((totalRevenue - totalCost).toFixed(2));
    const marginPct = totalRevenue > 0 ? ((profit / totalRevenue) * 100).toFixed(1) : '0.0';

    const deductions = prod.hasRecipe && prod.expandedDeductions?.length
      ? prod.expandedDeductions.map((d) => {
          const comp = rbComponentById(d.componentId);
          return {
            name: d.componentName,
            unit: d.unit,
            itemType: d.itemType,
            qty: Number((Number(d.quantity) * qtySold).toFixed(4)),
            stock: Number(comp?.globalStock ?? 0),
          };
        })
      : [{ name: prod.name, unit: 'pcs', itemType: 'product', qty: qtySold, stock: prod.globalStock }];

    box.innerHTML = `
      <div class="rb-sim-kpis">
        <div class="rb-sim-kpi"><small>Venta (${qtySold} ud.)</small><b>${fmtMoney(totalRevenue)}</b></div>
        <div class="rb-sim-kpi"><small>Costo real</small><b>${rbFmtCost(totalCost)}</b></div>
        <div class="rb-sim-kpi"><small>Utilidad (${marginPct}%)</small><b class="${profit < 0 ? 'inv-diff-neg' : 'inv-diff-pos'}">${fmtMoney(profit)}</b></div>
      </div>
      <div style="font-size:12px;font-weight:800;margin-bottom:6px;color:var(--ink-2)">
        <i class="ph-bold ph-arrow-fat-line-down"></i> Descuento exacto en almacén al vender ${qtySold}× ${esc(prod.name)}:
      </div>
      <table class="rb-table">
        <thead><tr><th>Componente</th><th class="num">Descuenta</th><th class="num">Stock global actual</th><th class="num">Quedaría</th></tr></thead>
        <tbody>
          ${deductions.map((d) => {
            const after = Number((d.stock - d.qty).toFixed(4));
            return `<tr>
              <td><span class="item-type-pill ${d.itemType === 'supply' ? 'supply' : 'product'}">${d.itemType === 'supply' ? 'Insumo' : 'Producto'}</span> <b>${esc(d.name)}</b></td>
              <td class="num inv-diff-neg">-${rbFmtQty(d.qty)} ${esc(d.unit)}</td>
              <td class="num">${rbFmtQty(d.stock)} ${esc(d.unit)}</td>
              <td class="num ${after < 0 ? 'inv-diff-neg' : ''}"><b>${rbFmtQty(after)} ${esc(d.unit)}</b></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
      ${(prod.alerts || []).map((a) => `<div class="rb-alert-line ${a.severity === 'warning' ? 'warning' : ''}" style="margin-top:8px"><i class="ph-bold ph-warning"></i><span>${esc(a.message)}</span></div>`).join('')}
    `;
  }

  function rbBindEvents() {
    if (RB_BOUND) return;
    RB_BOUND = true;

    $('#recipeBulkClose')?.addEventListener('click', () => closeModal('recipeBulkModal'));
    $('#rbTabs')?.querySelectorAll('[data-rb-tab]').forEach((btn) => {
      btn.addEventListener('click', () => rbSwitchTab(btn.dataset.rbTab));
    });

    // Explicit button clicks re-analyze ALL matching products (including replacing existing recipes if "Solo sin receta" is unchecked!)
    $('#rbRunRulesBtn')?.addEventListener('click', () => rbRunAutoSuggest({ reanalyzeExisting: true }));
    $('#rbRunAiBtn')?.addEventListener('click', rbRunAi);
    $('#rbAutoCategory')?.addEventListener('change', () => rbRunAutoSuggest({ reanalyzeExisting: false }));
    $('#rbAutoOnlyMissing')?.addEventListener('change', () => rbRunAutoSuggest({ reanalyzeExisting: false }));
    $('#rbAutoCheckAll')?.addEventListener('change', (e) => {
      RB_AUTO_CHECKED.clear();
      if (e.target.checked) RB_AUTO_ROWS.forEach((r) => RB_AUTO_CHECKED.add(r.productId));
      RB_SELECTION_TOUCHED = true;
      rbRenderAutoTable();
    });
    $('#rbSelectHighBtn')?.addEventListener('click', () => {
      let confirmedCount = 0;
      let incomplete = 0;
      for (const row of RB_AUTO_ROWS) {
        if (row.resale) {
          if (!row.resale.saved) {
            row.resale.confirmed = true;
            rbRecalcAutoRowLocal(row);
            RB_AUTO_CHECKED.add(row.productId);
            confirmedCount += 1;
          }
          continue;
        }
        if (row.items.length > 0 && row.missingComponents?.length) {
          incomplete += 1;
        } else if (row.items.length > 0) {
          row.items.forEach((it) => { it.needsQtyReview = false; });
          if (row.confidence === 'review') row.confidence = 'high';
          RB_AUTO_CHECKED.add(row.productId);
          confirmedCount += 1;
        }
      }
      rbRenderAutoTable();
      if (confirmedCount > 0) {
        toast(rw(`${confirmedCount} receta${confirmedCount === 1 ? '' : 's'} marcada${confirmedCount === 1 ? '' : 's'} como seguras — presiona Guardar recetas seleccionadas`));
      } else {
        toast(incomplete ? 'Las filas con insumos faltantes no se marcan: créalos o revísalas una por una' : 'No hay filas con insumos sugeridos para marcar', true);
      }
    });

    $('#rbMarkResaleBtn')?.addEventListener('click', () => {
      const marked = RB_AUTO_ROWS.filter((r) => RB_AUTO_CHECKED.has(r.productId));
      if (!marked.length) return toast('Marca primero los productos que compras y vendes tal cual (por ejemplo, un refresco)', true);
      let done = 0;
      let withRecipe = 0;
      for (const row of marked) {
        if (row.resale?.saved) continue;
        if (rbMarkRowResale(row.productId)) done += 1;
        else withRecipe += 1;
      }
      rbRenderAutoTable();
      if (done) {
        toast(rw(`${done} marcado${done === 1 ? '' : 's'} como reventa — presiona Guardar para dejarlo en el negocio${withRecipe ? `. ${withRecipe} con receta no se cambió${withRecipe === 1 ? '' : 'on'}` : ''}`));
      } else {
        toast(rw('Los marcados ya tienen receta: quítasela primero si quieres tratarlos como reventa'), true);
      }
    });

    $('#rbAutoSaveBtn')?.addEventListener('click', async () => {
      // Flush any live quantity inputs or pending dropdown selections before saving
      const tbody = $('#rbAutoTbody');
      tbody?.querySelectorAll('[data-rb-qty]').forEach((inp) => {
        const [pidStr, idxStr] = inp.dataset.rbQty.split(':');
        const row = RB_AUTO_ROWS.find((r) => r.productId === Number(pidStr));
        const item = row?.items?.[Number(idxStr)];
        const val = Number(inp.value);
        if (item && Number.isFinite(val) && val > 0) item.quantity = Number(val.toFixed(4));
      });
      tbody?.querySelectorAll('[data-rb-add-sel]').forEach((sel) => {
        const pid = Number(sel.dataset.rbAddSel);
        const cid = Number(sel.value || 0);
        if (cid > 0) rbAddManualComponentToRow(pid, cid);
      });

      const saveable = RB_AUTO_ROWS.filter((r) => RB_AUTO_CHECKED.has(r.productId) && rbRowIsSaveable(r));
      // Reventa simple (sin extras) sólo deja la marca; con extras se guarda como receta y conserva la marca.
      const isPlainResale = (r) => r.resale && !r.items.length && !(r.resale.saved && r.resale.withRecipe);
      const resaleIds = saveable.filter(isPlainResale).map((r) => r.productId);
      const toSave = saveable
        .filter((r) => !isPlainResale(r))
        .map((r) => ({
          productId: r.productId,
          resale: Boolean(r.resale),
          items: r.items.map((it) => ({ componentId: it.componentId, quantity: it.quantity, notes: it.reason || '', deductFull: Boolean(it.deductFull) })),
        }));
      if (!toSave.length && !resaleIds.length) return toast(rw('Selecciona al menos una receta o un artículo de reventa'), true);
      const incomplete = RB_AUTO_ROWS.filter((r) => RB_AUTO_CHECKED.has(r.productId) && !r.resale && r.items.length && r.missingComponents?.length).length;
      if (incomplete && !(await askConfirm(
        rw('¿Guardar recetas incompletas?'),
        `${rw(`${incomplete} receta${incomplete === 1 ? ' marcada tiene' : 's marcadas tienen'}`)} insumos faltantes y no descontará${incomplete === 1 ? '' : 'n'} todo lo que se vende.`,
        { yesLabel: '<i class="ph-bold ph-floppy-disk"></i> Guardar así', tone: 'primary', icon: 'ph-warning' },
      ))) return;
      const btn = $('#rbAutoSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const res = toSave.length
          ? await api('/api/supplies/recipes/bulk-save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recipes: toSave }),
          })
          : { savedCount: 0 };
        const resaleRes = resaleIds.length
          ? await api('/api/supplies/recipes/resale', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ productIds: resaleIds, resale: true }),
          })
          : { changed: 0, skipped: [] };
        const parts = [];
        if (toSave.length) parts.push(rw(`${res.savedCount} receta${res.savedCount === 1 ? '' : 's'} guardada${res.savedCount === 1 ? '' : 's'}`));
        if (resaleRes.changed) parts.push(`${resaleRes.changed} artículo${resaleRes.changed === 1 ? '' : 's'} de reventa confirmado${resaleRes.changed === 1 ? '' : 's'}`);
        res.summary = parts.join(' y ') || 'Sin cambios';
        await rbAfterRecipesMutated(`¡Listo! ${res.summary}`);
        if (resaleRes.skipped?.length) toast(`${resaleRes.skipped.length} no se marcó como reventa: ${resaleRes.skipped[0].reason}`, true);
        // Reload showing the real saved DB state (not overwriting with fresh guesses)
        await rbRunAutoSuggest({ reanalyzeExisting: false });
        const note = $('#rbAutoStatusNote');
        if (note) {
          note.textContent = `✓ ${res.summary} correctamente en base de datos.`;
        }
      } catch (err) {
        toast(err.message || rw('No se pudieron guardar las recetas'), true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    ['#rbBatchSearch', '#rbBatchCategory', '#rbBatchStatus'].forEach((sel) => {
      $(sel)?.addEventListener('input', rbRenderBatchProducts);
      $(sel)?.addEventListener('change', rbRenderBatchProducts);
    });

    $('#rbBatchCheckAll')?.addEventListener('change', (e) => {
      const visible = rbBatchFilteredProducts();
      if (e.target.checked) visible.forEach((p) => RB_BATCH_SELECTED.add(p.id));
      else visible.forEach((p) => RB_BATCH_SELECTED.delete(p.id));
      rbRenderBatchProducts();
    });

    $('#rbBatchAddItemBtn')?.addEventListener('click', () => {
      const cid = Number($('#rbBatchCompSelect')?.value || 0);
      const qty = Number($('#rbBatchCompQty')?.value || 0);
      if (!cid) return toast('Selecciona un insumo o producto', true);
      if (!Number.isFinite(qty) || qty <= 0) return toast('Cantidad inválida', true);
      const comp = rbComponentById(cid);
      if (!comp) return;
      const existing = RB_BATCH_DRAFT_ITEMS.find((i) => i.componentId === cid);
      if (existing) existing.quantity = Number((existing.quantity + qty).toFixed(4));
      else RB_BATCH_DRAFT_ITEMS.push({ componentId: comp.id, componentName: comp.name, unit: comp.unit, quantity: Number(qty.toFixed(4)) });
      $('#rbBatchCompSelect').value = '';
      $('#rbBatchCompQty').value = '1';
      rbRenderBatchDraftItems();
    });

    $('#rbBatchApplyBtn')?.addEventListener('click', async () => {
      if (!RB_BATCH_SELECTED.size || !RB_BATCH_DRAFT_ITEMS.length) return;
      const btn = $('#rbBatchApplyBtn');
      if (btn) btn.disabled = true;
      try {
        const res = await api('/api/supplies/recipes/bulk-add-component', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            productIds: [...RB_BATCH_SELECTED],
            items: RB_BATCH_DRAFT_ITEMS.map((i) => ({ componentId: i.componentId, quantity: i.quantity })),
            mode: $('#rbBatchMode')?.value || 'replace_component',
          }),
        });
        RB_BATCH_DRAFT_ITEMS = [];
        RB_BATCH_SELECTED.clear();
        await rbAfterRecipesMutated(`Insumos aplicados en ${res.updatedCount} producto${res.updatedCount === 1 ? '' : 's'}`);
      } catch (err) {
        toast(err.message || 'Error al aplicar en lote', true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $('#rbCloneSource')?.addEventListener('change', () => {
      RB_CLONE_TARGETS.clear();
      rbRenderCloneSourcePreview();
      rbRenderCloneTargets();
    });
    $('#rbCloneMultBtns')?.querySelectorAll('[data-mult]').forEach((btn) => {
      btn.addEventListener('click', () => {
        RB_CLONE_MULT = Number(btn.dataset.mult || 1);
        $('#rbCloneMultInput').value = String(RB_CLONE_MULT);
        $('#rbCloneMultBtns').querySelectorAll('[data-mult]').forEach((b) => b.classList.toggle('on', b === btn));
        rbRenderCloneSourcePreview();
      });
    });
    $('#rbCloneMultInput')?.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val > 0) {
        RB_CLONE_MULT = val;
        $('#rbCloneMultBtns')?.querySelectorAll('[data-mult]').forEach((b) => b.classList.toggle('on', Number(b.dataset.mult) === val));
        rbRenderCloneSourcePreview();
      }
    });
    $('#rbCloneTargetSearch')?.addEventListener('input', rbRenderCloneTargets);
    $('#rbCloneRunBtn')?.addEventListener('click', async () => {
      const sourceProductId = Number($('#rbCloneSource')?.value || 0);
      if (!sourceProductId || !RB_CLONE_TARGETS.size) return;
      const extraCompId = Number($('#rbCloneExtraComp')?.value || 0);
      const extraQty = Number($('#rbCloneExtraQty')?.value || 1);
      const extraItems = extraCompId > 0 && extraQty > 0 ? [{ componentId: extraCompId, quantity: extraQty }] : [];
      const btn = $('#rbCloneRunBtn');
      if (btn) btn.disabled = true;
      try {
        const res = await api('/api/supplies/recipes/clone', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceProductId,
            targetProductIds: [...RB_CLONE_TARGETS],
            multiplier: RB_CLONE_MULT,
            mode: 'replace',
            extraItems,
          }),
        });
        RB_CLONE_TARGETS.clear();
        await rbAfterRecipesMutated(rw(`Receta clonada (×${rbFmtQty(RB_CLONE_MULT)}) en ${res.clonedCount} producto${res.clonedCount === 1 ? '' : 's'}`));
      } catch (err) {
        toast(err.message || rw('Error al clonar receta'), true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $('#rbSimProduct')?.addEventListener('change', rbRenderSimulator);
    $('#rbSimQty')?.addEventListener('input', rbRenderSimulator);
  }

  async function openRecipeBulkModal(initialTab = 'auto') {
    rbBindEvents();
    rbSwitchTab(initialTab);
    openModal('recipeBulkModal');
    try {
      await rbLoadOverview();
      if (initialTab === 'auto') {
        await rbRunAutoSuggest();
      }
    } catch (err) {
      toast(err.message || rw('No se pudo abrir el asistente de recetas'), true);
    }
  }

  $('#insumosBulkRecipesBtn')?.addEventListener('click', () => openRecipeBulkModal('auto'));
  $('#prodBulkRecipesBtn')?.addEventListener('click', () => openRecipeBulkModal('auto'));
  window.openRecipeBulkModal = openRecipeBulkModal;
})();
