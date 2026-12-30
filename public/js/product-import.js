/* ===== Alta masiva de productos desde Excel / CSV / PDF ===== */
(() => {
  const modal = document.querySelector('#prodImportModal');
  if (!modal) return;
  const el = (id) => document.querySelector(id);
  let file = null;
  let preview = null;
  let request = 0;

  const isSheet = (name) => /\.(xlsx|xls|csv)$/i.test(name || '');

  function reset() {
    file = null;
    preview = null;
    request += 1;
    el('#prodImportFile').value = '';
    el('#prodImportName').textContent = 'Ningún archivo seleccionado';
    el('#prodImportResult').hidden = true;
    el('#prodImportConfirm').disabled = true;
    el('#prodImportConfirm').innerHTML = '<i class="ph-bold ph-check"></i> Importar';
    el('#prodImportUpdate').checked = false;
    el('#prodImportCategories').checked = true;
  }

  function formData(extra = {}) {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('updateExisting', String(el('#prodImportUpdate').checked));
    fd.append('createCategories', String(el('#prodImportCategories').checked));
    Object.entries(extra).forEach(([key, value]) => fd.append(key, value));
    return fd;
  }

  const chosenMapping = () => Object.fromEntries(
    [...modal.querySelectorAll('[data-import-field]')].map((select) => [select.dataset.importField, select.value])
  );

  async function loadPreview({ mapping = null, sheet = '' } = {}) {
    const current = ++request;
    el('#prodImportConfirm').disabled = true;
    el('#prodImportName').textContent = `Leyendo ${file.name}…`;
    try {
      const extra = {};
      if (sheet) extra.sheet = sheet;
      if (mapping) extra.mapping = JSON.stringify(mapping);
      const out = await api('/api/products/import/preview', { method: 'POST', body: formData(extra) });
      if (current !== request) return;
      preview = out;
      render();
    } catch (error) {
      if (current !== request) return;
      el('#prodImportResult').hidden = true;
      toast(error.message, true);
    } finally {
      if (current === request) el('#prodImportName').textContent = file.name;
    }
  }

  function render() {
    const { fields, headers, mapping, totals, rows, sheets, sheet, grocery } = preview;
    el('#prodImportResult').hidden = false;
    el('#prodImportSheetField').hidden = sheets.length < 2;
    el('#prodImportSheet').innerHTML = sheets.map((name) => `<option ${name === sheet ? 'selected' : ''}>${esc(name)}</option>`).join('');

    el('#prodImportMapping').innerHTML = fields.map(({ key, label }) => `
      <label class="pimp-map ${mapping[key] === undefined ? '' : 'on'}">
        <span>${esc(label)}</span>
        <select data-import-field="${key}">
          <option value="">— No viene —</option>
          ${headers.map((header, index) => `<option value="${index}" ${mapping[key] === index ? 'selected' : ''}>${esc(header || `Columna ${index + 1}`)}</option>`).join('')}
        </select>
      </label>`).join('');

    const pill = (icon, text, tone = '') => `<span class="pimp-pill ${tone}"><i class="ph-bold ${icon}"></i> ${text}</span>`;
    el('#prodImportTotals').innerHTML = [
      pill('ph-plus-circle', `${totals.create} nuevos`, 'ok'),
      totals.update ? pill('ph-arrows-clockwise', `${totals.update} se actualizan`, 'info') : '',
      totals.skip ? pill('ph-skip-forward', `${totals.skip} se omiten`) : '',
      pill('ph-image', `${totals.images} con imagen`),
      totals.withoutPrice ? pill('ph-warning', `${totals.withoutPrice} sin precio (entran apagados)`, 'warn') : '',
      totals.warnings ? pill('ph-warning', `${totals.warnings} con avisos`, 'warn') : '',
      totals.ignored ? pill('ph-rows', `${totals.ignored} ${totals.ignored === 1 ? 'renglón' : 'renglones'} sin producto`) : '',
    ].join('');

    const money = (value) => (value ? fmtMoney(value) : '—');
    const unit = { piece: 'Pieza', kg: 'Kg', liter: 'Litro' };
    const status = { create: ['Nuevo', 'ok'], update: ['Actualiza', 'info'], skip: ['Se omite', ''] };
    el('#prodImportRows').innerHTML = mapping.name === undefined
      ? '<tr><td colspan="9" class="pimp-empty">Elige arriba qué columna trae el <b>nombre del producto</b>.</td></tr>'
      : rows.map((row) => {
        const [label, tone] = status[row.action];
        const notes = [row.action === 'skip' ? row.reason : '', ...row.warnings].filter(Boolean).join(' · ');
        return `<tr class="${row.action === 'skip' ? 'is-skip' : ''}">
          <td><span class="pimp-pill ${tone}">${label}</span></td>
          <td><b>${row.hasImage ? '<i class="ph-bold ph-image" title="Con imagen"></i> ' : ''}${esc(row.name)}</b>${row.description ? `<small>${esc(row.description)}</small>` : ''}${notes ? `<small class="pimp-note">${esc(notes)}</small>` : ''}</td>
          <td>${esc(row.barcode || '—')}</td>
          <td>${esc(row.brand || '—')}</td>
          <td>${esc(row.presentation || '—')}</td>
          <td>${grocery ? unit[row.unit] || 'Pieza' : '—'}</td>
          <td class="num">${money(row.cost)}</td>
          <td class="num">${money(row.price)}</td>
          <td>${esc(row.category || '—')}</td>
        </tr>`;
      }).join('');

    const shown = rows.length < totals.rows ? `Se muestran ${rows.length} de ${totals.rows}; se importan todos.` : '';
    el('#prodImportShown').textContent = shown;
    const total = totals.create + totals.update;
    el('#prodImportConfirm').disabled = !total;
    el('#prodImportConfirm').innerHTML = `<i class="ph-bold ph-check"></i> Importar ${total || ''} producto${total === 1 ? '' : 's'}`;
  }

  function takeFile(selected) {
    if (!selected) return;
    if (!isSheet(selected.name)) {
      // PDF e imágenes los lee la IA, con su propia revisión antes de guardar.
      modal.classList.remove('show');
      openAiImportModal([selected]);
      return;
    }
    if (selected.size > 8 * 1024 * 1024) return toast('El archivo pesa más de 8 MB. Divídelo o usa ligas en vez de fotos pegadas.', true);
    file = selected;
    loadPreview();
  }

  function downloadTemplate() {
    if (!globalThis.XLSX) return toast('No se pudo cargar la librería de Excel', true);
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Nombre del producto', 'Código de barras', 'Descripción', 'Marca', 'Presentación', 'Unidad', 'Precio costo', 'Precio venta', 'Categoría', 'Imagen (liga)'],
      ['Leche entera', '7501020512345', 'Leche entera pasteurizada', 'Lala', '1 L', 'Pieza', 21.5, 27, 'Lácteos', ''],
      ['Jitomate saladet', '', 'Venta a granel', '', '', 'Kg', 18, 29, 'Frutas y verduras', ''],
    ]);
    sheet['!cols'] = [28, 18, 30, 14, 14, 10, 13, 13, 18, 30].map((wch) => ({ wch }));
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Productos');
    XLSX.writeFile(book, 'plantilla_productos.xlsx');
  }

  async function commit() {
    const button = el('#prodImportConfirm');
    button.disabled = true;
    button.innerHTML = '<i class="ph-bold ph-spinner-gap" style="animation:spin 0.8s linear infinite"></i> Importando…';
    try {
      const out = await api('/api/products/import/commit', {
        method: 'POST', body: formData({ mapping: JSON.stringify(chosenMapping()), sheet: preview.sheet }),
      });
      const parts = [
        `${out.create} nuevos`,
        out.update ? `${out.update} actualizados` : '',
        out.skip ? `${out.skip} omitidos` : '',
        out.images ? `${out.images} imágenes` : '',
      ].filter(Boolean).join(' · ');
      toast(`Importación lista: ${parts}`);
      if (out.imagesPending || out.imagesFailed) {
        toast(`Faltaron ${out.imagesPending + out.imagesFailed} imágenes. Vuelve a importar con “Actualizar los que ya existen” para completarlas.`, true);
      }
      modal.classList.remove('show');
      await loadProducts();
    } catch (error) {
      toast(error.message, true);
      render();
    }
  }

  el('#prodImportBtn')?.addEventListener('click', () => { reset(); modal.classList.add('show'); });
  el('#prodImportCancel').addEventListener('click', () => modal.classList.remove('show'));
  el('#prodImportPick').addEventListener('click', () => el('#prodImportFile').click());
  el('#prodImportTemplate').addEventListener('click', downloadTemplate);
  el('#prodImportFile').addEventListener('change', (event) => takeFile(event.target.files?.[0]));
  el('#prodImportDrop').addEventListener('dragover', (event) => event.preventDefault());
  el('#prodImportDrop').addEventListener('drop', (event) => { event.preventDefault(); takeFile(event.dataTransfer.files?.[0]); });
  el('#prodImportMapping').addEventListener('change', () => loadPreview({ mapping: chosenMapping(), sheet: preview.sheet }));
  el('#prodImportSheet').addEventListener('change', (event) => loadPreview({ sheet: event.target.value }));
  el('#prodImportUpdate').addEventListener('change', () => { if (file && preview) loadPreview({ mapping: chosenMapping(), sheet: preview.sheet }); });
  el('#prodImportConfirm').addEventListener('click', commit);
})();
