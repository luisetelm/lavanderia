// Conciliación con el extracto del banco (Norma 43). Prefijo: /api/conciliacion. Sólo admin.
//
// POST /analizar  {contenido}  lee el extracto y lo cruza con la app; no cambia nada.
// POST /aplicar   aplica lo que el usuario ha marcado en pantalla:
//   - dias: marca conciliados los cobros con tarjeta de esos días
//   - transferencias: marca conciliados los cobros por transferencia ya apuntados y cobra
//     (por transferencia, ya conciliado) las facturas que el banco recibió y la app no.
// Lógica del cruce en utils/conciliacionBanco.js; formato del fichero en utils/norma43.js.

import {parseNorma43} from '../utils/norma43.js';
import {conciliarTarjeta, conciliarTransferencias, diaMadrid} from '../utils/conciliacionBanco.js';
import {aplicarCobroFactura, enviarJustificanteCobro} from './invoices.js';

const TPV = ['card_pos', 'card'];
const DIA = 24 * 3600 * 1000;
const esDia = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const fmtDia = (s) => s.split('-').reverse().join('/');

export default async function conciliacionRoutes(fastify) {
    const prisma = fastify.prisma;

    fastify.addHook('preHandler', async (req, reply) => {
        if (req.user?.role !== 'admin') return reply.code(403).send({error: 'Solo administradores'});
    });

    // Cobros con tarjeta entre dos días (en hora de Madrid), con margen para el cambio de zona
    async function pagosTarjeta(desde, hasta, extra = {}) {
        const pagos = await prisma.payment.findMany({
            where: {
                method: {in: TPV},
                status: 'completed',
                createdAt: {gte: new Date(Date.parse(desde) - DIA), lt: new Date(Date.parse(hasta) + 2 * DIA)},
            },
            orderBy: {createdAt: 'asc'},
            ...extra,
        });
        return pagos.filter(p => {
            const d = diaMadrid(p.createdAt);
            return d >= desde && d <= hasta;
        });
    }

    async function facturasNormales() {
        const facturas = await prisma.invoices.findMany({
            where: {type: 'n'},
            select: {
                id: true, number: true, totalGross: true, paid: true, paymentStatus: true, issuedAt: true, clientId: true,
                User: {select: {firstName: true, lastName: true, alias: true}},
                payments: {select: {id: true, method: true, status: true, amount: true, reconciled: true}},
            },
        });
        return facturas.map(f => ({
            ...f,
            totalGross: Number(f.totalGross),
            issuedAt: f.issuedAt ? f.issuedAt.toISOString() : '',
            cliente: [
                `${f.User?.firstName || ''} ${f.User?.lastName || ''}`.replace(/\s+/g, ' ').trim(),
                f.User?.alias || '',
            ].filter(Boolean),
            payments: f.payments.map(p => ({...p, amount: Number(p.amount)})),
        }));
    }

    fastify.post('/analizar', {bodyLimit: 10 * 1024 * 1024}, async (req, reply) => {
        const {contenido} = req.body || {};
        let extracto;
        try {
            extracto = parseNorma43(contenido);
        } catch (e) {
            return reply.code(400).send({error: e.message});
        }
        const {cuentas, movimientos} = extracto;
        if (!movimientos.length) return reply.code(400).send({error: 'El extracto no tiene movimientos'});

        const fechas = movimientos.map(m => m.fechaOperacion).sort();
        const desde = cuentas[0]?.desde || fechas[0];
        const hasta = cuentas.at(-1)?.hasta || fechas.at(-1);

        const [pagos, primero, facturas] = await Promise.all([
            pagosTarjeta(desde, hasta, {
                include: {
                    order: {select: {id: true, orderNum: true}},
                    client: {select: {id: true, firstName: true, lastName: true}},
                },
            }),
            prisma.payment.findFirst({
                where: {method: {in: TPV}, status: 'completed'},
                orderBy: {createdAt: 'asc'},
                select: {createdAt: true},
            }),
            facturasNormales(),
        ]);

        const tarjeta = conciliarTarjeta(
            movimientos,
            pagos.map(p => ({
                id: p.id,
                amount: Number(p.amount),
                createdAt: p.createdAt,
                reconciled: p.reconciled,
                note: p.note,
                order: p.order,
                client: p.client ? `${p.client.firstName} ${p.client.lastName}`.trim() : null,
            })),
            primero ? diaMadrid(primero.createdAt) : null,
        );
        const transferencias = conciliarTransferencias(movimientos, facturas);

        return {
            cuentas,
            desde,
            hasta,
            movimientos: movimientos.length,
            tarjeta,
            transferencias,
        };
    });

    fastify.post('/aplicar', async (req, reply) => {
        const {dias = [], transferencias = [], justificante = false} = req.body || {};
        if (!Array.isArray(dias) || !dias.every(esDia)) return reply.code(400).send({error: 'Días inválidos'});
        if (!Array.isArray(transferencias)) return reply.code(400).send({error: 'Transferencias inválidas'});
        const userId = req.user?.userId ?? null;
        const marca = {reconciled: true, reconciledAt: new Date(), reconciledBy: userId};

        // 1) Tarjeta: los cobros de cada día marcado
        let pagosTarjetaMarcados = 0;
        if (dias.length) {
            const orden = [...dias].sort();
            const pagos = await pagosTarjeta(orden[0], orden.at(-1), {select: {id: true, createdAt: true, reconciled: true}});
            const set = new Set(dias);
            const ids = pagos.filter(p => !p.reconciled && set.has(diaMadrid(p.createdAt))).map(p => p.id);
            if (ids.length) {
                const r = await prisma.payment.updateMany({where: {id: {in: ids}}, data: marca});
                pagosTarjetaMarcados = r.count;
            }
        }

        // 2) Transferencias ya apuntadas en la app
        const idsMarcar = transferencias.flatMap(t => t.marcar || []).map(Number).filter(Number.isInteger);
        let transferenciasMarcadas = 0;
        if (idsMarcar.length) {
            const r = await prisma.payment.updateMany({
                where: {id: {in: idsMarcar}, method: 'transfer', status: 'completed', reconciled: false},
                data: marca,
            });
            transferenciasMarcadas = r.count;
        }

        // 3) Facturas cobradas en el banco y pendientes en la app. Cada una en su propia
        //    transacción: si una falla (alguien la cobró entretanto) las demás siguen.
        const cobradas = [];
        const omitidas = [];
        for (const t of transferencias) {
            const fecha = esDia(t.fecha) ? fmtDia(t.fecha) : null;
            for (const rawId of t.cobrar || []) {
                let invoiceId;
                try { invoiceId = BigInt(rawId); } catch { omitidas.push({id: String(rawId), motivo: 'id inválido'}); continue; }
                try {
                    const hecho = await prisma.$transaction(async (tx) => {
                        const invoice = await tx.invoices.findUnique({
                            where: {id: invoiceId},
                            include: {invoiceTickets: {include: {order: true}}},
                        });
                        if (!invoice) return {motivo: 'no existe'};
                        if (invoice.type !== 'n') return {motivo: 'no es una factura normal', number: invoice.number};
                        if (invoice.paid === true || invoice.paymentStatus === 'paid') return {motivo: 'ya estaba cobrada', number: invoice.number};
                        if (invoice.paymentStatus === 'sepa_processing') return {motivo: 'tiene un adeudo SEPA en curso', number: invoice.number};
                        await aplicarCobroFactura(tx, invoice, {
                            method: 'transfer',
                            userId,
                            reconciled: true,
                            note: `Cobro factura ${invoice.number} (transferencia${fecha ? ` del ${fecha}` : ''}, conciliada con el extracto)`,
                        });
                        return {ok: true, number: invoice.number};
                    });
                    if (hecho.ok) cobradas.push({id: String(invoiceId), number: hecho.number});
                    else omitidas.push({id: String(invoiceId), number: hecho.number, motivo: hecho.motivo});
                } catch (e) {
                    req.log.error(e, 'Conciliación: error cobrando factura');
                    omitidas.push({id: String(invoiceId), motivo: e.message || 'error'});
                }
            }
        }

        // Justificantes de cobro en segundo plano y de uno en uno (cada PDF abre un navegador)
        if (justificante && cobradas.length) {
            (async () => {
                for (const c of cobradas) await enviarJustificanteCobro(prisma, c.id, {metodo: 'transfer'});
            })();
        }

        return {pagosTarjetaMarcados, transferenciasMarcadas, cobradas, omitidas};
    });
}
