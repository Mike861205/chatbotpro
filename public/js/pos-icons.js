// Iconos propios del punto de venta: dos tonos sobre una retícula de 32, dibujados para la caja.
// El color sale del tono (--t) de la tarjeta o el botón que los contiene; aquí no hay colores fijos.
// k1 = tono fuerte, k2 = medio, k3 = pálido, k0 = blanco; s0/s2 = trazo en vez de relleno.
(() => {
  const receipt = '<path class="k3" d="M5 5.5A2.5 2.5 0 0 1 7.500 3h13A2.500 2.500 0 0 1 23 5.500V27l-3-2-3 2-3-2-3 2-3-2-3 2z"/>'
    + '<path class="s2" d="M9.500 9h9M9.500 13.500h6"/>';
  const bill = '<rect class="k2" x="2.500" y="7" width="25" height="15" rx="3"/><circle class="k0" cx="15" cy="14.500" r="3.600"/>'
    + '<circle class="k3" cx="7" cy="14.500" r="1.300"/><circle class="k3" cx="23" cy="14.500" r="1.300"/>';
  const seal = '<circle class="k1" cx="23" cy="22.500" r="6.500"/>';
  const ART = {
    drawer: '<rect class="k2" x="7" y="4" width="18" height="14" rx="3"/><rect class="k0" x="10.500" y="7.500" width="11" height="4.500" rx="1.200"/>'
      + '<rect class="k1" x="3" y="16" width="26" height="12" rx="3"/><rect class="k0" x="12" y="21" width="8" height="2.400" rx="1.200"/>',
    coins: '<rect class="k1" x="3" y="22.500" width="18" height="6" rx="3"/><rect class="k2" x="3" y="15.750" width="18" height="6" rx="3"/>'
      + '<rect class="k1" x="3" y="9" width="18" height="6" rx="3"/><circle class="k2" cx="22" cy="10" r="7.500"/><circle class="k1" cx="22" cy="10" r="4.800"/><rect class="k0" x="21" y="7.300" width="2" height="5.400" rx="1"/>',
    sales: '<rect class="k3" x="3.500" y="18" width="7" height="10" rx="2"/><rect class="k2" x="12.500" y="11.500" width="7" height="16.500" rx="2"/>'
      + '<rect class="k1" x="21.500" y="4" width="7" height="24" rx="2"/>',
    cash: '<rect class="k3" x="7" y="5" width="22" height="14" rx="3"/><rect class="k2" x="3" y="10" width="24" height="16" rx="3"/>'
      + '<circle class="k1" cx="15" cy="18" r="4.200"/><circle class="k0" cx="7.300" cy="18" r="1.300"/><circle class="k0" cx="22.700" cy="18" r="1.300"/>',
    card: '<rect class="k2" x="2.500" y="6" width="27" height="20" rx="4"/><path class="k1" d="M2.500 11h27v5h-27z"/>'
      + '<rect class="k0" x="6.500" y="19.500" width="8" height="2.600" rx="1.300"/><circle class="k3" cx="24" cy="20.800" r="2.200"/>',
    bank: '<path class="k1" d="M14.800 3.700a2.500 2.500 0 0 1 2.400 0l11 6c.500.300.800.800.800 1.300V12a1.500 1.500 0 0 1-1.500 1.500h-23A1.500 1.500 0 0 1 3 12v-1c0-.500.300-1 .800-1.300z"/>'
      + '<path class="k2" d="M6 15h4.500v8H6zM13.750 15h4.500v8h-4.500zM21.500 15H26v8h-4.500z"/><rect class="k1" x="3" y="24" width="26" height="4.500" rx="1.500"/><circle class="k0" cx="16" cy="9.300" r="1.700"/>',
    bag: '<path class="k2" d="M6.500 10h19l1.700 15.300A3 3 0 0 1 24.200 28.500H7.800a3 3 0 0 1-3-3.200z"/><rect class="k1" x="10.500" y="18" width="11" height="6" rx="2"/>'
      + '<path class="s1" d="M11 13V8.500a5 5 0 0 1 10 0V13"/>',
    phone: '<rect class="k1" x="8" y="2.500" width="16" height="27" rx="4"/><rect class="k3" x="10.500" y="6.500" width="11" height="16" rx="1.500"/>'
      + '<circle class="k2" cx="16" cy="14.500" r="3.500"/><rect class="k0" x="13.500" y="25" width="5" height="1.800" rx=".9"/>',
    moves: '<path class="k2" d="M9.500 4 16 11.500h-4V27H7V11.500H3z"/><path class="k1" d="M22.500 28 16 20.500h4V5h5v15.500h4z"/>',
    transfer: '<path class="k2" d="M21 4l7.500 6.500L21 17v-4H4V8h17z"/><path class="k1" d="M11 15l-7.500 6.500L11 28v-4h17v-5H11z"/>',
    cancel: `${receipt}${seal}<path class="s0" d="M20.800 20.300l4.400 4.400M25.200 20.300l-4.400 4.400"/>`,
    history: `${receipt}${seal}<path class="s0" d="M23 19.200v3.500l2.400 1.300"/>`,
    expense: `${bill}${seal}<path class="s0" d="M23 19.400v6M20.500 23l2.500 2.500 2.500-2.500"/>`,
    lock: '<path class="s2 thick" d="M10 15v-4.500a6 6 0 0 1 12 0V15"/><rect class="k1" x="5" y="13.500" width="22" height="15" rx="4"/>'
      + '<circle class="k0" cx="16" cy="19.700" r="2.200"/><rect class="k0" x="15" y="20.500" width="2" height="4.500" rx="1"/>',
    truck: '<rect class="k2" x="1.500" y="7" width="18" height="16" rx="3"/><path class="k1" d="M19.500 12h5a2 2 0 0 1 1.600.8l3.500 4.700c.300.300.400.700.400 1.200V21a2 2 0 0 1-2 2h-8.500z"/>'
      + '<path class="k0" d="M22 14.500h2.400l2.300 3.200H22z"/><circle class="k1" cx="8.500" cy="24" r="3.800"/><circle class="k0" cx="8.500" cy="24" r="1.400"/><circle class="k1" cx="23.500" cy="24" r="3.800"/><circle class="k0" cx="23.500" cy="24" r="1.400"/>',
    screen: '<rect class="k1" x="2.500" y="4" width="27" height="19" rx="3.500"/><rect class="k3" x="5.500" y="7" width="21" height="13" rx="1.500"/>'
      + '<path class="s2" d="M9 11.500h8M9 15.500h5"/><circle class="k2" cx="22" cy="13.500" r="2.500"/><rect class="k2" x="13.500" y="23" width="5" height="3"/><rect class="k1" x="9" y="25.500" width="14" height="3" rx="1.500"/>',
    tables: '<circle class="k2" cx="16" cy="4.500" r="1.800"/><path class="k3" d="M6.500 15a9.500 9.500 0 0 1 19 0z"/><rect class="k1" x="3" y="14.500" width="26" height="4.500" rx="2.250"/>'
      + '<path class="k2" d="M14 19h4v7h-4z"/><rect class="k1" x="9" y="25.500" width="14" height="3" rx="1.500"/>',
    chat: '<path class="k3" d="M14 3.500h11a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4v4l-5-4h-6a4 4 0 0 1-4-4v-7a4 4 0 0 1 4-4z"/>'
      + '<path class="k1" d="M7 10h12a4 4 0 0 1 4 4v6.500a4 4 0 0 1-4 4h-7l-5 4.500v-4.500a4 4 0 0 1-4-4V14a4 4 0 0 1 4-4z"/><circle class="k0" cx="8.500" cy="17.300" r="1.500"/><circle class="k0" cx="13" cy="17.300" r="1.500"/><circle class="k0" cx="17.500" cy="17.300" r="1.500"/>',
    scooter: '<rect class="k2" x="2.500" y="6.500" width="11" height="9.500" rx="2"/><path class="k1" d="M3 17.500h13.500l3.700-9H17V5h5.200c.700 0 1.300.400 1.500 1.100L27.500 18h-3.700l-2.100-6.400-2.900 7.600A4.500 4.500 0 0 1 14.600 22H2.200c-.500-1.800-.200-3.500.8-4.500z"/>'
      + '<circle class="k1" cx="7.500" cy="24" r="4"/><circle class="k0" cx="7.500" cy="24" r="1.500"/><circle class="k1" cx="25.500" cy="24" r="4"/><circle class="k0" cx="25.500" cy="24" r="1.500"/>',
    store: '<path class="k3" d="M5 13h22v13a2.500 2.500 0 0 1-2.500 2.500h-17A2.500 2.500 0 0 1 5 26z"/><path class="k1" d="M7 3.500h18a2 2 0 0 1 1.900 1.300L29.500 12h-27l2.600-7.200A2 2 0 0 1 7 3.500z"/>'
      + '<path class="k2" d="M2.500 12h9a4.500 4.500 0 0 1-9 0zM11.500 12h9a4.500 4.500 0 0 1-9 0zM20.500 12h9a4.500 4.500 0 0 1-9 0z"/><path class="k1" d="M13 20.500a1.500 1.500 0 0 1 1.500-1.500h3a1.500 1.500 0 0 1 1.500 1.500v8h-6z"/>',
  };
  // Sin dibujo para ese nombre, se usa el icono de la tipografía de siempre.
  const svg = (name, fallback = '') => (ART[name]
    ? `<svg class="pos-art" viewBox="0 0 32 32" aria-hidden="true" focusable="false">${ART[name]}</svg>`
    : (fallback ? `<i class="ph-fill ${fallback}" aria-hidden="true"></i>` : ''));
  window.CbpPosIcons = { svg };
})();
