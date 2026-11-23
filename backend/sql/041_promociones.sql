-- 041_promociones.sql
--
-- Promociones por tramos sobre productos seleccionados (Black Friday...).
--
-- Mientras una promoción está activa y en fechas, cada pedido que se pica
-- (TPV, conector MCP) lleva el descuento solo, sin calcular nada:
--   - se cuentan las prendas del pedido que son de productos de la promoción
--     (count_mode 'units': unidades; 'products': productos distintos);
--   - el tramo más alto que se alcanza da el % (p. ej. 1 = 10 %, 2 = 15 %,
--     3 o más = 20 %);
--   - ese % se aplica sólo a las líneas de productos de la promoción.
--
-- La regla vive en backend/src/utils/promociones.js y la aplica
-- utils/presupuesto.js. El descuento va dentro del precio de la línea, igual
-- que un precio ajustado (sql/035): unitPrice = precio con la promoción,
-- price_original = tarifa, price_note = «Black Friday −20 %», y promotion_id
-- dice de qué promoción salió. Así ticket, factura y estadísticas cuadran sin
-- tocar nada más.
--
-- No se aplica sobre precios pactados, precios puestos a mano ni prendas fuera
-- de catálogo, ni a grandes clientes salvo que la promoción lo diga
-- (include_big_clients). No se acumula con el descuento del cliente: se aplica
-- el mayor de los dos.
--
-- Idempotente.

BEGIN;

CREATE TABLE IF NOT EXISTS promotion (
    id                  SERIAL PRIMARY KEY,
    name                VARCHAR(80)    NOT NULL,
    starts_on           DATE           NOT NULL,
    ends_on             DATE           NOT NULL,          -- ambos días incluidos
    active              BOOLEAN        NOT NULL DEFAULT TRUE,
    tiers               JSONB          NOT NULL,          -- [{"min": 1, "pct": 10}, ...]
    count_mode          VARCHAR(10)    NOT NULL DEFAULT 'units' CHECK (count_mode IN ('units', 'products')),
    include_big_clients BOOLEAN        NOT NULL DEFAULT FALSE,
    created_by          INTEGER        REFERENCES "User"(id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT promotion_dates_chk CHECK (ends_on >= starts_on)
);

CREATE TABLE IF NOT EXISTS promotion_product (
    promotion_id INTEGER NOT NULL REFERENCES promotion(id) ON DELETE CASCADE,
    product_id   INTEGER NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE,
    PRIMARY KEY (promotion_id, product_id)
);

-- Promoción de la que salió el precio de la línea (null = ninguna). Si la
-- promoción se borra, la línea conserva su precio y su nota.
ALTER TABLE "OrderLine"
    ADD COLUMN IF NOT EXISTS promotion_id INTEGER REFERENCES promotion(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_orderline_promotion ON "OrderLine" (promotion_id) WHERE promotion_id IS NOT NULL;

-- Black Friday 2026, ya con sus tramos. Nace sin productos: hasta que
-- administración los elija en Administración > Promociones no descuenta nada.
INSERT INTO promotion (name, starts_on, ends_on, tiers)
SELECT 'Black Friday', DATE '2026-11-23', DATE '2026-11-29',
       '[{"min": 1, "pct": 10}, {"min": 2, "pct": 15}, {"min": 3, "pct": 20}]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM promotion);

COMMIT;
