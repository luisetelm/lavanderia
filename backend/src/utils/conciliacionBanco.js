// Cruce de un extracto Norma 43 con los cobros de la app (funciones puras: la ruta
// backend/src/routes/conciliacion.js lee la BD y aplica lo que el usuario confirma).
//
// - Tarjeta: el TPV abona un apunte por día de venta ("FACTURACION COMERCIO AAAA-MM-DD")
//   ya descontada la comisión (0,4-0,7 %), así que un día cuadra si el banco recibe lo
//   cobrado en la app menos, como mucho, COMISION_MAX.
// - Transferencias: se buscan las facturas normales por el número que el cliente pone en
//   el concepto (FAC/2026/0829, o sólo 0873) y, si no lo pone, por importe y nombre.

export const COMISION_MAX = 0.015;     // 1,5 % de margen para la comisión del TPV
const MARGEN_FIJO = 0.02;              // y dos céntimos de redondeo

const RE_TPV = /FACTURACION COMERCIO\s+(\d{4}-\d{2}-\d{2})/i;
const r2 = (n) => Math.round(n * 100) / 100;
const igual = (a, b) => Math.abs(a - b) < 0.005;

// Fecha AAAA-MM-DD en horario de Madrid
const FMT_MADRID = new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit'});
export const diaMadrid = (d) => FMT_MADRID.format(new Date(d));

export function esAbonoTpv(m) {
    return RE_TPV.test(m.texto);
}

// ---------- Tarjeta ----------

/**
 * @param movimientos  del extracto (parseNorma43)
 * @param pagos        [{id, amount, createdAt, reconciled, bankReconciledAt, ...}] con tarjeta del periodo del extracto
 * @param primerCobro  fecha AAAA-MM-DD del primer cobro con tarjeta de la app (antes no hay con qué cruzar)
 */
export function conciliarTarjeta(movimientos, pagos, primerCobro) {
    const banco = new Map();      // día de venta -> {importe, apuntes}
    for (const m of movimientos) {
        const r = RE_TPV.exec(m.texto);
        if (!r) continue;
        const d = banco.get(r[1]) || {importe: 0, apuntes: []};
        d.importe = r2(d.importe + m.importe);
        d.apuntes.push({fecha: m.fechaOperacion, importe: m.importe});
        banco.set(r[1], d);
    }
    const app = new Map();        // día -> pagos
    for (const p of pagos) {
        const d = diaMadrid(p.createdAt);
        if (!app.has(d)) app.set(d, []);
        app.get(d).push(p);
    }

    const ultimoAbono = [...banco.keys()].sort().at(-1) || null;
    const dias = [...new Set([...banco.keys(), ...app.keys()])].sort();
    const filas = [];
    for (const dia of dias) {
        if (primerCobro && dia < primerCobro) continue;       // antes de usar la app
        const pagosDia = app.get(dia) || [];
        const enApp = r2(pagosDia.reduce((a, p) => a + Number(p.amount), 0));
        const b = banco.get(dia);
        const enBanco = b ? b.importe : 0;
        const diferencia = r2(enBanco - enApp);

        let estado;
        if (!b && dia > (ultimoAbono || '')) estado = 'pendiente';         // aún no abonado
        else if (!b) estado = 'sin_abono';
        else if (!pagosDia.length) estado = 'sin_cobros';
        else if (diferencia <= 0.005 && -diferencia <= enApp * COMISION_MAX + MARGEN_FIJO) estado = 'cuadra';
        else estado = 'descuadre';

        filas.push({
            dia,
            enApp,
            enBanco,
            diferencia,
            comision: enApp > 0 && b ? r2((-diferencia / enApp) * 100) : null,
            estado,
            apuntes: b?.apuntes || [],
            abono: b ? b.apuntes.map(a => a.fecha).sort().at(-1) : null,
            // Dos controles: cuadrado con el datáfono al cerrar caja, y confirmado en el banco
            conciliado: pagosDia.length > 0 && pagosDia.every(p => p.reconciled),
            confirmadoBanco: pagosDia.length > 0 && pagosDia.every(p => p.bankReconciledAt),
            pagos: pagosDia,
        });
    }
    return {dias: filas, ultimoAbono};
}

