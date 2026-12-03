// Jornadas de presentación de Panelistas a partir de los hitos 12 y 13.
// Sin base de datos, para poder probarlo. Lo usa services/escaleta.ts.

export const HITO_JORNADA: Array<{ posicion: number; numero: number }> = [
  { posicion: 12, numero: 1 },
  { posicion: 13, numero: 2 },
];

/** 'AAAA-MM-DD' + n días, sin pasar por la zona horaria del servidor. */
export function sumarDias(fecha: string, n: number): string {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Qué jornada sale de cada hito de presentación.
 *
 * Normal: un día por hito (12 → jornada 1, 13 → jornada 2).
 * Con `jornadas_dos_dias` (MBA FS 25-27, 03/12/2026): cada hito abre DOS
 * jornadas, la fecha del hito y el día siguiente (12 → 1 y 2, 13 → 3 y 4).
 * Así 11/06 y 18/06 dan las presentaciones del 11, 12, 18 y 19 de junio sin
 * crear hitos nuevos. Un hito sin fecha no produce jornada.
 */
export function jornadasDeLosHitos(
  fechaDe: Map<number, string | null>, dosDias: boolean,
): Array<{ numero: number; fecha: string }> {
  const out: Array<{ numero: number; fecha: string }> = [];
  HITO_JORNADA.forEach(({ posicion, numero }, i) => {
    const fecha = fechaDe.get(posicion);
    if (!fecha) return;
    if (!dosDias) { out.push({ numero, fecha }); return; }
    out.push({ numero: i * 2 + 1, fecha });
    out.push({ numero: i * 2 + 2, fecha: sumarDias(fecha, 1) });
  });
  return out;
}

