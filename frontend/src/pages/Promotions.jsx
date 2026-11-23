import React, {useEffect, useMemo, useState} from 'react';
import {fetchProducts, fetchPromotions, savePromotion, deletePromotion} from '../api.js';
import PageToolbar from '../components/PageToolbar.jsx';
import {formatEUR} from '../utils/format.js';
import {confirmar, avisar} from '../utils/dialogo.js';
import {porcentajeDeTramo} from '../utils/promocion.js';
import './Promotions.css';

// Promociones por tramos (sql/041, docs/promociones.md).
//
// Se eligen los productos, las fechas y los tramos (1 prenda = 10 %, 2 = 15 %,
// 3 o más = 20 %) y, mientras está vigente, cada pedido que se pica lleva el
// descuento solo. La regla la aplica el backend (utils/promociones.js); aquí
// sólo se gestionan. Sólo administración.

const ESTADOS = {
    vigente: {texto: 'Vigente', cls: 'uk-label-success'},
    futura: {texto: 'Próxima', cls: 'uk-label-warning'},
    finalizada: {texto: 'Finalizada', cls: 'promo-label-off'},
    pausada: {texto: 'Pausada', cls: 'promo-label-off'},
};

const TRAMOS_POR_DEFECTO = [{min: 1, pct: 10}, {min: 2, pct: 15}, {min: 3, pct: 20}];

const hoyLocal = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const fechaCorta = (s) => (s ? s.split('-').reverse().join('/') : '');
const leerNumero = (v) => Number(String(v).replace(',', '.'));

const formVacio = () => ({
    id: null, name: '', startsOn: hoyLocal(), endsOn: hoyLocal(), active: true,
    tiers: TRAMOS_POR_DEFECTO.map(t => ({...t})), countMode: 'units', includeBigClients: false, productIds: [],
});

const resumenTramos = (tiers) => tiers.map((t, i) =>
    `${t.min}${i === tiers.length - 1 ? ' o más' : ''}: −${t.pct} %`).join(' · ');

