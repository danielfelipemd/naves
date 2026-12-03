-- 63 — Asistentes de programa por cohorte + registro de las copias de actas.
--
-- 1. Asistentes de programa (pedido de INALDE, 03/12/2026): cada cohorte tiene
--    su lista de nombre + correo. Cuando un acta de esa cohorte queda con todas
--    sus firmas, la copia en PDF les llega también a ellas, y solo las de SU
--    cohorte. No son usuarios del sistema: no necesitan clave.
--    Se guarda en la cohorte (jsonb [{nombre, email}]) porque se edita y se
--    guarda con el formulario de la cohorte.
--
-- 2. Registro de copias enviadas: antes la única constancia era el log del
--    servidor, que se borra al reiniciar. El 03/12/2026 INALDE preguntó si las
--    copias de la MBA INT 24-26 habían llegado y no había forma de saberlo.
--
-- Idempotente. Aditivo: no toca datos existentes.

alter table cohortes
  add column if not exists asistentes_programa jsonb not null default '[]'::jsonb;

comment on column cohortes.asistentes_programa is
  'Asistentes de programa de la cohorte: [{nombre, email}]. Reciben la copia de las actas completas de ESTA cohorte.';

create table if not exists acta_copias_enviadas (
  id          bigserial primary key,
  acta_id     bigint not null references acta(id) on delete cascade,
  cohorte_id  text,
  email       text not null,
  -- 'modalidad': lista «Copia de actas firmadas» (Actas → Configuración).
  -- 'asistente': asistente de programa de la cohorte.
  origen      text not null check (origen in ('modalidad', 'asistente')),
  ok          boolean not null,
  motivo      text,
  enviado_en  timestamptz not null default now()
);
create index if not exists acta_copias_enviadas_acta_idx on acta_copias_enviadas (acta_id, enviado_en desc);

-- Solo la usa el backend con la llave de servicio.
alter table acta_copias_enviadas enable row level security;

comment on table acta_copias_enviadas is
  'Cada copia de acta completa que el sistema intentó enviar: a quién, de dónde salió el correo y si el servidor de correo la aceptó.';

-- 3. Jornadas de presentación de dos días (03/12/2026). Panelistas crea una
--    jornada por cada hito de presentación (12 y 13). La MBA FS 25-27 presenta
--    11-12 y 18-19 de junio de 2027: con esta casilla, cada hito es la fecha de
--    inicio de una jornada de dos días (la fecha y el día siguiente), sin crear
--    hitos nuevos. Las cohortes sin la casilla siguen con un día por hito.
alter table cohortes
  add column if not exists jornadas_dos_dias boolean not null default false;

comment on column cohortes.jornadas_dos_dias is
  'Si es true, los hitos 12 y 13 abren cada uno dos jornadas de Panelistas: la fecha del hito y el día siguiente.';
