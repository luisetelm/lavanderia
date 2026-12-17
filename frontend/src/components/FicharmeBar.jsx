import React from 'react';
import {useOperator} from '../context/OperatorContext.jsx';
import './FicharmeBar.css';

// Barra de arriba: quién atiende (con «Cambiar») y, si no ha fichado, el aviso con el enlace a
// Ficharme. Más el selector de quién atiende: se toca el nombre y ya.

const ESTADO = {
    working: {texto: 'Trabajando', clase: 'ok'},
    on_break: {texto: 'En pausa', clase: 'pausa'},
    off: {texto: 'Sin fichar', clase: 'fuera'},
};

function fechaBloqueo(iso) {
    if (!iso) return '';
    const d = new Date(`${iso}T00:00:00`);
    return d.toLocaleDateString('es-ES', {day: 'numeric', month: 'long'});
}

function Punto({presence}) {
    const e = presence ? ESTADO[presence.state] || ESTADO.off : null;
    return <span className={`fichar-punto ${e ? e.clase : 'sin'}`} title={e ? e.texto : 'Sin emparejar con Ficharme'}/>;
}

export function OperatorPicker() {
    const op = useOperator();
    if (!op?.pickerOpen) return null;
    const obligatorio = op.mustPick;

    return (
        <div className="fichar-picker-fondo" role="dialog" aria-modal="true" aria-labelledby="fichar-picker-titulo">
            <div className="fichar-picker">
                <h2 id="fichar-picker-titulo">¿Quién atiende?</h2>
                <p className="fichar-picker-ayuda">Toca tu nombre. Lo que hagas quedará a tu nombre hasta que fiches la salida o cambie otra persona.</p>
                <div className="fichar-picker-rejilla">
                    {op.operators.map(o => (
                        <button key={o.id} type="button"
                                className={`fichar-picker-nombre ${op.operator?.id === o.id ? 'activo' : ''}`}
                                onClick={() => op.choose(o)}>
                            <Punto presence={o.presence}/>
                            <span>{o.name}</span>
                            <small>{o.presence ? (ESTADO[o.presence.state] || ESTADO.off).texto : 'Sin Ficharme'}</small>
                        </button>
                    ))}
                    {op.operators.length === 0 && <p className="fichar-picker-ayuda">Cargando…</p>}
                </div>
                {!obligatorio && (
                    <button type="button" className="uk-button uk-button-default fichar-picker-cerrar" onClick={op.closePicker}>
                        Cancelar
                    </button>
                )}
            </div>
        </div>
    );
}

export default function FicharmeBar() {
    const op = useOperator();
    const s = op?.status;
    if (!s || s.mode === 'off') return null;
    // Sin conexión con Ficharme sólo hace falta la barra para cambiar quién atiende.
    if (!s.configured && !s.sharedLogin) return null;

    const actor = s.operator;
    const presence = actor?.presence;
    const sinFichar = actor && actor.linked && presence && presence.state !== 'working';
    const avisoBloqueo = !s.blocking && s.blockFrom
        ? `Desde el ${fechaBloqueo(s.blockFrom)} no se podrán hacer pedidos ni cobros sin fichar.`
        : null;

    return (
        <div className={`fichar-barra ${sinFichar ? 'aviso' : ''}`}>
            <div className="fichar-barra-quien">
                {actor ? (
                    <>
                        <Punto presence={presence}/>
                        <span>Atiende: <strong>{actor.name}</strong></span>
                    </>
                ) : (
                    <span>Nadie atendiendo</span>
                )}
                {s.sharedLogin && (
                    <button type="button" className="fichar-barra-cambiar" onClick={op.openPicker}>Cambiar</button>
                )}
            </div>
            {sinFichar && (
                <div className="fichar-barra-aviso">
                    <span>
                        {op.blockMessage || (presence.state === 'on_break'
                            ? `${actor.name}, estás en pausa en Ficharme.`
                            : `${actor.name}, no has fichado la entrada.`)}
                        {avisoBloqueo && <> {avisoBloqueo}</>}
                    </span>
                    <a className="uk-button uk-button-primary uk-button-small" href={s.ficharmeUrl} target="_blank" rel="noopener noreferrer">
                        Abrir Ficharme
                    </a>
                </div>
            )}
        </div>
    );
}
