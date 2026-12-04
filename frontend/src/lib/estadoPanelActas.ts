// Lo que el usuario dejó elegido en el módulo de actas (cohorte, búsqueda y
// filtro), para que al entrar a un acta y volver no tenga que elegir otra vez
// la cohorte (INALDE, 04/12/2026: «me saca del módulo y debo volver a
// seleccionar cohorte»). Lo comparten el panel, la firma en lote y la impresión
// por lotes. Vive en sessionStorage: dura lo que la pestaña, y si el navegador
// no lo permite simplemente no se recuerda.

const CLAVE = 'naves.actas.panel';

export interface EstadoPanelActas {
  cohorte?: string;
  busca?: string;
  filtro?: 'todas' | 'firmo' | 'falta';
}

export function leerEstadoPanelActas(): EstadoPanelActas {
  try {
    const v = JSON.parse(sessionStorage.getItem(CLAVE) ?? '{}');
    return v && typeof v === 'object' ? v as EstadoPanelActas : {};
  } catch { return {}; }
}

export function guardarEstadoPanelActas(cambios: EstadoPanelActas): void {
  try { sessionStorage.setItem(CLAVE, JSON.stringify({ ...leerEstadoPanelActas(), ...cambios })); }
  catch { /* sin almacenamiento: no se recuerda, nada más */ }
}

/** La cohorte a mostrar: la pedida (URL), la recordada o la primera activa. */
export function elegirCohorte(activas: Array<{ id: string }>, pedida?: string | null): string {
  const ids = activas.map((c) => c.id);
  if (pedida && ids.includes(pedida)) return pedida;
  const recordada = leerEstadoPanelActas().cohorte;
  if (recordada && ids.includes(recordada)) return recordada;
  return ids[0] ?? '';
}

/** Nombre del archivo del PDF de un acta: «acta-116-Fernando-Tannus.pdf». */
export function nombrePdfActa(id: number | string, participante?: string | null): string {
  const limpio = (participante ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `acta-${id}${limpio ? `-${limpio}` : ''}.pdf`;
}
