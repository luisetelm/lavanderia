// Promoción por tramos sobre productos seleccionados (sql/041).
//
// Réplica de backend/src/utils/promociones.js, sólo para enseñar el descuento
// en el carrito mientras se pica el pedido. El precio que se guarda lo calcula
// siempre el backend al validar.

export const centimos = (n) => Math.round(n * 100) / 100;

const tramosOrdenados = (tiers) => (Array.isArray(tiers) ? tiers : [])
    .filter(t => Number(t?.min) >= 1 && Number(t?.pct) > 0)
    .slice().sort((a, b) => a.min - b.min);

/** % del tramo más alto alcanzado con n prendas (0 si no llega a ninguno) */
export function porcentajeDeTramo(tiers, n) {
    let pct = 0;
    for (const t of tramosOrdenados(tiers)) if (n >= t.min) pct = Number(t.pct);
    return pct;
}

/**
 * Estado de la promoción para el pedido en curso.
 * @param promo   la vigente (GET /promotions/active) o null
 * @param cart    líneas del carrito
 * @param client  cliente seleccionado o null
 * @param tienePactado  (productId) => boolean
 * `pct` es el del tramo alcanzado; `pctAplicado`, el que de verdad se aplica a
 * las líneas: 0 si el descuento del cliente es igual o mayor (no se acumulan).
 * @returns {{name, pct, pctAplicado, cuenta, countMode, siguiente: {faltan, pct}|null, productos: Set<number>, entra: (item) => boolean}|null}
 *          null si no hay promoción o al cliente no le corresponde
 */
export function estadoPromocion(promo, cart, client, tienePactado) {
    if (!promo || !promo.tiers?.length || !promo.productIds?.length) return null;
    if (client?.isbigclient && !promo.includeBigClients) return null;

    const productos = new Set(promo.productIds.map(Number));
    // Ni precios puestos a mano (ni fuera de catálogo, que siempre lo llevan) ni pactados
    const entra = (item) => productos.has(Number(item.productId))
        && (item.precioManual === null || item.precioManual === undefined)
        && !tienePactado(item.productId);

    const dentro = (cart || []).filter(entra);
    const cuenta = promo.countMode === 'products'
        ? new Set(dentro.map(c => Number(c.productId))).size
        : dentro.reduce((s, c) => s + (Number(c.quantity) || 0), 0);
    const pct = porcentajeDeTramo(promo.tiers, cuenta);
    const proximo = tramosOrdenados(promo.tiers).find(t => t.min > cuenta);
    const dtoCliente = Math.max(0, Math.min(100, Number(client?.discount) || 0));

    return {
        name: promo.name,
        pct,
        pctAplicado: pct > dtoCliente ? pct : 0,
        cuenta,
        countMode: promo.countMode,
        siguiente: proximo ? {faltan: proximo.min - cuenta, pct: Number(proximo.pct)} : null,
        productos, // Set de ids de producto en promoción, para marcarlos en el catálogo
        entra,
    };
}

/** «Black Friday: 2 prendas en promoción, −15 %. Con 1 más, −20 %.» */
export function textoPromocion(p) {
    if (!p) return '';
    const cosa = (n) => (p.countMode === 'products'
        ? (n === 1 ? 'producto' : 'productos')
        : (n === 1 ? 'prenda' : 'prendas'));
    const partes = [];
    if (p.cuenta > 0) partes.push(`${p.cuenta} ${cosa(p.cuenta)} en promoción${p.pct > 0 ? `, −${p.pct} %` : ''}.`);
    else partes.push('ninguna prenda del pedido entra todavía.');
    if (p.pct > 0 && !p.pctAplicado) partes.push('Se queda con el descuento del cliente, que es mayor.');
    if (p.siguiente) partes.push(`Con ${p.siguiente.faltan} más, −${p.siguiente.pct} %.`);
    return `${p.name}: ${partes.join(' ')}`;
}
