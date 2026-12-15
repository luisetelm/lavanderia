import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import UIkit from 'uikit';
import { analizarExtracto, aplicarConciliacion } from '../api.js';
import { formatEUR } from '../utils/format.js';
import { rutaPedido } from '../utils/rutas.js';
import PageToolbar from '../components/PageToolbar.jsx';

// Conciliación con el extracto del banco (Norma 43, el .txt "C43" que exporta el banco).
// El backend cruza el fichero con la app (POST /conciliacion/analizar) sin cambiar nada;
// aquí se revisa y se aplica lo marcado (POST /conciliacion/aplicar).

const fmtDia = (d) => (d ? d.split('-').reverse().join('/') : '');
const diaSemana = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('es-ES', { weekday: 'short' });

const ESTADO_DIA = {
    cuadra: { texto: 'Cuadra', color: 'var(--tyb-success)', fondo: 'var(--tyb-success-soft)' },
    descuadre: { texto: 'Descuadre', color: 'var(--tyb-danger)', fondo: 'var(--tyb-danger-soft)' },
    sin_abono: { texto: 'Sin abono', color: 'var(--tyb-danger)', fondo: 'var(--tyb-danger-soft)' },
    sin_cobros: { texto: 'Sin cobros en la app', color: 'var(--tyb-warning)', fondo: 'var(--tyb-warning-soft)' },
    pendiente: { texto: 'Aún sin abonar', color: 'var(--tyb-neutral-500)', fondo: 'var(--tyb-neutral-100)' },
};

const ESTADO_TRANSF = {
    cobrar: { texto: 'Cobrar factura', color: 'var(--tyb-primary)', fondo: 'var(--tyb-info-soft)' },
    marcar: { texto: 'Confirmar en el banco', color: 'var(--tyb-primary)', fondo: 'var(--tyb-info-soft)' },
    conciliada: { texto: 'Conciliada', color: 'var(--tyb-success)', fondo: 'var(--tyb-success-soft)' },
    revisar: { texto: 'Revisar', color: 'var(--tyb-warning)', fondo: 'var(--tyb-warning-soft)' },
    importe_distinto: { texto: 'Importe distinto', color: 'var(--tyb-warning)', fondo: 'var(--tyb-warning-soft)' },
    sin_factura: { texto: 'Sin factura', color: 'var(--tyb-neutral-600)', fondo: 'var(--tyb-neutral-100)' },
};

const ACCION_FACTURA = {
    cobrar: 'pendiente en la app',
    marcar: 'cobrada por transferencia, sin confirmar en el banco',
    conciliada: 'confirmada en el banco',
};

function Etiqueta({ estado, tabla }) {
    const e = tabla[estado] || { texto: estado, color: 'var(--tyb-neutral-600)', fondo: 'var(--tyb-neutral-100)' };
    return (
        <span style={{ fontSize: '0.72rem', fontWeight: 600, padding: '2px 8px', borderRadius: 10, background: e.fondo, color: e.color, whiteSpace: 'nowrap' }}>
            {e.texto}
        </span>
    );
}

function Kpi({ titulo, valor, detalle, color }) {
    return (
        <div className="uk-card uk-card-default uk-card-body" style={{ padding: '12px 14px' }}>
            <div style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--tyb-neutral-500)', textTransform: 'uppercase' }}>{titulo}</div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700, marginTop: 2, color: color || 'var(--tyb-neutral-900)' }}>{valor}</div>
            {detalle && <div style={{ fontSize: '0.75rem', color: 'var(--tyb-neutral-500)', marginTop: 2 }}>{detalle}</div>}
        </div>
    );
}

