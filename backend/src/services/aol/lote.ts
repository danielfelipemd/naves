// =====================================================================
// AoL — «Analizar todos»: corre el pipeline sobre una lista de trabajos.
//
// Puro (no toca base ni IA): recibe la función que analiza un trabajo, así se
// prueba con un doble. De dos en dos, porque cada análisis tarda 1-2 min y la
// API de Anthropic aguanta bien dos a la vez. Se detiene tras 3 errores
// seguidos: si la IA está caída o sin saldo, seguir solo gasta tiempo y deja
// treinta errores iguales en la pantalla.
// =====================================================================

export interface TrabajoLote { proyecto_id: string; proyecto: string }

export interface EstadoLote {
  estado: 'procesando' | 'terminado' | 'detenido';
  total: number;
  /** Terminados, bien o mal: la barra «Analizados X de N» usa este. */
  hechos: number;
  /** Con sugerencia de la IA. */
  analizados: number;
  /** Detenidos por una compuerta (no se califican con IA). */
  bloqueados: number;
  errores: Array<{ proyecto_id: string; proyecto: string; error: string }>;
  en_curso: TrabajoLote[];
  iniciado_en: string;
  terminado_en: string | null;
  /** Por qué se detuvo antes de terminar (solo si estado = 'detenido'). */
  motivo: string | null;
}

export const LOTE_CONCURRENCIA = 2;
export const LOTE_MAX_ERRORES_SEGUIDOS = 3;

export function nuevoEstadoLote(total: number, ahora = new Date()): EstadoLote {
  return {
    estado: 'procesando', total, hechos: 0, analizados: 0, bloqueados: 0,
    errores: [], en_curso: [], iniciado_en: ahora.toISOString(), terminado_en: null, motivo: null,
  };
}

/**
 * Analiza los trabajos de `concurrencia` en `concurrencia`, anotando el avance
 * en `estado` (el mismo objeto que lee el sondeo). Nunca lanza: un trabajo que
 * falla queda en `errores` y el lote sigue con el siguiente.
 */
export async function correrLote(
  trabajos: TrabajoLote[],
  analizar: (t: TrabajoLote) => Promise<{ bloqueado: boolean }>,
  estado: EstadoLote,
  opts: { concurrencia?: number; maxErroresSeguidos?: number } = {},
): Promise<EstadoLote> {
  const concurrencia = Math.max(1, opts.concurrencia ?? LOTE_CONCURRENCIA);
  const maxSeguidos = Math.max(1, opts.maxErroresSeguidos ?? LOTE_MAX_ERRORES_SEGUIDOS);
  let siguiente = 0;
  let seguidos = 0;
  let detener = false;

  const trabajador = async () => {
    while (!detener && siguiente < trabajos.length) {
      const t = trabajos[siguiente++];
      estado.en_curso.push(t);
      try {
        const r = await analizar(t);
        seguidos = 0;
        if (r.bloqueado) estado.bloqueados++; else estado.analizados++;
      } catch (e: any) {
        seguidos++;
        const error = String(e?.message ?? 'ANALISIS_FALLO');
        estado.errores.push({ proyecto_id: t.proyecto_id, proyecto: t.proyecto, error });
        if (seguidos >= maxSeguidos && !detener) {
          detener = true;
          estado.motivo = `Se detuvo tras ${maxSeguidos} errores seguidos. Último: ${error}`;
        }
      } finally {
        estado.en_curso = estado.en_curso.filter((x) => x.proyecto_id !== t.proyecto_id);
        estado.hechos++;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrencia, trabajos.length) }, trabajador));
  estado.estado = detener ? 'detenido' : 'terminado';
  estado.terminado_en = new Date().toISOString();
  return estado;
}
