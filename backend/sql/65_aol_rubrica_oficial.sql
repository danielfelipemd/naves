-- =====================================================================
-- 65_aol_rubrica_oficial.sql — Rúbrica AoL: nombres oficiales, LO2 del
-- histórico en su trait, mediciones repetidas y la vista v_resumen cerrada.
--
-- Pedido del 04/12/2026 por quien entregó la base AoL (aol-migracion.sql).
-- Idempotente: se puede volver a correr sin mover nada dos veces.
--
-- 1. Nombres oficiales de los 6 traits y de los 2 LO (español e inglés).
--    criterio.nombre_corto pasa a guardar el nombre oficial en español: es el
--    que pintan Calificar, el dashboard y los informes.
-- 2. El histórico del LO2 estaba bajo el trait equivocado. Los Excel de
--    origen ordenan el LO2 así: modelo de negocio, plan de negocio, plan
--    financiero; la carga los puso por posición en los traits 4, 5 y 6. En
--    las 6 cohortes cargadas así: 4 → 6, 5 → 4, 6 → 5. La INT 2023-2025
--    (solo agregados) se cargó por nombre y está bien; la INT 2024-2026 la
--    escribió la plataforma con el trait correcto. Ninguna de las dos se toca.
-- 3. Volver a firmar un proyecto duplicaba sus mediciones (firma.ts hacía
--    insert sin quitar las anteriores). Se deja la más reciente por
--    estudiante × trait, solo en las que escribió la plataforma.
-- 4. v_resumen corría con los permisos de su dueño y el rol anónimo podía
--    leerla: cualquiera con la llave pública veía los resultados AoL. Ahora
--    usa los permisos de quien consulta y solo la lee el backend. Además
--    expone criterio_id (para ordenar por trait) y criterio_en.
-- 5. Documentos de la IA en v1.1: solo títulos de traits y LO alineados con
--    los nombres oficiales. El contenido de evaluación no cambia.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Nombres oficiales
-- ---------------------------------------------------------------------
update public.criterio set nombre_corto = 'Descubrir una oportunidad de negocio',
  nombre_en = 'Discover Business Opportunities' where id = 1;
update public.criterio set nombre_corto = 'Formular la oportunidad adecuadamente',
  nombre_en = 'Explain properly business opportunities.' where id = 2;
update public.criterio set nombre_corto = 'Realizar una investigación de mercado',
  nombre_en = 'Develop a market research.' where id = 3;
update public.criterio set nombre_corto = 'Elaborar un plan de negocios sostenible',
  nombre_en = 'Make a sustainable or defendable business plan.' where id = 4;
update public.criterio set nombre_corto = 'Desarrollar un plan financiero proforma',
  nombre_en = 'Develop a pro-forma financial plan that integrates economic and financial implications for the business plan.' where id = 5;
update public.criterio set nombre_corto = 'Estructurar un modelo de negocio',
  nombre_en = 'Define a business model according to the opportunities identified.' where id = 6;

comment on column public.criterio.nombre_corto is
  'Nombre oficial del trait en español (rúbrica AoL). Lo pintan Calificar, el dashboard y los informes.';

update public.learning_objective set
  nombre_en = 'Be able to discover new business opportunities or generate long-term sustainability for existing businesses.',
  nombre_es = 'Descubrir una oportunidad de negocio, formularla adecuadamente y realizar una investigación de mercado'
  where codigo = 'LO1';
update public.learning_objective set
  nombre_en = 'Be able to document in a business plan the opportunities identified and the mechanisms to develop them.',
  nombre_es = 'Elaborar un plan de negocios sostenible, desarrollar un plan financiero proforma y estructurar un modelo de negocio'
  where codigo = 'LO2';

-- ---------------------------------------------------------------------
-- 2. LO2 del histórico: cada columna del Excel a su trait
-- ---------------------------------------------------------------------
-- La guarda usa la huella del trait 4 de la FS 2022-2024 (excede/cumple/no
-- cumple): 10/46/8 = todavía con el error; 3/50/11 = ya corregido. Cualquier
-- otra cosa detiene la migración entera en vez de mover datos a ciegas.
do $$
declare
  v_huella text;
  v_n int;
