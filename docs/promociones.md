# Promociones por tramos

Descuento automático sobre una selección de productos, por fechas, que sube
según cuántas prendas en promoción lleva el pedido. Pensado para Black Friday:
1 prenda = 10 %, 2 = 15 %, 3 o más = 20 %.

Mientras la promoción está vigente, cada pedido que se pica (TPV o conector
MCP) lleva el descuento solo. Nadie calcula nada.

## Cómo se usa

**Administración > Promociones** (`/promociones`, sólo admin):

1. Nombre (sale en el ticket), fechas (ambos días incluidos) y casilla Activa.
2. Tramos: «con N o más: X %». Se pueden añadir o quitar.
3. Qué se cuenta: **prendas** (2 camisas cuentan 2; por defecto) o **productos
   distintos** (2 camisas cuentan 1).
4. Productos que entran, con buscador y «Marcar los N» sobre lo buscado.

La lista enseña el estado (vigente, próxima, finalizada, pausada) y el
resultado: pedidos, importe vendido y descontado.

En el TPV los productos en promoción llevan la marca «promo» en el catálogo,
el carrito avisa de cuántas prendas entran y cuánto falta para el tramo
siguiente («Con 1 más, −15 %»), y cada prenda enseña el precio de antes
tachado y el % aplicado. El ticket imprime «Black Friday −20 % (antes 12,00€)»
bajo cada prenda.

## Regla

`backend/src/utils/promociones.js`, aplicada por `utils/presupuesto.js` (alta
de pedidos y `POST /orders/quote`):

1. Se cuentan las líneas de productos seleccionados **a precio de tarifa**.
2. El tramo más alto alcanzado da el %.
3. Ese % se aplica **sólo a esas líneas**; el resto del pedido no cambia.

No entran (ni cuentan ni se descuentan):

- precios pactados del cliente, precios cambiados a mano y prendas fuera de catálogo;
- los grandes clientes, salvo que la promoción marque «También a grandes
  clientes» (entonces se aplica sobre su tarifa).

No se acumula con el descuento en % del cliente: en cada línea se aplica el
mayor de los dos. El suplemento de urgencia se calcula sobre lo ya descontado.

Las prendas añadidas después con «Ajustar pedido» van a tarifa normal: la
promoción se aplica al picar el pedido.

## Cómo se guarda

El descuento va dentro del precio, igual que un precio ajustado (sql/035):
`unitPrice` = precio con la promoción (redondeado a céntimos por unidad),
`price_original` = tarifa, `price_note` = «Black Friday −20 %» y
`promotion_id` = la promoción. Como ticket y factura trabajan con `unitPrice`,
cuadran sin saber nada de promociones. Borrar una promoción no toca los pedidos
ya hechos.

Dos promociones activas no pueden coincidir en fechas (la API responde 409).

## API

| Método | Ruta | Quién |
|---|---|---|
| GET | `/api/promotions/active` | empleados (el TPV) |
| GET | `/api/promotions` | admin |
| POST | `/api/promotions` | admin |
| PUT | `/api/promotions/:id` | admin |
| DELETE | `/api/promotions/:id` | admin |

El frontend replica la regla sólo para enseñar importes
(`frontend/src/utils/promocion.js`, `DraftOrderContext`); el precio que vale es
el del backend.

## Despliegue

`backend/sql/041_promociones.sql` (lo aplica `deploy.sh`). Crea las tablas y
deja creada «Black Friday» del 23 al 29/11/2026 con los tramos 10/15/20 y
**sin productos**: hasta que se elijan en Administración > Promociones no
descuenta nada.
