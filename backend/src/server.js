import Fastify from 'fastify';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import {PrismaClient} from '@prisma/client';
import productRoutes from './routes/products.js';
import orderRoutes from './routes/orders.js';
import authRoutes from './routes/auth.js';
import productsImportRoutes from './routes/products_import.js';
import cashRoutes from './routes/cash.js';
import conciliacionRoutes from './routes/conciliacion.js';
import notificationsRoutes from './routes/notifications.js';
import userRoutes from './routes/users.js';
import invoicesRoutes from './routes/invoices.js';
import proformasRoutes from './routes/proformas.js';
import stripeRoutes, { stripeWebhookRoutes } from './routes/stripe.js';
import portalRoutes from './routes/portal.js';
import whatsappRoutes, { whatsappWebhookRoutes } from './routes/whatsapp.js';
import messagesRoutes from './routes/messages.js';
import googleRoutes from './routes/google.js';
import dashboardRoutes from './routes/dashboard.js';
import trackingRoutes from './routes/tracking.js';
import itineraryRoutes from './routes/itineraries.js';
import qzRoutes from './routes/qz.js';
import printJobsRoutes from './routes/printJobs.js';
import campaignsRoutes from './routes/campaigns.js';
import clientPricesRoutes from './routes/clientPrices.js';
import promotionsRoutes from './routes/promotions.js';
import publicRoutes from './routes/public.js';
import ficharmeRoutes, { ficharmeWebhookRoutes } from './routes/ficharme.js';
import * as ficharme from './services/ficharme.js';
import fastifyStatic from '@fastify/static';import multipart from '@fastify/multipart';
import path from 'path';
import cron from 'node-cron';
import { generateMonthlyInvoices } from './services/monthlyInvoicing.js';
import { retryFailedNotifications, remindUncollectedOrders } from './services/reminders.js';
import { entregarPedidosEnRuta } from './services/entregasRuta.js';


dotenv.config();
const prisma = new PrismaClient();
const app = Fastify({logger: true});

BigInt.prototype.toJSON = function () {
    return this.toString();
};


// Decorator para acceso a Prisma desde handlers
app.decorate('prisma', prisma);

app.addHook('onRequest', async (request, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Headers', 'Authorization,Content-Type,X-Operator-Id');
    reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (request.raw.method === 'OPTIONS') {
        reply.code(204).send();
    }
});


// JWT middleware
app.addHook('preHandler', async (request, reply) => {
    const publicPrefixes = ['/api/auth/login', '/api/auth/register', '/api/auth/forgot-password', '/api/auth/reset-password', '/invoices_pdfs/', '/uploads/', '/api/stripe/webhook', '/api/portal/', '/api/public/', '/api/whatsapp/webhook', '/api/google/callback', '/api/qz/', '/api/ficharme/webhook'];
    if (publicPrefixes.some(p => request.url.startsWith(p))) return;
    const auth = request.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) {
        return reply.status(401).send({error: 'Missing token'});
    }
    const token = auth.slice(7);
    try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        request.user = payload;
    } catch (e) {
        return reply.status(401).send({error: 'Invalid token'});
    }

    // Verificar que el usuario sigue existiendo y está activo en cada petición.
    // Así, al desactivar un usuario, pierde el acceso de inmediato aunque su token aún sea válido.
    try {
        const dbUser = await prisma.user.findUnique({
            where: { id: request.user.userId },
            select: { isActive: true, role: true, sharedLogin: true },
        });
        if (!dbUser) {
            return reply.status(401).send({ error: 'Usuario no encontrado' });
        }
        if (dbUser.isActive === false) {
            return reply.status(403).send({ error: 'Cuenta desactivada' });
        }
        // Mantener el rol sincronizado con la base de datos
        request.user.role = dbUser.role;
        // Quién atiende (X-Operator-Id): pasa a ser el autor de lo que se haga.
        await ficharme.resolveOperator(prisma, request, dbUser);
    } catch (e) {
        return reply.status(500).send({ error: 'Error verificando la sesión' });
    }

    // Con el bloqueo de Ficharme activo, sin fichar no se escribe nada (services/ficharme.js).
    try {
        const blocked = await ficharme.gate(prisma, request);
        if (blocked) return reply.status(blocked.status).send(blocked.body);
    } catch (e) {
        // Si falla la comprobación, se deja trabajar.
        request.log.error(e, '[Ficharme] comprobando el fichaje');
    }
});

// Multipart (uploads de media)
app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } }); // 100 MB max

