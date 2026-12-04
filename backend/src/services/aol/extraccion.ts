import type ExcelJS from 'exceljs';
import type { PaginaPdf } from './quick-screen.js';

// =====================================================================
// AoL §7.3 — Extracción (LEER, R4): lo que la IA recibe del Business Plan y
// del modelo financiero. Puro: sin base ni IA, para probarlo con archivos reales.
//
// Lo que cambió el 04/12/2026. Antes cada trait recibía SUS páginas por
// separado y el trait 4 el documento entero, todo cortado a 120.000
// caracteres. Las páginas se repetían tanto que el corte caía en el trait 3
// o el 4: en los 5 trabajos revisados a mano ningún extracto traía el
// bloque del trait 6, y en 4 tampoco el del 5. Y el Excel se cortaba a
// 20.000 caracteres en el orden de las hojas: en Nutrición la portada (celdas
// combinadas repetidas de B a K) se lo comía entero y no llegaba ni el
// PyG ni el balance.
//
// Ahora: una guía por trait (qué consultar y en qué páginas aparece) y el
// texto de cada página UNA sola vez; el Excel por relevancia de la hoja, sin
// repetir celdas combinadas, con tope por hoja y lista de lo que no cupo.
// =====================================================================

/** Sube cuando cambia lo que se le manda a la IA: un análisis anterior no se reutiliza. */
export const VERSION_EXTRACCION = 2;

/** Tope del texto del BP (una mediana de ~55.000 caracteres; el tope solo frena un caso extremo). */
export const MAX_TEXTO_BP = 160_000;
/**
 * Tope total del modelo financiero y por hoja: ~7 hojas (balance, resultados,
 * flujo, rentabilidad, escenarios…). Con el BP completo (mediana ~68.000) la
 * petición queda en ~140.000 caracteres, lo mismo que la anterior.
 */
export const MAX_EXCEL = 70_000;
export const MAX_EXCEL_POR_HOJA = 9_000;
export const MAX_FILAS_POR_HOJA = 150;
/**
 * Si sobra espacio en el tope total, una hoja recortada se amplía hasta aquí
 * (Platea: la hoja «Evaluación» quedaba en 9.000 caracteres y el Excel entero
 * en ~45.000, con el P&G y los indicadores fuera).
 */
export const MAX_FILAS_AMPLIADA = 400;

export interface TraitGuia { id: number; nombre_en: string; fuente_ia: string }

// Anclas para señalar, por trait, las páginas donde aparece lo que mira.
const ANCLAS: Record<number, RegExp | null> = {
  1: /secci[oó]n 5|(^|\D)5\.1|mercado|oportunidad|competencia/i,
  2: /(^|\D)5\.2|TAM|SAM|SOM|dimensionamiento/i,
  3: /(^|\D)5\.[34]|(^|\D)6\.[1-4]|competidor|posicionamiento|cliente|plan comercial/i,
  4: null, // el documento entero: índice y todas las secciones
  5: /secci[oó]n 8|(^|\D)8\.[1-7]|econ[oó]mic|financier|vpn|tir|flujo de caja|balance/i,
  6: /secci[oó]n 3|(^|\D)3\.[123]|canvas|concepto del negocio|oferta de valor/i,
};

const limpiar = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * El Business Plan para la IA: guía por trait + texto de cada página una vez.
 * Las páginas vacías (imágenes) se nombran para que la IA sepa que existen.
 */
export function textoBpParaIa(pages: PaginaPdf[], traits: TraitGuia[]): string {
  const paginas = [...pages].sort((a, b) => a.num - b.num).map((p) => ({ num: p.num, text: limpiar(p.text) }));
  const guia = [...traits].sort((a, b) => a.id - b.id).map((t) => {
    const anc = ANCLAS[t.id];
    let donde: string;
    if (!anc) donde = 'todo el documento (índice y todas las secciones)';
    else {
      const nums = paginas.filter((p) => anc.test(p.text)).map((p) => `p.${p.num}`);
      donde = nums.length ? `páginas ${nums.join(', ')}` : 'ninguna página lo nombra: buscar en todo el documento';
    }
    if (t.id === 5) donde += '; y el MODELO FINANCIERO EN EXCEL (sección de abajo)';
    return `- TRAIT ${t.id} — ${t.nombre_en}. LA IA CONSULTA: ${t.fuente_ia}. Dónde aparece: ${donde}.`;
  });

  const cuerpo: string[] = [];
  let usado = 0;
  for (let i = 0; i < paginas.length; i++) {
    const p = paginas[i];
    const linea = `[p.${p.num}] ${p.text || '(página sin texto legible: imagen o escaneo)'}`;
    if (usado + linea.length > MAX_TEXTO_BP) {
      cuerpo.push(`[TEXTO RECORTADO POR TAMAÑO: no se incluyen las páginas ${p.num} a ${paginas[paginas.length - 1].num}]`);
      break;
    }
    cuerpo.push(linea);
    usado += linea.length + 2;
  }
  return `GUÍA POR TRAIT (dónde mirar; el texto de cada página va una sola vez más abajo):\n${guia.join('\n')}\n\n`
    + `TEXTO DEL BUSINESS PLAN, PÁGINA POR PÁGINA:\n${cuerpo.join('\n\n')}`;
}

