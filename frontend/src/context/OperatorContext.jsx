import React, {createContext, useCallback, useContext, useEffect, useRef, useState} from 'react';
import {OPERADOR_KEY, fetchFicharmeOperators, fetchFicharmeStatus, operadorGuardado} from '../api.js';

// Quién atiende en este equipo y si ha fichado en Ficharme (backend/src/services/ficharme.js).
//
// El operador ({ id, name, selectedAt }) vive en localStorage y api.js lo manda como
// X-Operator-Id en cada petición: el backend lo pone como autor de lo que se haga. En la cuenta
// compartida del mostrador es obligatorio elegirlo (status.operatorRequired).
//
// Se consulta el estado cada 30 s. Si quien atiende ficha la salida o la pausa después de
// haberse elegido, deja de atender: el siguiente tiene que tocar su nombre.

const OperatorContext = createContext(null);
const POLL_MS = 30 * 1000;

export function OperatorProvider({token, children}) {
    const [operator, setOperatorState] = useState(operadorGuardado);
    const [status, setStatus] = useState(null);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [operators, setOperators] = useState([]);
    const [blockMessage, setBlockMessage] = useState(null);
    const operatorRef = useRef(operator);
    operatorRef.current = operator;

    const setOperator = useCallback((op) => {
        if (op) localStorage.setItem(OPERADOR_KEY, JSON.stringify(op));
        else localStorage.removeItem(OPERADOR_KEY);
        setOperatorState(op);
    }, []);

    const refresh = useCallback(async () => {
        if (!token) return;
        try {
            const s = await fetchFicharmeStatus(token);
            const op = operatorRef.current;
            // El operador guardado ya no vale (baja, o es la propia cuenta compartida).
            if (op && (!s.operator || s.operator.id !== op.id)) {
                setOperator(null);
            } else if (op && s.operator?.presence) {
                // Ha fichado la salida o la pausa después de elegirse: deja de atender.
                const {state, since} = s.operator.presence;
                if (state !== 'working' && since && new Date(since) > new Date(op.selectedAt)) {
                    setOperator(null);
                }
            }
            setStatus(s);
            if (s.operator?.presence?.state === 'working') setBlockMessage(null);
        } catch {
            // Sin conexión o sin la tabla aún: no se molesta a nadie.
        }
    }, [token, setOperator]);

    useEffect(() => {
        refresh();
        const t = setInterval(refresh, POLL_MS);
        const onFocus = () => refresh();
        window.addEventListener('focus', onFocus);
        return () => {
            clearInterval(t);
            window.removeEventListener('focus', onFocus);
        };
    }, [refresh, operator?.id]);

    // 428 / 423 desde cualquier petición (api.js).
    useEffect(() => {
        const onBlock = (e) => {
            const detail = e.detail || {};
            if (detail.code === 'OPERATOR_REQUIRED') setPickerOpen(true);
            setBlockMessage(detail.error || null);
            refresh();
        };
        window.addEventListener('ficharme-bloqueo', onBlock);
        return () => window.removeEventListener('ficharme-bloqueo', onBlock);
    }, [refresh]);

    const openPicker = useCallback(async () => {
        setPickerOpen(true);
        try {
            setOperators(await fetchFicharmeOperators(token));
        } catch {
            setOperators([]);
        }
    }, [token]);

    // En la cuenta compartida, sin nadie atendiendo, el selector sale solo.
    const mustPick = Boolean(status?.operatorRequired) && !operator;
    useEffect(() => {
        if (mustPick) openPicker();
    }, [mustPick, openPicker]);

    const choose = useCallback((op) => {
        setOperator({id: op.id, name: op.name, selectedAt: new Date().toISOString()});
        setPickerOpen(false);
        setBlockMessage(null);
    }, [setOperator]);

    const value = {
        operator, status, operators, pickerOpen, mustPick, blockMessage,
        openPicker, closePicker: () => setPickerOpen(false), choose, refresh,
        clearOperator: () => setOperator(null),
    };
    return <OperatorContext.Provider value={value}>{children}</OperatorContext.Provider>;
}

export function useOperator() {
    return useContext(OperatorContext);
}