begin
  select format('%s/%s/%s', sum((m.puntaje >= 3)::int), sum((m.puntaje = 2)::int), sum((m.puntaje < 2)::int))
    into v_huella
    from public.medicion m
    join public.estudiante e on e.id = m.estudiante_id
    join public.cohorte c on c.id = e.cohorte_id
   where c.codigo = 'FS 2022-2024' and m.criterio_id = 4;

  if v_huella = '3/50/11' then
    raise notice 'LO2 del histórico: ya estaba reordenado, no se mueve nada';
    return;
  end if;
  if v_huella is distinct from '10/46/8' then
    raise exception 'LO2 del histórico: huella inesperada del trait 4 en FS 2022-2024 (%). No se mueve nada.', v_huella;
  end if;

  update public.medicion m
     set criterio_id = case m.criterio_id when 4 then 6 when 5 then 4 when 6 then 5 end
    from public.estudiante e
    join public.cohorte c on c.id = e.cohorte_id
   where e.id = m.estudiante_id
     and c.codigo in ('FS 2014-2016', 'FS 2017-2019', 'FS 2019-2021',
                      'INT 2020-2022', 'INT 2021-2023', 'FS 2022-2024')
     and m.origen is null
     and m.criterio_id in (4, 5, 6);
  get diagnostics v_n = row_count;

  -- 367 estudiantes × 3 traits, contado el 04/12/2026.
  if v_n <> 1101 then
    raise exception 'LO2 del histórico: se esperaban 1101 mediciones y se movieron %. No se guarda nada.', v_n;
  end if;

  update public.cohorte
     set notas = concat_ws(' ', nullif(notas, ''),
       '04/12/2026: traits del LO2 reordenados (el Excel trae modelo de negocio, plan de negocio y plan financiero; se habían cargado por posición en los traits 4, 5 y 6).')
   where codigo in ('FS 2014-2016', 'FS 2017-2019', 'FS 2019-2021',
                    'INT 2020-2022', 'INT 2021-2023', 'FS 2022-2024');

  raise notice 'LO2 del histórico: % mediciones reordenadas', v_n;
end $$;

-- ---------------------------------------------------------------------
-- 3. Mediciones repetidas por volver a firmar: se queda la más reciente
-- ---------------------------------------------------------------------
delete from public.medicion m
 using (
   select id, row_number() over (partition by estudiante_id, criterio_id order by id desc) as rn
     from public.medicion
    where origen is not null
 ) d
 where m.id = d.id and d.rn > 1;

-- ---------------------------------------------------------------------
-- 4. v_resumen: permisos de quien consulta, sin anónimo, y con el id del trait
-- ---------------------------------------------------------------------
create or replace view public.v_resumen with (security_invoker = true) as
  select c.codigo as cohorte, c.anio_medicion, cr.nombre_corto as criterio,
         lo.codigo as lo, count(m.id) as n,
         round(100.0*sum(case when m.puntaje>=2 then 1 else 0 end)/count(m.id),1) as pct_on_standard,
         sum(case when m.puntaje>=3 then 1 else 0 end) as excede,
         sum(case when m.puntaje=2 then 1 else 0 end) as cumple,
         sum(case when m.puntaje<2 then 1 else 0 end) as no_cumple,
         cr.id as criterio_id,
         cr.nombre_en as criterio_en
  from public.medicion m
  join public.estudiante e on e.id=m.estudiante_id
  join public.cohorte c on c.id=e.cohorte_id
  join public.criterio cr on cr.id=m.criterio_id
  join public.learning_objective lo on lo.id=cr.lo_id
  group by c.id, c.codigo, c.anio_medicion, cr.id, cr.nombre_corto, cr.nombre_en, lo.codigo;

revoke all on public.v_resumen from public, anon, authenticated;
grant select on public.v_resumen to service_role;

-- ---------------------------------------------------------------------
-- 5. Documentos de la IA v1.1: solo títulos (R8: versión nueva, la 1.0 queda)
-- ---------------------------------------------------------------------
insert into public.cerebro_documento (nombre, version, contenido_md, vigente)
select nombre, '1.1',
  replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(contenido_md,
    '# Cerebro del calificador AoL NAVES — v1.0 (julio 2026)',
    '# Cerebro del calificador AoL NAVES — v1.1 (diciembre 2026)'),
    '## 4. LO1 — Be able to discover new business opportunities',
    $t$## 4. LO1 — Be able to discover new business opportunities or generate long-term sustainability for existing businesses.

