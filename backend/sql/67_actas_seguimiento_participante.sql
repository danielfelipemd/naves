-- 67 — Seguimiento del correo de firma al participante.
--
-- Los participantes no encontraban cómo firmar (Daniel, 04/12/2026): «Habilitar
-- firma» no les avisaba y en NAVES «Mi acta» estaba al fondo del menú. De los 16
-- pendientes de la MBA INT 24-26, 14 nunca habían recibido el correo.
--
-- Desde ahora, al habilitar la firma le sale al participante su correo, con
-- hasta 2 recordatorios cada 3 días mientras no firme, y el panel de actas
-- muestra en qué va cada uno: sin correo / enviado / abrió / firmó.
--
--   part_correo_en      último correo de firma que le salió (aviso o recordatorio)
--   part_correo_estado  'enviado', 'sin_correo' o el error del envío
--   part_recordatorios  recordatorios ya enviados (tope 2)
--   part_abierto_en     primera vez que abrió su enlace o «Mi acta» con el acta lista
--
-- Lo ya enviado antes de hoy se toma de acta_enlace_firma (enlaces de
-- participante con correo). Idempotente.

alter table public.acta add column if not exists part_correo_en timestamptz;
alter table public.acta add column if not exists part_correo_estado text;
alter table public.acta add column if not exists part_recordatorios integer not null default 0;
alter table public.acta add column if not exists part_abierto_en timestamptz;

update public.acta a
   set part_correo_en = e.creado_en, part_correo_estado = 'enviado'
  from (select unnest(acta_ids) as acta_id, max(creado_en) as creado_en
          from public.acta_enlace_firma
         where rol = 'participante' and firmante_email is not null
         group by 1) e
 where e.acta_id = a.id and a.part_correo_en is null;

update public.acta a
   set part_abierto_en = e.abierto
  from (select unnest(acta_ids) as acta_id, min(coalesce(usado_en, creado_en)) as abierto
          from public.acta_enlace_firma
         where rol = 'participante' and ultimo_user_agent is not null
         group by 1) e
 where e.acta_id = a.id and a.part_abierto_en is null;
