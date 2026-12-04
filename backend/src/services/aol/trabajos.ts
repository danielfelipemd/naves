import { supabaseAdmin } from '../../db/supabase.js';
import { proyectosFase2 } from '../proyectos-fase2.js';

// =====================================================================
// AoL — Trabajos de una cohorte y en qué punto está cada uno. Lo usan la
// pantalla Trabajos y «Analizar todos» (que elige con esta MISMA lista, así lo
// que la pantalla cuenta y lo que el servidor analiza no pueden diferir).
// =====================================================================

/**
 * Estado del análisis IA de un trabajo:
 * - sin_entrega: faltan archivos (BP.pdf, one-pager, logo o modelo .xlsx).
 * - sin_analizar: entrega completa y sin análisis. No hay cola ni disparo
 *   automático: se analiza con «Analizar» o «Analizar todos».
 * - analizando: hay una corrida en curso en este proceso.
 * - error: la última corrida falló y no hay análisis guardado.
 * - bloqueado: analizado, pero una compuerta impide la sugerencia de la IA.
 * - revisar: sugerencia con ítems de confianza baja (citas no verificadas).
 * - sugerencia: sugerencia lista para revisar y firmar.
 */
export type EstadoAnalisis = 'sin_entrega' | 'sin_analizar' | 'analizando' | 'error' | 'bloqueado' | 'revisar' | 'sugerencia';

export interface TrabajoAol {
  proyecto_id: string;
  proyecto: string;
  integrantes: string;
  entrega: { bp: boolean; one_pager: boolean; logo: boolean; modelo: boolean };
  completa: boolean;
  estado_analisis: EstadoAnalisis;
  error_analisis: string | null;
  estado_aol: 'calificado' | 'pendiente';
}

export type CorridaEnMemoria = { estado: 'procesando' | 'listo' | 'error'; error?: string } | undefined;

/**
 * El análisis guardado manda sobre una corrida fallida: si «Volver a analizar»
 * falla, el análisis anterior sigue vigente (pipeline.ts solo lo descarta
 * cuando el nuevo terminó bien).
 */
export function estadoAnalisis(completa: boolean, hayAnalisis: boolean, resultado: any, job: CorridaEnMemoria): EstadoAnalisis {
  if (job?.estado === 'procesando') return 'analizando';
  if (hayAnalisis) {
    const traits = Array.isArray(resultado?.traits) ? resultado.traits : null;
    if (!traits) return 'bloqueado';
    return traits.some((t: any) => t.confianza === 'baja') ? 'revisar' : 'sugerencia';
  }
  if (job?.estado === 'error') return 'error';
  return completa ? 'sin_analizar' : 'sin_entrega';
}

export async function trabajosDeCohorte(
  cohorteId: string,
  corrida: (proyectoId: string) => CorridaEnMemoria,
): Promise<TrabajoAol[]> {
  const pf = await proyectosFase2(cohorteId);
  const entradas = [...pf.values()];
  const proyIds = entradas.map((e) => e.proyecto_id);
  const equipoIds = [...new Set(entradas.map((e) => e.equipo_id))];
  if (!proyIds.length) return [];

  const [cont, antes, analisis, califs] = await Promise.all([
    supabaseAdmin.from('proyecto_contenido').select('proyecto_id, one_pager_path, logo_path, modelo_financiero_path').in('proyecto_id', proyIds),
    supabaseAdmin.from('anteproyectos').select('equipo_id, archivo_proyecto_final_path').in('equipo_id', equipoIds),
    supabaseAdmin.from('aol_analisis').select('proyecto_plataforma_id, resultado').in('proyecto_plataforma_id', proyIds).eq('estado', 'sugerencia'),
    supabaseAdmin.from('aol_calificacion').select('proyecto_plataforma_id').in('proyecto_plataforma_id', proyIds),
  ]);
  for (const r of [cont, antes, analisis, califs]) if (r.error) throw new Error('AOL_TRABAJOS: ' + r.error.message);

  const contById = new Map(((cont.data ?? []) as any[]).map((x) => [x.proyecto_id, x]));
  const bpByEquipo = new Map(((antes.data ?? []) as any[]).map((x) => [x.equipo_id, x.archivo_proyecto_final_path]));
  const analisisById = new Map(((analisis.data ?? []) as any[]).map((a) => [a.proyecto_plataforma_id, a.resultado]));
  const califSet = new Set(((califs.data ?? []) as any[]).map((c) => c.proyecto_plataforma_id));

  return entradas.map((e): TrabajoAol => {
    const ct = contById.get(e.proyecto_id);
    const entrega = {
      bp: !!bpByEquipo.get(e.equipo_id),
      one_pager: !!ct?.one_pager_path,
      logo: !!ct?.logo_path,
      modelo: !!ct?.modelo_financiero_path,
    };
    const completa = entrega.bp && entrega.one_pager && entrega.logo && entrega.modelo;
    const job = corrida(e.proyecto_id);
    const estado_analisis = estadoAnalisis(completa, analisisById.has(e.proyecto_id), analisisById.get(e.proyecto_id), job);
    return {
      proyecto_id: e.proyecto_id,
      proyecto: e.proyecto,
      integrantes: e.autores ?? '',
      entrega, completa, estado_analisis,
      error_analisis: estado_analisis === 'error' ? job?.error ?? null : null,
      estado_aol: califSet.has(e.proyecto_id) ? 'calificado' : 'pendiente',
    };
  }).sort((a, b) => a.proyecto.localeCompare(b.proyecto));
}

/** Lo que analiza «Analizar todos»: entrega completa, sin análisis y sin calificar. */
export const porAnalizar = (t: TrabajoAol) =>
  t.completa && t.estado_aol === 'pendiente' && (t.estado_analisis === 'sin_analizar' || t.estado_analisis === 'error');
