# Ficharme: quién atiende y si ha fichado

Ficharme (repo `fichar`, Laravel) es el registro de jornada. Tinte y Burbuja lo usa para saber
quién está trabajando y, a partir de una fecha, no dejar trabajar en la app a quien no ha fichado.

## Cómo se conectan

- **API de Ficharme** (`/api/v1`, token `fch_…` por app y empresa, creado con
  `php artisan fichar:api-client "<empresa>" "<app>" --webhook=<url>`):
  `GET /people`, `GET /company/presence`, `GET /people/{person_id}/status`.
- **Webhook** `POST /api/ficharme/webhook` (sin JWT). Ficharme lo manda cada vez que alguien
  ficha o se corrige un fichaje, con `Fichar-Signature: t=<unix>,v1=<hmac_sha256(secreto, "t.cuerpo")>`.
  Se rechazan firmas de más de 5 minutos y los avisos repetidos (`ficharme_events`).
- **Sondeo** cada 3 minutos (cron de `server.js`), por si se pierde un aviso.
- El estado queda en `staff_presence`. Cada usuario del personal se empareja con su persona de
  Ficharme (`User.ficharme_person_id`) en **Administración → Ficharme**.

Variables del backend: `FICHARME_API_URL` (raíz de Ficharme, sin `/api`), `FICHARME_API_TOKEN`,
`FICHARME_WEBHOOK_SECRET` y, opcional, `FICHARME_WEB_URL` (a dónde lleva «Abrir Ficharme»).

## Quién atiende

La cuenta compartida del mostrador (`User.shared_login`, la «Tinte y Burbuja») obliga a elegir
quién atiende: se toca el nombre, sin PIN. El frontend (`context/OperatorContext.jsx`) lo guarda
en `localStorage` y lo manda como `X-Operator-Id`. El backend lo pone como `req.user.userId`, así
que todo lo que hoy apunta autor (pedidos, cobros, caja, taller, mensajes…) queda a su nombre. La
cuenta con la que se entró sigue en `req.user.loginUserId`, y el rol (permisos) es el de esa
cuenta. Las rutas de `/api/auth` no ven al operador.

Quien atiende deja de hacerlo si ficha la salida o la pausa después de haberse elegido. También
al cerrar sesión o con «Cambiar».

## Aviso y bloqueo

`AppSettings.ficharme_mode`: `off`, `aviso` o `bloqueo`. En `aviso`, a partir de
`ficharme_block_from` (2027-01-01) se bloquea igual que en `bloqueo`.

- **Aviso**: franja arriba («no has fichado la entrada» y el botón «Abrir Ficharme»).
- **Bloqueo parcial** (`gate()` en `services/ficharme.js`): las peticiones que escriben responden
  `428 OPERATOR_REQUIRED` (cuenta compartida sin nadie elegido) o `423 NOT_CLOCKED_IN`. Leer
  siempre se puede.
- **Quién no se bloquea nunca**: los admin (la cuenta o quien atiende), quien no está emparejado
  con Ficharme y las rutas de la lista blanca (auth, ficharme, impresión, QZ, notificaciones).
- **Si Ficharme está caído** (más de 10 minutos sin noticias), no se bloquea a nadie.
