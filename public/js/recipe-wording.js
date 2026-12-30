/* ===== "Receta" sólo existe en restaurantes; en los demás giros se habla de insumos =====
   rw(texto) traduce textos del sistema (nunca nombres ni descripciones capturadas). */
(() => {
  // Primero las frases hechas; al final, la palabra suelta conservando género y número.
  const RULES = [
    [/Receta \/ Insumos/g, 'Insumos'],
    [/receta \/ insumos/gi, 'insumos'],
    [/recetas masivas/gi, 'Insumos masivos'],
    [/centro de recetas/gi, 'Centro de Insumos'],
    [/control de recetas/gi, 'control de consumo'],
    [/insumos y recetas/gi, 'insumos'],
    [/insumos o recetas?/gi, 'insumos'],
    [/receta de insumos/gi, 'lista de insumos'],
    [/insumos de receta/gi, 'sus insumos'],
    [/ \(escandallo\)/gi, ''],
    [/ \(ej\. 2 platos chicos[^)]*\)/gi, ''],
    [/ \(ej\. Pollo, Papas, Platos chicos\) para armar recetas y/gi, ' para'],
    [/0\.4 de una hamburguesa/gi, '0.4 de una pieza'],
    [/materia prima para recetas/gi, 'materia prima'],
    [/se transfiere a tus recetas/gi, 'se transfiere a los productos que los usan'],
    [/cuyas recetas ya absorben/gi, 'que ya absorben'],
    [/(vinculados) a recetas/gi, '$1 como insumo'],
    [/uso en recetas/gi, 'Uso como insumo'],
    [/\b(en) (\d+) receta\b/gi, '$1 $2 producto'],
    [/\b(en) (\d+) recetas\b/gi, '$1 $2 productos'],
    [/insumo\(s\) por receta al vender/gi, 'insumo(s) al vender'],
    [/el costo es sólo el de la receta/gi, 'el costo no incluye comisiones'],
    [/vuelve a ser sólo el de la receta/gi, 'vuelve a ser sin comisiones'],
    [/costo actual de la receta/gi, 'Costo actual'],
    [/a costo de receta/gi, 'a costo de producto'],
    [/con receta vigente/gi, 'con el costo vigente'],
    [/costo de receta/gi, 'costo del producto'],
    [/costo receta/gi, 'Costo de insumos'],
    [/costeo de recetas/gi, 'Costeo de insumos'],
    [/los extras de la receta/gi, 'los insumos extra'],
    [/producto y receta actualizados/gi, 'Producto e insumos actualizados'],
    [/^receta con $/gi, 'Incluye '],
    [/queda sólo la receta/gi, 'quedan sólo los insumos'],
    [/una receta normal con esos insumos/gi, 'un producto normal con esos insumos'],
    [/reventa \+ receta/gi, 'Reventa + insumos'],
    [/cobertura de recetas/gi, 'Cobertura de insumos'],
    [/autoligar recetas/gi, 'Autoligar insumos'],
    [/recetas con insumos suficientes/gi, 'Productos con insumos suficientes'],
    [/recetas que se pueden preparar/gi, 'Productos que se pueden armar'],
    [/asistente de recetas/gi, 'asistente de insumos'],
    [/estado de recetas/gi, 'estado de los productos'],
    [/producto \(receta/gi, 'Producto (Insumos'],
    [/\b(con|sin|por|de) receta\b/gi, '$1 insumos'],
    [/★ receta/gi, '★ Insumos'],
    [/^(\s*)recetas?(?=\s*(\(|·|$))/i, '$1Insumos'],
    [/platillos/gi, 'productos'],
    [/platillo/gi, 'producto'],
    [/\bRecetas\b/g, 'Listas de insumos'],
    [/\brecetas\b/gi, 'listas de insumos'],
    [/\bReceta\b/g, 'Lista de insumos'],
    [/\breceta\b/gi, 'lista de insumos'],
  ];
  const MENTIONS = /receta|platillo|escandallo/i;
  const convert = (text) => RULES.reduce((out, [pattern, value]) => out.replace(pattern, value), String(text ?? ''));

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { convert };
    return;
  }

  const isRestaurant = () => typeof currentBusinessType !== 'function' || currentBusinessType() === 'restaurant';
  window.rw = (text) => (isRestaurant() ? text : convert(text));

  // Textos fijos de la página: se anotan al terminar de leerla, antes de que exista ningún dato capturado.
  let fixed = null;
  const collect = () => {
    if (fixed) return;
    fixed = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const tag = node.parentElement?.tagName;
      if (tag !== 'SCRIPT' && tag !== 'STYLE' && MENTIONS.test(node.nodeValue)) fixed.push({ node, original: node.nodeValue });
    }
    for (const element of document.body.querySelectorAll('[title], [aria-label], [placeholder]')) {
      for (const name of ['title', 'aria-label', 'placeholder']) {
        const original = element.getAttribute(name);
        if (original && MENTIONS.test(original)) fixed.push({ element, name, original });
      }
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', collect);
  else collect();

  window.applyRecipeWording = () => {
    collect();
    for (const item of fixed) {
      const value = window.rw(item.original);
      if (item.node) item.node.nodeValue = value;
      else item.element.setAttribute(item.name, value);
    }
  };
})();
