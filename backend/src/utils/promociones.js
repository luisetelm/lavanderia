// Promociones por tramos sobre productos seleccionados (sql/041).
//
// Regla, la única del backend; el carrito del TPV la replica sólo para enseñar
// el importe (frontend utils/promocion.js):
//
//   1. Se cuentan las prendas del pedido que entran en la promoción: líneas de
//      productos seleccionados a precio de tarifa. No entran los precios
//      pactados, los puestos a mano ni las prendas fuera de catálogo, ni nada
//      de un gran cliente salvo que la promoción los incluya.
//      countMode 'units' cuenta unidades; 'products', productos distintos.
//   2. El tramo más alto que se alcanza da el % (1 = 10 %, 2 = 15 %, 3+ = 20 %).
//   3. Ese % se aplica sólo a esas líneas. No se acumula con el descuento del
//      cliente: en cada línea gana el mayor de los dos.
//
// El descuento va dentro del precio, como un precio ajustado: unitPrice es el
// precio con la promoción (redondeado a céntimos por unidad), priceOriginal la
// tarifa y priceNote «Black Friday −20 %». Ticket y factura trabajan con
// unitPrice, así que cuadran sin saber nada de promociones.

import {hoy, fechaDb, fechaTexto} from './precioLinea.js';

export const MODOS_CUENTA = ['units', 'products'];

const centimos = (n) => Math.round(n * 100) / 100;

/** Tramos limpios y ordenados de menor a mayor: [{min, pct}] */
export function leerTramos(tiers) {
    return (Array.isArray(tiers) ? tiers : [])
        .map((t) => ({min: Number(t?.min), pct: Number(t?.pct)}))
        .filter((t) => Number.isInteger(t.min) && t.min >= 1 && t.pct > 0 && t.pct <= 100)
        .sort((a, b) => a.min - b.min);
}

/** % del tramo más alto alcanzado con n prendas (0 si no llega a ninguno) */
export function porcentajeDeTramo(tiers, n) {
    let pct = 0;
    for (const t of leerTramos(tiers)) if (n >= t.min) pct = t.pct;
    return pct;
}

/** Fila de BD -> promoción lista para calcular y para enviar al TPV */
export function serializarPromocion(fila) {
    return {
        id: fila.id,
        name: fila.name,
        startsOn: fechaTexto(fila.startsOn),
        endsOn: fechaTexto(fila.endsOn),
        active: fila.active,
        tiers: leerTramos(fila.tiers),
        countMode: MODOS_CUENTA.includes(fila.countMode) ? fila.countMode : 'units',
        includeBigClients: fila.includeBigClients === true,
        productIds: (fila.products || []).map((p) => p.productId),
    };
}

/**
 * Promoción activa en una fecha, o null. La API impide que dos activas se
 * solapen; si aun así pasara, gana la más reciente.
 */
export async function promocionVigente(prisma, fecha = hoy()) {
    const d = fechaDb(fecha);
    let fila;
    try {
        fila = await prisma.promotion.findFirst({
            where: {active: true, startsOn: {lte: d}, endsOn: {gte: d}},
            include: {products: true},
            orderBy: {id: 'desc'},
        });
    } catch (e) {
        // P2021: falta la tabla (código desplegado antes que sql/041). Mejor
        // cobrar sin promoción que bloquear el TPV.
        if (e?.code === 'P2021') {
            console.error('[promociones] Falta la tabla promotion: ejecutar sql/041_promociones.sql');
            return null;
        }
        throw e;
    }
    if (!fila) return null;
    const promo = serializarPromocion(fila);
    return promo.tiers.length && promo.productIds.length ? promo : null;
}

/**
 * Aplica la promoción a las líneas ya valoradas de un pedido.
 *
 * @param promo   promoción vigente (o null)
 * @param client  cliente del pedido (o null)
 * @param lineas  [{productId, quantity, unitPrice, discount, origenPrecio}] con
 *                origenPrecio 'base' | 'gran_cliente' | 'pactado' | 'manual'
 * @returns {{promocion: object|null, cambios: Array<object|null>}} `cambios`
 *          va por posición: null si la línea se queda como estaba, o
 *          {unitPrice, discount, totalPrice, priceOriginal, priceNote, promotionId}
 */
export function aplicarPromocion(promo, client, lineas) {
    const nada = {promocion: null, cambios: lineas.map(() => null)};
    if (!promo) return nada;
    const granCliente = client?.isbigclient === true;
    if (granCliente && !promo.includeBigClients) return nada;

    const productos = new Set(promo.productIds.map(Number));
    const entra = (l) => productos.has(Number(l.productId))
        && (l.origenPrecio === 'base' || l.origenPrecio === 'gran_cliente');

    const dentro = lineas.map(entra);
    const unidades = lineas.reduce((s, l, i) => s + (dentro[i] ? Number(l.quantity) || 0 : 0), 0);
    const distintos = new Set(lineas.filter((l, i) => dentro[i]).map((l) => Number(l.productId))).size;
    const cuenta = promo.countMode === 'products' ? distintos : unidades;
    const pct = porcentajeDeTramo(promo.tiers, cuenta);
    if (!(pct > 0)) return nada;

    let ahorro = 0;
    const cambios = lineas.map((l, i) => {
        // Con un descuento de cliente igual o mayor, la línea se queda con el suyo.
        if (!dentro[i] || (Number(l.discount) || 0) >= pct) return null;
        const tarifa = Number(l.unitPrice);
        const unitPrice = centimos(tarifa * (1 - pct / 100));
        const totalPrice = unitPrice * l.quantity;
        ahorro += (tarifa - unitPrice) * l.quantity;
        return {
            unitPrice,
            discount: 0,
            totalPrice,
            priceOriginal: tarifa,
            priceNote: `${promo.name} −${pct} %`,
            promotionId: promo.id,
        };
    });

    // Nada que cambiar (todo lo que entra ya tiene un descuento de cliente mayor)
    if (!cambios.some(Boolean)) return nada;

    return {
        promocion: {id: promo.id, name: promo.name, pct, cuenta, countMode: promo.countMode, ahorro: centimos(ahorro)},
        cambios,
    };
}
