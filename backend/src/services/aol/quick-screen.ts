import type ExcelJS from 'exceljs';

// =====================================================================
// AoL §7.2 — Quick screen: compuertas determinísticas (R2), sin IA ni base de
// datos, para poder probarlas con archivos reales.
//
// Lo que cambió el 04/12/2026, medido sobre los 36 trabajos de la MBA INT
// 24-26 con la lógica anterior:
//  - El balance tomaba la PRIMERA fila de la columna A con «total activo»,
//    que en los 4 «no cuadra» era «Total activo corriente»: los 4 eran falsos.
//    Y 28 de 35 salían null porque la hoja no se llamaba «balance», la
//    etiqueta no estaba en la columna A o decía «pasivos» en plural.
//  - Dos PDF con índice salían «sin tabla de contenido» porque el diseño
//    separa las letras del título («C O N T E N I D O»).
//  - Un PDF hecho solo de imágenes salía «sin tabla de contenido» cuando lo
//    cierto es que no tiene ni una letra que leer.
// =====================================================================

export interface BalanceDetalle {
  hoja: string;
  fila_activo: number;
  fila_pasivo_patrimonio: number;
  periodos: number;               // columnas comparadas (con algún valor distinto de 0)
  diferencia_maxima: number;
}

/**
 * Versión de estas reglas. Va guardada en cada análisis: uno hecho con reglas
 * anteriores (sin versión) no se reutiliza aunque los archivos sean los mismos,
 * porque sus compuertas y su balance pueden estar mal.
 */
export const VERSION_QUICK_SCREEN = 2;

export interface QuickScreen {
  version: number;
  entrega_completa: boolean;
  paginas: number;
  paginas_ok: boolean;
  texto_legible: boolean;          // false = PDF de imágenes: la IA no puede leerlo
  toc: boolean | null;             // null = no se pudo revisar (PDF sin texto)
  declaracion_ia: boolean | null;  // null = no se pudo revisar (PDF sin texto)
  formulas_visibles: boolean;
  balance_cuadra: boolean | null;  // null = no se encontró el balance para comprobarlo
  balance_detalle: BalanceDetalle | null;
  compuertas_bloqueantes: string[];
  /** Versión de la extracción con que se juzgó (la pone el pipeline; ver extraccion.ts). */
  extraccion?: number;
}

export interface PaginaPdf { num: number; text: string }

export const COMPUERTA_PDF_SIN_TEXTO =
  'El PDF no tiene texto legible (páginas escaneadas o exportadas como imagen): la IA no puede leerlo';
export const COMPUERTA_SIN_TDC = 'Sin tabla de contenido';
export const COMPUERTA_SIN_FORMULAS = 'Modelo financiero sin fórmulas visibles / no verificable';

// --- PDF --------------------------------------------------------------------

/**
 * Une las letras sueltas de un título con letras espaciadas: el extractor
 * devuelve «C O N T E N I D O» y ninguna búsqueda de «contenido» lo encuentra.
 * Solo junta letras de una en una separadas por un espacio, así que el texto
 * normal no cambia salvo palabras de una letra seguidas («y a» → «ya»), lo que
 * no afecta a lo que se busca aquí.
 */
export function unirLetrasEspaciadas(texto: string): string {
  return texto.replace(/(?<!\p{L})(\p{L}) (?=\p{L}(?!\p{L}))/gu, '$1');
}

const caracteresUtiles = (t: string) => t.replace(/\s+/g, '').length;

/** ¿Tiene el PDF texto que se pueda leer? Un BP de 25 páginas trae decenas de miles de caracteres. */
export function pdfTieneTexto(paginas: number, pages: PaginaPdf[]): boolean {
  const total = pages.reduce((s, p) => s + caracteresUtiles(p.text), 0);
  return total >= Math.max(1500, 100 * Math.max(1, paginas));
}