const seleccionable = (t) => t.estado === 'cobrar' || t.estado === 'marcar';
// Sólo se confirman en el banco los días que cuadran: un día con descuadre se queda sin confirmar
const confirmable = (d) => d.estado === 'cuadra' && d.pagos.length > 0 && !d.confirmadoBanco;
const fmtCorto = (iso) => (iso ? new Date(iso).toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' }) : '');
const claveTransf = (t) => `${t.movimiento.linea}`;

export default function BankReconciliation({ token }) {
    const [fichero, setFichero] = useState(null);      // { nombre, contenido }
    const [datos, setDatos] = useState(null);
    const [cargando, setCargando] = useState(false);
    const [error, setError] = useState(null);
    const [aplicando, setAplicando] = useState(false);
    const [resultado, setResultado] = useState(null);

    const [diasMarcados, setDiasMarcados] = useState(new Set());
    const [transfMarcadas, setTransfMarcadas] = useState(new Set());
    const [justificante, setJustificante] = useState(true);
    const [filtroDias, setFiltroDias] = useState('pendientes');
    const [verConciliadas, setVerConciliadas] = useState(false);
    const [diaAbierto, setDiaAbierto] = useState(null);

    const analizar = async (contenido) => {
        setCargando(true);
        setError(null);
        try {
            const d = await analizarExtracto(token, contenido);
            setDatos(d);
            // Por defecto: los días que cuadran y aún no están confirmados en el banco, y las transferencias con algo que hacer
            setDiasMarcados(new Set(d.tarjeta.dias.filter(confirmable).map(x => x.dia)));
            setTransfMarcadas(new Set(d.transferencias.filter(seleccionable).map(claveTransf)));
        } catch (e) {
            setDatos(null);
            setError(e?.error || 'No se ha podido leer el extracto');
        } finally {
            setCargando(false);
        }
    };

    const alElegirFichero = (ev) => {
        const file = ev.target.files?.[0];
        ev.target.value = '';
        if (!file) return;
        setResultado(null);
        const reader = new FileReader();
        reader.onload = () => {
            setFichero({ nombre: file.name, contenido: reader.result });
            analizar(reader.result);
        };
        reader.onerror = () => setError('No se ha podido abrir el fichero');
        // Los bancos exportan la Norma 43 en Latin-1 (las tildes salen mal si se lee como UTF-8)
        reader.readAsText(file, 'ISO-8859-1');
    };

    const dias = useMemo(() => datos?.tarjeta?.dias || [], [datos]);
    const transferencias = useMemo(() => datos?.transferencias || [], [datos]);

    const resumenTarjeta = useMemo(() => {
        const r = { cuadra: 0, descuadre: 0, confirmados: 0, enApp: 0, enBanco: 0, difDescuadre: 0 };
        for (const d of dias) {
            if (d.estado === 'pendiente') continue;
            r.enApp += d.enApp;
            r.enBanco += d.enBanco;
            if (d.estado === 'cuadra') r.cuadra++;
            else { r.descuadre++; r.difDescuadre += d.diferencia; }
            if (d.confirmadoBanco) r.confirmados++;
        }
        const conComision = dias.filter(d => d.estado === 'cuadra' && d.comision != null);
        r.comisionMedia = conComision.length
            ? conComision.reduce((a, d) => a + d.comision, 0) / conComision.length
            : null;
        return r;
    }, [dias]);

    const diasVisibles = useMemo(() => {
        const lista = [...dias].reverse();      // lo más reciente arriba
        if (filtroDias === 'pendientes') return lista.filter(d => !d.confirmadoBanco);
        if (filtroDias === 'descuadres') return lista.filter(d => d.estado !== 'cuadra' && d.estado !== 'pendiente');
        return lista;
    }, [dias, filtroDias]);

    const transfVisibles = useMemo(
        () => [...transferencias].reverse().filter(t => verConciliadas || t.estado !== 'conciliada'),
        [transferencias, verConciliadas]
    );

    const seleccion = useMemo(() => {
        const diasSel = dias.filter(d => diasMarcados.has(d.dia));
        const transfSel = transferencias.filter(t => transfMarcadas.has(claveTransf(t)) && seleccionable(t));
        const cobrar = transfSel.flatMap(t => t.facturas.filter(f => f.accion === 'cobrar'));
        const marcar = transfSel.flatMap(t => t.facturas.filter(f => f.accion === 'marcar'));
        return {
            diasSel,
            pagosDias: diasSel.reduce((a, d) => a + d.pagos.filter(p => !p.bankReconciledAt).length, 0),
            transfSel,
            cobrar,
            importeCobrar: cobrar.reduce((a, f) => a + f.totalGross, 0),
            marcar,
        };
    }, [dias, transferencias, diasMarcados, transfMarcadas]);

    const nada = !seleccion.diasSel.length && !seleccion.transfSel.length;

    const alternar = (set, setter, clave) => {
        const n = new Set(set);
        if (n.has(clave)) n.delete(clave); else n.add(clave);
        setter(n);
    };

    const aplicar = async () => {
        const partes = [];
        if (seleccion.diasSel.length) partes.push(`confirmar en el banco los cobros con tarjeta de ${seleccion.diasSel.length} días`);
        if (seleccion.marcar.length) partes.push(`confirmar en el banco ${seleccion.marcar.length} transferencias ya apuntadas`);
        if (seleccion.cobrar.length) {
            partes.push(`cobrar por transferencia ${seleccion.cobrar.length} facturas (${formatEUR(seleccion.importeCobrar)})${justificante ? ' y mandar el justificante a cada cliente' : ''}`);
        }
        try {
            await UIkit.modal.confirm(`Vas a ${partes.join(', ')}. ¿Seguimos?`, { labels: { ok: 'Aplicar', cancel: 'Cancelar' } });
        } catch {
            return;
        }
        setAplicando(true);
        try {
            const r = await aplicarConciliacion(token, {
                dias: seleccion.diasSel.map(d => ({ dia: d.dia, abono: d.abono })),
                transferencias: seleccion.transfSel.map(t => ({
                    fecha: t.movimiento.fechaOperacion,
                    cobrar: t.facturas.filter(f => f.accion === 'cobrar').map(f => f.id),
                    marcar: t.facturas.filter(f => f.accion === 'marcar').flatMap(f => f.pagos || []),
                })),
                justificante,
            });
            setResultado(r);
            await analizar(fichero.contenido);
        } catch (e) {
            UIkit.notification({ message: e?.error || 'No se ha podido aplicar la conciliación', status: 'danger', pos: 'top-right' });
        } finally {
            setAplicando(false);
        }
    };

    const cuenta = datos?.cuentas?.[0];
    const th = { fontSize: '0.72rem' };

    return (
        <div>
            <PageToolbar title="Conciliación con el banco" />

            <div className="uk-card uk-card-default uk-card-body" style={{ marginBottom: 16 }}>
                <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
                    <label className="uk-button uk-button-primary uk-button-small" style={{ margin: 0 }}>
                        <span uk-icon="icon: upload; ratio: 0.8" style={{ marginRight: 4 }}></span>
                        {fichero ? 'Cargar otro extracto' : 'Cargar extracto'}
                        <input type="file" accept=".txt,.n43,.c43,.aeb,text/plain" onChange={alElegirFichero} style={{ display: 'none' }} />
                    </label>
                    <div style={{ fontSize: '0.85rem', color: 'var(--tyb-neutral-600)', flex: 1, minWidth: 260 }}>
                        {fichero
                            ? <>Extracto <strong>{fichero.nombre}</strong>{cuenta && <> · cuenta ····{cuenta.cuenta.slice(-4)} · del {fmtDia(datos.desde)} al {fmtDia(datos.hasta)} · {datos.movimientos} movimientos</>}</>
                            : 'Exporta del banco los movimientos en formato Norma 43 (cuaderno 43, fichero .txt) y cárgalo aquí. Se cruzan los abonos del TPV con los cobros con tarjeta de cada día y las transferencias con las facturas. No se cambia nada hasta que pulses Aplicar.'}
                    </div>
                </div>
                {cargando && <div style={{ marginTop: 10, color: 'var(--tyb-neutral-500)' }}>Cruzando el extracto con la app…</div>}
                {error && <div className="uk-alert-danger" uk-alert="" style={{ marginTop: 10, marginBottom: 0 }}><p>{error}</p></div>}
                {resultado && (
                    <div className="uk-alert-success" uk-alert="" style={{ marginTop: 10, marginBottom: 0 }}>
                        <p>
                            Hecho: {resultado.pagosTarjetaMarcados} cobros con tarjeta y {resultado.transferenciasMarcadas} transferencias confirmados en el banco
                            {resultado.cobradas.length > 0 && <>; cobradas {resultado.cobradas.map(c => c.number).join(', ')}</>}.
                            {resultado.omitidas.length > 0 && <> No se cobraron: {resultado.omitidas.map(o => `${o.number || o.id} (${o.motivo})`).join(', ')}.</>}
                        </p>
                    </div>
                )}
            </div>

            {datos && (
                <>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, marginBottom: 16 }}>
                        <Kpi titulo="Días que cuadran" valor={resumenTarjeta.cuadra}
                             detalle={`${resumenTarjeta.confirmados} ya confirmados${resumenTarjeta.comisionMedia != null ? ` · comisión media ${resumenTarjeta.comisionMedia.toFixed(2).replace('.', ',')} %` : ''}`}
                             color="var(--tyb-success)" />
                        <Kpi titulo="Días con descuadre" valor={resumenTarjeta.descuadre}
                             detalle={resumenTarjeta.descuadre ? `banco − app: ${formatEUR(resumenTarjeta.difDescuadre)}` : null}
                             color={resumenTarjeta.descuadre ? 'var(--tyb-danger)' : 'var(--tyb-success)'} />
                        <Kpi titulo="Tarjeta en app / banco" valor={formatEUR(resumenTarjeta.enApp)} detalle={`abonado ${formatEUR(resumenTarjeta.enBanco)}`} />
                        <Kpi titulo="Facturas por cobrar"
                             valor={transferencias.filter(t => t.estado === 'cobrar').length}
                             detalle={formatEUR(transferencias.filter(t => t.estado === 'cobrar').flatMap(t => t.facturas.filter(f => f.accion === 'cobrar')).reduce((a, f) => a + f.totalGross, 0))}
                             color="var(--tyb-primary)" />
                    </div>

                    {/* Transferencias */}
                    <div className="uk-card uk-card-default uk-card-body" style={{ marginBottom: 16 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                            <h3 className="uk-card-title" style={{ margin: 0, fontSize: '1.05rem' }}>Transferencias de clientes</h3>
                            <label style={{ fontSize: '0.8rem', color: 'var(--tyb-neutral-600)' }}>
                                <input type="checkbox" className="uk-checkbox" checked={verConciliadas} onChange={e => setVerConciliadas(e.target.checked)} style={{ marginRight: 6 }} />
                                Ver también las ya conciliadas
                            </label>
                        </div>
                        <p style={{ fontSize: '0.8rem', color: 'var(--tyb-neutral-500)', marginTop: 0 }}>
                            Se buscan por el número de factura del concepto y, si no lo trae, por importe y nombre. Los abonos de Booking, Airbnb, traspasos, etc. no salen.
                        </p>
                        {transfVisibles.length === 0 ? (
                            <div style={{ padding: 12, textAlign: 'center', color: 'var(--tyb-neutral-400)' }}>No hay transferencias pendientes</div>
                        ) : (
                            <div className="uk-overflow-auto">
                                <table className="uk-table uk-table-small uk-table-divider uk-table-middle" style={{ fontSize: '0.82rem', margin: 0 }}>
                                    <thead>
                                        <tr>
                                            <th style={{ ...th, width: 30 }}></th>
                                            <th style={th}>Fecha</th>
                                            <th style={th}>Ordenante y concepto</th>
                                            <th style={{ ...th, textAlign: 'right' }}>Importe</th>
                                            <th style={th}>Factura</th>
                                            <th style={th}>Estado</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {transfVisibles.map(t => {
                                            const k = claveTransf(t);
                                            const sel = seleccionable(t);
                                            const concepto = t.movimiento.texto.replace(t.movimiento.ordenante, '').trim();
                                            return (
                                                <tr key={k} style={{ opacity: t.estado === 'conciliada' ? 0.6 : 1 }}>
                                                    <td>
                                                        {sel && (
                                                            <input type="checkbox" className="uk-checkbox" checked={transfMarcadas.has(k)}
                                                                   onChange={() => alternar(transfMarcadas, setTransfMarcadas, k)} />
                                                        )}
                                                    </td>
                                                    <td style={{ whiteSpace: 'nowrap' }}>{fmtDia(t.movimiento.fechaOperacion)}</td>
                                                    <td>
                                                        <div style={{ fontWeight: 600 }}>{t.movimiento.ordenante}</div>
                                                        <div style={{ color: 'var(--tyb-neutral-500)', fontSize: '0.76rem' }}>{concepto}</div>
                                                    </td>
                                                    <td style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>{formatEUR(t.movimiento.importe)}</td>
                                                    <td>
                                                        {t.facturas.length === 0 ? <span style={{ color: 'var(--tyb-neutral-400)' }}>—</span> : t.facturas.map(f => (
                                                            <div key={f.id} style={{ whiteSpace: 'nowrap' }}>
                                                                <strong>{f.number}</strong> {formatEUR(f.totalGross)}
                                                                <span style={{ color: 'var(--tyb-neutral-500)' }}> · {f.cliente}</span>
                                                                <div style={{ fontSize: '0.74rem', color: f.accion === 'revisar' ? 'var(--tyb-warning)' : 'var(--tyb-neutral-500)' }}>
                                                                    {f.motivo || ACCION_FACTURA[f.accion]}
                                                                    {t.como === 'importe' && ' · encontrada por importe'}
                                                                </div>
                                                            </div>
                                                        ))}
                                                    </td>
                                                    <td><Etiqueta estado={t.estado} tabla={ESTADO_TRANSF} /></td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>

                    {/* Tarjeta por días */}
                    <div className="uk-card uk-card-default uk-card-body" style={{ marginBottom: 80 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                            <h3 className="uk-card-title" style={{ margin: 0, fontSize: '1.05rem' }}>Tarjeta (TPV) por días</h3>
                            <div className="uk-button-group">
                                {[['pendientes', 'Sin confirmar en el banco'], ['descuadres', 'Descuadres'], ['todos', 'Todos']].map(([v, l]) => (
                                    <button key={v} type="button"
                                            className={`uk-button uk-button-small ${filtroDias === v ? 'uk-button-primary' : 'uk-button-default'}`}
                                            onClick={() => setFiltroDias(v)}>{l}</button>
                                ))}
                            </div>
                        </div>
                        <p style={{ fontSize: '0.8rem', color: 'var(--tyb-neutral-500)', marginTop: 0 }}>
                            El banco abona cada día lo cobrado con tarjeta menos la comisión del TPV, así que un día cuadra si llega lo de la app menos hasta un 1,5 %.
                            <strong> Datáfono</strong> es lo que marcó quien cerró caja; <strong>Banco</strong>, lo confirmado aquí con el extracto. Sólo se confirman los días que cuadran.
                            Pulsa en un día para ver sus cobros.
                        </p>
                        {diasVisibles.length === 0 ? (
                            <div style={{ padding: 12, textAlign: 'center', color: 'var(--tyb-neutral-400)' }}>Nada por aquí</div>
                        ) : (
                            <div className="uk-overflow-auto">
                                <table className="uk-table uk-table-small uk-table-divider uk-table-middle" style={{ fontSize: '0.82rem', margin: 0 }}>
                                    <thead>
                                        <tr>
                                            <th style={{ ...th, width: 30 }}>
                                                <input type="checkbox" className="uk-checkbox" title="Marcar todos los visibles"
                                                       checked={diasVisibles.some(confirmable) && diasVisibles.filter(confirmable).every(d => diasMarcados.has(d.dia))}
                                                       onChange={e => {
                                                           const n = new Set(diasMarcados);
                                                           diasVisibles.filter(confirmable).forEach(d => e.target.checked ? n.add(d.dia) : n.delete(d.dia));
                                                           setDiasMarcados(n);
                                                       }} />
                                            </th>
                                            <th style={th}>Día de venta</th>
                                            <th style={{ ...th, textAlign: 'right' }}>En la app</th>
                                            <th style={{ ...th, textAlign: 'right' }}>Abonado</th>
                                            <th style={{ ...th, textAlign: 'right' }}>Diferencia</th>
                                            <th style={{ ...th, textAlign: 'right' }}>Comisión</th>
                                            <th style={th}>Estado</th>
                                            <th style={th} title="Marcado al cerrar caja contra el resumen del datáfono">Datáfono</th>
                                            <th style={th} title="Confirmado con el extracto del banco">Banco</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {diasVisibles.map(d => {
                                            const abierto = diaAbierto === d.dia;
                                            const marcable = confirmable(d);
                                            const mal = d.estado !== 'cuadra' && d.estado !== 'pendiente';
                                            return (
                                                <React.Fragment key={d.dia}>
                                                    <tr style={{ cursor: 'pointer', background: abierto ? 'var(--tyb-neutral-50)' : undefined }}
                                                        onClick={() => setDiaAbierto(abierto ? null : d.dia)}>
                                                        <td onClick={e => e.stopPropagation()}>
                                                            {marcable && (
                                                                <input type="checkbox" className="uk-checkbox" checked={diasMarcados.has(d.dia)}
                                                                       onChange={() => alternar(diasMarcados, setDiasMarcados, d.dia)} />
                                                            )}
                                                        </td>
                                                        <td style={{ whiteSpace: 'nowrap' }}>
                                                            <span style={{ color: 'var(--tyb-neutral-500)', marginRight: 4 }}>{diaSemana(d.dia)}</span>{fmtDia(d.dia)}
                                                        </td>
                                                        <td style={{ textAlign: 'right' }}>{formatEUR(d.enApp)} <span style={{ color: 'var(--tyb-neutral-400)', fontSize: '0.74rem' }}>({d.pagos.length})</span></td>
                                                        <td style={{ textAlign: 'right' }}>{d.estado === 'pendiente' ? '—' : formatEUR(d.enBanco)}</td>
                                                        <td style={{ textAlign: 'right', fontWeight: mal ? 700 : 400, color: mal ? 'var(--tyb-danger)' : 'var(--tyb-neutral-500)' }}>
                                                            {d.estado === 'pendiente' ? '—' : `${d.diferencia > 0 ? '+' : ''}${formatEUR(d.diferencia)}`}
                                                        </td>
                                                        <td style={{ textAlign: 'right', color: 'var(--tyb-neutral-500)' }}>
                                                            {d.comision != null && d.estado === 'cuadra' ? `${d.comision.toFixed(2).replace('.', ',')} %` : ''}
                                                        </td>
                                                        <td><Etiqueta estado={d.estado} tabla={ESTADO_DIA} /></td>
                                                        <td>
                                                            {d.pagos.length === 0 ? '' : d.conciliado
                                                                ? <span style={{ color: 'var(--tyb-success)' }}>Sí</span>
                                                                : <span style={{ color: 'var(--tyb-neutral-500)' }}>{d.pagos.filter(p => p.reconciled).length} de {d.pagos.length}</span>}
                                                        </td>
                                                        <td>
                                                            {d.pagos.length === 0 ? '' : d.confirmadoBanco
                                                                ? <span style={{ color: 'var(--tyb-success)', fontWeight: 600 }}>✓</span>
                                                                : d.pagos.some(p => p.bankReconciledAt)
                                                                    ? <span style={{ color: 'var(--tyb-neutral-500)' }}>{d.pagos.filter(p => p.bankReconciledAt).length} de {d.pagos.length}</span>
                                                                    : <span style={{ color: 'var(--tyb-neutral-400)' }}>—</span>}
                                                        </td>
                                                    </tr>
                                                    {abierto && (
                                                        <tr>
                                                            <td colSpan="9" style={{ background: 'var(--tyb-neutral-50)', padding: '8px 16px' }}>
                                                                {d.apuntes.length > 0 && (
                                                                    <div style={{ fontSize: '0.78rem', color: 'var(--tyb-neutral-600)', marginBottom: 6 }}>
                                                                        Abonos del banco: {d.apuntes.map(a => `${formatEUR(a.importe)} el ${fmtDia(a.fecha)}`).join(' · ')}
                                                                    </div>
                                                                )}
                                                                {d.pagos.length === 0 ? (
                                                                    <div style={{ fontSize: '0.8rem', color: 'var(--tyb-neutral-500)' }}>No hay cobros con tarjeta en la app ese día.</div>
                                                                ) : (
                                                                    <table className="uk-table uk-table-small" style={{ fontSize: '0.78rem', margin: 0 }}>
                                                                        <tbody>
                                                                            {d.pagos.map(p => (
                                                                                <tr key={p.id}>
                                                                                    <td style={{ width: 60 }}>{new Date(p.createdAt).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}</td>
                                                                                    <td style={{ textAlign: 'right', width: 90, fontWeight: 600 }}>{formatEUR(p.amount)}</td>
                                                                                    <td>{p.order ? <Link to={rutaPedido(p.order)}>Pedido #{p.order.orderNum}</Link> : (p.note || '—')}</td>
                                                                                    <td>{p.client || ''}</td>
                                                                                    <td style={{ color: p.reconciled ? 'var(--tyb-success)' : 'var(--tyb-danger)' }}>
                                                                                        {p.reconciled
                                                                                            ? `Datáfono: ${p.reconciledByName || 'marcado'}${p.reconciledAt ? ` el ${fmtCorto(p.reconciledAt)}` : ''}`
                                                                                            : 'Datáfono: sin marcar'}
                                                                                    </td>
                                                                                    <td style={{ color: p.bankReconciledAt ? 'var(--tyb-success)' : 'var(--tyb-neutral-400)' }}>
                                                                                        {p.bankReconciledAt ? `Banco ✓${p.bankDate ? ` abono ${fmtDia(p.bankDate)}` : ''}` : 'Banco: sin confirmar'}
                                                                                    </td>
                                                                                </tr>
                                                                            ))}
                                                                        </tbody>
                                                                    </table>
                                                                )}
                                                            </td>
                                                        </tr>
                                                    )}
                                                </React.Fragment>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>

                    {/* Barra para aplicar */}
                    <div style={{
                        position: 'sticky', bottom: 0, zIndex: 5, background: 'var(--tyb-surface)', borderTop: '1px solid var(--tyb-neutral-200)',
                        boxShadow: '0 -4px 12px rgba(0,0,0,0.06)', padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap',
                    }}>
                        <div style={{ flex: 1, minWidth: 240, fontSize: '0.85rem' }}>
                            {nada ? <span style={{ color: 'var(--tyb-neutral-500)' }}>Nada marcado</span> : (
                                <>
                                    {seleccion.diasSel.length > 0 && <div>Tarjeta: confirmar {seleccion.diasSel.length} días en el banco ({seleccion.pagosDias} cobros)</div>}
                                    {seleccion.marcar.length > 0 && <div>Transferencias ya apuntadas por confirmar: {seleccion.marcar.length}</div>}
                                    {seleccion.cobrar.length > 0 && <div>Facturas por cobrar: {seleccion.cobrar.length} ({formatEUR(seleccion.importeCobrar)})</div>}
                                </>
                            )}
                        </div>
                        {seleccion.cobrar.length > 0 && (
                            <label style={{ fontSize: '0.8rem', color: 'var(--tyb-neutral-600)' }}>
                                <input type="checkbox" className="uk-checkbox" checked={justificante} onChange={e => setJustificante(e.target.checked)} style={{ marginRight: 6 }} />
                                Enviar justificante de cobro al cliente
                            </label>
                        )}
                        <button type="button" className="uk-button uk-button-primary" disabled={nada || aplicando || cargando} onClick={aplicar}>
                            {aplicando ? 'Aplicando…' : 'Aplicar'}
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}
