/* ===== Insumos y Recetas / Escandallos (BOM) ===== */
(() => {
  let SUPPLIES_DATA = { supplies: [], categories: [], units: [], branches: [], summary: {} };
  let SUPPLIES_SEARCH = '';
  let SUPPLIES_CATEGORY = 'all';
  let SUPPLIES_STATUS = 'active';

  let RECIPE_COMPONENTS_CATALOG = [];
  let CURRENT_PROD_RECIPE = [];
  let RECIPE_DIRTY = false;
  let RECIPE_MODAL_PRODUCT_ID = null;

  function fmtQty(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num)) return '0';
    return Number(num.toFixed(4)).toString();
  }

  function fmtCost(v) {
    const num = Number(v || 0);
    if (!Number.isFinite(num)) return '$0.00';
    const decimals = Math.abs(num - Math.round(num * 100) / 100) > 0.00005 ? 4 : 2;
    return `$${num.toLocaleString('es-MX', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  }

  function unitLabel(unit) {
    const map = {
      pcs: 'pcs',
      kg: 'kg',
      g: 'g',
      L: 'L',
      ml: 'ml',
      porcion: 'porción',
      caja: 'caja',
      paquete: 'paquete',
      bolsa: 'bolsa',
      bulto: 'bulto',
    };
    return map[unit] || unit || 'pcs';
  }

  function filteredSupplies() {
    const query = SUPPLIES_SEARCH.toLowerCase();
    return (SUPPLIES_DATA.supplies || []).filter((row) => {
      if (SUPPLIES_STATUS === 'active' && !row.active) return false;
      if (SUPPLIES_STATUS === 'inactive' && row.active) return false;
      if (SUPPLIES_STATUS === 'low' && !row.isLowStock) return false;
      if (SUPPLIES_CATEGORY !== 'all' && row.supplyCategory !== SUPPLIES_CATEGORY) return false;
      if (query) {
        const hay = `${row.name} ${row.supplyCategory} ${row.description || ''} ${row.barcode || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  function renderInsumosStats() {
    const host = $('#insumosStats');
    if (!host) return;
    const s = SUPPLIES_DATA.summary || {};
    host.innerHTML = `
      <div class="card insumos-stat">
        <div class="insumos-stat-ic ic-amber"><i class="ph-bold ph-cube"></i></div>
        <div><small>Insumos activos</small><strong>${Number(s.active || 0)}</strong><span>${Number(s.total || 0)} registrados</span></div>
      </div>
      <div class="card insumos-stat ${Number(s.lowStock || 0) > 0 ? 'is-alert' : ''}">
        <div class="insumos-stat-ic ic-rose"><i class="ph-bold ph-warning-circle"></i></div>
        <div><small>Stock bajo / agotado</small><strong>${Number(s.lowStock || 0)}</strong><span>Requieren reposición</span></div>
      </div>
      <div class="card insumos-stat">
        <div class="insumos-stat-ic ic-emerald"><i class="ph-bold ph-coins"></i></div>
        <div><small>Valor en insumos</small><strong>${fmtMoney(s.totalStockValue || 0)}</strong><span>Al costo promedio</span></div>
      </div>
      <div class="card insumos-stat">
        <div class="insumos-stat-ic ic-violet"><i class="ph-bold ph-fork-knife"></i></div>
        <div><small>${rw('Productos con receta')}</small><strong>${Number(s.productsWithRecipe || 0)}</strong><span>Descuento automático activo</span></div>
      </div>
    `;
  }

  function renderInsumosTable() {
    const tbody = $('#insumosTbody');
    if (!tbody) return;
    const rows = filteredSupplies();
    const countLabel = $('#insumosCountLabel');
    if (countLabel) countLabel.textContent = `${rows.length} insumo${rows.length === 1 ? '' : 's'}`;

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="8"><div class="empty-cell">${rw('No hay insumos que coincidan con el filtro. Crea tu primer insumo (ej. Pollo, Papas, Platos chicos) para armar recetas y descontar inventario.')}</div></td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map((row) => {
      const stockClass = !row.active ? 'is-muted' : row.globalStock <= 0 ? 'is-empty' : row.isLowStock ? 'is-low' : 'is-ok';
      const visibleLocs = (row.locations || []).filter((loc) => loc.active || loc.quantity !== 0);
      const branchHint = visibleLocs.map((loc) => `${loc.branchName}: ${fmtQty(loc.quantity)}`).join(' · ');
      const branchChipsHtml = visibleLocs.length
        ? `<div class="insumo-branch-chips">${visibleLocs.map((loc) => {
            const neg = Number(loc.quantity || 0) < 0 ? ' is-neg' : '';
            return `<span class="insumo-branch-chip${neg}">${esc(loc.branchName)}: <b>${fmtQty(loc.quantity)}</b></span>`;
          }).join('')}</div>`
        : '';
      const usedTitle = (row.usedInProducts || []).map((p) => `${p.productName} (${fmtQty(p.quantity)} ${unitLabel(row.stockUnit)})`).join('\n');
      return `<tr data-supply-id="${row.id}" class="${row.active ? '' : 'is-inactive'}">
        <td class="insumo-col-name">
          <div class="insumo-name-cell">
            <b>${esc(row.name)}</b>
            <div class="insumo-meta-line">
              <span class="insumo-cat-pill">${esc(row.supplyCategory)}</span>
              ${row.skipStockDineIn ? '<span class="insumo-dinein-pill" title="Al vender con «Comer aquí» este insumo no baja inventario ni suma costo"><i class="ph-bold ph-fork-knife"></i> No baja al comer aquí</span>' : ''}
              ${row.barcode ? `<span class="insumo-code-pill"><i class="ph-bold ph-barcode"></i> ${esc(row.barcode)}</span>` : ''}
            </div>
            ${row.description ? `<small class="insumo-desc">${esc(row.description)}</small>` : ''}
          </div>
        </td>
        <td class="insumo-col-unit"><span class="inv-unit">${esc(unitLabel(row.stockUnit))}</span></td>
        <td class="num insumo-col-cost"><b>${fmtCost(row.unitCost)}</b></td>
        <td class="insumo-col-stock" title="${esc(branchHint)}">
          <div class="insumo-stock-box">
            <span class="insumo-stock-pill ${stockClass}">${fmtQty(row.globalStock)} ${esc(unitLabel(row.stockUnit))}</span>
            ${branchChipsHtml}
          </div>
        </td>
        <td class="num insumo-col-min">${row.minStock > 0 ? `${fmtQty(row.minStock)} ${esc(unitLabel(row.stockUnit))}` : '—'}</td>
        <td class="num insumo-col-val"><b>${fmtMoney(row.stockValue)}</b></td>
        <td class="insumo-col-recipes">
          ${row.usedInCount > 0
            ? `<span class="insumo-recipe-pill" title="${esc(usedTitle)}"><i class="ph-bold ph-link"></i> ${row.usedInCount} producto${row.usedInCount === 1 ? '' : 's'}</span>`
            : '<span class="insumo-unused">Sin vincular</span>'}
        </td>
        <td class="insumo-col-actions">
          <div class="insumo-actions-row">
            <button type="button" class="btn btn-ghost btn-sm supply-kardex-btn" data-id="${row.id}" title="Ver ficha contable y Kardex de costo promedio"><i class="ph-bold ph-chart-line-up"></i> Kardex</button>
            <button type="button" class="btn btn-ghost btn-sm supply-entry-btn" data-id="${row.id}" title="Registrar entrada de stock"><i class="ph-bold ph-arrow-fat-line-down"></i> Entrada</button>
            <button type="button" class="btn btn-ghost btn-sm supply-edit-btn" data-id="${row.id}" title="Editar insumo"><i class="ph-bold ph-pencil-simple"></i></button>
            <button type="button" class="btn btn-danger btn-sm supply-del-btn" data-id="${row.id}" title="Eliminar insumo"><i class="ph-bold ph-trash"></i></button>
          </div>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('.supply-kardex-btn').forEach((btn) => {
      btn.addEventListener('click', () => openCostBreakdownModal(Number(btn.dataset.id)));
    });

    tbody.querySelectorAll('.supply-edit-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const supply = (SUPPLIES_DATA.supplies || []).find((r) => Number(r.id) === Number(btn.dataset.id));
        if (supply) openSupplyModal(supply);
      });
    });

    tbody.querySelectorAll('.supply-entry-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const supplyId = Number(btn.dataset.id);
        if (typeof window.openSupplyQuickMovement === 'function') {
          await window.openSupplyQuickMovement('entrada', supplyId);
        } else {
          await navigate('inventarios');
        }
      });
    });

    tbody.querySelectorAll('.supply-del-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const supply = (SUPPLIES_DATA.supplies || []).find((r) => Number(r.id) === Number(btn.dataset.id));
        if (!supply) return;
        const ok = await askConfirm(
          'Eliminar insumo',
          `¿Seguro que deseas eliminar "${supply.name}"? Esta acción no se puede deshacer.`,
          { yesLabel: '<i class="ph-bold ph-trash"></i> Sí, eliminar', tone: 'danger', icon: 'ph-trash' }
        );
        if (!ok) return;
        try {
          await api(`/api/supplies/${supply.id}`, { method: 'DELETE' });
          toast(`Insumo "${supply.name}" eliminado`);
          await loadInsumos();
        } catch (err) {
          toast(err.message || 'No se pudo eliminar el insumo', true);
        }
      });
    });
  }

  function populateSupplySelects(selectedCategory = '') {
    const categories = SUPPLIES_DATA.categories || [];
    const filterCat = $('#insumosCategoryFilter');
    if (filterCat) {
      filterCat.innerHTML = '<option value="all">Todas las categorías</option>'
        + categories.map((cat) => `<option value="${esc(cat)}">${esc(cat)}</option>`).join('');
      filterCat.value = categories.includes(SUPPLIES_CATEGORY) ? SUPPLIES_CATEGORY : 'all';
    }
    const catSelect = $('#supplyCategory');
    if (catSelect) {
      const catList = [...new Set([...(categories.length ? categories : ['Congelados', 'Abarrotes', 'Carnes y Pollo', 'Desechables y Empaques', 'Verduras y Frutas', 'Lácteos y Huevos', 'Salsas y Condimentos', 'Panadería y Tortillas', 'Bebidas Base', 'No terminados', 'Limpieza y Operación', 'Otros insumos']), ...(selectedCategory ? [selectedCategory] : [])])];
      const previous = selectedCategory || catSelect.value || 'Congelados';
      catSelect.innerHTML = catList.map((cat) => `<option value="${esc(cat)}">${esc(cat)}</option>`).join('')
        + '<option value="__custom__">+ Otra categoría personalizada…</option>';
      catSelect.value = catList.includes(previous) ? previous : (catList[0] || 'Congelados');
    }
    const unitSelect = $('#supplyUnit');
    if (unitSelect && Array.isArray(SUPPLIES_DATA.units) && SUPPLIES_DATA.units.length) {
      const current = unitSelect.value || 'pcs';
      unitSelect.innerHTML = SUPPLIES_DATA.units.map((u) => `<option value="${esc(u.value)}">${esc(u.label)}</option>`).join('');
      unitSelect.value = current;
    }
  }

  function syncSupplyCategoryCustomField() {
    const select = $('#supplyCategory');
    const wrap = $('#supplyCategoryCustomWrap');
    const input = $('#supplyCategoryCustom');
    if (!select || !wrap || !input) return;
    const isCustom = select.value === '__custom__';
    wrap.hidden = !isCustom;
    input.required = isCustom;
    if (!isCustom) input.value = '';
    else setTimeout(() => input.focus(), 40);
  }

  function updateSupplyInitialStockTotal() {
    const label = $('#supplyInitialTotalLabel');
    const unit = unitLabel($('#supplyUnit')?.value || 'pcs');
    const inputs = [...document.querySelectorAll('#supplyBranchStocksList [data-supply-branch-qty]')];
    let total = 0;
    let branchesUsed = 0;
    for (const input of inputs) {
      const qty = Math.max(0, Number(input.value) || 0);
      if (qty > 0) {
        total += qty;
        branchesUsed += 1;
      }
      const uEl = input.closest('.supply-branch-stock-row')?.querySelector('.supply-branch-unit');
      if (uEl) uEl.textContent = unit;
    }
    if (label) {
      label.textContent = branchesUsed
        ? `Total: ${fmtQty(total)} ${unit} (${branchesUsed} suc.)`
        : `Total: 0 ${unit}`;
    }
  }

  function renderSupplyInitialBranchStocks() {
    const host = $('#supplyBranchStocksList');
    if (!host) return;
    const activeBranches = (SUPPLIES_DATA.branches || []).filter((b) => b.active);
    const unit = unitLabel($('#supplyUnit')?.value || 'pcs');
    if (!activeBranches.length) {
      host.innerHTML = '<div class="hint">Configura al menos una sucursal en Mi negocio para asignar existencias iniciales.</div>';
      updateSupplyInitialStockTotal();
      return;
    }
    host.innerHTML = activeBranches.map((branch) => `
      <div class="supply-branch-stock-row">
        <label for="supplyBranchQty_${branch.id}"><i class="ph-bold ph-storefront"></i> ${esc(branch.name)}</label>
        <div class="supply-branch-qty-input">
          <input type="number" id="supplyBranchQty_${branch.id}" data-supply-branch-qty="${branch.id}" min="0" step="0.0001" placeholder="0" inputmode="decimal" />
          <span class="supply-branch-unit">${esc(unit)}</span>
        </div>
      </div>
    `).join('');
    host.querySelectorAll('[data-supply-branch-qty]').forEach((input) => {
      input.addEventListener('input', updateSupplyInitialStockTotal);
    });
    updateSupplyInitialStockTotal();
  }

  async function loadInsumos() {
    try {
      SUPPLIES_DATA = await api('/api/supplies');
      populateSupplySelects();
      renderInsumosStats();
      renderInsumosTable();
    } catch (error) {
      toast(error.message || 'No se pudieron cargar los insumos', true);
    }
  }

  function openSupplyModal(supply = null, { onCreated = null, prefillName = '', prefillUnit = '' } = {}) {
    if (!SUPPLIES_DATA.units?.length) {
      loadInsumos().then(() => fillSupplyModal(supply, onCreated, prefillName, prefillUnit));
    } else {
      fillSupplyModal(supply, onCreated, prefillName, prefillUnit);
    }
  }

  let SUPPLY_ON_CREATED_CB = null;

  function fillSupplyModal(supply, onCreated, prefillName = '', prefillUnit = '') {
    SUPPLY_ON_CREATED_CB = typeof onCreated === 'function' ? onCreated : null;
    populateSupplySelects(supply ? supply.supplyCategory : 'Congelados');
    $('#supplyModalTitle').innerHTML = supply
      ? '<i class="ph-bold ph-pencil-simple"></i> Editar insumo'
      : '<i class="ph-bold ph-plus-circle"></i> Nuevo insumo';
    $('#supplyId').value = supply ? String(supply.id) : '';
    $('#supplyName').value = supply ? supply.name : String(prefillName || '');
    $('#supplyCategory').value = supply ? supply.supplyCategory : 'Congelados';
    syncSupplyCategoryCustomField();
    $('#supplyUnit').value = supply ? supply.stockUnit : (prefillUnit || 'pcs');
    if (!$('#supplyUnit').value) $('#supplyUnit').value = 'pcs';
    $('#supplyUnitCost').value = supply ? String(supply.unitCost) : '';
    $('#supplyMinStock').value = supply ? String(supply.minStock || '') : '';
    $('#supplyBarcode').value = supply ? (supply.barcode || '') : '';
    $('#supplyDesc').value = supply ? (supply.description || '') : '';
    $('#supplyActive').checked = supply ? Boolean(supply.active) : true;
    $('#supplySkipDineIn').checked = supply ? Boolean(supply.skipStockDineIn) : false;

    const initialWrap = $('#supplyInitialStockWrap');
    if (initialWrap) initialWrap.hidden = Boolean(supply);
    if (!supply) renderSupplyInitialBranchStocks();

    $('#supplyModal')?.classList.add('show');
    setTimeout(() => $('#supplyName')?.focus(), 50);
  }

  $('#addSupplyBtn')?.addEventListener('click', () => openSupplyModal());
  $('#insumosRefreshBtn')?.addEventListener('click', loadInsumos);
  $('#insumosGoInvBtn')?.addEventListener('click', () => navigate('inventarios'));
  $('#insumosGoPurchasesBtn')?.addEventListener('click', () => navigate('compras'));
  $('#supplyCategory')?.addEventListener('change', syncSupplyCategoryCustomField);
  $('#supplyUnit')?.addEventListener('change', updateSupplyInitialStockTotal);
  $('#insumosSearch')?.addEventListener('input', (e) => {
    SUPPLIES_SEARCH = String(e.target.value || '').trim();
    renderInsumosTable();
  });
  $('#insumosCategoryFilter')?.addEventListener('change', (e) => {
    SUPPLIES_CATEGORY = e.target.value || 'all';
    renderInsumosTable();
  });
  $('#insumosStatusFilter')?.addEventListener('change', (e) => {
    SUPPLIES_STATUS = e.target.value || 'active';
    renderInsumosTable();
  });
  $('#supplyCancel')?.addEventListener('click', () => $('#supplyModal')?.classList.remove('show'));
  $('#supplyModal')?.addEventListener('click', (e) => {
    if (e.target?.id === 'supplyModal') $('#supplyModal').classList.remove('show');
  });

  $('#supplyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const saveBtn = $('#supplySave');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const id = Number($('#supplyId').value || 0);
      const selectedCat = $('#supplyCategory').value;
      const resolvedCategory = selectedCat === '__custom__'
        ? ($('#supplyCategoryCustom')?.value || '').trim()
        : selectedCat;
      if (!resolvedCategory) {
        toast('Escribe el nombre de la categoría del insumo', true);
        if (saveBtn) saveBtn.disabled = false;
        return;
      }
      const payload = {
        name: $('#supplyName').value.trim(),
        supplyCategory: resolvedCategory,
        stockUnit: $('#supplyUnit').value,
        unitCost: Number($('#supplyUnitCost').value || 0),
        minStock: Number($('#supplyMinStock').value || 0),
        barcode: $('#supplyBarcode').value.trim(),
        description: $('#supplyDesc').value.trim(),
        active: $('#supplyActive').checked,
        skipStockDineIn: $('#supplySkipDineIn').checked,
      };
      if (!id) {
        payload.initialStocks = [...document.querySelectorAll('#supplyBranchStocksList [data-supply-branch-qty]')]
          .map((input) => ({
            branchId: Number(input.dataset.supplyBranchQty),
            quantity: Math.max(0, Number(input.value) || 0),
          }))
          .filter((entry) => entry.branchId > 0 && entry.quantity > 0);
      }

      const res = id
        ? await api(`/api/supplies/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await api('/api/supplies', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });

      $('#supplyModal')?.classList.remove('show');
      const affected = Array.isArray(res?.affectedProducts) ? res.affectedProducts.length : 0;
      const branchesAssigned = Number(res?.branchesAssigned || 0);
      toast(
        id
          ? `Insumo actualizado${affected ? rw(` · se recalculó el costo de ${affected} producto${affected === 1 ? '' : 's'} con receta`) : ''}`
          : `Insumo creado correctamente${branchesAssigned ? ` · stock inicial en ${branchesAssigned} sucursal${branchesAssigned === 1 ? '' : 'es'}` : ''}`
      );

      if (CURRENT_VIEW === 'insumos') await loadInsumos();
      if (SUPPLY_ON_CREATED_CB) {
        const cb = SUPPLY_ON_CREATED_CB;
        SUPPLY_ON_CREATED_CB = null;
        await cb(res?.id);
      }
    } catch (err) {
      toast(err.message || 'No se pudo guardar el insumo', true);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  /* ===== Receta / Insumos dentro del modal de producto ===== */
  async function loadRecipeComponentsCatalog(excludeProductId = 0) {
    const qs = excludeProductId ? `?excludeProductId=${excludeProductId}` : '';
    const data = await api(`/api/supplies/components${qs}`);
    RECIPE_COMPONENTS_CATALOG = Array.isArray(data?.components) ? data.components : [];
    populateRecipeComponentSelect();
  }

  function populateRecipeComponentSelect(preselectId = 0) {
    const select = $('#prodRecipeComponentSelect');
    if (!select) return;
    const supplies = RECIPE_COMPONENTS_CATALOG.filter((c) => c.itemType === 'supply');
    const products = RECIPE_COMPONENTS_CATALOG.filter((c) => c.itemType !== 'supply');
    const optionHtml = (item) =>
      `<option value="${item.id}" ${Number(preselectId) === Number(item.id) ? 'selected' : ''}>${esc(item.name)} · ${esc(unitLabel(item.unit))} · Costo ${fmtCost(item.unitCost)} (Stock: ${fmtQty(item.globalStock)})</option>`;
    select.innerHTML = `<option value="">Selecciona un insumo o producto…</option>`
      + (supplies.length ? `<optgroup label="📦 Insumos (congelados, abarrotes, empaques...)">${supplies.map(optionHtml).join('')}</optgroup>` : '')
      + (products.length ? `<optgroup label="🥤 Productos terminados (ej. refrescos, combos...)">${products.map(optionHtml).join('')}</optgroup>` : '');
    syncRecipeAddUnitHint();
  }

  function syncRecipeAddUnitHint() {
    const select = $('#prodRecipeComponentSelect');
    const hint = $('#prodRecipeAddUnitHint');
    if (!select || !hint) return;
    const comp = RECIPE_COMPONENTS_CATALOG.find((c) => Number(c.id) === Number(select.value));
    hint.textContent = comp ? unitLabel(comp.unit) : 'ud';
  }

  function renderProductRecipeSummary() {
    const host = $('#prodRecipeSummary');
    if (!host) return;
    const totalCost = CURRENT_PROD_RECIPE.reduce((sum, item) => sum + (Number(item.quantity || 0) * Number(item.unitCost || 0)), 0);
    const salePrice = Number($('#pPrice')?.value || 0);
    const profit = salePrice - totalCost;
    const margin = salePrice > 0 ? (profit / salePrice) * 100 : 0;
    const tone = !CURRENT_PROD_RECIPE.length ? 'neutral' : profit < 0 ? 'loss' : margin >= 35 ? 'good' : 'warn';

    host.innerHTML = `
      <div class="recipe-kpi"><span>${rw('Costo receta')}</span><strong>${fmtCost(totalCost)}</strong></div>
      <div class="recipe-kpi"><span>Precio venta</span><strong>${fmtMoney(salePrice)}</strong></div>
      <div class="recipe-kpi ${tone}"><span>Utilidad</span><strong>${fmtMoney(profit)}</strong></div>
      <div class="recipe-kpi ${tone}"><span>Margen</span><strong>${margin.toFixed(1)}%</strong></div>
    `;
    const alertBox = $('#prodRecipeGuardrailBox');
    if (alertBox) {
      const warnings = [];
      if (CURRENT_PROD_RECIPE.length && salePrice > 0.05 && totalCost > salePrice) {
        warnings.push(rw(`⚠ El costo de receta (${fmtCost(totalCost)}) supera el precio de venta (${fmtMoney(salePrice)}). Revisa las cantidades o unidades (kg vs g).`));
      }
      for (const item of CURRENT_PROD_RECIPE) {
        if ((item.unit === 'kg' || item.unit === 'L') && Number(item.quantity || 0) > 5) {
          warnings.push(`⚠ ${item.componentName}: ${fmtQty(item.quantity)} ${item.unit} parece muy alto por 1 unidad vendida.`);
        }
      }
      alertBox.hidden = !warnings.length;
      alertBox.innerHTML = warnings.map((w) => `<div>${esc(w)}</div>`).join('');
    }
  }

  function renderProductRecipeList() {
    const host = $('#prodRecipeList');
    if (!host) return;
    renderProductRecipeSummary();
    if (typeof window.syncProdRecipeTabBadge === 'function') {
      window.syncProdRecipeTabBadge(CURRENT_PROD_RECIPE);
    }

    if (!CURRENT_PROD_RECIPE.length) {
      host.innerHTML = `<div class="recipe-empty-box">
        <i class="ph-bold ph-cube"></i>
        <div>
          <b>Sin insumos ni componentes vinculados</b>
          <span>${rw('Al vender este producto se descontará directamente de su propio inventario. Agrega insumos o productos arriba si es un platillo armado o combo (ej. 2 platos chicos + pollo + papas + 1 Coca 1L).')}</span>
        </div>
      </div>`;
      return;
    }

    host.innerHTML = CURRENT_PROD_RECIPE.map((item, idx) => {
      const subtotal = Number(item.quantity || 0) * Number(item.unitCost || 0);
      const isSupply = item.itemType === 'supply';
      return `<div class="recipe-item-row" data-ri="${idx}">
        <div class="recipe-item-main">
          <div class="recipe-item-title">
            <span class="item-type-pill ${isSupply ? 'supply' : 'product'}">${isSupply ? 'Insumo' : 'Producto'}</span>
            <b>${esc(item.componentName)}</b>
          </div>
          <small>Costo unitario: ${fmtCost(item.unitCost)} / ${esc(unitLabel(item.unit))} · Stock actual: ${fmtQty(item.globalStock)}</small>
        </div>
        <div class="recipe-item-controls">
          <div class="recipe-qty-box">
            <input type="number" class="recipe-qty-input" data-ri="${idx}" min="0.0001" step="0.0001" value="${fmtQty(item.quantity)}" aria-label="Cantidad de ${esc(item.componentName)}" />
            <span>${esc(unitLabel(item.unit))}</span>
          </div>
          <div class="recipe-line-cost" data-ri-cost="${idx}">${fmtCost(subtotal)}</div>
          <button type="button" class="btn-icon btn-ghost recipe-kardex-btn" data-comp-id="${item.componentId}" title="Ver origen y Kardex del costo de este componente"><i class="ph-bold ph-chart-line-up"></i></button>
          <button type="button" class="btn-icon btn-ghost recipe-del-btn" data-ri="${idx}" title="${rw('Quitar de la receta')}"><i class="ph-bold ph-trash"></i></button>
        </div>
      </div>`;
    }).join('');

    host.querySelectorAll('.recipe-qty-input').forEach((input) => {
      input.addEventListener('input', () => {
        const idx = Number(input.dataset.ri);
        const qty = Math.max(0, Number(input.value) || 0);
        if (!CURRENT_PROD_RECIPE[idx]) return;
        CURRENT_PROD_RECIPE[idx].quantity = qty;
        RECIPE_DIRTY = true;
        const costEl = host.querySelector(`[data-ri-cost="${idx}"]`);
        if (costEl) costEl.textContent = fmtCost(qty * Number(CURRENT_PROD_RECIPE[idx].unitCost || 0));
        renderProductRecipeSummary();
        if (typeof window.syncProdRecipeTabBadge === 'function') window.syncProdRecipeTabBadge(CURRENT_PROD_RECIPE);
      });
    });

    host.querySelectorAll('.recipe-kardex-btn').forEach((btn) => {
      btn.addEventListener('click', () => openCostBreakdownModal(Number(btn.dataset.compId)));
    });

    host.querySelectorAll('.recipe-del-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.ri);
        CURRENT_PROD_RECIPE.splice(idx, 1);
        RECIPE_DIRTY = true;
        renderProductRecipeList();
      });
    });
  }

  async function initProductRecipeTab(product = null) {
    RECIPE_MODAL_PRODUCT_ID = product?.id ? Number(product.id) : null;
    RECIPE_DIRTY = false;
    CURRENT_PROD_RECIPE = Array.isArray(product?.recipeItems)
      ? product.recipeItems.map((item) => ({ ...item, globalStock: item.globalStock ?? 0 }))
      : [];
    renderProductRecipeList();

    try {
      await loadRecipeComponentsCatalog(RECIPE_MODAL_PRODUCT_ID || 0);
      if (RECIPE_MODAL_PRODUCT_ID) {
        const detail = await api(`/api/products/${RECIPE_MODAL_PRODUCT_ID}/recipe`);
        if (Number(RECIPE_MODAL_PRODUCT_ID) === Number(product?.id) && !RECIPE_DIRTY) {
          CURRENT_PROD_RECIPE = Array.isArray(detail?.items) ? detail.items.map((item) => ({ ...item })) : [];
          renderProductRecipeList();
        }
      }
    } catch (error) {
      toast(error.message || rw('No se pudo cargar la receta del producto'), true);
    }
  }

  async function saveProductRecipeFromModal(productId) {
    const pid = Number(productId);
    if (!pid) return null;
    // If user selected a component & qty in the add bar without clicking "+ Agregar", include it automatically
    const pendingCompId = Number($('#prodRecipeComponentSelect')?.value || 0);
    const pendingQty = Number($('#prodRecipeQtyInput')?.value || 0);
    if (pendingCompId > 0 && Number.isFinite(pendingQty) && pendingQty > 0 && pendingCompId !== pid) {
      const comp = RECIPE_COMPONENTS_CATALOG.find((c) => Number(c.id) === pendingCompId);
      if (comp) {
        const existing = CURRENT_PROD_RECIPE.find((item) => Number(item.componentId) === pendingCompId);
        if (existing) existing.quantity = Number((Number(existing.quantity || 0) + pendingQty).toFixed(4));
        else {
          CURRENT_PROD_RECIPE.push({
            componentId: comp.id,
            componentName: comp.name,
            itemType: comp.itemType,
            unit: comp.unit,
            quantity: Number(pendingQty.toFixed(4)),
            unitCost: comp.unitCost,
            globalStock: comp.globalStock,
            notes: '',
          });
        }
        RECIPE_DIRTY = true;
      }
    }
    // Always persist when user modified recipe OR when creating a new product with recipe items
    if (!RECIPE_DIRTY && !CURRENT_PROD_RECIPE.length) return null;
    const validItems = CURRENT_PROD_RECIPE
      .filter((item) => Number(item.componentId) > 0 && Number(item.quantity) > 0)
      .map((item) => ({
        componentId: Number(item.componentId),
        quantity: Number(item.quantity),
        notes: item.notes || '',
      }));
    const result = await api(`/api/products/${pid}/recipe`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: validItems }),
    });
    RECIPE_DIRTY = false;
    return result;
  }

  async function openProductRecipeEditor(productId) {
    const pid = Number(productId);
    if (!pid) return;
    if (!Array.isArray(PRODUCTS_CACHE) || !PRODUCTS_CACHE.length) {
      PRODUCTS_CACHE = await api('/api/products');
    }
    const product = PRODUCTS_CACHE.find((p) => Number(p.id) === pid);
    if (!product) {
      toast(rw('No se encontró el producto para editar su receta'), true);
      return;
    }
    if (typeof window.openProdModal === 'function') {
      window.openProdModal(product);
      if (typeof window.switchProdTab === 'function') window.switchProdTab('recipe');
    }
  }

  $('#prodRecipeComponentSelect')?.addEventListener('change', syncRecipeAddUnitHint);
  $('#pPrice')?.addEventListener('input', () => {
    if ($('#prodModal')?.classList.contains('show')) renderProductRecipeSummary();
  });

  $('#prodRecipeAddBtn')?.addEventListener('click', () => {
    const compId = Number($('#prodRecipeComponentSelect')?.value || 0);
    const qty = Number($('#prodRecipeQtyInput')?.value || 0);
    if (!compId) return toast('Selecciona un insumo o producto de la lista', true);
    if (!Number.isFinite(qty) || qty <= 0) return toast('Ingresa una cantidad mayor a cero', true);

    const comp = RECIPE_COMPONENTS_CATALOG.find((c) => Number(c.id) === compId);
    if (!comp) return toast('Componente no encontrado', true);

    const existing = CURRENT_PROD_RECIPE.find((item) => Number(item.componentId) === compId);
    if (existing) {
      existing.quantity = Number((Number(existing.quantity || 0) + qty).toFixed(4));
    } else {
      CURRENT_PROD_RECIPE.push({
        componentId: comp.id,
        componentName: comp.name,
        itemType: comp.itemType,
        categoryName: comp.categoryName,
        unit: comp.unit,
        quantity: Number(qty.toFixed(4)),
        unitCost: comp.unitCost,
        globalStock: comp.globalStock,
        notes: '',
      });
    }
    RECIPE_DIRTY = true;
    $('#prodRecipeQtyInput').value = '';
    $('#prodRecipeComponentSelect').value = '';
    syncRecipeAddUnitHint();
    renderProductRecipeList();
  });

  $('#prodRecipeQuickNewSupply')?.addEventListener('click', () => {
    openSupplyModal(null, {
      onCreated: async (newSupplyId) => {
        await loadRecipeComponentsCatalog(RECIPE_MODAL_PRODUCT_ID || 0);
        populateRecipeComponentSelect(newSupplyId || 0);
      },
    });
  });

  $('#prodRecipeOpenBulkBtn')?.addEventListener('click', () => {
    if (typeof window.openRecipeBulkModal === 'function') {
      window.openRecipeBulkModal('auto');
    }
  });

  window.refreshOpenProdModalRecipe = async function refreshOpenProdModalRecipe() {
    if (!$('#prodModal')?.classList.contains('show') || !RECIPE_MODAL_PRODUCT_ID) return;
    try {
      const detail = await api(`/api/products/${RECIPE_MODAL_PRODUCT_ID}/recipe`);
      CURRENT_PROD_RECIPE = Array.isArray(detail?.items) ? detail.items.map((item) => ({ ...item })) : [];
      RECIPE_DIRTY = false;
      renderProductRecipeList();
    } catch {}
  };

  window.openSupplyModal = openSupplyModal;

  /* ===== Modal Ficha Contable y Kardex de Costo (CPP) ===== */
  let COST_BREAKDOWN_HISTORY = [];

  function costSourceBadge(sourceType) {
    const map = {
      purchase: { label: 'Compra', cls: 'src-purchase', icon: 'ph-shopping-bag-open' },
      inventory_entry: { label: 'Entrada almacén', cls: 'src-entry', icon: 'ph-arrow-fat-line-down' },
      recipe_recalc: { label: 'Receta', cls: 'src-recipe', icon: 'ph-cube' },
      supply_edit: { label: 'Edición insumo', cls: 'src-manual', icon: 'ph-pencil-simple' },
      manual_edit: { label: 'Edición manual', cls: 'src-manual', icon: 'ph-pencil-simple' },
      initial: { label: 'Costo inicial', cls: 'src-initial', icon: 'ph-flag' },
    };
    const meta = map[sourceType] || { label: sourceType || 'Movimiento', cls: 'src-manual', icon: 'ph-info' };
    return `<span class="cost-src-pill ${meta.cls}"><i class="ph-bold ${meta.icon}"></i> ${esc(rw(meta.label))}</span>`;
  }

  function renderCostBreakdownContent(data) {
    const p = data.product;
    const summary = data.costOriginSummary || {};
    const recipe = Array.isArray(data.recipeBreakdown) ? data.recipeBreakdown : [];
    const ledger = Array.isArray(data.ledger) ? data.ledger : [];
    const isSupply = p.itemType === 'supply';

    $('#costBreakdownTitle').innerHTML = `${esc(p.name)} <span class="item-type-pill ${isSupply ? 'supply' : p.hasRecipe ? 'recipe' : 'product'}">${isSupply ? 'Insumo' : p.hasRecipe ? rw('Producto con receta') : 'Producto directo'}</span>`;
    const backBtn = $('#costBreakdownBackBtn');
    if (backBtn) {
      if (COST_BREAKDOWN_HISTORY.length > 1) {
        const prev = COST_BREAKDOWN_HISTORY[COST_BREAKDOWN_HISTORY.length - 2];
        backBtn.hidden = false;
        backBtn.innerHTML = `<i class="ph-bold ph-arrow-left"></i> Volver a ${esc(prev.name)}`;
      } else {
        backBtn.hidden = true;
      }
    }

    const kpiHtml = isSupply
      ? `
        <div class="cb-kpi highlight"><span>Costo promedio (CPP)</span><strong>${fmtCost(p.unitCost)}</strong><small>por ${esc(unitLabel(p.unit))}</small></div>
        <div class="cb-kpi"><span>Existencia actual</span><strong>${fmtQty(p.globalStock)} ${esc(unitLabel(p.unit))}</strong><small>Todas las sucursales</small></div>
        <div class="cb-kpi"><span>Valor en almacén</span><strong>${fmtMoney(p.inventoryCostValue)}</strong><small>Valuación contable al costo</small></div>
        <div class="cb-kpi"><span>Última compra / entrada</span><strong>${summary.lastPurchase ? fmtCost(summary.lastPurchase.cost) : '—'}</strong><small>${summary.lastPurchase ? esc(summary.lastPurchase.date) : 'Sin entradas registradas'}</small></div>
      `
      : `
        <div class="cb-kpi highlight"><span>${p.hasRecipe ? rw('Costo total de receta') : 'Costo promedio (CPP)'}</span><strong>${fmtCost(p.unitCost)}</strong><small>${p.hasRecipe ? `${recipe.length} componente${recipe.length === 1 ? '' : 's'}` : `por ${esc(unitLabel(p.unit))}`}</small></div>
        <div class="cb-kpi"><span>Precio de venta</span><strong>${fmtMoney(p.salePrice)}</strong><small>${esc(p.categoryName)}</small></div>
        <div class="cb-kpi ${p.margin < 0 ? 'loss' : p.marginPercent >= 35 ? 'good' : 'warn'}"><span>Utilidad y margen</span><strong>${fmtMoney(p.margin)}</strong><small>${Number(p.marginPercent || 0).toFixed(1)}% de margen</small></div>
        <div class="cb-kpi"><span>${p.hasRecipe ? 'Descuento al vender' : 'Existencia actual'}</span><strong>${p.hasRecipe ? 'Automático' : `${fmtQty(p.globalStock)} ${esc(unitLabel(p.unit))}`}</strong><small>${p.hasRecipe ? rw('Descuenta insumos de receta') : `Valor: ${fmtMoney(p.inventoryCostValue)}`}</small></div>
      `;

    const rangeHtml = !p.hasRecipe && summary.totalEntriesCount > 0
      ? `<div class="cb-price-range">
          <div><small>Compra más baja</small><b>${fmtCost(summary.minEntryCost)}</b></div>
          <div><small>Última compra</small><b>${summary.lastPurchase ? fmtCost(summary.lastPurchase.cost) : '—'}</b></div>
          <div><small>Compra más alta</small><b>${fmtCost(summary.maxEntryCost)}</b></div>
          <div><small>Costo promedio vigente (CPP)</small><b class="is-cpp">${fmtCost(p.unitCost)}</b></div>
        </div>`
      : '';

    const recipeHtml = p.hasRecipe
      ? `<div class="cb-section">
          <div class="cb-section-head">
            <h4><i class="ph-bold ph-cube"></i> ${rw('Desglose contable de receta (Escandallo)')}</h4>
            <span>Haz clic en <b>Kardex</b> en cualquier insumo para ver sus compras y promedio</span>
          </div>
          <div class="table-wrap">
            <table class="cb-table">
              <thead>
                <tr>
                  <th>Insumo / Componente</th>
                  <th class="num">Cantidad</th>
                  <th class="num">Costo CPP</th>
                  <th class="num">Importe</th>
                  <th class="num">% Costo</th>
                  <th>Última compra</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                ${recipe.map((c) => `<tr>
                  <td>
                    <div class="cb-comp-name">
                      <span class="item-type-pill ${c.itemType === 'supply' ? 'supply' : 'product'}">${c.itemType === 'supply' ? 'Insumo' : 'Producto'}</span>
                      <b>${esc(c.componentName)}</b>
                    </div>
                    <small class="cb-sub">Stock: ${fmtQty(c.globalStock)} ${esc(unitLabel(c.unit))}</small>
                  </td>
                  <td class="num">${fmtQty(c.quantity)} ${esc(unitLabel(c.unit))}</td>
                  <td class="num"><b>${fmtCost(c.unitCost)}</b></td>
                  <td class="num"><b>${fmtCost(c.lineCost)}</b></td>
                  <td class="num">
                    <div class="cb-share-bar">
                      <span>${c.costSharePercent.toFixed(1)}%</span>
                      <div><i style="width:${Math.min(100, Math.max(4, c.costSharePercent))}%"></i></div>
                    </div>
                  </td>
                  <td>${c.lastEntryCost !== null ? `<b>${fmtCost(c.lastEntryCost)}</b><small class="cb-sub">${esc(c.lastEntryDate)}${c.lastEntryRef ? ` · ${esc(c.lastEntryRef)}` : ''}</small>` : '<span class="cb-sub">Manual / sin compras</span>'}</td>
                  <td><button type="button" class="btn btn-ghost btn-sm cb-drill-btn" data-drill-id="${c.componentId}"><i class="ph-bold ph-chart-line-up"></i> Kardex</button></td>
                </tr>`).join('')}
              </tbody>
              <tfoot>
                <tr>
                  <td colspan="3"><b>Costo total del producto terminado</b></td>
                  <td class="num"><b>${fmtCost(p.unitCost)}</b></td>
                  <td class="num"><b>100%</b></td>
                  <td colspan="2"></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>`
      : '';

    const ledgerHtml = `<div class="cb-section">
      <div class="cb-section-head">
        <h4><i class="ph-bold ph-clock-clockwise"></i> Kardex de costo promedio y entradas</h4>
        <span>${ledger.length} movimiento${ledger.length === 1 ? '' : 's'} registrado${ledger.length === 1 ? '' : 's'}</span>
      </div>
      ${ledger.length
        ? `<div class="table-wrap">
            <table class="cb-table cb-ledger-table">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Origen / Referencia</th>
                  <th class="num">Stock previo</th>
                  <th class="num">Entrada</th>
                  <th class="num">Nuevo CPP</th>
                  <th>Cálculo contable</th>
                </tr>
              </thead>
              <tbody>
                ${ledger.map((row) => {
                  const delta = row.deltaCost;
                  const deltaBadge = delta !== null && Math.abs(delta) > 0.0001
                    ? `<small class="cb-delta ${delta > 0 ? 'up' : 'down'}">${delta > 0 ? '+' : ''}${fmtCost(delta)}</small>`
                    : '';
                  return `<tr>
                    <td><b>${esc(row.createdAt)}</b><small class="cb-sub">${esc(row.actor || 'sistema')}</small></td>
                    <td>
                      ${costSourceBadge(row.sourceType)}
                      <div class="cb-ref">${esc(rw(row.referenceLabel || ''))}</div>
                      ${row.branchName ? `<small class="cb-sub">${esc(row.branchName)}</small>` : ''}
                    </td>
                    <td class="num">${row.previousStock !== null ? `${fmtQty(row.previousStock)} × ${fmtCost(row.previousCost)}` : '—'}</td>
                    <td class="num">${row.entryQuantity > 0 ? `<b>+${fmtQty(row.entryQuantity)}</b> × ${fmtCost(row.entryCost)}` : '—'}</td>
                    <td class="num"><b>${fmtCost(row.newCost)}</b>${deltaBadge}</td>
                    <td><code class="cb-formula">${esc(rw(row.formula))}</code>${row.notes ? `<small class="cb-sub">${esc(rw(row.notes))}</small>` : ''}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`
        : `<div class="recipe-empty-box"><i class="ph-bold ph-receipt"></i><div><b>Sin historial de compras todavía</b><span>Cuando registres entradas en <b>Compras</b> o <b>Inventarios</b>, aquí aparecerá la fórmula exacta de cómo se calculó cada Costo Promedio Ponderado.</span></div></div>`}
    </div>`;

    $('#costBreakdownBody').innerHTML = `
      <div class="cb-kpis">${kpiHtml}</div>
      <div class="cb-method-banner">
        <i class="ph-fill ph-scales"></i>
        <div>
          <b>${esc(data.accountingMethod?.name || 'Costo Promedio Ponderado Móvil')}</b>
          <p>${esc(rw(data.accountingMethod?.explanation || ''))}</p>
          <div class="cb-last-formula"><span>Cálculo vigente:</span> <code>${esc(summary.lastFormula || '')}</code></div>
        </div>
      </div>
      ${rangeHtml}
      ${recipeHtml}
      ${ledgerHtml}
    `;

    $('#costBreakdownBody').querySelectorAll('[data-drill-id]').forEach((btn) => {
      btn.addEventListener('click', () => openCostBreakdownModal(Number(btn.dataset.drillId), { pushHistory: true }));
    });
  }

  async function openCostBreakdownModal(productId, { pushHistory = false } = {}) {
    const pid = Number(productId);
    if (!pid) return;
    if (!pushHistory) COST_BREAKDOWN_HISTORY = [];
    $('#costBreakdownTitle').textContent = 'Cargando ficha contable…';
    $('#costBreakdownBody').innerHTML = '<div class="empty-cell">Consultando Kardex y fórmulas de costo…</div>';
    $('#costBreakdownBackBtn').hidden = true;
    $('#costBreakdownModal')?.classList.add('show');
    try {
      const data = await api(`/api/costs/products/${pid}/breakdown`);
      if (!COST_BREAKDOWN_HISTORY.length || COST_BREAKDOWN_HISTORY[COST_BREAKDOWN_HISTORY.length - 1].id !== pid) {
        COST_BREAKDOWN_HISTORY.push({ id: pid, name: data.product?.name || `Artículo #${pid}` });
      }
      renderCostBreakdownContent(data);
    } catch (error) {
      $('#costBreakdownBody').innerHTML = `<div class="empty-cell">${esc(error.message || 'No se pudo cargar el origen del costo')}</div>`;
    }
  }

  $('#costBreakdownBackBtn')?.addEventListener('click', () => {
    if (COST_BREAKDOWN_HISTORY.length <= 1) return;
    COST_BREAKDOWN_HISTORY.pop();
    const prev = COST_BREAKDOWN_HISTORY[COST_BREAKDOWN_HISTORY.length - 1];
    openCostBreakdownModal(prev.id, { pushHistory: true });
  });
  $('#costBreakdownClose')?.addEventListener('click', () => $('#costBreakdownModal')?.classList.remove('show'));
  $('#costBreakdownCloseBtn')?.addEventListener('click', () => $('#costBreakdownModal')?.classList.remove('show'));
  $('#costBreakdownModal')?.addEventListener('click', (e) => {
    if (e.target?.id === 'costBreakdownModal') $('#costBreakdownModal').classList.remove('show');
  });

  window.loadInsumos = loadInsumos;
  window.openSupplyModal = openSupplyModal;
  window.initProductRecipeTab = initProductRecipeTab;
  window.saveProductRecipeFromModal = saveProductRecipeFromModal;
  window.openProductRecipeEditor = openProductRecipeEditor;
  window.openCostBreakdownModal = openCostBreakdownModal;
  window.getCurrentProductRecipe = () => CURRENT_PROD_RECIPE;
})();
