-- =====================================================================
-- 66_aol_resumen_con_agregados.sql — v_resumen incluye las cohortes del
-- histórico que solo tienen agregados (hoy, INT 2023-2025).
--
-- Decisión del 04/12/2026: INT 2024-2026 se compara con la cohorte inmediata
-- anterior de su modalidad, INT 2023-2025. Esa cohorte no tiene mediciones por
-- estudiante: solo los conteos por trait de su Excel («LO1_Adjusted» y
-- «LO2_Adjusted»), en agregado_cohorte. Como v_resumen solo leía medicion, la
-- cohorte no existía para el dashboard, el Word, el Excel ni la lectura de
-- impacto, y todos comparaban contra INT 2021-2023.
--
-- Ahora v_resumen suma, por trait, Below (1) + Meets (2) + Exceeds (3) de
-- agregado_cohorte para las cohortes SIN ninguna medición. Si algún día se
-- cargan las mediciones de una de ellas, sus agregados dejan de salir solos:
-- nunca se cuenta dos veces. Las filas de las demás cohortes no cambian.
--
-- Idempotente. Mantiene security_invoker y que solo la lea el backend.
-- =====================================================================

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
  group by c.id, c.codigo, c.anio_medicion, cr.id, cr.nombre_corto, cr.nombre_en, lo.codigo
union all
  -- Cohortes con solo agregados: n = no cumple + cumple + excede; el % se
  -- calcula igual que arriba (cumple + excede sobre n), no se copia el del Excel.
  select c.codigo, c.anio_medicion, cr.nombre_corto, lo.codigo,
         sum(a.n) filter (where a.nivel in ('Below (1)','Meets (2)','Exceeds (3)'))::bigint,
         round(100.0*sum(a.n) filter (where a.nivel in ('Meets (2)','Exceeds (3)'))
               / sum(a.n) filter (where a.nivel in ('Below (1)','Meets (2)','Exceeds (3)')), 1),
         coalesce(sum(a.n) filter (where a.nivel = 'Exceeds (3)'), 0)::bigint,
         coalesce(sum(a.n) filter (where a.nivel = 'Meets (2)'), 0)::bigint,
         coalesce(sum(a.n) filter (where a.nivel = 'Below (1)'), 0)::bigint,
         cr.id,
         cr.nombre_en
  from public.agregado_cohorte a
  join public.cohorte c on c.id=a.cohorte_id
  join public.criterio cr on cr.id=a.criterio_id
  join public.learning_objective lo on lo.id=cr.lo_id
  where not exists (select 1 from public.estudiante e
                      join public.medicion m on m.estudiante_id=e.id
                     where e.cohorte_id=c.id)
  group by c.id, c.codigo, c.anio_medicion, cr.id, cr.nombre_corto, cr.nombre_en, lo.codigo
  having sum(a.n) filter (where a.nivel in ('Below (1)','Meets (2)','Exceeds (3)')) > 0;

revoke all on public.v_resumen from public, anon, authenticated;
grant select on public.v_resumen to service_role;
