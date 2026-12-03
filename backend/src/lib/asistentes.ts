// Asistentes de programa de una cohorte (pedido de INALDE, 03/12/2026).
//
// Reciben la copia en PDF de las actas completas de SU cohorte. No son usuarias
// del sistema. Aquí solo la validación, sin base de datos, para poder probarla.

const RE_EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const MAX_ASISTENTES = 10;

/** Una asistente de programa de la cohorte (no es usuaria del sistema). */
export interface AsistentePrograma { nombre: string; email: string }

/**
 * Valida la lista de asistentes de programa de una cohorte: nombre + correo,
 * una o más. Mismas reglas de correo que la lista por modalidad.
 */
export function normalizarAsistentes(entrada: unknown): { ok: true; valor: AsistentePrograma[] } | { ok: false; mensaje: string } {
  if (entrada == null) return { ok: true, valor: [] };
  if (!Array.isArray(entrada)) return { ok: false, mensaje: 'La lista de asistentes de programa no es válida.' };
  const valor: AsistentePrograma[] = [];
  const vistos = new Set<string>();
  for (const bruto of entrada) {
    const nombre = String((bruto as any)?.nombre ?? '').trim().replace(/\s+/g, ' ');
    const email = String((bruto as any)?.email ?? '').trim().toLowerCase();
    if (!nombre && !email) continue;               // fila vacía del formulario
    if (!email) return { ok: false, mensaje: `Asistente «${nombre}»: falta el correo.` };
    if (!nombre) return { ok: false, mensaje: `Asistente con correo «${email}»: falta el nombre.` };
    if (!RE_EMAIL.test(email)) return { ok: false, mensaje: `Asistentes de programa: «${email}» no es un correo válido.` };
    if (/[^\x21-\x7e]/.test(email)) return { ok: false, mensaje: `Asistentes de programa: «${email}» tiene tildes o caracteres especiales. Escríbelo sin tildes.` };
    if (vistos.has(email)) continue;
    vistos.add(email);
    valor.push({ nombre: nombre.slice(0, 120), email });
  }
  if (valor.length > MAX_ASISTENTES) return { ok: false, mensaje: `Asistentes de programa: máximo ${MAX_ASISTENTES}.` };
  return { ok: true, valor };
}

