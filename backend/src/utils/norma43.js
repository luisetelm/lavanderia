// Lectura de extractos bancarios en formato AEB Norma 43 (cuaderno 43), el .txt
// que exportan los bancos españoles. Registros de 80 posiciones:
//   11 cabecera de cuenta · 22 movimiento · 23 conceptos del movimiento anterior
//   24 equivalencia de divisa · 33 final de cuenta · 88 fin de fichero
// Sólo se usan 11, 22 y 23; el resto se ignora.

const fecha = (aammdd) => {
    if (!/^\d{6}$/.test(aammdd)) return null;
    return `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
};
const importe = (s) => Number(s) / 100;

export function parseNorma43(texto) {
    const lineas = String(texto || '').split(/\r?\n/).filter(l => l.trim() !== '');
    if (!lineas.length || !/^(11|22)/.test(lineas[0])) {
        throw new Error('El fichero no parece un extracto Norma 43 (debe empezar por un registro 11)');
    }

    const cuentas = [];
    const movimientos = [];
    let cuenta = null;
    let mov = null;

    for (const l of lineas) {
        const tipo = l.slice(0, 2);
        if (tipo === '11') {
            cuenta = {
                banco: l.slice(2, 6),
                oficina: l.slice(6, 10),
                cuenta: l.slice(10, 20),
                desde: fecha(l.slice(20, 26)),
                hasta: fecha(l.slice(26, 32)),
                saldoInicial: (l[32] === '1' ? -1 : 1) * importe(l.slice(33, 47)),
                titular: l.slice(51, 77).trim(),
            };
            cuentas.push(cuenta);
            mov = null;
        } else if (tipo === '22') {
            const signo = l[27] === '1' ? -1 : 1; // 1 = debe (cargo), 2 = haber (abono)
            mov = {
                linea: movimientos.length + 1,
                cuenta: cuenta?.cuenta || null,
                fechaOperacion: fecha(l.slice(10, 16)),
                fechaValor: fecha(l.slice(16, 22)),
                conceptoComun: l.slice(22, 24),
                conceptoPropio: l.slice(24, 27),
                importe: Number((signo * importe(l.slice(28, 42))).toFixed(2)),
                documento: l.slice(42, 52).trim(),
                referencia1: l.slice(52, 64).trim(),
                referencia2: l.slice(64, 80).trim(),
                conceptos: [],
            };
            movimientos.push(mov);
        } else if (tipo === '23' && mov) {
            // Dos campos de 38 posiciones (en transferencias, ordenante y concepto), pero el
            // texto puede pasar de uno a otro ("...COMERCIO     202|5-12-16"): se guarda entero
            mov.conceptos.push(l.slice(4, 80).padEnd(76));
        } else if (tipo === '33') {
            if (cuenta) cuenta.saldoFinal = (l[58] === '1' ? -1 : 1) * importe(l.slice(59, 73));
            mov = null;
        }
    }

    for (const m of movimientos) {
        m.ordenante = (m.conceptos[0] || '').slice(0, 38).trim();
        m.texto = m.conceptos.join(' ').replace(/\s+/g, ' ').trim();
        delete m.conceptos;
    }
    return {cuentas, movimientos};
}
