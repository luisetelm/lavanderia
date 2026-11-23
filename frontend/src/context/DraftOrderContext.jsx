import React, { createContext, useState, useEffect, useCallback, useMemo } from 'react';
import { fetchEffectivePrices, fetchActivePromotion } from '../api.js';
import { estadoPromocion, centimos } from '../utils/promocion.js';

export const DraftOrderContext = createContext(null);

const STORAGE_KEY = 'draftOrder';
const STORAGE_VERSION = 3; // Incrementar si cambia la estructura

const defaultState = {
    cart: [],              // [{ productId, quantity, name, basePrice, bigClientPrice }]
    selectedUser: null,    // { id, firstName, lastName, phone, email, isbigclient, discount, notifyChannel }
    clientPrices: {},      // precios pactados vigentes del cliente: { [productId]: { id, price, validTo, note } }
    clientPricesFor: null, // id del cliente al que pertenecen, para no aplicar los de otro
    quickClient: { firstName: '', lastName: '', phone: '', email: '' },
    fechaLimite: null,
    fechaManual: false,    // la fecha la eligió alguien; si no, sigue a la sugerida cuando esta cambia
    observaciones: '',
    sinSuplemento: false,  // quien pica el pedido exime el suplemento de urgencia
    paso: 'cliente',       // paso del TPV por pasos en el que va el pedido (utils/pasosTPV.js)
};

// El pedido en curso se guarda en localStorage para que sobreviva a un cierre
// del navegador o de la pestaña (en sessionStorage se perdía con la pestaña, y
// eso obligaba a picarlo otra vez con el cliente esperando). Es el TPV de la
// tienda: un solo pedido en curso por equipo.
const storage = {
    get() { try { return localStorage.getItem(STORAGE_KEY); } catch { return null; } },
    set(v) { try { localStorage.setItem(STORAGE_KEY, v); } catch { /* sin almacenamiento: se sigue en memoria */ } },
    remove() { try { localStorage.removeItem(STORAGE_KEY); } catch { /* nada */ } },
};

function loadFromStorage() {
    try {
        let raw = storage.get();
        if (!raw) {
            // Borrador de antes del cambio, guardado por pestaña: se recupera una vez
            raw = sessionStorage.getItem(STORAGE_KEY);
            if (raw) sessionStorage.removeItem(STORAGE_KEY);
        }
        if (!raw) return null;
        const parsed = JSON.parse(raw);

        // Si la versión no coincide, descartar datos legacy
        if (parsed._v !== STORAGE_VERSION) {
            storage.remove();
            return null;
        }

        // Si no tiene cart como array, descartar
        if (!Array.isArray(parsed.cart)) {
            storage.remove();
            return null;
        }

        const qc = parsed.quickClient
            ? { ...defaultState.quickClient, ...parsed.quickClient }
            : { ...defaultState.quickClient };

        const result = { ...defaultState, ...parsed };
        result.cart = parsed.cart.map((c, i) => ({
            ...c,
            lineId: c.lineId || `${c.productId}_restored_${i}`,
            notes: c.notes || '',
            photos: c.photos || [],
            optionalStepIds: c.optionalStepIds || [],
            // Las opciones de itinerario sí se guardan: de ellas salen los extras
            availableOptionalSteps: (c.itineraryOptions || []).find(o => o.id === c.itineraryId)?.optionalSteps || [],
        }));
        result.quickClient = qc;
        // Borradores de antes de fechaManual: una fecha ya puesta se respeta
        result.fechaManual = parsed.fechaManual ?? Boolean(parsed.fechaLimite);
        return result;
    } catch {
        storage.remove();
        return null;
    }
}

