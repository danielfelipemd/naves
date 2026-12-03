-- 64 — Devolver a «en firmas internas» las actas completas sin la firma del tribunal.
--
-- Hasta el 03/12/2026 un acta quedaba «completa» con la sola firma del
-- Director de Cohorte (avanzarEstado en routes/actas.ts). El 25/11/2026 su
-- enlace firmó de una vez 63 actas de la MBA INT 24-26 y 40 Business Plan
-- quedaron completas sin la firma del profesor NAVES (Javier Tovar Márquez 22,
-- Carlos Enrique Correa Pinedo 17, «Javier Tovar» 1 —acta 116—). La firma en
-- lote salta las completas, así que los profesores ya no podían firmarlas.
--
-- Se devuelven a 'en_firmas_internas' CONSERVANDO todas las firmas puestas
-- (participante y Director de Cohorte). Cuando firme el profesor, la regla
-- nueva las pasa solas a 'completa' (el Director de Cohorte ya firmó) y sale
-- la copia, ahora con todas las firmas.
--
-- Solo toca actas 'completa' con alguna firma de tribunal pendiente. Al
-- aplicarla (03/12/2026) eran exactamente esas 40. Respaldo previo:
-- /root/respaldos/naves/antes-actas-hitos-20261203T2103Z.sql
--
-- Idempotente: una segunda vez no encuentra nada que cambiar.

update acta a
   set estado = 'en_firmas_internas',
       completa_en = null
 where a.estado = 'completa'
   and exists (
     select 1 from jsonb_array_elements(a.firmas) f
      where f->>'rol' in ('profesor', 'director_proyecto', 'jurado')
        and coalesce(f->>'estado', '') <> 'firmada');
