import type { ResultadoJuicio } from './juicio.js';

// =====================================================================
// AoL — Lo que se puede calcular no se le deja a la IA.
//
// El juicio devuelve seis puntajes, un total y on_standard. El esquema obliga a
// que existan, no a que cuadren. Medido el 03/12/2026 en la MBA INT 24-26: en
// 13 de 31 sugerencias el total no era la suma de los traits, una traía el
// trait 2 dos veces (7 líneas) y otra sumaba 11 con on_standard = true. Aquí
// el total y el corte los calcula el servidor a partir de los puntajes.
// =====================================================================

export const TRAITS = [1, 2, 3, 4, 5, 6] as const;
/** On standard = total ≥ 12 (promedio ≥ 2 sobre los 6 traits). */
export const ON_STANDARD_MIN = 12;

export const esOnStandard = (total: number) => total >= ON_STANDARD_MIN;

type TraitJuicio = ResultadoJuicio['traits'][number];

export interface ResultadoNormalizado extends ResultadoJuicio {
  /** Qué corrigió el servidor sobre la respuesta de la IA (vacío si nada). */
  correcciones?: string[];
}

/** De dos líneas del mismo trait se conserva la más completa (razón, evidencia). */
function masCompleta(a: TraitJuicio, b: TraitJuicio): TraitJuicio {
  const peso = (t: TraitJuicio) => (t.razon?.trim() ? 2 : 0) + (t.evidencia?.trim() ? 1 : 0);
  return peso(b) > peso(a) ? b : a;
}

/**
 * Corrige el total que la IA escribió dentro del párrafo («15/18, on standard»)
 * para que diga el total calculado. Solo toca cifras «N/18» y el «on/below
 * standard» que va justo detrás; el resto del texto no cambia.
 */
export function corregirTotalEnParrafo(parrafo: string, total: number, onStandard: boolean): string {
  if (!parrafo) return parrafo;
  let t = parrafo.replace(/\b\d{1,2}\s*\/\s*18\b/g, `${total}/18`);
  t = t.replace(/(\d{1,2}\/18[^.;:\n]{0,40}?)\b(on|below)([\s-])(standard)/gi, (_m, antes: string, ob: string, sep: string, std: string) => {
    const nuevo = onStandard ? 'on' : 'below';
    return `${antes}${ob[0] === ob[0].toUpperCase() ? nuevo[0].toUpperCase() + nuevo.slice(1) : nuevo}${sep}${std}`;
  });
  return t;
}

/**
 * Deja la respuesta de la IA en una forma en la que se puede confiar:
 * exactamente una línea por trait (las repetidas se funden), total = suma de
 * los puntajes, on_standard según el corte y el párrafo con ese mismo total.
 * Si falta algún trait lo dice en `faltantes`: quien llama decide (reintentar
 * o rechazar), no se inventa un puntaje.
 */
export function normalizarResultado(r: ResultadoJuicio): { resultado: ResultadoNormalizado; repetidos: number[]; faltantes: number[] } {
  const porTrait = new Map<number, TraitJuicio>();
  const repetidos = new Set<number>();
  for (const t of r.traits ?? []) {
    const id = Number(t?.trait);
    if (!TRAITS.includes(id as any)) continue;
    const previo = porTrait.get(id);
    if (previo) { repetidos.add(id); porTrait.set(id, masCompleta(previo, t)); } else porTrait.set(id, t);
  }
  const traits = TRAITS.filter((id) => porTrait.has(id)).map((id) => porTrait.get(id)!);
  const faltantes = TRAITS.filter((id) => !porTrait.has(id));
  const total = traits.reduce((s, t) => s + (Number(t.puntaje) || 0), 0);
  const completo = faltantes.length === 0;
  const on_standard = completo && esOnStandard(total);

  const correcciones: string[] = [];
  for (const id of repetidos) correcciones.push(`El trait ${id} venía repetido: se conservó una sola línea.`);
  if (completo && Number(r.total) !== total) correcciones.push(`Total recalculado: la IA había escrito ${r.total}, la suma de los 6 traits es ${total}.`);
  if (completo && Boolean(r.on_standard) !== on_standard) correcciones.push(`On standard recalculado: con ${total}/18 es ${on_standard ? 'on' : 'below'} standard.`);

  const parrafo = completo ? corregirTotalEnParrafo(r.parrafo ?? '', total, on_standard) : (r.parrafo ?? '');
  return {
    resultado: { ...r, traits, total, on_standard, parrafo, correcciones },
    repetidos: [...repetidos],
    faltantes: [...faltantes],
  };
}