// ---------- Transferencias ----------

const VACIAS = new Set(['SL', 'SLU', 'SA', 'CB', 'SOCIEDAD', 'LIMITADA', 'ANONIMA', 'DEL', 'LOS', 'LAS', 'POR', 'PARA']);

export function palabras(s) {
    return new Set(
        String(s || '')
            .normalize('NFD').replace(/[̀-ͯ]/g, '')
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, ' ')
            .split(' ')
            .filter(w => w.length >= 3 && !VACIAS.has(w) && !/^\d+$/.test(w))
    );
}

// 0 = nada en común; 1 = parecido (un apellido o una marca larga); 2+ = mismo nombre
export function parecido(ordenante, nombresCliente) {
    const a = palabras(ordenante);
    let mejor = 0;
    for (const n of nombresCliente) {
        const comunes = [...palabras(n)].filter(w => a.has(w));
        const puntos = comunes.length >= 2 ? comunes.length : comunes.some(w => w.length >= 7) ? 1 : 0;
        mejor = Math.max(mejor, puntos);
    }
    return mejor;
}

// Números de factura citados en el concepto
export function numerosCitados(texto, anio) {
    const explicitos = new Set();
    for (const r of texto.matchAll(/FAC\s*\/?\s*(\d{4})\s*\/\s*(\d{1,4})/gi)) {
        explicitos.add(`FAC/${r[1]}/${r[2].padStart(4, '0')}`);
    }
    if (explicitos.size) return {numeros: [...explicitos], sueltos: false};
    // "Pago Cantina La Estacion 0873.0877", "pago factura 26/003": números sueltos que
    // sólo valen si existe esa factura (del año del apunte o del anterior)
    const sueltos = new Set();
    for (const r of texto.matchAll(/(?:\b(\d{2})\/)?\b(\d{3,4})\b/g)) {
        const n = r[2].padStart(4, '0');
        if (r[1]) sueltos.add(`FAC/20${r[1]}/${n}`);
        else for (const y of [anio, anio - 1]) sueltos.add(`FAC/${y}/${n}`);
    }
    return {numeros: [...sueltos], sueltos: true};
}

const cobrada = (f) => f.paid === true || f.paymentStatus === 'paid';

function accionFactura(f) {
    const transferencias = (f.payments || []).filter(p => p.method === 'transfer' && p.status === 'completed');
    if (!cobrada(f)) {
        if (f.paymentStatus === 'sepa_processing') return {accion: 'revisar', motivo: 'Tiene un adeudo SEPA en curso'};
        return {accion: 'cobrar'};
    }
    if (transferencias.length) {
        // Apuntada en la app: falta confirmarla con el banco (aunque alguien la marcara a mano)
        const sinConfirmar = transferencias.filter(p => !p.bankReconciledAt);
        return sinConfirmar.length ? {accion: 'marcar', pagos: sinConfirmar.map(p => p.id)} : {accion: 'conciliada'};
    }
    const otros = (f.payments || []).filter(p => p.status === 'completed').map(p => p.method);
    return {
        accion: 'revisar',
        motivo: otros.length ? `Ya está cobrada (${[...new Set(otros)].join(', ')})` : 'Consta cobrada sin pago registrado',
    };
}

// Combinaciones de 2 o 3 facturas que suman el importe
function combinaciones(facturas, importe) {
    const n = Math.min(facturas.length, 25);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const s2 = Number(facturas[i].totalGross) + Number(facturas[j].totalGross);
        if (igual(s2, importe)) return [facturas[i], facturas[j]];
        for (let k = j + 1; k < n; k++) {
            if (igual(s2 + Number(facturas[k].totalGross), importe)) return [facturas[i], facturas[j], facturas[k]];
        }
    }
    return null;
}

/**
 * @param movimientos del extracto
 * @param facturas    facturas normales: {id, number, totalGross, paid, paymentStatus, issuedAt,
 *                    clientId, cliente: [nombres], payments: [{id, method, status, amount, reconciled, bankReconciledAt, bankDate 'AAAA-MM-DD'}]}
 */
