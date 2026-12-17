// Conexión con Ficharme, el registro de jornada (sql/043, routes/ficharme.js).
//
// Ficharme manda un webhook firmado cada vez que alguien ficha o se le corrige un fichaje, y
// la app pregunta además cada 3 minutos (cron en server.js) por si se pierde alguno. El estado
// de cada persona queda en staff_presence.
//
// Con eso:
//   - En la cuenta compartida del mostrador (User.sharedLogin) hay que elegir quién atiende:
//     el frontend manda X-Operator-Id y el preHandler de server.js pone a esa persona como
//     autora de lo que se haga (req.user.userId), dejando la cuenta en req.user.loginUserId.
//   - Si quien atiende no ha fichado, el frontend avisa; y con el bloqueo activo
//     (ficharme_mode = 'bloqueo', o 'aviso' a partir de ficharme_block_from) no se puede
//     escribir nada salvo lo de la lista blanca: gate() responde 428 o 423.
//   - Si los datos de Ficharme no están al día (más de STALE_MS sin sincronizar), no se
//     bloquea nunca: una caída de Ficharme no puede parar la tienda.

import crypto from 'node:crypto';

const API_URL = () => (process.env.FICHARME_API_URL || '').replace(/\/+$/, '');
const API_TOKEN = () => process.env.FICHARME_API_TOKEN || '';
const WEBHOOK_SECRET = () => process.env.FICHARME_WEBHOOK_SECRET || '';

// Función y no constante: los imports se evalúan antes de dotenv.config() en server.js.
export const ficharmeWebUrl = () => process.env.FICHARME_WEB_URL || 'https://ficharme.es/fichar';

export const STAFF_ROLES = ['admin', 'cashier', 'worker'];
const STALE_MS = 10 * 60 * 1000;
const CACHE_MS = 15 * 1000;
const SIGNATURE_TOLERANCE_S = 5 * 60;

// Rutas que se pueden usar sin haber fichado: entrar, elegir quién atiende, imprimir (la cola
// la confirma el equipo de la impresora) y QZ.
const WHITELIST = ['/api/auth/', '/api/ficharme/', '/api/print-jobs', '/api/qz/', '/api/notifications'];

export function configured() {
    return Boolean(API_URL() && API_TOKEN());
}

// ─── API de Ficharme ────────────────────────────────────────────────────────────

