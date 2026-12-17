// Ficharme: quién atiende en el mostrador y si ha fichado (services/ficharme.js, sql/043).

import {
    ficharmeWebUrl, blockingActive, configured, displayName, fetchPeople, fresh, getSettings,
    getStaff, handleWebhook, invalidateCache, saveSettings, sync, verifySignature,
} from '../services/ficharme.js';

const presenceOf = (u) => u.ficharmePersonId
    ? { state: u.presence?.state || 'off', since: u.presence?.since || null }
    : null; // sin emparejar: no se sabe

function soloAdmin(req, reply) {
    if (req.user?.role !== 'admin') {
        reply.code(403).send({ error: 'Sólo administración' });
        return false;
    }
    return true;
}

export default async function ficharmeRoutes(fastify) {
    const prisma = fastify.prisma;

    // Estado para el frontend (se consulta cada 30 s): modo, si hoy se bloquea y el estado de
    // quien atiende (X-Operator-Id) o, si no hay, de la cuenta con la que se entró.
    fastify.get('/status', async (req) => {
        const settings = await getSettings(prisma);
        const staff = await getStaff(prisma);
        const actor = staff.get(req.user.userId);
        return {
            configured: configured(),
            mode: settings.mode,
            blockFrom: settings.blockFrom,
            blocking: configured() && blockingActive(settings),
            fresh: fresh(settings),
            lastSync: settings.lastSync,
            ficharmeUrl: ficharmeWebUrl(),
            sharedLogin: Boolean(req.user.sharedLogin),
            operatorRequired: Boolean(req.user.sharedLogin) && settings.mode !== 'off',
            operator: actor && !actor.sharedLogin ? {
                id: actor.id,
                name: displayName(actor),
                role: actor.role,
                linked: Boolean(actor.ficharmePersonId),
                presence: presenceOf(actor),
            } : null,
        };
    });

    // Personal para elegir quién atiende, con su estado en Ficharme.
    fastify.get('/operators', async () => {
        const staff = await getStaff(prisma);
        return [...staff.values()]
            .filter(u => !u.sharedLogin)
            .map(u => ({ id: u.id, name: displayName(u), role: u.role, linked: Boolean(u.ficharmePersonId), presence: presenceOf(u) }));
    });

    // ─── Administración ───────────────────────────────────────────────────────

    fastify.put('/settings', async (req, reply) => {
        if (!soloAdmin(req, reply)) return;
        try {
            await saveSettings(prisma, { mode: req.body?.mode, blockFrom: req.body?.blockFrom });
        } catch (e) {
            return reply.code(400).send({ error: e.message });
        }
        return getSettings(prisma);
    });

    fastify.post('/sync', async (req, reply) => {
        if (!soloAdmin(req, reply)) return;
        try {
            return await sync(prisma);
        } catch (e) {
            req.log.error(e, '[Ficharme] sincronización manual');
            return reply.code(502).send({ error: `No se pudo hablar con Ficharme: ${e.message}` });
        }
    });

    // Emparejamiento: el personal de la app con las personas de Ficharme. Propone por email
    // a quien aún no está emparejado.
    fastify.get('/pairing', async (req, reply) => {
        if (!soloAdmin(req, reply)) return;
        let people;
        try {
            people = await fetchPeople();
        } catch (e) {
            return reply.code(502).send({ error: `No se pudo hablar con Ficharme: ${e.message}` });
        }
        const staff = [...(await getStaff(prisma)).values()].filter(u => !u.sharedLogin);
        const taken = new Set(staff.map(u => u.ficharmePersonId).filter(Boolean));
        const norm = (s) => (s || '').trim().toLowerCase();
        return {
            people: people.map(p => ({ ...p, linked: taken.has(p.person_id) })),
            staff: staff.map(u => {
                const suggested = !u.ficharmePersonId && u.email
                    ? people.find(p => !taken.has(p.person_id) && norm(p.email) === norm(u.email))
                    : null;
                return {
                    id: u.id, name: displayName(u), email: u.email, role: u.role,
                    ficharmePersonId: u.ficharmePersonId,
                    suggestedPersonId: suggested?.person_id || null,
                    presence: presenceOf(u),
                };
            }),
        };
    });

    fastify.put('/pairing/:userId', async (req, reply) => {
        if (!soloAdmin(req, reply)) return;
        const userId = Number(req.params.userId);
        const personId = req.body?.personId || null;
        if (personId && !/^[0-9a-f-]{36}$/i.test(personId)) return reply.code(400).send({ error: 'personId no válido' });
        try {
            await prisma.$transaction([
                prisma.staffPresence.deleteMany({ where: { userId } }),
                prisma.user.update({ where: { id: userId }, data: { ficharmePersonId: personId } }),
            ]);
        } catch (e) {
            if (e.code === 'P2002') return reply.code(409).send({ error: 'Esa persona de Ficharme ya está emparejada con otro usuario' });
            throw e;
        }
        invalidateCache();
        // Traer ya su estado, sin esperar al siguiente aviso.
        if (personId) await sync(prisma).catch(e => req.log.warn(e, '[Ficharme] sync tras emparejar'));
        return { ok: true };
    });
}

/**
 * El webhook de Ficharme: sin JWT y con el cuerpo en bruto para comprobar la firma.
 */
export async function ficharmeWebhookRoutes(fastify) {
    const prisma = fastify.prisma;

    fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => done(null, body));

    fastify.post('/webhook', async (req, reply) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
        if (!verifySignature(raw, req.headers['fichar-signature'])) {
            return reply.code(401).send({ error: 'Firma no válida' });
        }
        let payload;
        try {
            payload = JSON.parse(raw.toString('utf8'));
        } catch {
            return reply.code(400).send({ error: 'JSON no válido' });
        }
        try {
            const nuevo = await handleWebhook(prisma, payload);
            return { ok: true, duplicate: !nuevo };
        } catch (e) {
            req.log.error(e, '[Ficharme] webhook');
            return reply.code(500).send({ error: 'Error procesando el aviso' });
        }
    });
}
