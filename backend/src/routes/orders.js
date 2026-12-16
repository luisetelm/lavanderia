// backend/src/routes/orders.js
//import nextOrderNum from '../utils/generateOrderNum.js';
import {normalizePhone, isValidPhone, TELEFONO_AYUDA} from '../utils/validatePhone.js';
import {crearFactura, crearRectificativa, convertBigIntToString} from "./invoices.js";
import { sendCollectedNotification, sendReadyNotification } from '../services/notify.js';
import { facturaDe, facturaPendienteDe, facturaCobrada, avisoFacturaPendiente } from '../utils/facturaDe.js';
import { calcularLinea, preciosPactadosVigentes } from '../utils/precioLinea.js';
import { calcularPresupuesto } from '../utils/presupuesto.js';
import { getWorkCalendar, getDayInfo, nextWorkingDay, ymd, addDays, mondayOf } from '../utils/workCalendar.js';
import {
    cargaDelDia, reservasPorDia, leerCargaMaxima, sugerirFecha, pedidosPorDia, calcularFechaSugerida, cargaDeLineas,
    leerSuplementoUrgencia, productoSuplementoUrgencia, importeSuplementoUrgencia,
    diasLaborablesAdelantados, porcentajeUrgencia, topeDelDia,
} from '../utils/cargaTrabajo.js';
import jwt from 'jsonwebtoken';
import { codigoDelPedido, normalizarCodigo, esCodigoTicket } from '../utils/codigoTicket.js';
import fs from 'fs';
import path from 'path';