// Número de columna → letras de Excel (1=A, 27=AA).
export function colLetra(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

// Hojas por relevancia para el juicio financiero (la primera regla que casa).
const PRIORIDAD_HOJAS: RegExp[] = [
  // «Estados financieros» escrito entero vale lo mismo que «EEFF» (Genómica).
  /balance|situaci[oó]n\s*financiera|estados?\s*financieros?|(?<![a-z])(esf|eeff|bg)(?![a-z])/i,
  /resultado|p\s*[&y]\s*g|pyg|p[eé]rdidas|ganancias|(?<![a-z])(eerr|er)(?![a-z])/i,
  /flujo|caja|cash|(?<![a-z])(fcl|fcf)(?![a-z])/i,
  /indicador|rentabilidad|vpn|(?<![a-z])(van|tir|wacc)(?![a-z])|valoraci[oó]n|evaluaci[oó]n/i,
  /equilibrio/i,
  // La proyección con nombre propio («Modelo_Base», «7b.Modelo Financiero»,
  // «04_Motor_Financiero»): sin esta regla iba al final y en Silver Living no cabía.
  /modelo|motor|proyecci[oó]n/i,
  /escenario|sensibilidad/i,
  // El detalle que alimenta el P&G («Costos», «Ingresos_software», «Unidad_hogar»).
  /ingreso|venta|costo|gasto|n[oó]mina|unidad|inversi[oó]n|capex|opex/i,
  /financier/i,
  /supuesto|premisa|par[aá]metro|input/i,
  /resumen|tablero|dashboard/i,
];
// Una variante de escenario («Modelo_Optimista», «PyG conservador») va con los
// escenarios, no con el caso base que comparte su nombre.
const VARIANTE_ESCENARIO = /conservador|optimista|pesimista|acelerad|ambicios|estr[eé]s/i;
const I_ESCENARIOS = PRIORIDAD_HOJAS.findIndex((re) => re.test('escenario'));
const prioridad = (nombre: string) => {
  if (VARIANTE_ESCENARIO.test(nombre)) return I_ESCENARIOS;
  const i = PRIORIDAD_HOJAS.findIndex((re) => re.test(nombre));
  return i < 0 ? PRIORIDAD_HOJAS.length : i;
};

/** Valor legible de una celda: el resultado guardado de la fórmula, sin decimales de más. */
function textoCelda(c: ExcelJS.Cell): string {
  let v: any = c.value;
  if (v && typeof v === 'object') {
    if ('formula' in v || 'sharedFormula' in v) v = v.result;
    else if ('richText' in v) v = (v.richText as any[]).map((r) => r.text).join('');
    else if ('text' in v) v = v.text;
    else if ('error' in v) v = v.error;
  }
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(4)));
  if (v && typeof v === 'object') return '';
  return v == null ? '' : String(v).trim();
}

function textoHoja(ws: ExcelJS.Worksheet, tope = MAX_EXCEL_POR_HOJA, maxFilas = MAX_FILAS_POR_HOJA): { texto: string; filas: number; recortada: boolean } {
  const lineas: string[] = [];
  let usado = 0, recortada = false, filas = 0;
  ws.eachRow((row, i) => {
    if (recortada) return;
    if (i > maxFilas) { recortada = true; return; }
    const celdas: string[] = [];
    row.eachCell((c, col) => {
      // Una celda combinada se lee una vez (en su celda maestra), no repetida en cada columna.
      if (c.isMerged && c.master && c.master.address !== c.address) return;
      const t = textoCelda(c);
      if (t) celdas.push(`${ws.name}!${colLetra(col)}${i}=${t}`);
    });
    if (!celdas.length) return;
    const linea = celdas.join('  ');
    if (usado + linea.length > tope) { recortada = true; return; }
    lineas.push(linea);
    usado += linea.length + 1;
    filas++;
  });
  return { texto: lineas.join('\n'), filas, recortada };
}

/**
 * El modelo financiero para la IA: las hojas de estados financieros primero,
 * cada una con su tope, hasta el tope total. Lo que no cupo se nombra.
 */
export function excelParaIa(wb: ExcelJS.Workbook): string {
  const hojas = wb.worksheets
    .map((ws, orden) => ({ ws, orden, prio: prioridad(ws.name) }))
    .sort((a, b) => a.prio - b.prio || a.orden - b.orden);
  const bloque = (ws: ExcelJS.Worksheet, h: { texto: string; recortada: boolean }) =>
    `--- Hoja ${ws.name}${h.recortada ? ' (recortada por tamaño: solo las primeras filas)' : ''} ---\n${h.texto}`;
  const dentro: Array<{ ws: ExcelJS.Worksheet; texto: string; recortada: boolean }> = [];
  const fuera: string[] = [];
  let usado = 0;
  for (const { ws } of hojas) {
    const h = textoHoja(ws);
    if (!h.texto) continue;
    const b = bloque(ws, h);
    if (usado + b.length > MAX_EXCEL) { fuera.push(ws.name); continue; }
    dentro.push({ ws, texto: b, recortada: h.recortada });
    usado += b.length + 2;
  }
  // Segunda vuelta: lo que sobra del tope total amplía las hojas recortadas, en
  // el mismo orden de relevancia. Nunca pasa del tope total.
  for (const d of dentro) {
    const libre = MAX_EXCEL - usado;
    if (!d.recortada || libre < 500) continue;
    const h = textoHoja(d.ws, d.texto.length + libre - 200, MAX_FILAS_AMPLIADA);
    const b = bloque(d.ws, h);
    if (b.length <= d.texto.length || usado - d.texto.length + b.length > MAX_EXCEL) continue;
    usado += b.length - d.texto.length;
    d.texto = b;
    d.recortada = h.recortada;
  }
  const partes = dentro.map((d) => d.texto);
  if (fuera.length) partes.push(`[HOJAS NO INCLUIDAS POR TAMAÑO: ${fuera.join(', ')}]`);
  return partes.join('\n\n');
}
