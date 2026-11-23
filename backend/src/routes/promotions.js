// backend/src/routes/promotions.js
//
// Promociones por tramos sobre productos seleccionados (sql/041_promociones.sql).
// La regla de cálculo vive en utils/promociones.js y la aplica
// utils/presupuesto.js al picar cada pedido; aquí sólo se gestionan.
//
// Consultar la vigente: cualquier empleado, porque el TPV la necesita para
// enseñar el descuento. Crear, cambiar y borrar: sólo administración.
//
// Vigencia por fechas, ambos días incluidos. Dos promociones activas no pueden
// coincidir en fechas: un pedido sólo lleva una.

import {hoy, fechaDb, fechaTexto} from '../utils/precioLinea.js';
import {promocionVigente, serializarPromocion, leerTramos, MODOS_CUENTA} from '../utils/promociones.js';

const ROLES_EMPLEADO = ['admin', 'cashier', 'worker'];

function errorHttp(statusCode, message) {
    const e = new Error(message);
    e.statusCode = statusCode;
    return e;
}

function fechaValida(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = fechaDb(s);
    return !isNaN(d.getTime()) && fechaTexto(d) === s;
}

const fechaEs = (s) => s.split('-').reverse().join('/');

function estado(p, h) {
    if (!p.active) return 'pausada';
    if (p.startsOn > h) return 'futura';
    if (p.endsOn < h) return 'finalizada';
    return 'vigente';
}

// Valida lo que llega del formulario. Lanza 400 con un mensaje que se puede enseñar tal cual.
function validar(body) {
    const name = String(body?.name || '').trim().slice(0, 80);
    if (!name) throw errorHttp(400, 'Ponle un nombre a la promoción.');
    const {startsOn, endsOn} = body;
    if (!fechaValida(startsOn)) throw errorHttp(400, 'La fecha de inicio no es válida.');
    if (!fechaValida(endsOn)) throw errorHttp(400, 'La fecha de fin no es válida.');
    if (endsOn < startsOn) throw errorHttp(400, 'La fecha de fin no puede ser anterior a la de inicio.');

    const crudos = Array.isArray(body.tiers) ? body.tiers : [];
    const tiers = leerTramos(crudos);
    if (!tiers.length || tiers.length !== crudos.length) {
        throw errorHttp(400, 'Cada tramo necesita un número de prendas (1 o más) y un descuento entre 0 y 100 %.');
    }
    if (tiers.length > 10) throw errorHttp(400, 'Como mucho 10 tramos.');
    if (new Set(tiers.map((t) => t.min)).size !== tiers.length) {
        throw errorHttp(400, 'Hay dos tramos con el mismo número de prendas.');
    }

    const countMode = MODOS_CUENTA.includes(body.countMode) ? body.countMode : 'units';
    const productIds = [...new Set((Array.isArray(body.productIds) ? body.productIds : []).map(Number))];
    if (productIds.some((id) => !Number.isInteger(id))) throw errorHttp(400, 'Hay un producto que no es válido.');

    return {
        name, startsOn, endsOn, tiers, countMode, productIds,
        active: body.active !== false,
        includeBigClients: body.includeBigClients === true,
    };
}