// Rutas
app.register(authRoutes, {prefix: '/api/auth'});
app.register(productRoutes, {prefix: '/api/products'});
app.register(orderRoutes, {prefix: '/api/orders'});
app.register(userRoutes, {prefix: '/api/users'});
app.register(clientPricesRoutes, {prefix: '/api/users'}); // precios pactados: /api/users/:id/prices
app.register(productsImportRoutes, {prefix: '/api/products'}); // quedaría POST /api/products/import
app.register(cashRoutes, {prefix: '/api/cash'}); // quedaría POST /api/products/import
app.register(conciliacionRoutes, {prefix: '/api/conciliacion'}); // extracto del banco (Norma 43)
app.register(notificationsRoutes, {prefix: '/api/notifications'});
app.register(invoicesRoutes, {prefix: '/api/invoices'});
app.register(proformasRoutes, {prefix: '/api/proformas'});
app.register(stripeRoutes, {prefix: '/api/stripe'});
app.register(stripeWebhookRoutes, {prefix: '/api/stripe'});
app.register(portalRoutes, {prefix: '/api/portal'});
app.register(whatsappRoutes, {prefix: '/api/whatsapp'});
app.register(whatsappWebhookRoutes, {prefix: '/api/whatsapp'});
app.register(messagesRoutes, {prefix: '/api/messages'});
app.register(googleRoutes, {prefix: '/api/google'});
app.register(dashboardRoutes, {prefix: '/api/dashboard'});
app.register(trackingRoutes, {prefix: '/api/tracking'});
app.register(itineraryRoutes, {prefix: '/api/itineraries'});
app.register(qzRoutes, {prefix: '/api/qz'});
app.register(printJobsRoutes, {prefix: '/api/print-jobs'});
app.register(campaignsRoutes, {prefix: '/api/campaigns'});
app.register(promotionsRoutes, {prefix: '/api/promotions'}); // promociones por tramos (sql/041)
app.register(ficharmeRoutes, {prefix: '/api/ficharme'}); // quién atiende y si ha fichado (sql/043)
app.register(ficharmeWebhookRoutes, {prefix: '/api/ficharme'}); // sin token, firmado
app.register(publicRoutes, {prefix: '/api/public'}); // sin token: precios para la web pública

// Servir la carpeta de PDFs de facturas de forma pública
app.register(fastifyStatic, {
    root: path.join(process.cwd(), 'invoices_pdfs'),
    prefix: '/invoices_pdfs/',
});

// Servir la carpeta de fotos de prendas
app.register(fastifyStatic, {
    root: path.join(process.cwd(), 'uploads'),
    prefix: '/uploads/',
    decorateReply: false,
});

// Healthcheck
app.get('/', async () => ({status: 'ok'}));

// Endpoint manual para generar facturas mensuales (solo admin)
app.post('/api/invoices/generate-monthly', async (req, reply) => {
    if (req.user?.role !== 'admin') {
        return reply.status(403).send({ error: 'Solo administradores pueden ejecutar esta acción' });
    }
    try {
        const result = await generateMonthlyInvoices(prisma);
        return reply.send(result);
    } catch (err) {
        console.error('Error en facturación mensual manual:', err);
        return reply.status(500).send({ error: err.message || 'Error generando facturas mensuales' });
    }
});

// Cron: estado de Ficharme cada 3 minutos, por si se pierde algún webhook.
if (ficharme.configured()) {
    cron.schedule('*/3 * * * *', async () => {
        try {
            await ficharme.sync(prisma);
        } catch (err) {
            console.error('[Cron] Error sincronizando Ficharme:', err.message);
        }
    });
}

// Cron: facturación automática mensual - día 5 de cada mes a las 8:00 AM
cron.schedule('0 8 5 * *', async () => {
    console.log('[Cron] Ejecutando facturación mensual automática...');
    try {
        const result = await generateMonthlyInvoices(prisma);
        console.log('[Cron] Facturación mensual completada:', result);
    } catch (err) {
        console.error('[Cron] Error en facturación mensual:', err);
    }
});

// Cron: reintento de notificaciones fallidas (backoff exponencial) - cada hora
if (process.env.NOTIFY_RETRY_ENABLED !== 'false') {
    cron.schedule('15 * * * *', async () => {
        try {
            await retryFailedNotifications(prisma);
        } catch (err) {
            console.error('[Cron] Error reintentando notificaciones:', err);
        }
    });
}

// Cron: recordatorio de pedidos listos no recogidos - cada día a las 10:00 AM
if (process.env.NOTIFY_REMINDER_ENABLED !== 'false') {
    cron.schedule('0 10 * * *', async () => {
        try {
            await remindUncollectedOrders(prisma);
        } catch (err) {
            console.error('[Cron] Error enviando recordatorios de pedidos:', err);
        }
    });
}

// Cron: pedidos de grandes clientes listos en su día de entrega → entregados (van
// en ruta, no pasan por el mostrador). Al cierre, hora de Madrid. Ver services/entregasRuta.js
if (process.env.RUTA_AUTOENTREGA_ENABLED !== 'false') {
    cron.schedule('0 21 * * *', async () => {
        try {
            await entregarPedidosEnRuta(prisma);
        } catch (err) {
            console.error('[Cron] Error dando por entregados los pedidos en ruta:', err);
        }
    }, { timezone: 'Europe/Madrid' });
}

// Endpoints manuales (solo admin) para lanzar las tareas bajo demanda
app.post('/api/notifications/retry-failed', async (req, reply) => {
    if (req.user?.role !== 'admin') {
        return reply.status(403).send({ error: 'Solo administradores' });
    }
    try {
        const result = await retryFailedNotifications(prisma);
        return reply.send(result);
    } catch (err) {
        return reply.status(500).send({ error: err.message || 'Error reintentando notificaciones' });
    }
});

app.post('/api/notifications/remind-uncollected', async (req, reply) => {
    if (req.user?.role !== 'admin') {
        return reply.status(403).send({ error: 'Solo administradores' });
    }
    try {
        const result = await remindUncollectedOrders(prisma);
        return reply.send(result);
    } catch (err) {
        return reply.status(500).send({ error: err.message || 'Error enviando recordatorios' });
    }
});

const port = parseInt(process.env.PORT || '4000', 10);
app.listen({port}, (err, address) => {
    if (err) {
        app.log.error(err);
        process.exit(1);
    }
    app.log.info(`Servidor escuchando en ${address}`);
});