const RE_TDC = /tabla\s*de\s*contenidos?|contenido|[íi]ndice|table\s*of\s*contents/i;
// «de» opcional en los dos sitios: Platea (INT 24-26) tituló «DECLARACIÓN USO
// INTELIGENCIA ARTIFICIAL (IA)» y la regla anterior no la encontraba (1 de 35).
const RE_DECLARACION_IA = /declaraci[oó]n\s*(del?\s*)?(el\s*)?uso\s*(de\s*)?(la\s*)?(ia|inteligencia\s*artificial)/i;

/** Busca la tabla de contenido al principio del documento (primeras 5 páginas o 6.000 caracteres). */
export function tieneTablaDeContenido(textoCompleto: string, pages: PaginaPdf[]): boolean {
  const inicio = pages.length ? pages.slice(0, 5).map((p) => p.text).join('\n') : '';
  const zonas = [textoCompleto.slice(0, 6000), inicio];
  return zonas.some((z) => RE_TDC.test(z) || RE_TDC.test(unirLetrasEspaciadas(z)));
}

export function tieneDeclaracionIa(textoCompleto: string): boolean {
  return RE_DECLARACION_IA.test(textoCompleto) || RE_DECLARACION_IA.test(unirLetrasEspaciadas(textoCompleto));
}

// --- Modelo financiero --------------------------------------------------------

function colNum(letras: string): number {
  let n = 0;
  for (const ch of letras.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** Texto visible de una celda (texto plano, texto enriquecido o resultado de fórmula). */
function textoCelda(v: any): string {
  if (v == null) return '';
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v.richText)) return v.richText.map((r: any) => r.text ?? '').join('');
  if (v.result != null && typeof v.result !== 'object') return String(v.result);
  if (typeof v.text === 'string') return v.text;
  return '';
}

/** Regla vigente (R2): más de 20 fórmulas y más del 15 % de las celdas numéricas son fórmulas. */
export function formulasVisibles(wb: ExcelJS.Workbook): boolean {
  let nFormulas = 0, nValores = 0;
  wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => {
    if ((c as any).formula) nFormulas++; else if (typeof c.value === 'number') nValores++;
  })));
  return nFormulas > 20 && nFormulas / Math.max(1, nFormulas + nValores) > 0.15;
}

// Etiquetas de la fila completa (ancladas al final: «Total activo corriente» NO es el total).
// Admiten el prefijo «= » o numeración, el plural y una unidad entre paréntesis.
const PREFIJO = String.raw`^[\s=\-–—•·*\d.)]*`;
const SUFIJO = String.raw`\s*(\(.*\))?\s*:?\s*$`;
const RE_TOTAL_ACTIVO = new RegExp(`${PREFIJO}(total\\s+(de\\s+(los\\s+)?)?activos?|activos?\\s+totale?s?)${SUFIJO}`, 'i');
const Y = String.raw`\s*(y|\+|más|mas|&|e)\s*`;
const RE_PASIVO_PATRIMONIO = new RegExp(`${PREFIJO}(total\\s+(de(l)?\\s+)?)?(`
  + `pasivos?${Y}(el\\s+)?(patrimonio|capital)(\\s+(neto|contable))?`   // Pasivo y patrimonio
  + `|(patrimonio|capital)(\\s+(neto|contable))?${Y}(el\\s+)?pasivos?`   // Patrimonio y pasivo
  + `|pas(ivos?)?\\.?${Y}pat(rimonio)?\\.?`                              // PAS+PAT
  + `)${SUFIJO}`, 'i');
// Cuando no hay fila combinada: «Total pasivos» y «Total patrimonio» por separado.
const RE_TOTAL_PASIVO = new RegExp(`${PREFIJO}(total\\s+(de\\s+(los\\s+)?)?pasivos?|pasivos?\\s+totale?s?)${SUFIJO}`, 'i');
const RE_TOTAL_PATRIMONIO = new RegExp(`${PREFIJO}(total\\s+(del?\\s+)?patrimonio(\\s+(neto|contable))?|patrimonio\\s+total)${SUFIJO}`, 'i');
// Siglas sin letras alrededor: «ESF_Proyectado» sí, «Desfase» no (\b no sirve: «_» cuenta como letra).
const RE_HOJA_BALANCE = /balance|situaci[oó]n\s*financiera|estados?\s*financieros?|(?<![a-z])(esf|eeff|bg)(?![a-z])/i;