export default async function (fastify) {
    const prisma = fastify.prisma;

    const conErrores = (handler) => async (req, reply) => {
        try {
            return await handler(req, reply);
        } catch (e) {
            if (e.statusCode) return reply.status(e.statusCode).send({error: e.message});
            req.log.error(e);
            return reply.status(500).send({error: 'Error gestionando promociones'});
        }
    };

    const soloAdmin = (req) => {
        if (req.user?.role !== 'admin') throw errorHttp(403, 'Sólo administración puede gestionar promociones.');
    };

    // Los productos tienen que existir, y dos promociones activas no pueden coincidir.
    const comprobar = async (datos, idPropio = null) => {
        if (datos.productIds.length) {
            const n = await prisma.product.count({where: {id: {in: datos.productIds}}});
            if (n !== datos.productIds.length) throw errorHttp(400, 'Hay un producto que ya no existe. Recarga la página.');
        }
        if (!datos.active) return;
        const otra = await prisma.promotion.findFirst({
            where: {
                active: true,
                ...(idPropio ? {id: {not: idPropio}} : {}),
                startsOn: {lte: fechaDb(datos.endsOn)},
                endsOn: {gte: fechaDb(datos.startsOn)},
            },
        });
        if (otra) {
            throw errorHttp(409, `Coincide en fechas con «${otra.name}» (del ${fechaEs(fechaTexto(otra.startsOn))} al ${fechaEs(fechaTexto(otra.endsOn))}). Cambia las fechas o pausa una de las dos.`);
        }
    };

    const columnas = (d) => ({
        name: d.name,
        startsOn: fechaDb(d.startsOn),
        endsOn: fechaDb(d.endsOn),
        active: d.active,
        tiers: d.tiers,
        countMode: d.countMode,
        includeBigClients: d.includeBigClients,
    });

    // La que se aplica hoy, para que el TPV enseñe el descuento: { promocion } (null si no hay)
    fastify.get('/active', conErrores(async (req) => {
        if (!ROLES_EMPLEADO.includes(req.user?.role)) throw errorHttp(403, 'No autorizado.');
        return {promocion: await promocionVigente(prisma)};
    }));

    // Todas, con su estado y lo que llevan vendido.
    fastify.get('/', conErrores(async (req) => {
        soloAdmin(req);
        const h = hoy();
        const [filas, uso] = await Promise.all([
            prisma.promotion.findMany({include: {products: true}, orderBy: [{startsOn: 'desc'}, {id: 'desc'}]}),
            // Pedidos y ahorro por promoción (líneas no anuladas de pedidos no cancelados)
            prisma.$queryRaw`
                SELECT l.promotion_id                                             AS id,
                       COUNT(DISTINCT l."orderId")::int                           AS pedidos,
                       COALESCE(SUM(l.quantity), 0)::int                          AS prendas,
                       COALESCE(SUM(l."totalPrice"), 0)::float                    AS vendido,
                       COALESCE(SUM((l.price_original - l."unitPrice") * l.quantity), 0)::float AS ahorro
                FROM "OrderLine" l
                JOIN "Order" o ON o.id = l."orderId"
                WHERE l.promotion_id IS NOT NULL AND l."voidedAt" IS NULL AND o.status <> 'cancelled'
                GROUP BY l.promotion_id`,
        ]);
        const usoPorId = new Map(uso.map((u) => [u.id, u]));
        const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        return {
            hoy: h,
            promociones: filas.map((f) => {
                const p = serializarPromocion(f);
                const u = usoPorId.get(f.id);
                return {
                    ...p,
                    estado: estado(p, h),
                    uso: {pedidos: u?.pedidos || 0, prendas: u?.prendas || 0, vendido: r2(u?.vendido), ahorro: r2(u?.ahorro)},
                };
            }),
        };
    }));

    fastify.post('/', conErrores(async (req, reply) => {
        soloAdmin(req);
        const datos = validar(req.body);
        await comprobar(datos);
        const fila = await prisma.promotion.create({
            data: {
                ...columnas(datos),
                createdBy: req.user?.userId ?? null,
                products: {create: datos.productIds.map((productId) => ({productId}))},
            },
            include: {products: true},
        });
        return reply.status(201).send({promocion: serializarPromocion(fila)});
    }));

    fastify.put('/:id', conErrores(async (req) => {
        soloAdmin(req);
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || !(await prisma.promotion.findUnique({where: {id}}))) {
            throw errorHttp(404, 'Promoción no encontrada.');
        }
        const datos = validar(req.body);
        await comprobar(datos, id);
        const [, , fila] = await prisma.$transaction([
            prisma.promotionProduct.deleteMany({where: {promotionId: id}}),
            prisma.promotionProduct.createMany({data: datos.productIds.map((productId) => ({promotionId: id, productId}))}),
            prisma.promotion.update({where: {id}, data: columnas(datos), include: {products: true}}),
        ]);
        return {promocion: serializarPromocion(fila)};
    }));

    // Borrar no toca los pedidos ya hechos: conservan su precio y su nota.
    fastify.delete('/:id', conErrores(async (req) => {
        soloAdmin(req);
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) throw errorHttp(404, 'Promoción no encontrada.');
        await prisma.promotion.deleteMany({where: {id}});
        return {ok: true};
    }));
}