*Descubrir una oportunidad de negocio, formularla adecuadamente y realizar una investigación de mercado.*$t$),
    '### Trait 1 · Descubrir la oportunidad de negocio',
    '### Trait 1 · Descubrir una oportunidad de negocio (Discover Business Opportunities)'),
    '### Trait 2 · Formular la oportunidad adecuadamente',
    '### Trait 2 · Formular la oportunidad adecuadamente (Explain properly business opportunities.)'),
    '### Trait 3 · Realizar una investigación de mercado',
    '### Trait 3 · Realizar una investigación de mercado (Develop a market research.)'),
    '## 5. LO2 — Be able to document a business plan',
    $t$## 5. LO2 — Be able to document in a business plan the opportunities identified and the mechanisms to develop them.

*Elaborar un plan de negocios sostenible, desarrollar un plan financiero proforma y estructurar un modelo de negocio.*$t$),
    '### Trait 4 · Elaborar un plan de negocios sólido',
    '### Trait 4 · Elaborar un plan de negocios sostenible (Make a sustainable or defendable business plan.)'),
    '### Trait 5 · Desarrollar un plan financiero sostenible',
    '### Trait 5 · Desarrollar un plan financiero proforma (Develop a pro-forma financial plan that integrates economic and financial implications for the business plan.)'),
    '### Trait 6 · Estructurar un modelo de negocio coherente',
    '### Trait 6 · Estructurar un modelo de negocio (Define a business model according to the opportunities identified.)'),
    '- Este cerebro se versiona (v1.0, v1.1, …); cada calificación registra la versión usada (R8).',
    $t$- Este cerebro se versiona (v1.0, v1.1, …); cada calificación registra la versión usada (R8).
- **v1.1 (04/12/2026):** solo nombres. Los títulos de los traits y de los LO quedan iguales a la
  rúbrica oficial (español e inglés). Lo que se evalúa en cada trait no cambia.$t$),
  true
from public.cerebro_documento
where nombre = 'cerebro-calificador-aol' and version = '1.0'
on conflict (nombre, version) do nothing;

insert into public.cerebro_documento (nombre, version, contenido_md, vigente)
select nombre, '1.1',
  replace(replace(contenido_md,
    '- **LO1:** *Be able to discover new business opportunities* — 3 traits.',
    '- **LO1:** *Be able to discover new business opportunities or generate long-term sustainability for existing businesses.* — 3 traits.'),
    '- **LO2:** *Be able to document a business plan* — 3 traits.',
    '- **LO2:** *Be able to document in a business plan the opportunities identified and the mechanisms to develop them.* — 3 traits.'),
  true
from public.cerebro_documento
where nombre = 'aacsb-2026-lenguaje-aol' and version = '1.0'
on conflict (nombre, version) do nothing;

insert into public.cerebro_documento (nombre, version, contenido_md, vigente)
select nombre, '1.1',
  replace(replace(replace(replace(contenido_md,
    '# Plantilla del Reporte AoL por cohorte — v1.0 (julio 2026)',
    '# Plantilla del Reporte AoL por cohorte — v1.1 (diciembre 2026)'),
    $t$**LO1 = Be able to discover new business opportunities · LO2 = Be able to
  document a business plan**$t$,
    $t$**LO1 = Be able to discover new business opportunities or generate long-term sustainability
  for existing businesses. · LO2 = Be able to document in a business plan the opportunities
  identified and the mechanisms to develop them.**$t$),
    '| LO1 — Discover business opportunities |',
    '| LO1 — Be able to discover new business opportunities or generate long-term sustainability for existing businesses. |'),
    '| LO2 — Document a business plan |',
    '| LO2 — Be able to document in a business plan the opportunities identified and the mechanisms to develop them. |'),
  true
from public.cerebro_documento
where nombre = 'plantilla-reporte-cohorte' and version = '1.0'
on conflict (nombre, version) do nothing;

-- La 1.0 deja de ser la vigente solo si su 1.1 existe.
update public.cerebro_documento d set vigente = false
 where d.version = '1.0'
   and d.nombre in ('cerebro-calificador-aol', 'aacsb-2026-lenguaje-aol', 'plantilla-reporte-cohorte')
   and exists (select 1 from public.cerebro_documento n where n.nombre = d.nombre and n.version = '1.1');