const COLUMNAS_ETIQUETA = 6;   // las etiquetas viven en las primeras columnas (A–F)
const MAX_PERIODOS = 60;       // tope de columnas de valores a comparar

export interface Balance { cuadra: boolean | null; detalle: BalanceDetalle | null }

/**
 * ¿Cuadra el balance? Activo total = Pasivo + Patrimonio en cada período.
 *
 * Busca en todas las hojas (primero las que se llaman balance / situación
 * financiera / estados financieros) una fila «Total activo» y una «Pasivo y
 * patrimonio» con valores numéricos, con la etiqueta en las columnas A–F, y
 * compara columna a columna los valores que vienen después de la etiqueta
 * (hasta 60). Si no hay fila combinada, suma «Total pasivos» + «Total
 * patrimonio». Tolerancia: 1 unidad o una millonésima del valor, lo que sea
 * mayor.
 *
 * Solo afirma que cuadra si pudo comparar TODOS los períodos en que el activo
 * tiene valor (fórmulas sin resultado guardado que apuntan a otras hojas no se
 * pueden evaluar). Un descuadre en cualquier período sí basta para el false.
 * null si no llega a ninguna de las dos conclusiones.
 */
export function revisarBalance(wb: ExcelJS.Workbook): Balance {
  const hojas = [...wb.worksheets].sort((a, b) =>
    Number(RE_HOJA_BALANCE.test(b.name)) - Number(RE_HOJA_BALANCE.test(a.name)));

  for (const hoja of hojas) {
    // Valor numérico de una celda: el número, el resultado guardado de la
    // fórmula o, si el archivo no trae el resultado (modelos generados por
    // librería), la fórmula evaluada cuando es una suma o aritmética simple.
    const val = (col: number, fila: number, prof = 0): number => {
      if (prof > 20) return NaN;
      const v: any = hoja.getRow(fila).getCell(col).value;
      if (v == null || v === '') return NaN;
      if (typeof v === 'number') return v;
      if (typeof v === 'object') {
        if (typeof v.result === 'number') return v.result;
        if (v.result == null && v.formula) return evaluar(v.formula, prof + 1);
        return NaN;
      }
      return NaN; // un texto («Año 0», «COP») no es un valor
    };
    const evaluar = (f: string, prof: number): number => {
      let e = f.replace(/SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)/gi, (_m, c1, r1, _c2, r2) => {
        const col = colNum(c1); let s = 0;
        for (let r = Number(r1); r <= Number(r2); r++) { const x = val(col, r, prof + 1); if (!isNaN(x)) s += x; }
        return String(s);
      });
      if (/!/.test(e)) return NaN; // referencias a otras hojas: no se evalúan
      e = e.replace(/\$?([A-Z]+)\$?(\d+)/g, (_m, c, r) => String(val(colNum(c), Number(r), prof + 1)));
      if (!/^[-+*/(). \d]+$/.test(e)) return NaN;
      try { return Function(`"use strict";return (${e})`)() as number; } catch { return NaN; }
    };

    type Fila = { fila: number; colEtiqueta: number; valores: Map<number, number> };
    const activos: Fila[] = [];
    const pasivos: Fila[] = [];          // fila combinada «pasivo y patrimonio»
    const soloPasivo: Fila[] = [];
    const soloPatrimonio: Fila[] = [];
    hoja.eachRow((row, i) => {
      for (let c = 1; c <= COLUMNAS_ETIQUETA; c++) {
        const t = textoCelda(row.getCell(c).value).replace(/\s+/g, ' ').trim();
        if (!t) continue;
        const destino = RE_TOTAL_ACTIVO.test(t) ? activos
          : RE_PASIVO_PATRIMONIO.test(t) ? pasivos
          : RE_TOTAL_PASIVO.test(t) ? soloPasivo
          : RE_TOTAL_PATRIMONIO.test(t) ? soloPatrimonio : null;
        if (!destino) continue;
        const valores = new Map<number, number>();
        const ultima = Math.min(Math.max(row.cellCount, hoja.columnCount), c + MAX_PERIODOS);
        for (let k = c + 1; k <= ultima; k++) { const x = val(k, i); if (Number.isFinite(x)) valores.set(k, x); }
        if (valores.size) destino.push({ fila: i, colEtiqueta: c, valores });
        break;
      }
    });

    // «Pasivo + patrimonio» sumando las dos filas separadas (el primer total de
    // cada uno debajo del activo, o en cualquier sitio de la hoja si no hay).
    const sumadas = (a: Fila): Fila | null => {
      const elegir = (filas: Fila[]) => filas.find((f) => f.fila > a.fila) ?? filas[0];
      const pas = elegir(soloPasivo), pat = elegir(soloPatrimonio);
      if (!pas || !pat) return null;
      const valores = new Map<number, number>();
      for (const [col, v] of pas.valores) { const w = pat.valores.get(col); if (w != null) valores.set(col, v + w); }
      return valores.size ? { fila: Math.max(pas.fila, pat.fila), colEtiqueta: pas.colEtiqueta, valores } : null;
    };

    // Primer «Total activo» con números y el primer «Pasivo y patrimonio» que
    // permita concluir (preferentemente debajo, que es lo normal).
    for (const a of activos) {
      const candidatos = [...pasivos.filter((p) => p.fila > a.fila), ...pasivos.filter((p) => p.fila < a.fila)];
      const suma = sumadas(a);
      if (suma) candidatos.push(suma);
      for (const p of candidatos) {
        let periodos = 0, difMax = 0, cuadra = true, incompleto = false;
        for (const [col, va] of a.valores) {
          const vp = p.valores.get(col);
          if (vp == null) { if (va !== 0) incompleto = true; continue; }
          if (va === 0 && vp === 0) continue;
          periodos++;
          const dif = Math.abs(va - vp);
          difMax = Math.max(difMax, dif);
          if (dif > Math.max(1, 1e-6 * Math.max(Math.abs(va), Math.abs(vp)))) cuadra = false;
        }
        if (!periodos || (cuadra && incompleto)) continue;
        return {
          cuadra,
          detalle: { hoja: hoja.name, fila_activo: a.fila, fila_pasivo_patrimonio: p.fila, periodos, diferencia_maxima: Math.round(difMax * 100) / 100 },
        };
      }
    }
  }
  return { cuadra: null, detalle: null };
}

