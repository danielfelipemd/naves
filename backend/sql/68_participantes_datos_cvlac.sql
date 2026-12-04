-- 68 — Datos del participante para el CvLAC.
--
-- Daniel, 04/12/2026: botón «Exportar datos para el CvLAC» en cada cohorte,
-- con Nombres, Primer apellido, Nacionalidad, País de nacimiento, Tipo de
-- identificación, Número de identificación y Correo de cada participante.
-- Desde ahora se piden en el Excel de alta; si faltan, el listado sale igual
-- (los nombres se separan del nombre completo y lo demás queda en blanco).
--
-- Además, el número de páginas del PDF de la entrega final (columna del CvLAC)
-- se cuenta una sola vez por archivo y se guarda aquí.
--
-- Idempotente.

alter table public.participantes_lista add column if not exists nombres text;
alter table public.participantes_lista add column if not exists primer_apellido text;
alter table public.participantes_lista add column if not exists segundo_apellido text;
alter table public.participantes_lista add column if not exists nacionalidad text;
alter table public.participantes_lista add column if not exists pais_nacimiento text;
alter table public.participantes_lista add column if not exists tipo_identificacion text;

create table if not exists public.pdf_paginas (
  path       text primary key,
  paginas    integer not null,
  contado_en timestamptz not null default now()
);
alter table public.pdf_paginas enable row level security;