// Itinerarios entre los que se puede elegir para la prenda: el del producto
// (por defecto) y sus alternativos (sql/037). null si sólo tiene uno.
function opcionesItinerario(product) {
    const alts = product.altItineraries || [];
    if (!product.itinerary || alts.length === 0) return null;
    return [product.itinerary, ...alts].map(it => ({
        id: it.id,
        name: it.name,
        optionalSteps: (it.steps || []).map(s => ({ id: s.id, stepKey: s.stepKey, stepLabel: s.stepLabel })),
    }));
}

export function DraftOrderProvider({ children, token }) {
    const [state, setState] = useState(() => loadFromStorage() || { ...defaultState, quickClient: { ...defaultState.quickClient } });
    const [bannerHeight, setBannerHeight] = useState(0);
    // Lo que el calendario de entregas sabe hoy: fecha sugerida y % de suplemento
    // por adelantarla. No se persiste: lo vuelve a mandar el servidor al cargar.
    // urgency: { pctPerDay, maxPct }; daysAheadByDate: días laborables que adelanta cada fecha cargada
    const [calendarInfo, setCalendarInfo] = useState({ suggestedDate: null, urgency: { pctPerDay: 0, maxPct: 0 }, daysAheadByDate: {} });

    // Promoción vigente (sql/041). No se persiste: se pide al cargar y cada vez
    // que empieza un pedido, porque el TPV pasa días abierto y la promoción
    // puede empezar o cambiar entretanto.
    const [promoVigente, setPromoVigente] = useState(null);
    const hayCarrito = (state.cart || []).length > 0;
    useEffect(() => {
        if (!token) return undefined;
        let vigente = true;
        fetchActivePromotion(token)
            .then((r) => { if (vigente) setPromoVigente(r?.promocion || null); })
            .catch((e) => {
                // Sin ella el carrito enseña la tarifa; el backend la aplica igualmente.
                console.warn('No se pudo cargar la promoción vigente', e);
            });
        return () => { vigente = false; };
    }, [token, hayCarrito]);

    // Persistir (excluyendo fotos dataUrl — demasiado grandes)
    useEffect(() => {
        const hasData = (state.cart || []).length > 0 || state.selectedUser || state.quickClient?.firstName;
        if (hasData) {
            const stripped = {
                ...state,
                cart: state.cart.map(c => ({ ...c, photos: [], availableOptionalSteps: undefined })),
                _v: STORAGE_VERSION,
            };
            storage.set(JSON.stringify(stripped));
        } else {
            storage.remove();
        }
    }, [state]);

    /* ── Acciones del carrito ── */

    const addToCart = useCallback((product) => {
        // Determinar pasos opcionales del itinerario del producto
        const optionalSteps = product.itinerary?.steps?.filter(s => s.isOptional) || [];

        setState(prev => {
            // Nunca fusionar: cada prenda siempre crea una línea individual
            // para que pueda tener su propio color, notas y fotos
            return {
                ...prev,
                cart: [...prev.cart, {
                    lineId: `${product.id}_${Date.now()}`,
                    productId: product.id,
                    quantity: 1,
                    name: product.name,
                    type: product.type || 'service',
                    basePrice: Number(product.basePrice),
                    bigClientPrice: product.bigClientPrice ? Number(product.bigClientPrice) : 0,
                    countsForLoad: product.countsForLoad !== false, // base del suplemento de urgencia
                    notes: '',
                    photos: [],
                    color: null,
                    optionalStepIds: [],
                    availableOptionalSteps: optionalSteps,
                    itineraryId: product.itineraryId || null,
                    itineraryOptions: opcionesItinerario(product),
                }],
            };
        });
    }, []);

    const updateQuantity = useCallback((lineId, newQty) => {
        setState(prev => ({
            ...prev,
            cart: newQty <= 0
                ? prev.cart.filter(c => c.lineId !== lineId)
                : prev.cart.map(c => c.lineId === lineId ? { ...c, quantity: newQty } : c),
        }));
    }, []);

    const removeFromCart = useCallback((lineId) => {
        setState(prev => ({ ...prev, cart: prev.cart.filter(c => c.lineId !== lineId) }));
    }, []);

    // Prenda fuera de catálogo: nombre y precio libres sobre un producto genérico
    // (utils/fueraCatalogo.js). El precio va como precio manual de la línea.
    const addCustomToCart = useCallback((product, { nombre, precio }) => {
        const optionalSteps = product.itinerary?.steps?.filter(s => s.isOptional) || [];
        setState(prev => ({
            ...prev,
            cart: [...prev.cart, {
                lineId: `${product.id}_${Date.now()}`,
                productId: product.id,
                quantity: 1,
                name: nombre,
                nombreLibre: nombre,
                fueraCatalogo: product.sku,
                precioManual: Number(precio),
                motivoPrecio: null,
                type: product.type || 'service',
                basePrice: Number(precio),
                bigClientPrice: 0,
                countsForLoad: true,
                notes: '',
                photos: [],
                color: null,
                optionalStepIds: [],
                availableOptionalSteps: optionalSteps,
                itineraryId: product.itineraryId || null,
                itineraryOptions: opcionesItinerario(product),
            }],
        }));
    }, []);

    // Precio ajustado de una prenda (un traje muy sucio): precio por unidad y
    // motivo. null quita el ajuste. En una prenda fuera de catálogo cambia su
    // precio (y, con nombre, su nombre); ahí el motivo no hace falta.
    const setLinePrice = useCallback((lineId, precio, motivo = null, nombre = null) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c => {
                if (c.lineId !== lineId) return c;
                if (c.fueraCatalogo) {
                    const n = (nombre ?? c.nombreLibre ?? '').trim() || c.nombreLibre;
                    return { ...c, precioManual: Number(precio), basePrice: Number(precio), nombreLibre: n, name: n };
                }
                return precio === null
                    ? { ...c, precioManual: null, motivoPrecio: null }
                    : { ...c, precioManual: Number(precio), motivoPrecio: motivo };
            }),
        }));
    }, []);

    /* ── Acciones del cliente ── */

    const setSelectedUser = useCallback((user) => {
        setState(prev => {
            // Los precios pactados son del cliente: al cambiar de cliente se
            // descartan y el efecto de abajo pide los del nuevo.
            const mismoCliente = (user?.id ?? null) === (prev.selectedUser?.id ?? null);
            return {
                ...prev,
                selectedUser: user,
                quickClient: user ? { firstName: '', lastName: '', phone: '', email: '' } : prev.quickClient,
                clientPrices: mismoCliente ? prev.clientPrices : {},
                clientPricesFor: mismoCliente ? prev.clientPricesFor : null,
                // Con el cliente elegido (en el TPV, o al llegar con «Nuevo pedido»
                // desde su ficha o el chat) el TPV por pasos sigue con las prendas
                paso: user && prev.paso === 'cliente' ? 'prendas' : prev.paso,
            };
        });
    }, []);

    // Precios pactados del cliente seleccionado. Se piden aquí y no en el TPV
    // porque el borrador también puede nacer desde el chat; al recargar la
    // página se refrescan los que hubiera guardados.
    const selectedClientId = state.selectedUser?.id ?? null;
    useEffect(() => {
        if (!token || !selectedClientId) return undefined;
        let vigente = true;
        fetchEffectivePrices(token, selectedClientId)
            .then((precios) => {
                if (!vigente) return;
                setState(prev => (prev.selectedUser?.id === selectedClientId
                    ? { ...prev, clientPrices: precios || {}, clientPricesFor: selectedClientId }
                    : prev));
            })
            .catch((e) => {
                // Sin ellos el carrito enseña la tarifa normal; el backend cobra igualmente el pactado.
                console.warn('No se pudieron cargar los precios pactados del cliente', e);
            });
        return () => { vigente = false; };
    }, [token, selectedClientId]);

    const setQuickClient = useCallback((fields) => {
        setState(prev => ({
            ...prev,
            quickClient: { ...prev.quickClient, ...fields },
            selectedUser: null,
            clientPrices: {},
            clientPricesFor: null,
        }));
    }, []);

    /* ── Acciones del pedido ── */

    // { manual: false } cuando la pone el calendario (la sugerida): así puede
    // seguir a la sugerida si esta cambia al añadir prendas. Cualquier otra
    // fecha se da por elegida y ya no se mueve sola.
    const setFechaLimite = useCallback((date, { manual = true } = {}) => {
        setState(prev => ({ ...prev, fechaLimite: date, fechaManual: date ? manual : false }));
    }, []);

    const setObservaciones = useCallback((text) => {
        setState(prev => ({ ...prev, observaciones: text }));
    }, []);

    const setSinSuplemento = useCallback((valor) => {
        setState(prev => ({ ...prev, sinSuplemento: !!valor }));
    }, []);

    const setPaso = useCallback((paso) => {
        setState(prev => ({ ...prev, paso }));
    }, []);

    const clearDraft = useCallback(() => {
        setState({ ...defaultState, quickClient: { ...defaultState.quickClient } });
        storage.remove();
    }, []);

    /* ── Notas y fotos por línea ── */

    const updateLineNotes = useCallback((lineId, notes) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c => c.lineId === lineId ? { ...c, notes } : c),
        }));
    }, []);

    const addLinePhoto = useCallback((lineId, dataUrl) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c =>
                c.lineId === lineId ? { ...c, photos: [...(c.photos || []), dataUrl] } : c
            ),
        }));
    }, []);

    const removeLinePhoto = useCallback((lineId, photoIndex) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c =>
                c.lineId === lineId
                    ? { ...c, photos: (c.photos || []).filter((_, i) => i !== photoIndex) }
                    : c
            ),
        }));
    }, []);

    // Elegir el itinerario de una prenda (según tejido o manchas). Los extras
    // son los del itinerario elegido, así que se vacían.
    const setLineItinerary = useCallback((lineId, itineraryId) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c => {
                if (c.lineId !== lineId) return c;
                const opcion = (c.itineraryOptions || []).find(o => o.id === itineraryId);
                if (!opcion) return c;
                return { ...c, itineraryId, optionalStepIds: [], availableOptionalSteps: opcion.optionalSteps };
            }),
        }));
    }, []);

    // Toggle un paso opcional para una línea
    const toggleOptionalStep = useCallback((lineId, stepId) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c => {
                if (c.lineId !== lineId) return c;
                const ids = c.optionalStepIds || [];
                const has = ids.includes(stepId);
                return { ...c, optionalStepIds: has ? ids.filter(id => id !== stepId) : [...ids, stepId] };
            }),
        }));
    }, []);

    // Establecer color de prenda
    const setLineColor = useCallback((lineId, color) => {
        setState(prev => ({
            ...prev,
            cart: prev.cart.map(c => c.lineId === lineId ? { ...c, color } : c),
        }));
    }, []);

    // Desglosar una línea con qty > 1 en líneas individuales
    const splitLine = useCallback((lineId) => {
        setState(prev => {
            const line = prev.cart.find(c => c.lineId === lineId);
            if (!line || line.quantity <= 1) return prev;

            const newLines = [];
            for (let i = 0; i < line.quantity; i++) {
                newLines.push({
                    ...line,
                    lineId: `${line.productId}_${Date.now()}_${i}`,
                    quantity: 1,
                    notes: i === 0 ? line.notes : '',
                    photos: i === 0 ? (line.photos || []) : [],
                    optionalStepIds: [...(line.optionalStepIds || [])],
                    availableOptionalSteps: line.availableOptionalSteps || [],
                });
            }
            return {
                ...prev,
                cart: prev.cart.flatMap(c => c.lineId === lineId ? newLines : [c]),
            };
        });
    }, []);

    /* ── Valores computados ── */

    // Precio pactado vigente del cliente para un producto, o null si no hay.
    const agreedPriceFor = useCallback((productId) => {
        const user = state.selectedUser;
        if (!user || state.clientPricesFor !== user.id) return null;
        const pactado = state.clientPrices?.[productId];
        return pactado ? Number(pactado.price) : null;
    }, [state.selectedUser, state.clientPrices, state.clientPricesFor]);

    // Promoción para este pedido: cuántas prendas entran, qué % les toca y
    // cuánto falta para el tramo siguiente (utils/promocion.js). null si no hay
    // promoción o al cliente no le corresponde.
    const promocion = useMemo(
        () => estadoPromocion(promoVigente, state.cart, state.selectedUser, (id) => agreedPriceFor(id) !== null),
        [promoVigente, state.cart, state.selectedUser, agreedPriceFor]
    );

    // % de la promoción que se aplica a una línea (0 si no entra o si el
    // descuento del cliente es igual o mayor: no se acumulan, gana el mayor).
    const promoPctFor = useCallback(
        (item) => (promocion && promocion.entra(item) ? promocion.pctAplicado : 0),
        [promocion]
    );

    // Replica la regla del backend (utils/precioLinea.js y utils/promociones.js)
    // sólo para mostrar importes; el precio que se guarda lo calcula siempre el
    // backend. { sinPromo: true } da el precio que tendría sin la promoción.
    const getPriceForItem = useCallback((item, { sinPromo = false } = {}) => {
        // Precio puesto a mano (ajustado o fuera de catálogo): es el final.
        if (item.precioManual !== null && item.precioManual !== undefined) return Number(item.precioManual);
        // El precio pactado es el precio final: sin descuento del cliente.
        const pactado = agreedPriceFor(item.productId);
        if (pactado !== null) return pactado;

        const user = state.selectedUser;
        const isbigclient = user?.isbigclient;
        const discountPct = Number(user?.discount || 0);

        let price = (isbigclient && item.bigClientPrice && item.bigClientPrice > 0)
            ? Number(item.bigClientPrice)
            : Number(item.basePrice);

        // Promoción: sobre la tarifa, en vez del descuento del cliente
        const promoPct = sinPromo ? 0 : promoPctFor(item);
        if (promoPct > 0) return centimos(price * (1 - promoPct / 100));

        if (!isNaN(discountPct) && discountPct > 0) {
            const factor = Math.max(0, Math.min(100, discountPct));
            price = price * (1 - factor / 100);
        }
        return price;
    }, [state.selectedUser, agreedPriceFor, promoPctFor]);

    const total = useMemo(() =>
        (state.cart || []).reduce((sum, item) => sum + getPriceForItem(item) * item.quantity, 0),
        [state.cart, getPriceForItem]
    );

    const itemCount = useMemo(() =>
        (state.cart || []).reduce((sum, c) => sum + c.quantity, 0),
        [state.cart]
    );

    // Suplemento de urgencia: si la entrega es anterior a la fecha sugerida,
    // % sobre las prendas que computan en la carga (lo externo no se acelera).
    // Es sólo una previsión; el importe que vale lo calcula el backend al crear
    // el pedido (POST /api/orders), con la misma regla.
    // Por tramos: % por cada día laborable adelantado, con tope. Los días los
    // cuenta el servidor para las fechas cargadas en el calendario; para otra
    // fecha se aproxima contando de lunes a viernes.
    // Los grandes clientes tienen días fijos de recogida y entrega: nunca lo pagan.
    const suplementoUrgencia = useMemo(() => {
        const { suggestedDate, urgency, daysAheadByDate } = calendarInfo;
        const pctPerDay = Number(urgency?.pctPerDay) || 0;
        const maxPct = Number(urgency?.maxPct) || 0;
        const adelantada = !!(state.fechaLimite && suggestedDate && state.fechaLimite < suggestedDate);
        const granCliente = !!state.selectedUser?.isbigclient;
        const vacio = { adelantada, granCliente, dias: 0, pct: 0, pctPerDay, maxPct, importe: 0, aplicado: false };
        if (!adelantada || !(pctPerDay > 0)) return vacio;
        let dias = daysAheadByDate?.[state.fechaLimite];
        if (dias == null) {
            dias = 0;
            const d = new Date(`${state.fechaLimite}T12:00:00Z`);
            const fin = new Date(`${suggestedDate}T12:00:00Z`);
            for (d.setUTCDate(d.getUTCDate() + 1); d <= fin; d.setUTCDate(d.getUTCDate() + 1)) {
                if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) dias++;
            }
        }
        const pct = maxPct > 0 ? Math.min(pctPerDay * dias, maxPct) : pctPerDay * dias;
        if (!(pct > 0)) return vacio;
        const base = (state.cart || []).reduce((sum, item) =>
            sum + (item.countsForLoad === false ? 0 : getPriceForItem(item) * item.quantity), 0);
        const importe = Math.round(base * pct) / 100;
        return { adelantada, granCliente, dias, pct, pctPerDay, maxPct, importe, aplicado: importe > 0 && !granCliente && !state.sinSuplemento };
    }, [calendarInfo, state.fechaLimite, state.cart, state.sinSuplemento, state.selectedUser, getPriceForItem]);

    const totalConSuplemento = useMemo(() =>
        total + (suplementoUrgencia.aplicado ? suplementoUrgencia.importe : 0),
        [total, suplementoUrgencia]
    );

    const clientName = useMemo(() => {
        if (state.selectedUser) {
            return `${state.selectedUser.firstName || ''} ${state.selectedUser.lastName || ''}`.trim();
        }
        if (state.quickClient?.firstName || state.quickClient?.lastName) {
            return `${state.quickClient.firstName} ${state.quickClient.lastName}`.trim();
        }
        return null;
    }, [state.selectedUser, state.quickClient]);

    const discount = useMemo(() => Number(state.selectedUser?.discount || 0), [state.selectedUser]);

    const isActive = (state.cart || []).length > 0;

    const value = useMemo(() => ({
        cart: state.cart,
        selectedUser: state.selectedUser,
        quickClient: state.quickClient,
        fechaLimite: state.fechaLimite,
        fechaManual: state.fechaManual,
        observaciones: state.observaciones,
        sinSuplemento: state.sinSuplemento,
        paso: state.paso,
        addToCart, updateQuantity, removeFromCart, addCustomToCart, setLinePrice,
        setSelectedUser, setQuickClient,
        setFechaLimite, setObservaciones, setSinSuplemento, setPaso,
        clearDraft,
        updateLineNotes, addLinePhoto, removeLinePhoto, splitLine,
        toggleOptionalStep, setLineItinerary, setLineColor,
        getPriceForItem, agreedPriceFor, promocion, promoPctFor,
        total, itemCount, clientName, discount, isActive,
        calendarInfo, setCalendarInfo, suplementoUrgencia, totalConSuplemento,
        bannerHeight, setBannerHeight,
    }), [state, addToCart, updateQuantity, removeFromCart, addCustomToCart, setLinePrice, setSelectedUser, setQuickClient,
        setFechaLimite, setObservaciones, setSinSuplemento, setPaso, clearDraft,
        updateLineNotes, addLinePhoto, removeLinePhoto, splitLine,
        toggleOptionalStep, setLineItinerary, setLineColor,
        getPriceForItem, agreedPriceFor, promocion, promoPctFor, total, itemCount, clientName, discount, isActive,
        calendarInfo, suplementoUrgencia, totalConSuplemento, bannerHeight]);

    return (
        <DraftOrderContext.Provider value={value}>
            {children}
        </DraftOrderContext.Provider>
    );
}