// --- Compuertas ----------------------------------------------------------------

export function quickScreen(pdf: { paginas: number; textoCompleto: string; pages: PaginaPdf[] }, wb: ExcelJS.Workbook): QuickScreen {
  const texto_legible = pdfTieneTexto(pdf.paginas, pdf.pages);
  const balance = revisarBalance(wb);
  const r: QuickScreen = {
    version: VERSION_QUICK_SCREEN,
    entrega_completa: true,
    paginas: pdf.paginas,
    paginas_ok: pdf.paginas <= 25,
    texto_legible,
    toc: texto_legible ? tieneTablaDeContenido(pdf.textoCompleto, pdf.pages) : null,
    declaracion_ia: texto_legible ? tieneDeclaracionIa(pdf.textoCompleto) : null,
    formulas_visibles: formulasVisibles(wb),
    balance_cuadra: balance.cuadra,
    balance_detalle: balance.detalle,
    compuertas_bloqueantes: [],
  };
  // Un PDF sin texto no tiene «tabla de contenido que falte»: no hay nada que leer.
  if (!r.texto_legible) r.compuertas_bloqueantes.push(COMPUERTA_PDF_SIN_TEXTO);
  else if (!r.toc) r.compuertas_bloqueantes.push(COMPUERTA_SIN_TDC);
  if (!r.formulas_visibles) r.compuertas_bloqueantes.push(COMPUERTA_SIN_FORMULAS);
  return r;
}
