-- 043_ficharme.sql
--
-- Conexión con Ficharme (registro de jornada). Ficharme avisa por webhook cada vez que alguien
-- ficha y la app lo consulta cada pocos minutos por si se pierde algún aviso
-- (services/ficharme.js, routes/ficharme.js).
--
--   - "User".ficharme_person_id: la persona de Ficharme que es este usuario (su UUID opaco).
--   - "User".shared_login: cuenta compartida del mostrador. Con ella hay que elegir quién
--     atiende antes de trabajar (cabecera X-Operator-Id).
--   - staff_presence: el último estado conocido de cada persona (working | on_break | off).
--   - ficharme_events: avisos ya procesados, para no aplicar dos veces el mismo.
--   - AppSettings: ficharme_mode (off | aviso | bloqueo) y ficharme_block_from (fecha a
--     partir de la cual, en modo aviso, se pasa a bloqueo parcial).

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS ficharme_person_id UUID UNIQUE;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS shared_login BOOLEAN NOT NULL DEFAULT false;

-- La cuenta "Tinte y Burbuja" del mostrador.
UPDATE "User" SET shared_login = true WHERE id = 6;

CREATE TABLE IF NOT EXISTS staff_presence (
    user_id   INTEGER PRIMARY KEY REFERENCES "User"(id) ON DELETE CASCADE,
    state     VARCHAR(10) NOT NULL,              -- working | on_break | off
    since     TIMESTAMPTZ(6),
    synced_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    source    VARCHAR(10) NOT NULL DEFAULT 'sync' -- webhook | sync
);

CREATE TABLE IF NOT EXISTS ficharme_events (
    id          UUID PRIMARY KEY,
    received_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

INSERT INTO "AppSettings" (key, value) VALUES ('ficharme_mode', 'aviso')
ON CONFLICT (key) DO NOTHING;
INSERT INTO "AppSettings" (key, value) VALUES ('ficharme_block_from', '2027-01-01')
ON CONFLICT (key) DO NOTHING;