export default function Promotions({token}) {
    const [promos, setPromos] = useState([]);
    const [productos, setProductos] = useState([]);
    const [cargando, setCargando] = useState(true);
    const [error, setError] = useState('');
    const [form, setForm] = useState(null); // null = sin formulario abierto
    const [guardando, setGuardando] = useState(false);
    const [buscar, setBuscar] = useState('');
    const [soloElegidos, setSoloElegidos] = useState(false);

    const cargar = async () => {
        try {
            const res = await fetchPromotions(token);
            setPromos(res?.promociones || []);
        } catch (e) {
            setError(e.error || 'No se pudieron cargar las promociones.');
        } finally {
            setCargando(false);
        }
    };

    useEffect(() => {
        cargar();
        fetchProducts(token)
            .then((p) => setProductos((Array.isArray(p) ? p : []).slice().sort((a, b) => a.name.localeCompare(b.name, 'es'))))
            .catch(() => setError('No se pudo cargar el catálogo de productos.'));
    }, [token]);

    const set = (k, v) => setForm((f) => ({...f, [k]: v}));
    const abrir = (p) => {
        setError('');
        setBuscar('');
        setSoloElegidos(false);
        setForm(p ? {
            id: p.id, name: p.name, startsOn: p.startsOn, endsOn: p.endsOn, active: p.active,
            tiers: p.tiers.map(t => ({...t})), countMode: p.countMode, includeBigClients: p.includeBigClients,
            productIds: [...p.productIds],
        } : formVacio());
    };

    /* ── Tramos ── */
    const setTramo = (i, k, v) => setForm((f) => ({...f, tiers: f.tiers.map((t, j) => (j === i ? {...t, [k]: v} : t))}));
    const quitarTramo = (i) => setForm((f) => ({...f, tiers: f.tiers.filter((_, j) => j !== i)}));
    const anadirTramo = () => setForm((f) => {
        const ultimo = f.tiers[f.tiers.length - 1];
        return {...f, tiers: [...f.tiers, {min: (Number(ultimo?.min) || 0) + 1, pct: ''}]};
    });

    /* ── Productos ── */
    const elegidos = useMemo(() => new Set(form?.productIds || []), [form?.productIds]);
    const visibles = useMemo(() => {
        const q = buscar.trim().toLowerCase();
        return productos.filter((p) => (!q || p.name.toLowerCase().includes(q) || (p.category?.name || '').toLowerCase().includes(q))
            && (!soloElegidos || elegidos.has(p.id)));
    }, [productos, buscar, soloElegidos, elegidos]);

    const alternar = (id) => setForm((f) => ({
        ...f, productIds: f.productIds.includes(id) ? f.productIds.filter((x) => x !== id) : [...f.productIds, id],
    }));
    const marcarVisibles = (marcar) => setForm((f) => {
        const ids = new Set(f.productIds);
        visibles.forEach((p) => (marcar ? ids.add(p.id) : ids.delete(p.id)));
        return {...f, productIds: [...ids]};
    });

    // Ejemplo con los tramos del formulario, para comprobar de un vistazo que es lo que se quiere
    const tramosForm = (form?.tiers || []).map((t) => ({min: Number(t.min), pct: leerNumero(t.pct)}));
    const tramosOk = tramosForm.length > 0 && tramosForm.every((t) => Number.isInteger(t.min) && t.min >= 1 && t.pct > 0 && t.pct <= 100)
        && new Set(tramosForm.map((t) => t.min)).size === tramosForm.length;
    const cosa = form?.countMode === 'products' ? ['producto distinto', 'productos distintos'] : ['prenda', 'prendas'];

    const guardar = async (e) => {
        e.preventDefault();
        setError('');
        if (!form.name.trim()) return setError('Ponle un nombre a la promoción.');
        if (form.endsOn < form.startsOn) return setError('La fecha de fin no puede ser anterior a la de inicio.');
        if (!tramosOk) return setError('Revisa los tramos: cada uno necesita un número de prendas distinto (1 o más) y un descuento entre 0 y 100 %.');
        if (!form.productIds.length && !(await confirmar(
            'No has elegido ningún producto: la promoción no descontará nada hasta que los elijas. ¿Guardar igualmente?',
            {textoConfirmar: 'Guardar'}))) return undefined;

        setGuardando(true);
        try {
            await savePromotion(token, {...form, name: form.name.trim(), tiers: tramosForm});
            avisar('Promoción guardada.', 'success');
            setForm(null);
            await cargar();
        } catch (err) {
            setError(err.error || 'No se pudo guardar la promoción.');
        } finally {
            setGuardando(false);
        }
        return undefined;
    };

    const borrar = async (p) => {
        if (!(await confirmar(
            `¿Borrar la promoción «${p.name}»? Los pedidos ya hechos conservan su precio.`,
            {textoConfirmar: 'Borrar'}))) return;
        try {
            await deletePromotion(token, p.id);
            if (form?.id === p.id) setForm(null);
            await cargar();
        } catch (err) {
            setError(err.error || 'No se pudo borrar la promoción.');
        }
    };

    return (
        <div>
            <PageToolbar title="Promociones" actions={
                !form && <button type="button" className="uk-button uk-button-primary uk-button-small" onClick={() => abrir(null)}>
                    <span uk-icon="icon: plus; ratio: 0.7"></span> Nueva promoción
                </button>
            }/>

            {error && <div className="uk-alert-danger" uk-alert="true"><p>{error}</p></div>}

            {form && (
                <form className="uk-card uk-card-default uk-card-body uk-margin-bottom promo-form" onSubmit={guardar}>
                    <h3 className="promo-h">{form.id ? 'Cambiar promoción' : 'Nueva promoción'}</h3>

                    <div className="promo-row">
                        <label className="promo-field promo-grow">
                            <span>Nombre (sale en el ticket)</span>
                            <input className="uk-input uk-form-small" maxLength={80} value={form.name}
                                   placeholder="Black Friday" onChange={(e) => set('name', e.target.value)}/>
                        </label>
                        <label className="promo-field">
                            <span>Desde</span>
                            <input type="date" className="uk-input uk-form-small" value={form.startsOn}
                                   onChange={(e) => set('startsOn', e.target.value)}/>
                        </label>
                        <label className="promo-field">
                            <span>Hasta (incluido)</span>
                            <input type="date" className="uk-input uk-form-small" value={form.endsOn} min={form.startsOn}
                                   onChange={(e) => set('endsOn', e.target.value)}/>
                        </label>
                        <label className="promo-check">
                            <input type="checkbox" className="uk-checkbox" checked={form.active}
                                   onChange={(e) => set('active', e.target.checked)}/> Activa
                        </label>
                    </div>

                    <div className="promo-cols">
                        <fieldset className="promo-box">
                            <legend>Descuento por tramos</legend>
                            <div className="promo-field">
                                <span>Qué se cuenta</span>
                                <select className="uk-select uk-form-small" value={form.countMode}
                                        onChange={(e) => set('countMode', e.target.value)}>
                                    <option value="units">Prendas (2 camisas cuentan 2)</option>
                                    <option value="products">Productos distintos (2 camisas cuentan 1)</option>
                                </select>
                            </div>
                            {form.tiers.map((t, i) => (
                                <div key={i} className="promo-tier">
                                    <span>Con</span>
                                    <input type="number" min="1" step="1" className="uk-input uk-form-small" value={t.min}
                                           aria-label="Número de prendas" onChange={(e) => setTramo(i, 'min', e.target.value)}/>
                                    <span>{i === form.tiers.length - 1 ? 'o más:' : ':'}</span>
                                    <input type="number" min="1" max="100" step="any" className="uk-input uk-form-small" value={t.pct}
                                           aria-label="Descuento en %" onChange={(e) => setTramo(i, 'pct', e.target.value)}/>
                                    <span>%</span>
                                    {form.tiers.length > 1 && (
                                        <button type="button" className="uk-button uk-button-link promo-x" aria-label="Quitar tramo"
                                                onClick={() => quitarTramo(i)}>×</button>
                                    )}
                                </div>
                            ))}
                            <button type="button" className="uk-button uk-button-link promo-add" onClick={anadirTramo}>+ Añadir tramo</button>
                            {tramosOk && (
                                <p className="promo-hint">
                                    {[1, 2, 3, 4].map((n) => `${n} ${cosa[n === 1 ? 0 : 1]}: ${porcentajeDeTramo(tramosForm, n) ? `−${porcentajeDeTramo(tramosForm, n)} %` : 'sin descuento'}`).join(' · ')}
                                </p>
                            )}
                            <label className="promo-check">
                                <input type="checkbox" className="uk-checkbox" checked={form.includeBigClients}
                                       onChange={(e) => set('includeBigClients', e.target.checked)}/>
                                {' '}También a grandes clientes (sobre su tarifa)
                            </label>
                            <p className="promo-hint">
                                El descuento se aplica sólo a las prendas de los productos elegidos. No entra en precios
                                pactados, precios cambiados a mano ni prendas fuera de catálogo, y no se suma al descuento
                                del cliente: se aplica el mayor de los dos.
                            </p>
                        </fieldset>

                        <fieldset className="promo-box promo-grow">
                            <legend>Productos en promoción ({form.productIds.length})</legend>
                            <div className="promo-row">
                                <input className="uk-input uk-form-small promo-grow" placeholder="Buscar producto o categoría…"
                                       aria-label="Buscar producto" value={buscar} onChange={(e) => setBuscar(e.target.value)}/>
                                <label className="promo-check">
                                    <input type="checkbox" className="uk-checkbox" checked={soloElegidos}
                                           onChange={(e) => setSoloElegidos(e.target.checked)}/> Sólo los elegidos
                                </label>
                                <button type="button" className="uk-button uk-button-default uk-button-small"
                                        onClick={() => marcarVisibles(true)}>Marcar los {visibles.length}</button>
                                <button type="button" className="uk-button uk-button-default uk-button-small"
                                        onClick={() => marcarVisibles(false)}>Quitar</button>
                            </div>
                            <div className="promo-products">
                                {visibles.map((p) => (
                                    <label key={p.id} className={`promo-product ${elegidos.has(p.id) ? 'is-on' : ''}`}>
                                        <input type="checkbox" className="uk-checkbox" checked={elegidos.has(p.id)}
                                               onChange={() => alternar(p.id)}/>
                                        <span className="promo-product-name">{p.name}</span>
                                        <span className="promo-product-price">{formatEUR(p.basePrice)}</span>
                                    </label>
                                ))}
                                {!visibles.length && <div className="promo-hint">No hay productos con ese criterio.</div>}
                            </div>
                        </fieldset>
                    </div>

                    <div className="promo-actions">
                        <button type="submit" className="uk-button uk-button-primary uk-button-small" disabled={guardando}>
                            {guardando ? 'Guardando…' : 'Guardar'}
                        </button>
                        <button type="button" className="uk-button uk-button-default uk-button-small" onClick={() => setForm(null)}>Cancelar</button>
                    </div>
                </form>
            )}

            <div className="uk-card uk-card-default uk-card-body">
                {cargando ? (
                    <div className="uk-text-center uk-padding"><div uk-spinner="ratio: 1"></div></div>
                ) : !promos.length ? (
                    <p className="promo-hint">Aún no hay promociones.</p>
                ) : (
                    <div className="uk-overflow-auto">
                        <table className="uk-table uk-table-divider uk-table-small uk-table-middle">
                            <thead>
                            <tr>
                                <th>Promoción</th><th>Fechas</th><th>Tramos</th><th>Productos</th>
                                <th className="uk-text-right">Pedidos</th><th className="uk-text-right">Vendido</th>
                                <th className="uk-text-right">Descontado</th><th></th>
                            </tr>
                            </thead>
                            <tbody>
                            {promos.map((p) => (
                                <tr key={p.id}>
                                    <td>
                                        <strong>{p.name}</strong>{' '}
                                        <span className={`uk-label ${ESTADOS[p.estado]?.cls || ''}`}>{ESTADOS[p.estado]?.texto || p.estado}</span>
                                    </td>
                                    <td>{fechaCorta(p.startsOn)} – {fechaCorta(p.endsOn)}</td>
                                    <td>{resumenTramos(p.tiers)}<div className="promo-hint">por {p.countMode === 'products' ? 'productos distintos' : 'prendas'}</div></td>
                                    <td>{p.productIds.length
                                        ? p.productIds.length
                                        : <span className="promo-warn">Ninguno: no descuenta nada</span>}</td>
                                    <td className="uk-text-right">{p.uso.pedidos}</td>
                                    <td className="uk-text-right">{formatEUR(p.uso.vendido)}</td>
                                    <td className="uk-text-right">{formatEUR(p.uso.ahorro)}</td>
                                    <td className="uk-text-right uk-text-nowrap">
                                        <button type="button" className="uk-button uk-button-default uk-button-small" onClick={() => abrir(p)}>Cambiar</button>{' '}
                                        <button type="button" className="uk-button uk-button-danger uk-button-small" onClick={() => borrar(p)}>Borrar</button>
                                    </td>
                                </tr>
                            ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
}