async function api(path) {
    if (!configured()) throw new Error('Ficharme no está configurado (FICHARME_API_URL, FICHARME_API_TOKEN)');
    const res = await fetch(`${API_URL()}/api/v1${path}`, {
        headers: { Authorization: `Bearer ${API_TOKEN()}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Ficharme respondió ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()).data;
}

/** Las personas en activo de Ficharme: [{ person_id, name, email }]. */
export const fetchPeople = () => api('/people');

/** Quién trabaja ahora: [{ person_id, name, state, since }]. */
export const fetchPresence = () => api('/company/presence');

// ─── Firma del webhook ──────────────────────────────────────────────────────────

/**
 * Comprueba `Fichar-Signature: t=<unix>,v1=<hex>` = HMAC-SHA256(secreto, "<t>.<cuerpo>").
 * Rechaza firmas de hace más de 5 minutos para que no se pueda repetir un aviso viejo.
 */
export function verifySignature(rawBody, header, secret = WEBHOOK_SECRET(), nowS = Math.floor(Date.now() / 1000)) {
    if (!secret || !header) return false;
    const parts = Object.fromEntries(String(header).split(',').map(p => p.trim().split('=')));
    const t = Number(parts.t);
    const v1 = parts.v1;
    if (!Number.isFinite(t) || !/^[0-9a-f]{64}$/.test(v1 || '')) return false;
    if (Math.abs(nowS - t) > SIGNATURE_TOLERANCE_S) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(v1, 'hex'));
}

// ─── Ajustes ────────────────────────────────────────────────────────────────────

let settingsCache = null; // { at, value }

async function readSetting(prisma, key) {
    const row = await prisma.appSettings.findUnique({ where: { key } });
    return row?.value ?? null;
}

async function writeSetting(prisma, key, value) {
    await prisma.appSettings.upsert({ where: { key }, update: { value }, create: { key, value } });
}

/** { mode: 'off'|'aviso'|'bloqueo', blockFrom: 'YYYY-MM-DD'|null, lastSync: Date|null } */
export async function getSettings(prisma) {
    if (settingsCache && Date.now() - settingsCache.at < CACHE_MS) return settingsCache.value;
    const [mode, blockFrom, lastSync] = await Promise.all([
        readSetting(prisma, 'ficharme_mode'),
        readSetting(prisma, 'ficharme_block_from'),
        readSetting(prisma, 'ficharme_last_sync'),
    ]);
    const value = {
        mode: ['off', 'aviso', 'bloqueo'].includes(mode) ? mode : 'off',
        blockFrom: /^\d{4}-\d{2}-\d{2}$/.test(blockFrom || '') ? blockFrom : null,
        lastSync: lastSync ? new Date(lastSync) : null,
    };
    settingsCache = { at: Date.now(), value };
    return value;
}

export async function saveSettings(prisma, { mode, blockFrom }) {
    if (mode !== undefined) {
        if (!['off', 'aviso', 'bloqueo'].includes(mode)) throw new Error('Modo no válido');
        await writeSetting(prisma, 'ficharme_mode', mode);
    }
    if (blockFrom !== undefined) {
        if (blockFrom !== '' && blockFrom !== null && !/^\d{4}-\d{2}-\d{2}$/.test(blockFrom)) throw new Error('Fecha no válida');
        await writeSetting(prisma, 'ficharme_block_from', blockFrom || '');
    }
    settingsCache = null;
}

const FMT_MADRID = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' });
const todayMadrid = (now = new Date()) => FMT_MADRID.format(now);

/** ¿Se bloquea hoy a quien no ha fichado? */
export function blockingActive(settings, now = new Date()) {
    if (settings.mode === 'bloqueo') return true;
    return settings.mode === 'aviso' && Boolean(settings.blockFrom) && todayMadrid(now) >= settings.blockFrom;
}

/** Los datos de Ficharme están al día (se ha sincronizado o recibido un aviso hace poco). */
export function fresh(settings, now = Date.now()) {
    return Boolean(settings.lastSync) && now - settings.lastSync.getTime() < STALE_MS;
}

async function markSynced(prisma) {
    await writeSetting(prisma, 'ficharme_last_sync', new Date().toISOString());
    settingsCache = null;
}

// ─── Presencia ──────────────────────────────────────────────────────────────────

let staffCache = null; // { at, byId: Map<id, {id, firstName, lastName, alias, role, sharedLogin, ficharmePersonId, presence}> }

export function invalidateCache() {
    staffCache = null;
}

/** El personal activo con su presencia, en caché unos segundos (se consulta en cada petición). */
export async function getStaff(prisma) {
    if (staffCache && Date.now() - staffCache.at < CACHE_MS) return staffCache.byId;
    const users = await prisma.user.findMany({
        where: { role: { in: STAFF_ROLES }, isActive: true },
        select: {
            id: true, firstName: true, lastName: true, alias: true, role: true, email: true,
            sharedLogin: true, ficharmePersonId: true,
            presence: { select: { state: true, since: true, syncedAt: true } },
        },
        orderBy: [{ firstName: 'asc' }],
    });
    const byId = new Map(users.map(u => [u.id, u]));
    staffCache = { at: Date.now(), byId };
    return byId;
}

/**
 * Guarda el estado de las personas que vienen de Ficharme (por webhook o al sincronizar).
 * `rows`: [{ person_id, state, since }]. Devuelve cuántas se han aplicado.
 */
export async function applyPresence(prisma, rows, source) {
    const ids = rows.map(r => r.person_id).filter(Boolean);
    if (ids.length === 0) return 0;
    const users = await prisma.user.findMany({
        where: { ficharmePersonId: { in: ids } },
        select: { id: true, ficharmePersonId: true },
    });
    const byPerson = new Map(users.map(u => [u.ficharmePersonId, u.id]));
    const now = new Date();
    let applied = 0;
    for (const r of rows) {
        const userId = byPerson.get(r.person_id);
        if (!userId) continue;
        const state = ['working', 'on_break', 'off'].includes(r.state) ? r.state : 'off';
        const since = r.since ? new Date(r.since) : null;
        await prisma.staffPresence.upsert({
            where: { userId },
            update: { state, since, syncedAt: now, source },
            create: { userId, state, since, syncedAt: now, source },
        });
        applied++;
    }
    invalidateCache();
    return applied;
}

/**
 * Pregunta a Ficharme quién trabaja y lo guarda. Quien está emparejado pero ya no sale en
 * Ficharme (baja) queda sin fichar.
 */
export async function sync(prisma) {
    const rows = await fetchPresence();
    const applied = await applyPresence(prisma, rows, 'sync');
    const seen = rows.map(r => r.person_id);
    await prisma.staffPresence.updateMany({
        where: { user: { ficharmePersonId: { notIn: seen.length ? seen : ['00000000-0000-0000-0000-000000000000'] } } },
        data: { state: 'off', since: null, syncedAt: new Date(), source: 'sync' },
    });
    await markSynced(prisma);
    invalidateCache();
    return { applied, total: rows.length };
}

/** Procesa un webhook ya verificado. Devuelve false si ya se había procesado. */
export async function handleWebhook(prisma, payload) {
    if (!payload?.id) throw new Error('Aviso sin id');
    try {
        await prisma.ficharmeEvent.create({ data: { id: payload.id } });
    } catch (e) {
        if (e.code === 'P2002') return false; // repetido
        throw e;
    }
    if (payload.type === 'presence.changed' && payload.data) {
        await applyPresence(prisma, [payload.data], 'webhook');
    }
    await markSynced(prisma);
    return true;
}

// ─── Quién atiende y bloqueo ───────────────────────────────────────────────────

export function displayName(u) {
    return u.alias || `${u.firstName || ''} ${u.lastName || ''}`.trim();
}

/**
 * Lee X-Operator-Id y, si es personal activo (y no la cuenta compartida), lo pone como autor
 * de la petición. Las rutas de /api/auth siguen viendo la cuenta con la que se entró (para
 * que /auth/me no devuelva al operador).
 */
export async function resolveOperator(prisma, request, loginUser) {
    request.user.loginUserId = request.user.userId;
    request.user.sharedLogin = Boolean(loginUser.sharedLogin);
    const header = request.headers['x-operator-id'];
    if (!header || request.url.startsWith('/api/auth/')) return;
    const id = Number(header);
    if (!Number.isInteger(id)) return;
    const staff = await getStaff(prisma);
    const op = staff.get(id);
    if (!op || op.sharedLogin) return;
    request.user.operatorId = op.id;
    request.user.operatorRole = op.role;
    request.user.userId = op.id;
}

/**
 * ¿Se deja pasar la petición? Devuelve null si sí, o { status, body } si no.
 */
export async function gate(prisma, request) {
    const method = request.raw.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
    if (WHITELIST.some(p => request.url.startsWith(p))) return null;
    if (!configured()) return null;

    const settings = await getSettings(prisma);
    if (!blockingActive(settings) || !fresh(settings)) return null;

    const u = request.user;
    if (u.role === 'admin' || u.operatorRole === 'admin') return null;
    if (u.sharedLogin && !u.operatorId) {
        return { status: 428, body: { code: 'OPERATOR_REQUIRED', error: 'Elige quién está atendiendo antes de seguir' } };
    }

    const staff = await getStaff(prisma);
    const actor = staff.get(u.userId);
    // Sin emparejar con Ficharme no se sabe si ha fichado: no se bloquea (se ve en Ajustes).
    if (!actor || !actor.ficharmePersonId) return null;
    if (actor.presence?.state === 'working') return null;

    const name = displayName(actor);
    return {
        status: 423,
        body: {
            code: 'NOT_CLOCKED_IN',
            error: actor.presence?.state === 'on_break'
                ? `${name}, estás en pausa en Ficharme. Ficha la vuelta para seguir.`
                : `${name}, ficha la entrada en Ficharme para seguir.`,
            ficharmeUrl: ficharmeWebUrl(),
        },
    };
}
