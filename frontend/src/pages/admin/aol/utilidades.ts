// Utilidades de las pantallas AoL (Trabajos y Calificar).

/** Los errores del servidor llegan como «CODIGO: explicación»; se muestra la explicación. */
export function textoError(e: string): string {
  if (/^IA_NO_CONFIGURADA/.test(e)) return 'La IA no está configurada en el servidor.';
  const m = /^[A-Z_]+:\s*(.+)$/s.exec(e);
  if (m) return m[1].charAt(0).toUpperCase() + m[1].slice(1);
  return e === 'ANALISIS_FALLO' ? 'El análisis falló.' : e;
}

const RE_TOTAL = /\b(\d{1,2})\s*\/\s*18\b/g;
const RE_ESTANDAR = /(\d{1,2}\s*\/\s*18[^.;:\n]{0,40}?)\b(on|below)([\s-])(standard)/gi;

/**
 * ¿El párrafo cita otro total o el estándar contrario? Medido el 04/12/2026: en
 * 10 de 17 calificaciones firmadas el párrafo de la IA decía otro X/18 porque
 * se ajustaron los puntajes y no el texto. Devuelve qué dice el párrafo, o
 * null si coincide (o no cita ningún total).
 */
export function desajusteDelParrafo(parrafo: string, total: number, onStandard: boolean): string | null {
  const cifras = [...parrafo.matchAll(RE_TOTAL)].map((m) => Number(m[1]));
  const otras = [...new Set(cifras.filter((n) => n !== total))];
  const estandares = [...parrafo.matchAll(RE_ESTANDAR)].map((m) => m[2].toLowerCase());
  const estandarMal = estandares.some((e) => (e === 'on') !== onStandard);
  if (!otras.length && !estandarMal) return null;
  const partes: string[] = [];
  if (otras.length) partes.push(otras.map((n) => `«${n}/18»`).join(' y '));
  if (estandarMal) partes.push(`«${onStandard ? 'below' : 'on'} standard»`);
  return partes.join(' y ');
}

/** Pone en el párrafo el total y el estándar de la calificación (misma regla que el servidor). */
export function corregirTotalEnParrafo(parrafo: string, total: number, onStandard: boolean): string {
  return parrafo
    .replace(RE_TOTAL, `${total}/18`)
    .replace(RE_ESTANDAR, (_m, antes: string, ob: string, sep: string, std: string) => {
      const nuevo = onStandard ? 'on' : 'below';
      return `${antes}${ob[0] === ob[0].toUpperCase() ? nuevo[0].toUpperCase() + nuevo.slice(1) : nuevo}${sep}${std}`;
    });
}
