-- 042_conciliacion_banco.sql
--
-- Dos controles distintos sobre cada cobro que no es en efectivo:
--   - "reconciled" (sql/010): cuadrado con el datáfono. Lo marca quien cierra caja,
--     contra el resumen Z del TPV. No cambia.
--   - "bankReconciledAt": confirmado en el banco. Sólo lo pone la conciliación con el
--     extracto Norma 43 (/conciliacion, routes/conciliacion.js) cuando el abono del banco
--     cuadra con ese cobro. "bankDate" es la fecha del abono en el extracto.
-- No toca los datos que ya hay: todo cobro empieza sin confirmar en el banco.

ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "bankReconciledAt" TIMESTAMPTZ(6);
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "bankReconciledBy" INTEGER;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "bankDate" DATE;