export default async function (fastify, opts) {
    const prisma = fastify.prisma;

    // Presupuesto: valora un pedido exactamente igual que POST / pero sin
    // guardar nada. Lo usa el conector MCP (herramienta presupuestar_pedido)
    // para enseñar el importe, el origen de cada precio y el suplemento de
    // urgencia antes de confirmar el alta.
    fastify.post('/quote', async (req, reply) => {
        const {clientId, lines, fechaLimite: fechaLimiteRaw, sinSuplemento} = req.body || {};
        let client = null;
        if (clientId) {
            client = await prisma.user.findUnique({where: {id: Number(clientId)}});
            if (!client) return reply.status(400).send({error: 'clientId inválido'});
        }
        try {
            const p = await calcularPresupuesto(prisma, {
                client, lines, fechaLimiteRaw: fechaLimiteRaw || null, sinSuplemento: sinSuplemento === true,
            });
            return reply.send({
                client: client ? {
                    id: client.id,
                    nombre: `${client.firstName || ''} ${client.lastName || ''}`.trim(),
                    isbigclient: client.isbigclient === true,
                    discount: Number(client.discount) || 0,
                } : null,
                lineas: p.lineas.map(l => ({...l, totalPrice: Math.round(l.totalPrice * 100) / 100})),
                total: Math.round(p.total * 100) / 100,
                fechaLimite: p.fechaLimite.toISOString().slice(0, 10),
                fechaLimiteElegida: p.fechaLimiteElegida,
                suplementoUrgencia: p.suplementoUrgencia,
                promocion: p.promocion,
            });
        } catch (e) {
            if (e.statusCode) return reply.status(e.statusCode).send({error: e.message});
            throw e;
        }
    });

    fastify.post('/', async (req, reply) => {
        const prisma = fastify.prisma;

        console.log('Entrando a /api/orders, body:', req.body, 'query:', req.query);
        console.log('Modelos Prisma:', {
            order: !!prisma.order, user: !!prisma.user, product: !!prisma.product,
        });


        const {
            clientId,
            clientFirstName,
            clientLastName,
            clientEmail,
            clientPhone,
            lines,
            observaciones,
            fechaLimite: fechaLimiteRaw,
            workerId,
        } = req.body;

        // Validaciones básicas similares a las que ya tienes
        let client = null;
        if (clientId) {
            client = await prisma.user.findUnique({where: {id: Number(clientId)}});
            if (!client) return reply.status(400).send({error: 'clientId inválido'});
            if (client.role === 'customer' && !client.phone) {
                return reply.status(400).send({error: 'El cliente debe tener teléfono'});
            }
        } else {
            if (!clientFirstName || !clientLastName) {
                return reply.status(400).send({error: 'clientFirstName y clientLastName son obligatorios'});
            }
            // Se guarda normalizado: 9 dígitos si es español, +código si es extranjero
            const telefono = normalizePhone(clientPhone);
            if (!telefono || !isValidPhone(telefono)) {
                return reply.status(400).send({error: `Teléfono no válido. ${TELEFONO_AYUDA}`});
            }

            // El teléfono es único: si ya hay un cliente con ese número, el pedido
            // es suyo (aunque se haya escrito como nuevo), y así no choca el alta.
            client = await prisma.user.findUnique({where: {phone: telefono}});
            if (client && clientEmail && !client.email) {
                client = await prisma.user.update({where: {id: client.id}, data: {email: clientEmail}});
            }
            if (!client) {
                try {
                    if (clientEmail) {
                        client = await prisma.user.upsert({
                            where: {email: clientEmail}, update: {
                                firstName: clientFirstName, lastName: clientLastName, phone: telefono, role: 'customer',
                            }, create: {
                                firstName: clientFirstName,
                                lastName: clientLastName,
                                email: clientEmail,
                                phone: telefono,
                                role: 'customer',
                                password: null,
                            },
                        });
                    } else {
                        client = await prisma.user.create({
                            data: {
                                firstName: clientFirstName,
                                lastName: clientLastName,
                                phone: telefono,
                                role: 'customer',
                                password: null,
                            },
                        });
                    }
                } catch (e) {
                    if (e?.code === 'P2002') {
                        return reply.status(400).send({error: 'Ya existe un cliente con ese teléfono o ese email. Búscalo con «Buscar cliente» en vez de darlo de alta.'});
                    }
                    throw e;
                }
            }
        }

        // Líneas valoradas, fecha límite y suplemento de urgencia: mismo cálculo
        // que devuelve POST /quote sin guardar (utils/presupuesto.js).
        let presupuesto;
        try {
            presupuesto = await calcularPresupuesto(prisma, {
                client, lines, fechaLimiteRaw, sinSuplemento: req.body.sinSuplemento === true,
            });
        } catch (e) {
            if (e.statusCode) return reply.status(e.statusCode).send({error: e.message});
            throw e;
        }
        const {lineCreates, total, fechaLimite} = presupuesto;

        // Notas y fotos de recepción, indexadas por posición de línea (el
        // suplemento de urgencia, si lo hay, va al final y no desplaza nada).
        const pendingAnnotations = []; // [{ lineIndex, notes, photos }]
        lines.forEach((l, lineIndex) => {
            const rawPhotos = l.photos || [];
            const rawNotes = (l.notes || '').trim();
            if (rawNotes || rawPhotos.length > 0) {
                pendingAnnotations.push({ lineIndex, notes: rawNotes, photos: rawPhotos });
            }
        });

        // Generar orderNum (usa tu helper correctamente con fastify)
        const orderNum = await nextOrderNum(prisma);


        // Crear pedido en estado pendiente (sin pago). Un pedido a 0 € (descuento
        // del 100 %, pedidos internos) nace cobrado con método 'none', como ya hace
        // PATCH /lines/:lineId cuando el total queda a 0: no hay nada que cobrar y
        // así no aparece como pendiente de cobro (sql/033 ajustó los anteriores).
        const gratuito = Number(total) <= 0;
        const order = await prisma.order.create({
            data: {
                orderNum,
                clientId: client.id,
                total,
                paid: gratuito,
                paymentMethod: gratuito ? 'none' : null,
                observaciones: observaciones || null,
                fechaLimite,
                lines: {create: lineCreates},
                workerId: workerId
            }, include: {
                lines: {
                    include: {product: { select: { id: true, name: true, serviceOptions: true, itineraryId: true } }},
                }, client: {
                    select: {
                        id: true, firstName: true, lastName: true, email: true, phone: true,
                    },
                },
            },
        });

        // Guardar anotaciones de recepción (notas + fotos) en annotations
        if (pendingAnnotations.length > 0) {
            const photosDir = path.join(process.cwd(), 'uploads', 'line-photos');
            if (!fs.existsSync(photosDir)) fs.mkdirSync(photosDir, { recursive: true });

            let userName = 'sistema';
            if (req.user?.userId) {
                const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { firstName: true, lastName: true } });
                if (u) userName = `${u.firstName || ''} ${u.lastName || ''}`.trim() || `user#${req.user.userId}`;
            }
            const now = new Date().toISOString();

            for (const pa of pendingAnnotations) {
                const line = order.lines[pa.lineIndex];
                if (!line) continue;

                const annotations = [];

                // Nota de recepción
                if (pa.notes) {
                    annotations.push({ type: 'note', text: pa.notes, at: now, by: userName, origin: 'receipt' });
                }

                // Fotos de recepción
                for (let pi = 0; pi < pa.photos.length; pi++) {
                    const dataUrl = pa.photos[pi];
                    if (!dataUrl || !dataUrl.startsWith('data:image')) continue;

                    const matches = dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
                    if (!matches) continue;

                    const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
                    const buffer = Buffer.from(matches[2], 'base64');
                    const filename = `${order.id}_${line.id}_${pi}.${ext}`;

                    fs.writeFileSync(path.join(photosDir, filename), buffer);
                    annotations.push({ type: 'photo', file: filename, at: now, by: userName, origin: 'receipt' });
                }

                if (annotations.length > 0) {
                    await prisma.orderLine.update({
                        where: { id: line.id },
                        data: { annotations: JSON.stringify(annotations) },
                    });
                    line.annotations = JSON.stringify(annotations);
                }
            }
        }

        // ─── Auto-crear pasos de tracking por cada línea ───
        // Usa el itinerario del producto si existe; si no, fallback al sistema legacy de serviceOptions
        try {
            for (let li = 0; li < order.lines.length; li++) {
                const line = order.lines[li];
                const product = line.product;

                // ── NUEVO SISTEMA: Itinerario ──
                // El de la prenda si ya lo tiene; si no, el del producto, que queda
                // guardado en la prenda para poder cambiarlo después (sql/036).
                // En el TPV se puede elegir otro (sql/037): sólo vale el del producto
                // o uno de sus alternativos activos.
                let elegido = Number(lines[li]?.itineraryId) || null;
                if (elegido && elegido !== product?.itineraryId) {
                    const alt = await prisma.productItinerary.findFirst({
                        where: { productId: line.productId, itineraryId: elegido, itinerary: { isActive: true } },
                    });
                    if (!alt) elegido = null;
                }
                const itineraryId = elegido || line.itineraryId || product?.itineraryId;
                if (itineraryId) {
                    if (line.itineraryId !== itineraryId) {
                        await prisma.orderLine.update({ where: { id: line.id }, data: { itineraryId } });
                    }
                    const itinerarySteps = await prisma.itineraryStep.findMany({
                        where: { itineraryId },
                        orderBy: { position: 'asc' }
                    });

                    // Obtener IDs de pasos opcionales seleccionados para esta línea
                    const rawLine = lines[li];
                    const selectedOptionalIds = rawLine?.optionalStepIds || [];

                    for (const iStep of itinerarySteps) {
                        // Saltar pasos opcionales no seleccionados
                        if (iStep.isOptional && !selectedOptionalIds.includes(iStep.id)) {
                            continue;
                        }

                        await prisma.orderLineStep.create({
                            data: {
                                orderLineId: line.id,
                                itineraryStepId: iStep.id,
                                status: 'pending',
                            }
                        }).catch(e => {
                            if (!e.code || e.code !== 'P2002') console.error('Error creando step (itinerary):', e);
                        });
                    }
                    continue; // Pasar a la siguiente línea
                }

                // ── LEGACY: serviceOptions + service_step_config ──
                const allStepConfigs = await prisma.serviceStepConfig.findMany({
                    orderBy: { position: 'asc' }
                });

                if (allStepConfigs.length === 0) continue;

                const serviceOptions = product?.serviceOptions
                    ? (typeof product.serviceOptions === 'string' ? JSON.parse(product.serviceOptions) : product.serviceOptions)
                    : {};

                const activeServices = Object.entries(serviceOptions)
                    .filter(([_, active]) => active)
                    .map(([svc]) => svc);

                if (activeServices.length === 0) continue;

                const GLOBAL_ORDER = {
                    recepcion: 10,
                    pretratamiento: 20,
                    lavado: 30,
                    limpieza_seco: 30,
                    secado: 40,
                    planchado: 50,
                    doblado: 60,
                    embolsado: 60,
                    envio_externo: 30,
                    recepcion_externo: 40,
                };

                const allRelevantSteps = [];
                for (const serviceType of activeServices) {
                    allRelevantSteps.push(...allStepConfigs.filter(sc => sc.serviceType === serviceType));
                }

                const seen = new Set();
                let mergedSteps = [];
                for (const step of allRelevantSteps) {
                    if (!seen.has(step.stepKey)) {
                        seen.add(step.stepKey);
                        mergedSteps.push(step);
                    }
                }

                if (seen.has('planchado') && seen.has('doblado')) {
                    mergedSteps = mergedSteps.filter(s => s.stepKey !== 'doblado');
                }

                mergedSteps.sort((a, b) =>
                    (GLOBAL_ORDER[a.stepKey] ?? 99) - (GLOBAL_ORDER[b.stepKey] ?? 99)
                );

                for (const stepConfig of mergedSteps) {
                    await prisma.orderLineStep.create({
                        data: {
                            orderLineId: line.id,
                            stepConfigId: stepConfig.id,
                            status: 'pending',
                        }
                    }).catch(e => {
                        if (!e.code || e.code !== 'P2002') console.error('Error creando step:', e);
                    });
                }
            }
        } catch (trackingErr) {
            console.error('Error creando tracking steps:', trackingErr);
        }

        // Serializar
        const serialized = {
            ...order, lines: order.lines.map((l) => ({
                id: l.id,
                productId: l.productId,
                variantId: l.variantId,
                quantity: l.quantity,
                unitPrice: l.unitPrice,
                totalPrice: l.totalPrice,
                color: l.color || null,
                annotations: l.annotations ? (typeof l.annotations === 'string' ? JSON.parse(l.annotations) : l.annotations) : [],
                productName: l.customName || l.product?.name || '',
                // Precio ajustado o de promoción (sql/035, sql/041): el ticket lo enseña
                priceOriginal: l.priceOriginal ?? null,
                priceNote: l.priceNote || null,
                promotionId: l.promotionId ?? null,
                // Igual que en GET /:id: el TPV recibe estos pedidos como
                // initialOrder, así que sin estos campos las líneas anuladas
                // parecerían activas (se podrían volver a anular, y no saldrían
                // tachadas).
                invoicedInId: l.invoicedInId != null ? String(l.invoicedInId) : null,
                voidedAt: l.voidedAt || null,
                voidReason: l.voidReason || null,
            })),
        };

        return reply.send(serialized);
    });

    // ─── POST /api/orders/bulk-status ── Cambiar el estado de varios pedidos a la vez ──
    // Mismas reglas que el cambio individual (PATCH /:id): un pedido sin cobrar no
    // se entrega salvo cobro aplazado (gran cliente o factura a fin de mes), y un
    // pedido cobrado no se anula. Los que no cumplen se omiten con su motivo, y el
    // resto cambia; no es todo o nada para que un pedido raro no frene a los demás.
    const ESTADOS_PEDIDO = ['pending', 'in_progress', 'ready', 'collected', 'cancelled'];
    fastify.post('/bulk-status', async (req, reply) => {
        const prisma = fastify.prisma;
        const {ids, status, sendSMS} = req.body || {};
        const orderIds = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
        if (!orderIds.length) return reply.status(400).send({error: 'Indica al menos un pedido.'});
        if (orderIds.length > 500) return reply.status(400).send({error: 'Como mucho 500 pedidos por tanda.'});
        if (!ESTADOS_PEDIDO.includes(status)) return reply.status(400).send({error: 'Estado no válido.'});

        const pedidos = await prisma.order.findMany({
            where: {id: {in: orderIds}},
            select: {
                id: true, orderNum: true, status: true, paid: true, total: true,
                client: {select: {phone: true, isbigclient: true, autoMonthlyInvoice: true}},
            },
        });
        const porId = new Map(pedidos.map(p => [p.id, p]));

        const cambiados = [];
        const omitidos = [];
        for (const id of orderIds) {
            const p = porId.get(id);
            if (!p) { omitidos.push({id, motivo: 'No existe'}); continue; }
            if (p.status === status) { omitidos.push({id, orderNum: p.orderNum, motivo: 'Ya estaba en ese estado'}); continue; }
            const cobroAplazado = !!p.client?.isbigclient || !!p.client?.autoMonthlyInvoice;
            if (status === 'collected' && !p.paid && Number(p.total) > 0 && !cobroAplazado) {
                omitidos.push({id, orderNum: p.orderNum, motivo: 'Sin cobrar'}); continue;
            }
            if (status === 'cancelled' && p.paid && Number(p.total) > 0) {
                omitidos.push({id, orderNum: p.orderNum, motivo: 'Está cobrado'}); continue;
            }
            const data = {status, updatedAt: new Date()};
            if (status === 'cancelled') data.total = 0;
            await prisma.order.update({where: {id}, data});
            cambiados.push({id, orderNum: p.orderNum, estadoAnterior: p.status});

            if (sendSMS && p.client?.phone) {
                try {
                    if (status === 'ready') await sendReadyNotification(prisma, id, sendSMS);
                    if (status === 'collected') await sendCollectedNotification(prisma, id, sendSMS);
                } catch (e) {
                    fastify.log.error({err: e, orderId: id}, 'bulk-status: no se pudo avisar al cliente');
                }
            }
        }

        return reply.send({status, cambiados, omitidos});
    });

    fastify.patch('/:id', async (req, reply) => {
        const prisma = fastify.prisma;
        const orderId = Number(req.params.id);
        const {status, observaciones, fechaLimite: fechaLimiteRaw, sendSMS, workerId, observacionesInternas} = req.body;


        const data = {};

        if (status) {
            // No permitir marcar como recogido si no está pagado (salvo pedidos de importe 0)
            if (status === 'collected') {
                // Un pedido sin cobrar no se entrega... salvo que el cliente sea gran
                // cliente (isbigclient) o pague con la factura de fin de mes
                // (autoMonthlyInvoice): puede llevárselo sin haber pagado y cobrarse
                // en el momento o más tarde.
                const currentOrder = await prisma.order.findUnique({
                    where: { id: orderId },
                    select: { paid: true, total: true, client: { select: { isbigclient: true, autoMonthlyInvoice: true } } },
                });
                const cobroAplazado = !!currentOrder?.client?.isbigclient || !!currentOrder?.client?.autoMonthlyInvoice;
                if (currentOrder && !currentOrder.paid && Number(currentOrder.total) > 0 && !cobroAplazado) {
                    return reply.status(400).send({ error: 'No se puede marcar como recogido un pedido que no ha sido cobrado. Cobra primero el pedido.' });
                }
            }

            data.status = status;
            data.updatedAt = new Date();


            if (status === 'cancelled') {
                data.total = 0;
            }

        } else {
            data.status = 'pending';
        }


        // observaciones es inmutable tras la creación (aparece en el ticket)
        if (observacionesInternas !== undefined) data.observacionesInternas = observacionesInternas;
        if (fechaLimiteRaw !== undefined) {
            const fechaLimite = new Date(fechaLimiteRaw);
            if (Number.isNaN(fechaLimite.getTime())) {
                return reply.status(400).send({error: 'Fecha límite no válida.'});
            }
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            if (fechaLimite < today) {
                return reply.status(400).send({error: 'La fecha límite no puede ser anterior a hoy.'});
            }
            const dayInfo = await getDayInfo(prisma, fechaLimiteRaw);
            if (dayInfo && !dayInfo.isWorking) {
                const motivo = dayInfo.label ? ` (${dayInfo.label})` : '';
                return reply.status(400).send({error: `La lavandería está cerrada ese día${motivo}. Elige otra fecha de entrega.`});
            }
            data.fechaLimite = fechaLimite;
        }

        if (workerId !== undefined) {
            // Convertir string vacío o null a null, sino convertir a número
            if (workerId === '' || workerId === null) {
                data.workerId = null;
            } else {
                const workerIdNum = Number(workerId);
                if (isNaN(workerIdNum)) {
                    return reply.status(400).send({error: 'workerId debe ser un número válido'});
                }
                data.workerId = workerIdNum;
            }
        }


        if (Object.keys(data).length === 0) {
            return reply.status(400).send({error: 'Nada para actualizar'});
        }

        const updated = await prisma.order.update({
            where: {id: orderId}, data, include: {
                lines: {
                    include: {product: true},
                }, client: {
                    select: {
                        id: true, firstName: true, lastName: true, email: true, phone: true, notifyChannel: true,
                    },
                },
            },
        });


        // Si se marca como ready, notificar al cliente
        if (status === 'ready' && updated.client?.phone && sendSMS) {
            await sendReadyNotification(prisma, updated.id, sendSMS);
        }

        if (status === 'collected' && updated.client?.phone && sendSMS) {
            await sendCollectedNotification(prisma, updated.id, sendSMS);
        }

        return reply.send(updated);
    });

    fastify.post('/:id/pay', async (req, reply) => {
        const prisma = fastify.prisma;
        const orderId = Number(req.params.id);
        // method: 'cash' | 'card' | 'mixed' (parte en efectivo y el resto con tarjeta).
        // En 'mixed', cashAmount es la parte que se queda en caja y receivedAmount
        // (opcional) lo que entrega el cliente en efectivo, para calcular la vuelta.
        const {method, receivedAmount, cashAmount} = req.body || {};
        const cent = (n) => Math.round(Number(n) * 100) / 100;

        try {
            const order = await prisma.order.findUnique({
                where: {id: orderId},
                include: {invoiceTickets: {include: {invoices: true}}}
            });
            if (!order) return reply.status(404).send({error: 'Pedido no encontrado'});

            if (order.paid) {
                return reply.status(400).send({error: 'Pedido ya está pagado'});
            }

            // Incluido en una factura normal sin cobrar: lo pendiente es la factura
            const facturaPendiente = facturaPendienteDe(order);
            if (facturaPendiente) {
                return reply.status(400).send({error: avisoFacturaPendiente(facturaPendiente)});
            }


            if (method !== 'cash' && method !== 'card' && method !== 'mixed') {
                return reply.status(400).send({error: 'Método de pago inválido'});
            }

            const total = cent(order.total);
            let change = 0;
            // Partes del cobro: una por método. Suman siempre el total del pedido.
            let partes = [{method: method === 'card' ? 'card_pos' : 'cash', amount: order.total}];
            if (method === 'mixed') {
                const efectivo = cent(parseFloat(cashAmount));
                const tarjeta = cent(total - efectivo);
                if (!Number.isFinite(efectivo) || efectivo <= 0 || tarjeta <= 0) {
                    return reply.status(400).send({error: 'En un cobro mixto la parte en efectivo debe ser mayor que 0 y menor que el total'});
                }
                const entregado = receivedAmount === undefined || receivedAmount === null || receivedAmount === ''
                    ? efectivo : cent(parseFloat(receivedAmount));
                if (!Number.isFinite(entregado) || entregado < efectivo) {
                    return reply.status(400).send({error: 'Cantidad recibida insuficiente para la parte en efectivo'});
                }
                change = cent(entregado - efectivo);
                partes = [{method: 'cash', amount: efectivo}, {method: 'card_pos', amount: tarjeta}];
            }
            if (method === 'cash') {
                if (receivedAmount === undefined) {
                    return reply.status(400).send({error: 'Debe indicar cantidad recibida para efectivo'});
                }
                const received = parseFloat(receivedAmount);
                if (isNaN(received) || received < order.total) {
                    return reply.status(400).send({error: 'Cantidad recibida insuficiente'});
                }
                change = received - order.total;
            }

            // Con parte en tarjeta se emite la factura simplificada, igual que al cobrar todo con tarjeta.
            // Si el pedido ya tiene factura (una simplificada emitida a mano, o un ajuste
            // posterior) no se emite otra: crearFactura lo rechazaría por estar ya facturado.
            if ((method === 'card' || method === 'mixed') && !facturaDe(order)) {
                await crearFactura(prisma, {orderIds: [orderId], type: 's'});
            }

            // Actualizar pedido + crear Payment en transacción
            const updated = await prisma.$transaction(async (tx) => {
                const updatedOrder = await tx.order.update({
                    where: {id: orderId},
                    data: {paymentMethod: method, paid: true},
                    include: {
                        lines: {include: {product: true}},
                        client: {
                            select: {id: true, firstName: true, lastName: true, email: true, phone: true},
                        },
                        invoiceTickets: {
                            include: {
                                invoices: true
                            }
                        },
                    },
                });

                // Crear Payment unificado: uno por cada parte del cobro
                for (const parte of partes) {
                    const sufijo = method !== 'mixed' ? ''
                        : parte.method === 'cash' ? ' (parte en efectivo)' : ' (parte con tarjeta)';
                    await tx.payment.create({
                        data: {
                            amount: parte.amount,
                            method: parte.method,
                            status: 'completed',
                            orderId: orderId,
                            clientId: order.clientId,
                            recordedBy: req.user?.userId || null,
                            note: `Pago pedido #${updatedOrder.orderNum}${sufijo}`,
                        }
                    });

                    // La parte en efectivo entra en caja en la misma transacción
                    if (parte.method === 'cash') {
                        await tx.cashMovement.create({
                            data: {
                                type: 'sale_cash_in',
                                amount: parte.amount,
                                note: `Pago pedido #${updatedOrder.orderNum || orderId}${sufijo}`,
                                orderid: orderId,
                                userid: req.user?.userId,
                            }
                        });
                    }
                }

                // Las facturas que el pedido ya tuviera sin cobrar quedan cobradas con él.
                // Aquí sólo llegan simplificadas (la del pedido y, si se ajustó después,
                // la de lo añadido): con una normal pendiente el cobro se rechaza arriba.
                const tickets = Array.isArray(order.invoiceTickets) ? order.invoiceTickets
                    : (order.invoiceTickets ? [order.invoiceTickets] : []);
                for (const t of tickets) {
                    const inv = t?.invoices;
                    if (inv && !inv.isRectifying && !facturaCobrada(inv)) {
                        await tx.invoices.update({
                            where: {id: inv.id},
                            data: {paid: true, paymentStatus: 'paid'}
                        });
                    }
                }

                return updatedOrder;
            });

            return reply.send({order: updated, change: method === 'card' ? 0 : change});
        } catch (err) {
            console.error('Error en /orders/:id/pay:', err);
            return reply
                .status(500)
                .send({error: 'Fallo interno al procesar el pago', details: err.message});
        }
    });

    fastify.get('/', async (req, reply) => {
        const prisma = fastify.prisma;
        const {q, status, workerId, sortBy = 'createdAt', sortOrder = 'desc', startDate, endDate, deliveryFrom, deliveryTo, page, size} = req.query || {};

        const where = {};

        // Uno o varios estados separados por coma (?status=pending,in_progress,ready)
        if (status && status !== 'all') {
            const estados = String(status).split(',').map(s => s.trim()).filter(Boolean);
            where.status = estados.length > 1 ? {in: estados} : estados[0];
        }

        // Rango de FECHA DE ENTREGA ('YYYY-MM-DD'), para la vista de Entregas.
        // fechaLimite se guarda a medianoche UTC (ver utils/cargaTrabajo.js).
        const esDia = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
        if (esDia(deliveryFrom) || esDia(deliveryTo)) {
            where.fechaLimite = {
                ...(esDia(deliveryFrom) ? {gte: new Date(`${deliveryFrom}T00:00:00.000Z`)} : {}),
                ...(esDia(deliveryTo) ? {lte: new Date(`${deliveryTo}T23:59:59.999Z`)} : {}),
            };
        }

        if (workerId) {
            where.workerId = parseInt(workerId);
        }

        if (startDate && endDate) {
            // Acepta tanto 'YYYY-MM-DD' como ISO completo. Si viene solo la fecha, normalizamos
            // al inicio/fin del día para que rangos como hoy/ayer (mismo día) devuelvan resultados.
            const onlyDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
            const startDateObj = onlyDate(startDate)
                ? new Date(`${startDate}T00:00:00.000`)
                : new Date(startDate);
            const endDateObj = onlyDate(endDate)
                ? new Date(`${endDate}T23:59:59.999`)
                : new Date(endDate);
            where.createdAt = {
                gte: startDateObj, lte: endDateObj,
            };
        }


        if (q && String(q).trim()) {
            const term = String(q).trim();
            // Las cifras buscan el número de pedido (TPV/2026/0123), nunca el
            // teléfono: con él, buscar "123" sacaba los pedidos de cualquier
            // cliente cuyo móvil tuviera esas cifras. El texto busca además el cliente.
            const esNumero = /^[\d\s/]+$/.test(term) || /^tpv\//i.test(term);
            where.OR = esNumero
                ? [{orderNum: {contains: term.replace(/\s/g, ''), mode: 'insensitive'}}]
                : [{orderNum: {contains: term, mode: 'insensitive'}}, {
                    client: {
                        OR: [
                            {firstName: {contains: term, mode: 'insensitive'}},
                            {lastName: {contains: term, mode: 'insensitive'}},
                            {alias: {contains: term, mode: 'insensitive'}},
                            {email: {contains: term, mode: 'insensitive'}},
                        ],
                    },
                }];
        }

        // Configurar ordenación
        const validSortFields = ['createdAt', 'fechaLimite', 'updatedAt'];
        const validSortOrders = ['asc', 'desc'];

        const orderByField = validSortFields.includes(sortBy) ? sortBy : 'createdAt';
        const orderByDirection = validSortOrders.includes(sortOrder) ? sortOrder : 'desc';

        // Paginación opt-in: solo si llega ?page. Si no, se devuelve el array completo (compatibilidad).
        const paginated = page !== undefined;
        const pageNum = Math.max(0, parseInt(page, 10) || 0);
        const pageSize = Math.min(100, Math.max(1, parseInt(size, 10) || 20));

        const include = {
            lines: {
                select: {
                    id: true,
                    productId: true,
                    variantId: true,
                    quantity: true,
                    unitPrice: true,
                    totalPrice: true,
                    annotations: true,
                    discount: true,
                    color: true,
                    // El TPV usa estos pedidos como initialOrder: sin estos
                    // campos, una línea anulada parecería activa y se podría
                    // intentar anular otra vez.
                    invoicedInId: true,
                    voidedAt: true,
                    voidReason: true,
                    // Prenda fuera de catálogo y precio ajustado (sql/035)
                    customName: true, priceOriginal: true, priceNote: true, promotionId: true,
                    itinerary: { select: { id: true, name: true } },
                    product: {
                        select: {id: true, name: true, basePrice: true, serviceOptions: true, labelCount: true, printWashLabel: true}
                    },
                    steps: {
                        include: {
                            stepConfig: true,
                            itineraryStep: true,
                            completedByUser: { select: { id: true, firstName: true } },
                            _count: { select: { repeats: true } },
                        },
                        orderBy: { id: 'asc' }
                    }
                }
            }, client: {
                select: {id: true, firstName: true, lastName: true, alias: true, phone: true, email: true, notifyChannel: true, isbigclient: true, autoMonthlyInvoice: true},
            }, notification: {
                select: {id: true, type: true, sentAt: true, status: true, content: true}
            }, invoiceTickets: {
                include: {
                    invoices: true
                }
            }, payments: {
                select: {id: true, amount: true, method: true, status: true, createdAt: true},
                orderBy: {createdAt: 'desc'}
            }
        };

        try {
            const [orders, total] = await Promise.all([
                prisma.order.findMany({
                    where,
                    include,
                    orderBy: {[orderByField]: orderByDirection},
                    ...(paginated ? {skip: pageNum * pageSize, take: pageSize} : {}),
                }),
                paginated ? prisma.order.count({where}) : Promise.resolve(null),
            ]);

            orders.forEach(order => {
                const inv = facturaDe(order);
                if (inv) {
                    order.factura = inv;
                }
                // Normalizar los pasos igual que en GET /:id para que el frontend
                // disponga de completedBy, stepLabel, position y durationMin en las listas.
                (order.lines || []).forEach(l => {
                    l.steps = (l.steps || []).map((s, idx) => {
                        const stepKey = s.stepConfig?.stepKey || s.itineraryStep?.stepKey;
                        const stepLabel = s.stepConfig?.stepLabel || s.itineraryStep?.stepLabel;
                        const position = s.stepConfig?.position ?? s.itineraryStep?.position;
                        const resourceKey = s.stepConfig?.resourceKey || s.itineraryStep?.resourceKey;
                        return {
                            ...s,
                            completedBy: s.completedByUser || null,
                            stepKey: stepKey || '?',
                            stepLabel: stepLabel || '?',
                            position: position ?? idx,
                            resourceKey: resourceKey || null,
                            durationMin: s.itineraryStep?.durationMin ?? s.stepConfig?.durationMin ?? 0,
                            repeats: s._count?.repeats || 0,
                        };
                    });
                });
            })

            if (paginated) {
                const totalPages = Math.ceil(total / pageSize);
                return reply.send({
                    data: orders,
                    meta: {
                        page: pageNum,
                        size: pageSize,
                        total,
                        totalPages,
                        hasPrevPage: pageNum > 0,
                        hasNextPage: pageNum < totalPages - 1,
                    },
                });
            }

            return reply.send(orders);

        } catch (err) {
            console.error('Error en GET /api/orders:', err);
            return reply.status(500).send({error: 'Error al obtener pedidos'});
        }
    });

    // ─── GET /api/orders/find?num=TPV/2025/0095 ──────────────────────────────
    // Resuelve un pedido a partir de su número (orderNum). Pensado para el
    // escaneo del QR de los tickets internos de lavandería: el lector abre la
    // página /buscar-pedido?num=... y esta consulta devuelve el id del pedido.
    fastify.get('/find', async (req, reply) => {
        const prisma = fastify.prisma;
        const num = (req.query?.num || '').toString().trim();
        if (!num) return reply.status(400).send({error: 'Parámetro "num" obligatorio'});

        try {
            // Búsqueda exacta primero; si no, tolerante a mayúsculas/espacios.
            const order = await prisma.order.findFirst({
                where: {
                    OR: [
                        {orderNum: num},
                        {orderNum: {equals: num, mode: 'insensitive'}},
                    ],
                },
                select: {id: true, orderNum: true},
            });
            if (!order) return reply.status(404).send({error: 'Pedido no encontrado'});
            return reply.send(order);
        } catch (err) {
            req.log.error(err);
            return reply.status(500).send({error: 'Error buscando el pedido'});
        }
    });

    // ─── GET /api/orders/:id/history ─────────────────────────────────────────
    // Historial económico del pedido: cobros, devoluciones, facturas emitidas y
    // líneas anuladas, en orden cronológico.
    //
    // Devuelve además el saldo, que es lo que dice si hay algo pendiente:
    //   saldo = suma de pagos - total del pedido
    //     > 0  se cobró de más  → hay que DEVOLVER esa diferencia
    //     < 0  falta por cobrar → hay que COBRAR esa diferencia
    // Se calcula, no se guarda: así no puede quedar desincronizado.
    fastify.get('/:id/history', async (req, reply) => {
        const prisma = fastify.prisma;
        const orderId = Number(req.params.id);
        if (isNaN(orderId)) return reply.status(400).send({error: 'ID de pedido inválido'});

        try {
            const order = await prisma.order.findUnique({
                where: {id: orderId},
                select: {id: true, orderNum: true, total: true, paid: true},
            });
            if (!order) return reply.status(404).send({error: 'Pedido no encontrado'});

            const [pagos, tickets, lineas] = await Promise.all([
                prisma.payment.findMany({
                    where: {orderId, status: 'completed'},
                    include: {recorder: {select: {id: true, firstName: true}}},
                    orderBy: {createdAt: 'asc'},
                }),
                prisma.invoiceTickets.findMany({
                    where: {ticketId: orderId},
                    include: {invoices: {include: {invoices: {select: {number: true}}}}},
                }),
                prisma.orderLine.findMany({
                    where: {orderId, voidedAt: {not: null}},
                    include: {product: {select: {name: true}}},
                }),
            ]);

            const eventos = [];

            for (const p of pagos) {
                const importe = Number(p.amount);
                eventos.push({
                    tipo: importe < 0 ? 'devolucion' : 'cobro',
                    fecha: p.createdAt,
                    importe,
                    metodo: p.method,
                    nota: p.note || null,
                    usuario: p.recorder?.firstName || null,
                });
            }

            for (const t of tickets) {
                const inv = t.invoices;
                eventos.push({
                    tipo: inv.isRectifying ? 'rectificativa' : 'factura',
                    fecha: inv.issuedAt,
                    importe: Number(inv.totalGross),
                    numero: inv.number,
                    rectificaA: inv.invoices?.number || null,
                    pagada: inv.paid === true,
                    nota: inv.notes || null,
                });
            }

            for (const l of lineas) {
                const autor = l.voidedBy
                    ? await prisma.user.findUnique({where: {id: l.voidedBy}, select: {firstName: true}})
                    : null;
                eventos.push({
                    tipo: 'anulacion',
                    fecha: l.voidedAt,
                    importe: -Number(l.totalPrice || 0),
                    concepto: `${l.quantity}× ${l.customName || l.product?.name || `Producto ${l.productId}`}`,
                    nota: l.voidReason || null,
                    usuario: autor?.firstName || null,
                });
            }

            eventos.sort((a, b) => new Date(a.fecha) - new Date(b.fecha));

            const pagado = pagos.reduce((s, p) => s + Number(p.amount), 0);
            const saldo = +(pagado - Number(order.total || 0)).toFixed(2);

            return reply.send(convertBigIntToString({
                order: {id: order.id, orderNum: order.orderNum, total: order.total, paid: order.paid},
                pagado: +pagado.toFixed(2),
                saldo,
                pendiente: saldo > 0.005 ? 'devolver' : (saldo < -0.005 ? 'cobrar' : null),
                eventos,
            }));
        } catch (err) {
            req.log.error(err);
            return reply.status(500).send({error: 'Error obteniendo el historial del pedido'});
        }
    });

    // ─── POST /api/orders/:id/adjustments ────────────────────────────────────
    // Ajusta un pedido ya cobrado: añade productos o servicios y/o anula líneas
    // cobradas por error. Ver docs/ajustes-pedidos-facturados.md.
    //
    // Body: {
    //   add:    [{ productId, variantId?, quantity }],
    //   void:   [{ lineId, reason? }],
    //   reason: "motivo del ajuste",          // obligatorio
    //   settlementMethod: "cash" | "card_pos" | "transfer" | null
    // }
    //
    // Añadir y quitar no son simétricos:
    //   - lo añadido es una operación nueva  → factura nueva por esas líneas
    //   - lo anulado es corregir un error    → rectificativa de su factura
    // Un mismo ajuste puede emitir los dos documentos. El dinero, en cambio, se
    // liquida una sola vez por el neto.
    fastify.post('/:id/adjustments', async (req, reply) => {
        const prisma = fastify.prisma;
        const orderId = Number(req.params.id);
        if (isNaN(orderId)) return reply.status(400).send({error: 'ID de pedido inválido'});

        const {add = [], void: aAnular = [], reason, settlementMethod = null} = req.body || {};

        if (!reason || !String(reason).trim()) {
            return reply.status(400).send({error: 'Debes indicar el motivo del ajuste.'});
        }
        if (!Array.isArray(add) || !Array.isArray(aAnular) || (!add.length && !aAnular.length)) {
            return reply.status(400).send({error: 'No hay nada que ajustar.'});
        }

        try {
            const order = await prisma.order.findUnique({
                where: {id: orderId},
                // El producto hace falta para describir los conceptos rectificados.
                include: {lines: {include: {product: true}}, client: true},
            });
            if (!order) return reply.status(404).send({error: 'Pedido no encontrado'});
            if (order.status === 'cancelled') {
                return reply.status(400).send({error: 'No se puede ajustar un pedido cancelado.'});
            }

            // Las líneas a anular deben ser de este pedido y no estarlo ya.
            const porId = new Map(order.lines.map((l) => [l.id, l]));
            for (const v of aAnular) {
                const linea = porId.get(Number(v.lineId));
                if (!linea) {
                    return reply.status(400).send({error: `La línea ${v.lineId} no es de este pedido.`});
                }
                if (linea.voidedAt) {
                    return reply.status(400).send({error: `La línea ${v.lineId} ya estaba anulada.`});
                }
            }

            // Precios calculados con la misma regla que el TPV.
            const nuevas = [];
            for (const item of add) {
                nuevas.push(await calcularLinea(prisma, item, order.client));
            }

            const importeAnadido = +nuevas.reduce((s, l) => s + l.totalPrice, 0).toFixed(2);
            const lineasAnuladas = aAnular.map((v) => porId.get(Number(v.lineId)));
            const importeAnulado = +lineasAnuladas.reduce((s, l) => s + Number(l.totalPrice || 0), 0).toFixed(2);
            const neto = +(importeAnadido - importeAnulado).toFixed(2);

            const nuevoTotal = +(Number(order.total || 0) + neto).toFixed(2);
            if (nuevoTotal < 0) {
                return reply.status(400).send({error: 'El ajuste dejaría el pedido en importe negativo.'});
            }

            // ── 1. Aplicar los cambios sobre las líneas del pedido ──
            await prisma.$transaction(async (tx) => {
                for (const l of nuevas) {
                    await tx.orderLine.create({
                        data: {
                            orderId,
                            productId: l.productId,
                            variantId: l.variantId,
                            quantity: l.quantity,
                            unitPrice: l.unitPrice,
                            discount: l.discount,
                            totalPrice: l.totalPrice,
                        },
                    });
                }
                for (const v of aAnular) {
                    await tx.orderLine.update({
                        where: {id: Number(v.lineId)},
                        data: {
                            voidedAt: new Date(),
                            voidedBy: req.user?.userId || null,
                            voidReason: String(v.reason || reason).trim(),
                        },
                    });
                }
                await tx.order.update({
                    where: {id: orderId},
                    data: {total: nuevoTotal, updatedAt: new Date()},
                });
            });

            const documentos = {rectificativa: null, factura: null};
            // La rectificativa queda saldada si el dinero se devuelve ahora o si no
            // hay nada que devolver (lo anulado se compensa con lo añadido). Sólo
            // queda pendiente con "Dejar pendiente de devolver".
            const rectificativaSaldada = neto >= 0 || !!settlementMethod;

            // ── 2. Lo anulado que ya estaba facturado → rectificativa ──
            // Se agrupan por factura, porque las líneas anuladas pueden venir de
            // facturas distintas si el pedido ya se había ajustado antes.
            const porFactura = new Map();
            for (const l of lineasAnuladas) {
                if (l.invoicedInId == null) continue;
                const k = String(l.invoicedInId);
                if (!porFactura.has(k)) porFactura.set(k, []);
                porFactura.get(k).push(l);
            }
            for (const [invoiceId, lineasDeEsaFactura] of porFactura) {
                // Se rectifica sólo lo anulado, no la factura entera: se pasan los
                // conceptos concretos porque las líneas de factura están agrupadas
                // por producto y no equivalen a las líneas del pedido.
                documentos.rectificativa = await crearRectificativa(prisma, {
                    invoiceId: Number(invoiceId),
                    reason: `Ajuste pedido ${order.orderNum}: ${String(reason).trim()}`,
                    conceptos: lineasDeEsaFactura.map((l) => ({
                        description: l.customName || l.product?.name || `Producto ${l.productId}`,
                        quantity: l.quantity,
                        grossAmount: l.totalPrice,
                    })),
                });
                if (rectificativaSaldada) {
                    await prisma.invoices.update({
                        where: {id: documentos.rectificativa.id},
                        data: {paid: true, paymentStatus: 'paid'},
                    });
                    documentos.rectificativa.paid = true;
                    documentos.rectificativa.paymentStatus = 'paid';
                }
            }

            // ── 3. Lo añadido → factura nueva, sólo si el pedido ya estaba facturado ──
            // Si aún no lo estaba, las líneas quedan pendientes y entrarán en su
            // factura cuando se emita, sin hacer nada especial aquí.
            const yaFacturado = await prisma.invoiceTickets.findFirst({
                where: {ticketId: orderId},
                include: {invoices: true},
            });
            if (nuevas.length && yaFacturado) {
                documentos.factura = await crearFactura(prisma, {
                    orderIds: [orderId],
                    type: yaFacturado.invoices.type || 's',
                    invoiceData: {notes: `Ajuste pedido ${order.orderNum}: ${String(reason).trim()}`},
                });
            }

            // ── 4. Liquidar el dinero, una sola vez y por el neto ──
            // Si queda diferencia a favor de la lavandería y no se cobra en el
            // momento (el cliente ya no está delante), el pedido vuelve a estar
            // pendiente de cobro. Sin esto el suplemento se perdería de vista:
            // el pedido seguiría marcado como pagado debiendo dinero.
            if (neto > 0 && !settlementMethod) {
                await prisma.order.update({where: {id: orderId}, data: {paid: false}});
                if (documentos.factura) {
                    // crearFactura() devuelve los BigInt ya convertidos a string.
                    await prisma.invoices.update({
                        where: {id: BigInt(documentos.factura.id)},
                        data: {paid: false, paymentStatus: 'unpaid'},
                    });
                    documentos.factura.paid = false;
                    documentos.factura.paymentStatus = 'unpaid';
                }
            }

            let liquidacion = null;
            if (neto !== 0 && settlementMethod) {
                liquidacion = await prisma.$transaction(async (tx) => {
                    const pago = await tx.payment.create({
                        data: {
                            amount: neto,                    // negativo = devolución
                            method: settlementMethod,
                            status: 'completed',
                            orderId,
                            clientId: order.clientId,
                            recordedBy: req.user?.userId || null,
                            note: `Ajuste pedido ${order.orderNum}: ${String(reason).trim()}`,
                        },
                    });

                    if (settlementMethod === 'cash') {
                        await tx.cashMovement.create({
                            data: {
                                type: neto > 0 ? 'sale_cash_in' : 'refund_cash_out',
                                amount: Math.abs(neto),
                                note: `Ajuste pedido ${order.orderNum}`,
                                orderid: orderId,
                                userid: req.user?.userId,
                            },
                        });
                    }
                    return pago;
                });
            }

            const actualizado = await prisma.order.findUnique({
                where: {id: orderId},
                include: {lines: {include: {product: true}}, client: true},
            });

            return reply.send({
                order: convertBigIntToString(actualizado),
                importeAnadido,
                importeAnulado,
                neto,
                liquidacion: liquidacion ? convertBigIntToString(liquidacion) : null,
                documentos: convertBigIntToString(documentos),
            });
        } catch (err) {
            req.log.error(err);
            const code = err.statusCode || 500;
            return reply.status(code).send({error: err.message || 'Error ajustando el pedido'});
        }
    });

    // ─── GET /api/orders/by-ticket-code/:code ─────────────────────────────────
    // Pedido del QR de un ticket de cliente (HTTPS://APP.TINTEYBURBUJA.COM/T/<código>,
    // utils/codigoTicket.js): el lector del mostrador abre el pedido que el
    // cliente viene a recoger. Exige sesión de empleado; la caducidad del código
    // sólo cuenta para el portal (un ticket viejo puede tener el pedido sin recoger).
    fastify.get('/by-ticket-code/:code', async (req, reply) => {
        const code = normalizarCodigo(req.params.code);
        if (!esCodigoTicket(code)) return reply.status(400).send({error: 'El código del ticket no es válido'});
        const ticket = await fastify.prisma.ticketCode.findUnique({
            where: {code},
            select: {order: {select: {id: true, orderNum: true}}},
        });
        if (!ticket) return reply.status(404).send({error: `No hay ningún pedido con el código ${code}`});
        return reply.send(ticket.order);
    });

    // ─── GET /api/orders/find-by-portal-token?token=eyJ... ───────────────────
    // (Tickets impresos antes del código corto: su QR lleva el JWT del cliente.)
    // Resuelve los pedidos activos de un cliente a partir del "magic link" que
    // lleva impreso el QR del ticket de cliente. Ese QR apunta al portal
    // (/portal/verify/<jwt>) e identifica al CLIENTE, no a un pedido, así que
    // aquí traducimos cliente → pedidos que siguen en el circuito.
    // Cuelga de /api/orders, luego exige sesión de empleado (preHandler de
    // server.js); el JWT del ticket sólo se usa para identificar al cliente.
    fastify.get('/find-by-portal-token', async (req, reply) => {
        const prisma = fastify.prisma;
        const raw = (req.query?.token || '').toString().trim();
        if (!raw) return reply.status(400).send({error: 'Parámetro "token" obligatorio'});

        let payload;
        try {
            // Se ignora la caducidad a propósito: un ticket de hace meses puede
            // seguir teniendo pedidos sin recoger, y quien consulta ya es un
            // empleado autenticado. La firma sí se verifica.
            payload = jwt.verify(raw, process.env.JWT_SECRET, {ignoreExpiration: true});
        } catch {
            return reply.status(400).send({error: 'El código QR no es válido'});
        }
        if (payload.role !== 'portal_client' || !payload.id) {
            return reply.status(400).send({error: 'El código QR no corresponde a un cliente'});
        }

        try {
            const client = await prisma.user.findUnique({
                where: {id: Number(payload.id)},
                select: {id: true, firstName: true, lastName: true, phone: true},
            });
            if (!client) return reply.status(404).send({error: 'Cliente no encontrado'});

            // Activos = ni recogidos ni anulados.
            const orders = await prisma.order.findMany({
                where: {clientId: client.id, status: {in: ['pending', 'ready']}},
                select: {
                    id: true, orderNum: true, status: true,
                    total: true, fechaLimite: true, createdAt: true,
                },
                orderBy: {createdAt: 'desc'},
            });
            return reply.send({client, orders});
        } catch (err) {
            req.log.error(err);
            return reply.status(500).send({error: 'Error buscando los pedidos del cliente'});
        }
    });

    // ─── GET /api/orders/:id/portal-link ─────────────────────────────────────
    // Enlace corto para el QR del ticket de cliente: ${APP_URL}/t/<código>
    // (utils/codigoTicket.js). Con el móvil, el cliente entra en su portal; con
    // el lector del mostrador se abre el pedido. Sin cliente registrado, el
    // código sigue sirviendo en el mostrador y el portal pide el teléfono.
    fastify.get('/:id/portal-link', async (req, reply) => {
        const prisma = fastify.prisma;
        const orderId = Number(req.params.id);
        if (isNaN(orderId)) return reply.status(400).send({error: 'ID de pedido inválido'});

        const baseUrl = process.env.APP_URL || 'https://app.tinteyburbuja.com';

        try {
            const order = await prisma.order.findUnique({
                where: {id: orderId},
                select: {id: true, clientId: true},
            });
            if (!order) return reply.status(404).send({error: 'Pedido no encontrado'});

            const code = await codigoDelPedido(prisma, order.id);
            return reply.send({link: `${baseUrl}/t/${code}`, code, magic: Boolean(order.clientId)});
        } catch (err) {
            req.log.error(err);
            return reply.status(500).send({error: 'Error generando el enlace del portal'});
        }
    });

    fastify.get('/:id', async (req, reply) => {
        const prisma = fastify.prisma;
        const orderId = Number(req.params.id);
        if (isNaN(orderId)) {
            return reply.status(400).send({error: 'ID de pedido inválido'});
        }

        try {
            const order = await prisma.order.findUnique({
                where: {id: orderId}, include: {
                    lines: {
                        select: {
                            id: true,
                            productId: true,
                            variantId: true,
                            quantity: true,
                            unitPrice: true,
                            totalPrice: true,
                            annotations: true,
                            discount: true,
                            color: true,
                            // Estado de facturación y anulación: el TPV los
                            // necesita para el modal de ajuste (sql/009).
                            invoicedInId: true,
                            voidedAt: true,
                            voidReason: true,
                            customName: true, priceOriginal: true, priceNote: true, promotionId: true,
                            itinerary: { select: { id: true, name: true } },
                            product: {
                                select: {id: true, name: true, basePrice: true, serviceOptions: true, labelCount: true, printWashLabel: true,
                                    itinerary: {
                                        include: {
                                            steps: {
                                                orderBy: { position: 'asc' },
                                                select: { id: true, stepKey: true, stepLabel: true, position: true, resourceKey: true, autoProgress: true, isOptional: true }
                                            }
                                        }
                                    }
                                }
                            },
                            steps: {
                                include: {
                                    stepConfig: true,
                                    itineraryStep: true,
                                    completedByUser: { select: { id: true, firstName: true } },
                                    _count: { select: { repeats: true } },
                                },
                                orderBy: { id: 'asc' }
                            }
                        }
                    },
                    client: {select: {id: true, firstName: true, lastName: true, alias: true, email: true, phone: true, notifyChannel: true, denominacionsocial: true, nif: true, isbigclient: true, autoMonthlyInvoice: true}},
                    notification: {select: {id: true, type: true, sentAt: true, status: true, content: true}},
                    invoiceTickets: {
                        include: {
                            invoices: true
                        },
                    },
                    // Presupuestos emitidos sobre el pedido (sql/030). No afectan a
                    // la facturación: la fila de Ventas los necesita para saber si ya
                    // hay uno en vigor y poder descargarlo o borrarlo.
                    proformaOrders: {
                        include: {
                            proforma: {
                                select: {
                                    id: true, number: true, status: true, issuedAt: true,
                                    validUntil: true, totalGross: true, recipientName: true,
                                    recipientRef: true, invoiceId: true,
                                },
                            },
                        },
                        orderBy: {proformaId: 'desc'},
                    },
                    payments: {
                        select: {id: true, amount: true, method: true, status: true, createdAt: true},
                        orderBy: {createdAt: 'desc'}
                    },
                },
            });


            if (!order) {
                return reply.status(404).send({error: 'Pedido no encontrado'});
            }


            // Aplanar/normalizar facturas de forma segura
            const invoices = [];
            const invoiceTickets = order.invoiceTickets;

            if (Array.isArray(invoiceTickets)) {
                invoiceTickets.forEach(it => {
                    const inv = it?.invoices;
                    if (!inv) return;
                    if (Array.isArray(inv)) inv.forEach(i => invoices.push(i)); else invoices.push(inv);
                });
            } else if (invoiceTickets && typeof invoiceTickets === 'object') {
                // caso donde invoiceTickets es un objeto único
                const inv = invoiceTickets.invoices;
                if (inv) {
                    if (Array.isArray(inv)) inv.forEach(i => invoices.push(i)); else invoices.push(inv);
                }
            }

            // Generar ruta pdf solo para facturas válidas
            invoices.forEach(invoice => {
                if (invoice && invoice.id) {
                    invoice.pdfPath = `/invoices_pdfs/factura_${invoice.id}.pdf`;
                }
            });

            // Normalizar/cocinar la línea para que tenga todo lo que el frontend espera:
            const serializedLines = order.lines.map((l) => {
                // fallback name desde product si no viene explícito
                const productName = l.customName || l.product?.name || `#${l.productId}`;
                // basePrice + posible modificador de variante
                let unitPrice = l.unitPrice;
                // Si no se guardó en unitPrice y quieres reconstruir:
                // let base = l.product?.basePrice || 0;
                // if (l.variantId && l.variant) base += l.variant.priceModifier;
                // unitPrice = unitPrice || base;

                return {
                    id: l.id,
                    productId: l.productId,
                    variantId: l.variantId || null,
                    quantity: l.quantity,
                    unitPrice: l.unitPrice,
                    totalPrice: l.totalPrice,
                    color: l.color || null,
                    annotations: l.annotations ? (typeof l.annotations === 'string' ? JSON.parse(l.annotations) : l.annotations) : [],
                    productName: l.customName || l.product?.name || '',
                    priceOriginal: l.priceOriginal ?? null,
                    priceNote: l.priceNote || null,
                    promotionId: l.promotionId ?? null,
                    // Estado de facturación y anulación, para el modal de ajuste.
                    invoicedInId: l.invoicedInId != null ? String(l.invoicedInId) : null,
                    voidedAt: l.voidedAt || null,
                    voidReason: l.voidReason || null,
                    // Itinerario de la prenda (se puede cambiar desde el pedido, sql/036)
                    itinerary: l.itinerary || null,
                    product: {
                        id: l.product?.id, name: l.product?.name, basePrice: l.product?.basePrice,
                        // Necesarios para la impresión de etiquetas de lavado en el frontend:
                        // labelCount → nº de etiquetas por unidad (traje 2 piezas = 2)
                        // printWashLabel → si false, no se generan etiquetas de lavado (auto ni manual)
                        labelCount: l.product?.labelCount ?? 1,
                        printWashLabel: l.product?.printWashLabel ?? true,
                    },
                    discount: l.discount,
                    steps: (l.steps || []).map((s, idx) => {
                        // Resolver metadata: itineraryStep > stepConfig > fallback itinerario actual
                        let stepKey = s.stepConfig?.stepKey || s.itineraryStep?.stepKey;
                        let stepLabel = s.stepConfig?.stepLabel || s.itineraryStep?.stepLabel;
                        let position = s.stepConfig?.position ?? s.itineraryStep?.position;
                        let resourceKey = s.stepConfig?.resourceKey || s.itineraryStep?.resourceKey;
                        const serviceType = s.stepConfig?.serviceType || null;

                        // Fallback para pasos huérfanos: inferir del itinerario actual del producto
                        if (!stepKey && !stepLabel) {
                            const itinSteps = l.product?.itinerary?.steps;
                            if (itinSteps) {
                                const mandatory = itinSteps.filter(is => !is.isOptional);
                                const matched = (idx < mandatory.length) ? mandatory[idx] : itinSteps[idx];
                                if (matched) {
                                    stepKey = matched.stepKey;
                                    stepLabel = matched.stepLabel;
                                    position = matched.position;
                                    resourceKey = matched.resourceKey;
                                }
                            }
                        }

                        return {
                            id: s.id,
                            stepConfigId: s.stepConfigId,
                            itineraryStepId: s.itineraryStepId,
                            status: s.status,
                            startedAt: s.startedAt,
                            completedAt: s.completedAt,
                            completedBy: s.completedByUser,
                            stepKey: stepKey || '?',
                            stepLabel: stepLabel || '?',
                            serviceType,
                            position: position ?? idx,
                            resourceKey: resourceKey || null,
                            // Duración estimada (minutos) del paso, desde itinerario o legacy stepConfig
                            durationMin: s.itineraryStep?.durationMin ?? s.stepConfig?.durationMin ?? 0,
                            // Veces que se ha repetido la etapa porque no quedó bien (sql/036)
                            repeats: s._count?.repeats || 0,
                        };
                    }),
                };
            });

            const serialized = {
                ...order, lines: serializedLines, facturas: invoices,
            };

            return reply.send(serialized);
        } catch (err) {
            console.error('Error en GET /orders/:id:', err);
            return reply.status(500).send({error: 'Error al obtener el pedido'});
        }
    });

    fastify.patch('/lines/:lineId', async (req, reply) => {
        const prisma = fastify.prisma;
        const lineId = Number(req.params.lineId);
        const {discount} = req.body;

        if (isNaN(lineId)) {
            return reply.status(400).send({error: 'ID de línea inválido'});
        }

        try {
            // Obtener la línea actual con su pedido
            const currentLine = await prisma.orderLine.findUnique({
                where: {id: lineId}, include: {order: true}
            });

            if (!currentLine) {
                return reply.status(404).send({error: 'Línea no encontrada'});
            }

            // Verificar que el pedido no esté pagado
            if (currentLine.order.paid) {
                return reply.status(400).send({error: 'No se puede modificar una línea de un pedido ya pagado'});
            }

            // Validar descuento
            if (discount !== undefined) {
                const discountValue = parseFloat(discount);
                if (isNaN(discountValue) || discountValue < 0 || discountValue > 100) {
                    return reply.status(400).send({error: 'El descuento debe ser un porcentaje entre 0 y 100'});
                }

                // Calcular nuevo totalPrice con descuento
                const subtotal = currentLine.unitPrice * currentLine.quantity;
                const discountAmount = (subtotal * discountValue) / 100;
                const newTotalPrice = subtotal - discountAmount;

                // Actualizar la línea
                await prisma.orderLine.update({
                    where: {id: lineId}, data: {
                        discount: discountValue, totalPrice: parseFloat(newTotalPrice.toFixed(2))
                    }
                });
            }

            // Recalcular el total del pedido
            const allLines = await prisma.orderLine.findMany({
                where: {orderId: currentLine.orderId}
            });

            const newOrderTotal = allLines.reduce((sum, line) => {
                return sum + (line.id === lineId ? parseFloat((currentLine.unitPrice * currentLine.quantity * (1 - (discount || 0) / 100)).toFixed(2)) : line.totalPrice);
            }, 0);

            // Actualizar el total del pedido
            // Si el total queda en 0 (pedido interno/100% descuento), marcar como pagado
            const roundedTotal = parseFloat(newOrderTotal.toFixed(2));
            const updateData = { total: roundedTotal };
            if (roundedTotal === 0) {
                updateData.paid = true;
                updateData.paymentMethod = 'none';
            }
            await prisma.order.update({
                where: {id: currentLine.orderId}, data: updateData
            });

            // Devolver el pedido actualizado completo
            const updatedOrder = await prisma.order.findUnique({
                where: {id: currentLine.orderId}, include: {
                    lines: {include: {product: true}}, client: {
                        select: {
                            id: true, firstName: true, lastName: true, email: true, phone: true
                        }
                    }, notification: {
                        select: {
                            id: true, type: true, sentAt: true, status: true, content: true
                        }
                    }, invoiceTickets: {
                        include: {invoices: true}
                    }
                }
            });

            return reply.send(updatedOrder);
        } catch (err) {
            console.error('Error actualizando línea:', err);
            return reply.status(500).send({error: 'Error al actualizar la línea'});
        }
    });

    // ── Annotations: append-only log por línea ──
    fastify.post('/lines/:lineId/annotations', async (req, reply) => {
        const prisma = fastify.prisma;
        const lineId = Number(req.params.lineId);
        if (isNaN(lineId)) return reply.status(400).send({ error: 'ID de línea inválido' });

        const { type, text, caption, photo } = req.body; // photo = base64 dataUrl
        if (!type || !['note', 'photo'].includes(type)) {
            return reply.status(400).send({ error: 'type debe ser "note" o "photo"' });
        }
        if (type === 'note' && (!text || !text.trim())) {
            return reply.status(400).send({ error: 'text es obligatorio para anotaciones de tipo note' });
        }
        if (type === 'photo' && !photo) {
            return reply.status(400).send({ error: 'photo (base64 dataUrl) es obligatorio para anotaciones de tipo photo' });
        }

        try {
            const line = await prisma.orderLine.findUnique({ where: { id: lineId } });
            if (!line) return reply.status(404).send({ error: 'Línea no encontrada' });

            // Obtener nombre del usuario actual
            let userName = 'sistema';
            if (req.user?.userId) {
                const u = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { firstName: true, lastName: true } });
                if (u) userName = `${u.firstName || ''} ${u.lastName || ''}`.trim() || `user#${req.user.userId}`;
            }

            // Parsear annotations existentes
            let annotations = [];
            try { annotations = line.annotations ? JSON.parse(line.annotations) : []; } catch { annotations = []; }

            if (annotations.length >= 50) {
                return reply.status(400).send({ error: 'Límite de anotaciones alcanzado (máx 50)' });
            }

            const entry = {
                type,
                at: new Date().toISOString(),
                by: userName,
                origin: 'internal',
            };

            if (type === 'note') {
                entry.text = text.trim();
            }

            if (type === 'photo') {
                // Guardar foto en disco
                const photosDir = path.join(process.cwd(), 'uploads', 'line-photos');
                if (!fs.existsSync(photosDir)) fs.mkdirSync(photosDir, { recursive: true });

                const matches = photo.match(/^data:image\/(\w+);base64,(.+)$/);
                if (!matches) return reply.status(400).send({ error: 'Formato de imagen inválido' });

                const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
                const buffer = Buffer.from(matches[2], 'base64');
                const filename = `${line.orderId}_${lineId}_ann_${Date.now()}.${ext}`;
                fs.writeFileSync(path.join(photosDir, filename), buffer);

                entry.file = filename;
                if (caption) entry.caption = caption.trim();
            }

            annotations.push(entry);

            await prisma.orderLine.update({
                where: { id: lineId },
                data: { annotations: JSON.stringify(annotations) },
            });

            return reply.send({ ok: true, annotation: entry, total: annotations.length });
        } catch (err) {
            console.error('Error añadiendo anotación:', err);
            return reply.status(500).send({ error: 'Error al añadir anotación' });
        }
    });

    // ─── POST /api/orders/:id/recalculate-tracking ── Recalcular pasos de tracking ──
    fastify.post('/:id/recalculate-tracking', async (req, reply) => {
        const orderId = Number(req.params.id);
        if (isNaN(orderId)) return reply.status(400).send({ error: 'ID de pedido inválido' });

        try {
            const order = await prisma.order.findUnique({
                where: { id: orderId },
                include: {
                    lines: {
                        include: {
                            product: { select: { id: true, name: true, serviceOptions: true, itineraryId: true } },
                            steps: true,
                        }
                    }
                }
            });

            if (!order) return reply.status(404).send({ error: 'Pedido no encontrado' });
            if (order.status === 'collected' || order.status === 'cancelled') {
                return reply.status(400).send({ error: 'No se puede recalcular un pedido finalizado o cancelado' });
            }

            let created = 0;
            let skipped = 0;

            for (const line of order.lines) {
                const product = line.product;
                const existingSteps = line.steps || [];

                // Si la línea ya tiene pasos completados o en progreso, no los eliminamos
                const hasProgress = existingSteps.some(s => s.status !== 'pending');

                const itineraryId = line.itineraryId || product?.itineraryId;
                if (itineraryId) {
                    // ── NUEVO SISTEMA: Itinerario ── (el de la prenda; si no, el del producto)
                    if (!line.itineraryId) {
                        await prisma.orderLine.update({ where: { id: line.id }, data: { itineraryId } });
                    }
                    const itinerarySteps = await prisma.itineraryStep.findMany({
                        where: { itineraryId },
                        orderBy: { position: 'asc' }
                    });

                    if (itinerarySteps.length === 0) {
                        skipped++;
                        continue;
                    }

                    // Si no tiene pasos o no tiene progreso, reconstruir
                    if (existingSteps.length === 0 || !hasProgress) {
                        // Eliminar pasos pendientes existentes
                        if (existingSteps.length > 0) {
                            await prisma.orderLineStep.deleteMany({
                                where: { orderLineId: line.id, status: 'pending' }
                            });
                        }

                        // Obtener pasos opcionales seleccionados (del body si se envían)
                        const selectedOptionalIds = req.body?.optionalStepIds || [];

                        for (const iStep of itinerarySteps) {
                            if (iStep.isOptional && !selectedOptionalIds.includes(iStep.id)) {
                                continue;
                            }

                            // Verificar si ya existe un paso con este itineraryStepId para esta línea
                            const exists = await prisma.orderLineStep.findFirst({
                                where: { orderLineId: line.id, itineraryStepId: iStep.id }
                            });
                            if (exists) continue;

                            await prisma.orderLineStep.create({
                                data: {
                                    orderLineId: line.id,
                                    itineraryStepId: iStep.id,
                                    status: 'pending',
                                }
                            }).catch(e => {
                                if (!e.code || e.code !== 'P2002') console.error('Error creando step (recalc):', e);
                            });
                            created++;
                        }
                    } else {
                        // Tiene progreso: solo añadir pasos nuevos que falten
                        for (const iStep of itinerarySteps) {
                            if (iStep.isOptional) continue;
                            const exists = existingSteps.some(s => s.itineraryStepId === iStep.id);
                            if (!exists) {
                                await prisma.orderLineStep.create({
                                    data: {
                                        orderLineId: line.id,
                                        itineraryStepId: iStep.id,
                                        status: 'pending',
                                    }
                                }).catch(e => {
                                    if (!e.code || e.code !== 'P2002') console.error('Error creando step (recalc):', e);
                                });
                                created++;
                            }
                        }
                    }
                } else {
                    // Sin itinerario asignado al producto
                    skipped++;
                }
            }

            return reply.send({
                ok: true,
                message: `Recalculado: ${created} pasos creados, ${skipped} líneas sin itinerario`,
                created,
                skipped
            });
        } catch (err) {
            console.error('Error en recalculate-tracking:', err);
            return reply.status(500).send({ error: 'Error recalculando tracking' });
        }
    });

    // ─── GET /api/orders/delivery-dates ── Calendario de entrega del POS ──
    // Devuelve semanas completas (lunes a domingo) a partir de `start`
    // (por defecto, la semana actual), indicando para cada día si la
    // lavandería está abierta según el horario laboral y los festivos,
    // la carga de trabajo ya asignada y una fecha sugerida.
    fastify.get('/delivery-dates', async (req, reply) => {
        try {
            const todayStr = ymd(new Date());
            const weeks = Math.min(Math.max(parseInt(req.query.weeks) || 2, 1), 6);
            const startRaw = /^\d{4}-\d{2}-\d{2}$/.test(req.query.start || '') ? req.query.start : todayStr;
            const start = mondayOf(startRaw);
            const end = addDays(start, weeks * 7 - 1);

            // Rango: calendario visible + horizonte de búsqueda de la sugerida (6 semanas).
            const suggestTo = addDays(todayStr, 42);
            const calFrom = start < todayStr ? start : todayStr;
            const calTo = end > suggestTo ? end : suggestTo;
            // Prendas del pedido en curso (?lineas=12x2,7x1: producto x cantidad, y
            // @carga por unidad en las prendas fuera de catálogo: 150x1@3.5): la
            // sugerida busca un día en el que quepan, como hace el servidor al crear
            // el pedido (utils/presupuesto.js), para que el suplemento coincida.
            const lineas = String(req.query.lineas || '').split(',').slice(0, 500).map(par => {
                const [linea, carga] = par.split('@');
                const [productId, quantity] = linea.split('x').map(Number);
                return { productId, quantity, workloadWeight: carga !== undefined ? Number(carga) : null };
            });
            const [calendar, byDay, loadMax, tramosUrgencia, carga] = await Promise.all([
                getWorkCalendar(prisma, calFrom, calTo),
                pedidosPorDia(prisma, calFrom, calTo),
                leerCargaMaxima(prisma),
                leerSuplementoUrgencia(prisma),
                cargaDeLineas(prisma, lineas),
            ]);
            // Carga del día = pedidos reales + reserva para grandes clientes con días fijos de entrega.
            const reservas = await reservasPorDia(prisma, calendar, byDay);
            const dayLoad = (k) => cargaDelDia(byDay, reservas, k).total;

            // Fecha sugerida: primer día abierto, a 2+ días vista, en el que quepa el
            // pedido. Entregar antes de esa fecha lleva suplemento de urgencia.
            const suggestedDate = sugerirFecha({ calendar, dayLoad, todayStr, loadMax, carga });

            const days = [];
            const loadByDay = {};
            for (let k = start; k <= end; k = addDays(k, 1)) {
                const c = calendar[k] || { isWorking: false, label: null, isException: false };
                days.push({
                    date: k,
                    isWorking: c.isWorking,
                    isException: c.isException,
                    label: c.label,
                    isPast: k < todayStr,
                    isToday: k === todayStr,
                    orders: (byDay[k] || []).length,
                    load: Math.round(dayLoad(k) * 10) / 10,
                    loadMax: topeDelDia(calendar, k, loadMax), // tope propio del día (víspera de festivo) o el general
                    // parte de la carga reservada a grandes clientes cuyo pedido aún no ha entrado
                    reserved: Math.round(cargaDelDia(byDay, reservas, k).reservada * 10) / 10,
                    reservedClients: cargaDelDia(byDay, reservas, k).clientes.map(c => c.nombre),
                    // grandes clientes cuya reserva se ha liberado: pasó su recogida y no hay pedido suyo para este día
                    releasedClients: cargaDelDia(byDay, reservas, k).liberadas.map(c => c.nombre),
                    // Entregar este día adelanta N días laborables respecto a la sugerida → % de suplemento
                    daysAhead: c.isWorking && suggestedDate && k < suggestedDate ? diasLaborablesAdelantados(calendar, k, suggestedDate) : 0,
                });
                loadByDay[k] = byDay[k] || [];
            }

            return {
                today: todayStr, start, end, days, loadByDay, suggestedDate, loadMax,
                orderLoad: Math.round(carga * 10) / 10, // lo que pesa el pedido en curso
                urgency: { pctPerDay: tramosUrgencia.pctPorDia, maxPct: tramosUrgencia.pctMax },
            };
        } catch (error) {
            console.error('Error in delivery-dates endpoint:', error);
            reply.status(500).send({ error: 'Error interno' });
        }
    });

    fastify.setErrorHandler((error, request, reply) => {
        console.error('Error no capturado:', error);
        reply.status(500).send({error: 'Error interno'});
    });

}

export async function nextOrderNum(prisma) {

    const year = new Date().getFullYear();

    const lastOrder = await prisma.order.findFirst({
        where: {
            orderNum: {
                startsWith: `TPV/${year}/`,
            },
        }, orderBy: {
            orderNum: 'desc',
        },
    });

    let nextNumber = 1;

    if (lastOrder) {
        const lastNum = parseInt(lastOrder.orderNum.split('/')[2]);
        nextNumber = lastNum + 1;
    }

    return `TPV/${year}/${String(nextNumber).padStart(4, '0')}`;
}
