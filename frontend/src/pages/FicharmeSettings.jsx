import React, {useEffect, useState} from 'react';
import PageToolbar from '../components/PageToolbar.jsx';
import {fetchFicharmePairing, fetchFicharmeStatus, saveFicharmePairing, saveFicharmeSettings, syncFicharme} from '../api.js';
import {avisar} from '../utils/dialogo.js';
import {useOperator} from '../context/OperatorContext.jsx';

// Ficharme (/ficharme, admin): cuánto se exige fichar, quién trabaja ahora y el emparejamiento
// del personal con las personas de Ficharme. Ver backend/src/services/ficharme.js.

const ESTADO = {working: 'Trabajando', on_break: 'En pausa', off: 'Sin fichar'};
const ROL = {admin: 'Admin', cashier: 'Cajero/a', worker: 'Trabajador/a'};

const hora = (iso) => iso ? new Date(iso).toLocaleString('es-ES', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}) : '—';

export default function FicharmeSettings({token}) {
    const operador = useOperator();
    const [status, setStatus] = useState(null);
    const [pairing, setPairing] = useState(null);
    const [pairingError, setPairingError] = useState('');
    const [mode, setMode] = useState('aviso');
    const [blockFrom, setBlockFrom] = useState('');
    const [saving, setSaving] = useState(false);

    const load = async () => {
        try {
            const s = await fetchFicharmeStatus(token);
            setStatus(s);
            setMode(s.mode);
            setBlockFrom(s.blockFrom || '');
        } catch (e) {
            avisar(e.error || 'No se pudo cargar el estado de Ficharme', 'danger');
        }
        try {
            setPairing(await fetchFicharmePairing(token));
            setPairingError('');
        } catch (e) {
            setPairingError(e.error || 'No se pudo hablar con Ficharme');
        }
    };

    useEffect(() => { load(); }, [token]);

    const guardarAjustes = async () => {
        setSaving(true);
        try {
            await saveFicharmeSettings(token, {mode, blockFrom});
            avisar('Guardado', 'success');
            await load();
            operador?.refresh();
        } catch (e) {
            avisar(e.error || 'No se pudo guardar', 'danger');
        } finally {
            setSaving(false);
        }
    };

    const emparejar = async (userId, personId) => {
        try {
            await saveFicharmePairing(token, userId, personId || null);
            await load();
        } catch (e) {
            avisar(e.error || 'No se pudo emparejar', 'danger');
        }
    };

    const sincronizar = async () => {
        try {
            const r = await syncFicharme(token);
            avisar(`Sincronizado: ${r.applied} personas`, 'success');
            await load();
        } catch (e) {
            avisar(e.error || 'No se pudo sincronizar', 'danger');
        }
    };

    const nombrePersona = (id) => pairing?.people.find(p => p.person_id === id)?.name;

    return (
        <div>
            <PageToolbar title="Ficharme" actions={
                <button className="uk-button uk-button-default uk-button-small" onClick={sincronizar}>Sincronizar ahora</button>
            }/>

            {status && !status.configured && (
                <div className="uk-alert-warning" uk-alert="">
                    <p>Falta configurar la conexión en el servidor (<code>FICHARME_API_URL</code>, <code>FICHARME_API_TOKEN</code> y <code>FICHARME_WEBHOOK_SECRET</code>).</p>
                </div>
            )}

            <div className="uk-card uk-card-default uk-card-body uk-margin">
                <h3 className="uk-card-title">Cuánto se exige fichar</h3>
                <div className="uk-grid-small uk-child-width-1-2@s" uk-grid="">
                    <div>
                        <label className="uk-form-label" htmlFor="ficharme-modo">Modo</label>
                        <select id="ficharme-modo" className="uk-select" value={mode} onChange={e => setMode(e.target.value)}>
                            <option value="off">Desactivado</option>
                            <option value="aviso">Aviso (y bloqueo desde la fecha)</option>
                            <option value="bloqueo">Bloqueo parcial ya</option>
                        </select>
                    </div>
                    <div>
                        <label className="uk-form-label" htmlFor="ficharme-desde">Bloqueo parcial desde</label>
                        <input id="ficharme-desde" type="date" className="uk-input" value={blockFrom}
                               onChange={e => setBlockFrom(e.target.value)} disabled={mode !== 'aviso'}/>
                    </div>
                </div>
                <p className="uk-text-small uk-text-muted">
                    Con bloqueo parcial, quien no ha fichado puede consultar pero no crear pedidos, cobrar ni cambiar estados.
                    Los administradores nunca se bloquean, y si Ficharme lleva más de 10 minutos sin responder tampoco se bloquea a nadie.
                </p>
                <button className="uk-button uk-button-primary" onClick={guardarAjustes} disabled={saving}>Guardar</button>
                {status && (
                    <p className="uk-text-small uk-text-muted uk-margin-small-top">
                        {status.blocking ? 'Hoy se bloquea a quien no ha fichado.' : 'Hoy sólo se avisa.'}
                        {' '}Última noticia de Ficharme: {hora(status.lastSync)}{status.fresh ? '' : ' (sin datos recientes: no se bloquea)'}.
                    </p>
                )}
            </div>

            <div className="uk-card uk-card-default uk-card-body uk-margin">
                <h3 className="uk-card-title">Personal y Ficharme</h3>
                {pairingError && <div className="uk-alert-danger" uk-alert=""><p>{pairingError}</p></div>}
                {pairing && (
                    <table className="uk-table uk-table-divider uk-table-small uk-table-middle">
                        <thead>
                        <tr><th>Usuario</th><th>Rol</th><th>Persona en Ficharme</th><th>Estado</th></tr>
                        </thead>
                        <tbody>
                        {pairing.staff.map(u => (
                            <tr key={u.id}>
                                <td>{u.name}<div className="uk-text-small uk-text-muted">{u.email}</div></td>
                                <td>{ROL[u.role] || u.role}</td>
                                <td>
                                    <select className="uk-select uk-form-small" value={u.ficharmePersonId || ''}
                                            onChange={e => emparejar(u.id, e.target.value)}>
                                        <option value="">— Sin emparejar —</option>
                                        {pairing.people
                                            .filter(p => !p.linked || p.person_id === u.ficharmePersonId)
                                            .map(p => <option key={p.person_id} value={p.person_id}>{p.name}{p.email ? ` (${p.email})` : ''}</option>)}
                                    </select>
                                    {u.suggestedPersonId && (
                                        <button className="uk-button uk-button-link uk-text-small" onClick={() => emparejar(u.id, u.suggestedPersonId)}>
                                            Emparejar con {nombrePersona(u.suggestedPersonId)} (mismo email)
                                        </button>
                                    )}
                                </td>
                                <td>
                                    {u.presence
                                        ? <>{ESTADO[u.presence.state] || u.presence.state}<div className="uk-text-small uk-text-muted">desde {hora(u.presence.since)}</div></>
                                        : <span className="uk-text-muted">—</span>}
                                </td>
                            </tr>
                        ))}
                        </tbody>
                    </table>
                )}
                <p className="uk-text-small uk-text-muted">
                    Quien no esté emparejado no se bloquea, porque no se sabe si ha fichado. Si alguien falta en la lista de Ficharme, dalo de alta allí.
                </p>
            </div>
        </div>
    );
}