export function conciliarTransferencias(movimientos, facturas) {
    const porNumero = new Map(facturas.map(f => [f.number, f]));
    const usadas = new Set();
    const filas = [];

    const abonos = movimientos
        .filter(m => m.importe > 0 && !esAbonoTpv(m))
        .sort((a, b) => a.fechaOperacion.localeCompare(b.fechaOperacion));

    for (const m of abonos) {
        const anio = Number(m.fechaOperacion.slice(0, 4));
        const libres = (lista) => lista.filter(f => !usadas.has(f.id));
        let encontradas = null;
        let como = null;

        // 1) Por número de factura citado
        const {numeros, sueltos} = numerosCitados(m.texto, anio);
        const citadas = libres(numeros.map(n => porNumero.get(n)).filter(Boolean));
        if (citadas.length) {
            const suma = citadas.reduce((a, f) => a + Number(f.totalGross), 0);
            if (igual(suma, m.importe)) {
                encontradas = citadas; como = 'numero';
            } else if (!sueltos) {
                encontradas = citadas; como = 'numero_importe_distinto';
            } else {
                // números sueltos: quedarse con las que, juntas, suman el importe
                const combo = citadas.length === 1
                    ? (igual(Number(citadas[0].totalGross), m.importe) ? citadas : null)
                    : combinaciones(citadas, m.importe);
                if (combo) { encontradas = combo; como = 'numero'; }
            }
        }

        // 2) Por importe y nombre del ordenante (facturas emitidas antes del abono)
        if (!encontradas) {
            const candidatas = libres(facturas).filter(f => {
                const emitida = String(f.issuedAt).slice(0, 10);
                if (emitida > m.fechaOperacion) return false;
                // Una ya confirmada en el banco sólo vuelve a casar con su propio abono
                if (accionFactura(f).accion === 'conciliada') {
                    return (f.payments || []).some(p => p.method === 'transfer' && p.bankDate === m.fechaOperacion);
                }
                return true;
            }).map(f => ({f, p: parecido(m.ordenante, f.cliente)})).filter(x => x.p > 0);

            const exactas = candidatas.filter(x => igual(Number(x.f.totalGross), m.importe));
            if (exactas.length) {
                // la más parecida y, a igualdad, la más antigua
                exactas.sort((a, b) => b.p - a.p || String(a.f.issuedAt).localeCompare(String(b.f.issuedAt)));
                encontradas = [exactas[0].f]; como = 'importe';
            } else {
                const porCliente = new Map();
                for (const x of candidatas) {
                    if (!porCliente.has(x.f.clientId)) porCliente.set(x.f.clientId, []);
                    porCliente.get(x.f.clientId).push(x.f);
                }
                for (const lista of porCliente.values()) {
                    const combo = combinaciones(lista, m.importe);
                    if (combo) { encontradas = combo; como = 'importe'; break; }
                }
            }
        }

        if (!encontradas) {
            // Sólo se enseña lo que parece de un cliente; Booking, Airbnb, traspasos... no
            const deCliente = /\bFACT|\bFRA\b|\bFAC\b/i.test(m.texto)
                || facturas.some(f => parecido(m.ordenante, f.cliente) >= 2);
            if (deCliente) filas.push({movimiento: m, estado: 'sin_factura', facturas: []});
            continue;
        }

        encontradas.forEach(f => usadas.add(f.id));
        const detalle = encontradas.map(f => ({
            id: String(f.id),
            number: f.number,
            totalGross: Number(f.totalGross),
            issuedAt: f.issuedAt,
            clientId: f.clientId,
            cliente: f.cliente[0] || '',
            ...accionFactura(f),
        }));
        let estado;
        if (como === 'numero_importe_distinto') estado = 'importe_distinto';
        else if (detalle.some(d => d.accion === 'revisar')) estado = 'revisar';
        else if (detalle.every(d => d.accion === 'conciliada')) estado = 'conciliada';
        else if (detalle.some(d => d.accion === 'cobrar')) estado = 'cobrar';
        else estado = 'marcar';
        filas.push({movimiento: m, estado, como, facturas: detalle});
    }
    return filas;
}
