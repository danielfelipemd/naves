import { createHash } from 'node:crypto';
import type ExcelJS from 'exceljs';
import { supabaseAdmin } from '../../db/supabase.js';
import { downloadTrabajoGradoFile } from '../storage.js';
import { cargarXlsx } from '../../lib/excel.js';
import { cargarCerebro, juzgar, type Cerebro, type OpcionesJuicio } from './juicio.js';
import { quickScreen, VERSION_QUICK_SCREEN, type QuickScreen, type PaginaPdf } from './quick-screen.js';
import { normalizarResultado, type ResultadoNormalizado } from './resultado.js';

export type { QuickScreen } from './quick-screen.js';

// =====================================================================
// AoL §7 — Pipeline calificador. Flujo por trabajo:
//   7.2 quick screen (determinístico, quick-screen.ts) → 7.3 extracción (LEER) →
//   7.4 juicio (JUZGAR, Claude) + normalización (resultado.ts) →
//   7.5 verificación R1 + R6 → guardar aol_analisis
// =====================================================================

export const hashArchivo = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface PdfExtraido { paginas: number; textoCompleto: string; pages: PaginaPdf[]; }

async function extraerPdf(buf: Buffer): Promise<PdfExtraido> {
  // Carga diferida: pdf-parse arrastra pdfjs (pesado). Solo se carga al analizar
  // un trabajo, no al arrancar el servidor.
  const { PDFParse } = await import('pdf-parse');
  try {
    const parser = new PDFParse({ data: new Uint8Array(buf) });
    const r: any = await parser.getText();
    const pages = ((r.pages ?? []) as any[]).map((p) => ({ num: p.num ?? 0, text: String(p.text ?? '') }));
    return { paginas: r.total ?? pages.length, textoCompleto: String(r.text ?? ''), pages };
  } catch (e: any) {
    throw new Error(`PDF_ILEGIBLE: el Business Plan no se pudo abrir como PDF (${e?.message ?? 'archivo dañado'}).`);
  }
}

async function abrirModelo(buf: Buffer): Promise<ExcelJS.Workbook> {
  try {
    return await cargarXlsx(buf);
  } catch (e: any) {
    throw new Error(`MODELO_ILEGIBLE: el modelo financiero no se pudo abrir como Excel .xlsx (${e?.message ?? 'archivo dañado'}).`);
  }
}

// --- 7.3 Extracción (LEER, R4): paquetes por trait ------------------------
// Anclas pragmáticas por trait para localizar las páginas de su fuente_ia.
const ANCLAS: Record<number, RegExp | null> = {
  1: /secci[oó]n 5|(^|\D)5\.1|mercado|oportunidad|competencia/i,
  2: /(^|\D)5\.2|TAM|SAM|SOM|dimensionamiento/i,
  3: /(^|\D)5\.[34]|(^|\D)6\.[1-4]|competidor|posicionamiento|cliente|plan comercial/i,
  4: null, // tabla de contenido completa: se usa el texto de índice + todas las secciones
  5: /secci[oó]n 8|(^|\D)8\.[1-7]|econ[oó]mic|financier|vpn|tir|flujo de caja|balance/i,
  6: /secci[oó]n 3|(^|\D)3\.[123]|canvas|concepto del negocio|oferta de valor/i,
};

// Número de columna → letras de Excel (1=A, 27=AA).
function colLetra(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

function extraerExcelTexto(wb: ExcelJS.Workbook): string {
  const partes: string[] = [];
  for (const ws of wb.worksheets) {
    const filas: string[] = [];
    ws.eachRow((row, i) => {
      if (i > 60) return;
      const celdas: string[] = [];
      row.eachCell((c, col) => {
        const v = (c as any).formula ? c.result ?? c.value : c.value;
        const txt = v == null ? '' : String(typeof v === 'object' ? (v as any).result ?? '' : v).trim();
        if (txt) celdas.push(`${ws.name}!${colLetra(col)}${i}=${txt}`);
      });
      if (celdas.length) filas.push(celdas.join('  '));
    });
    if (filas.length) partes.push(`--- Hoja ${ws.name} ---\n${filas.join('\n')}`);
  }
  return partes.join('\n\n').slice(0, 20000);
}

interface Trait { id: number; nombre_en: string; fuente_ia: string; }

function paquetesPorTrait(pages: Array<{ num: number; text: string }>, traits: Trait[], excelTexto: string): string {
  const bloques: string[] = [];
  for (const t of traits.sort((a, b) => a.id - b.id)) {
    const anc = ANCLAS[t.id];
    const rel = anc ? pages.filter((p) => anc.test(p.text)) : pages; // trait 4: todo el documento
    const extractos = rel.length
      ? rel.map((p) => `[p.${p.num}] ${p.text.replace(/\s+/g, ' ').trim()}`)
      : ['SECCIÓN NO ENCONTRADA'];
    let bloque = `=== TRAIT ${t.id} — ${t.nombre_en} ===\nLA IA CONSULTA: ${t.fuente_ia}\n${extractos.join('\n\n')}`;
    if (t.id === 5) bloque += `\n\n[MODELO FINANCIERO EN EXCEL]\n${excelTexto}`;
    bloques.push(bloque);
  }
  return bloques.join('\n\n').slice(0, 120000);
}

// --- 7.5 Verificación R1 (candado de citas) -------------------------------
const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').toLowerCase().trim();

export function verificarR1(resultado: ResultadoNormalizado, textoCompleto: string, extractoExcel: string): string[] {
  const fuente = norm(textoCompleto + ' ' + extractoExcel);
  const rechazados: string[] = [];
  for (const t of resultado.traits ?? []) {
    if (t.evidencia && !fuente.includes(norm(t.evidencia))) rechazados.push(`trait ${t.trait}`);
  }
  const chequeos = [...(resultado.modelo_financiero?.interna ?? []), ...(resultado.modelo_financiero?.coherencia_bp ?? [])];
  for (const c of chequeos) {
    if (c.estado !== 'NO_VERIFICABLE' && c.evidencia && !fuente.includes(norm(c.evidencia))) rechazados.push(`chequeo ${c.chequeo}`);
  }
  return rechazados;
}

// --- Orquestación ---------------------------------------------------------
export interface AnalisisResultado {
  quick: QuickScreen;
  resultado: ResultadoNormalizado | null; // null si una compuerta bloqueó
  rechazados_r1: string[];
  version_cerebro: string;
  bp_pdf_hash: string;
  modelo_xlsx_hash: string;
}

const pedirTraitsFaltantes = (faltan: number[]) =>
  `CORRECCIÓN: la respuesta anterior no traía ${faltan.length === 1 ? 'el trait' : 'los traits'} ${faltan.join(', ')}. ` +
  'Entregue EXACTAMENTE seis elementos en "traits", uno por cada trait del 1 al 6, sin repetir ninguno.';

/**
 * Juicio de la IA ya normalizado (resultado.ts): una línea por trait, total =
 * suma, on_standard por el corte. Si falta algún trait se le pide una vez más
 * nombrando los que faltan; si sigue faltando, se rechaza: no se inventa un
 * puntaje ni se guarda una sugerencia incompleta.
 */
async function juzgarNormalizado(
  cerebro: Cerebro, quick: QuickScreen, paquetes: string, excelTexto: string,
  reintentoCitas: string[] | undefined, opts: OpcionesJuicio,
): Promise<ResultadoNormalizado> {
  const primero = normalizarResultado(await juzgar(cerebro, quick, paquetes, excelTexto, reintentoCitas, opts));
  if (!primero.faltantes.length) return primero.resultado;
  const instruccionExtra = [opts.instruccionExtra, pedirTraitsFaltantes(primero.faltantes)].filter(Boolean).join('\n\n');
  const segundo = normalizarResultado(await juzgar(cerebro, quick, paquetes, excelTexto, reintentoCitas, { ...opts, instruccionExtra }));
  if (segundo.faltantes.length) {
    throw new Error(`IA_RESPUESTA_INCOMPLETA: la IA no calificó ${segundo.faltantes.length === 1 ? 'el trait' : 'los traits'} ${segundo.faltantes.join(', ')} ni al segundo intento. Vuelva a analizar el trabajo.`);
  }
  return segundo.resultado;
}

// Corre el pipeline sobre buffers (usado por el endpoint y por el test de fixtures).
export async function analizarBuffers(bpPdf: Buffer, modeloXlsx: Buffer, opts: OpcionesJuicio = {}): Promise<AnalisisResultado> {
  const cerebro = await cargarCerebro();
  const bp_pdf_hash = hashArchivo(bpPdf);
  const modelo_xlsx_hash = hashArchivo(modeloXlsx);

  // El libro se abre UNA vez (cargarXlsx también abre los .xlsx con prefijo x:).
  const [pdf, wb] = await Promise.all([extraerPdf(bpPdf), abrirModelo(modeloXlsx)]);
  const quick = quickScreen(pdf, wb);

  // Compuerta bloqueante → no se califica (§7.2).
  if (quick.compuertas_bloqueantes.length) {
    return { quick, resultado: null, rechazados_r1: [], version_cerebro: cerebro.version, bp_pdf_hash, modelo_xlsx_hash };
  }

  const { data: traits } = await supabaseAdmin.from('criterio').select('id, nombre_en, fuente_ia').order('id');
  const excelTexto = extraerExcelTexto(wb);
  const paquetes = paquetesPorTrait(pdf.pages, (traits ?? []) as Trait[], excelTexto);

  let resultado = await juzgarNormalizado(cerebro, quick, paquetes, excelTexto, undefined, opts);
  // 7.5 R1 + rehacer una vez los ítems no verificados.
  let rechazados = verificarR1(resultado, pdf.textoCompleto, excelTexto);
  if (rechazados.length) {
    try {
      const rehecho = await juzgarNormalizado(cerebro, quick, paquetes, excelTexto, rechazados, opts);
      resultado = rehecho;
      rechazados = verificarR1(resultado, pdf.textoCompleto, excelTexto);
    } catch { /* si el reintento falla o llega incompleto, se conserva el primer resultado y sus rechazos */ }
  }
  // R6: los ítems que sigan rechazados se marcan confianza baja y sin evidencia (jamás mostrar cita no verificada).
  if (rechazados.length && resultado.traits) {
    for (const t of resultado.traits) {
      if (rechazados.includes(`trait ${t.trait}`)) { t.confianza = 'baja'; t.evidencia = ''; }
    }
  }
  return { quick, resultado, rechazados_r1: rechazados, version_cerebro: cerebro.version, bp_pdf_hash, modelo_xlsx_hash };
}

// Descarga los archivos del trabajo, corre el pipeline y guarda aol_analisis.
// Invalida (descarta) el análisis previo si cambió el hash de los archivos.
export async function analizarProyecto(
  proyectoId: string, opts: { forzar?: boolean } = {},
): Promise<{ analisis_id: number | null; quick: QuickScreen; bloqueado: boolean; reutilizado: boolean }> {
  // Resolver equipo/cohorte + rutas de los archivos. El BP.pdf vive en el
  // anteproyecto del equipo (proyectos.anteproyecto_id → anteproyectos).
  const { data: proy } = await supabaseAdmin
    .from('proyectos').select('id, nombre, anteproyecto_id').eq('id', proyectoId).maybeSingle();
  if (!(proy as any)?.anteproyecto_id) throw new Error('ENTREGA_INCOMPLETA: el proyecto no tiene anteproyecto asociado');
  const { data: ante } = await supabaseAdmin
    .from('anteproyectos').select('equipo_id, archivo_proyecto_final_path, equipos(cohorte_id)').eq('id', (proy as any).anteproyecto_id).maybeSingle();
  const bpPath = (ante as any)?.archivo_proyecto_final_path as string | null;
  const cohorteId = (ante as any)?.equipos?.cohorte_id ?? '';
  const { data: cont } = await supabaseAdmin
    .from('proyecto_contenido').select('modelo_financiero_path').eq('proyecto_id', proyectoId).maybeSingle();
  const modeloPath = (cont as any)?.modelo_financiero_path as string | null;
  if (!bpPath || !modeloPath) throw new Error('ENTREGA_INCOMPLETA: falta BP.pdf o modelo financiero .xlsx');

  const [bpPdf, modeloXlsx] = await Promise.all([downloadTrabajoGradoFile(bpPath), downloadTrabajoGradoFile(modeloPath)]);

  // Mismos archivos y mismo cerebro que el análisis vigente → se reutiliza, no
  // se vuelve a pagar. Cada análisis cuesta ~USD 0,50 con Opus 4.8 y el
  // 03/12/2026 se fueron USD 20 en una tarde (Daniel: «es demasiado consumo»).
  // Un cerebro nuevo o una re-entrega sí analizan de nuevo; «forzar» también.
  if (!opts.forzar) {
    const { data: vigente } = await supabaseAdmin.from('aol_analisis')
      .select('id, quick_screen, resultado, version_cerebro')
      .eq('proyecto_plataforma_id', proyectoId).eq('estado', 'sugerencia')
      .eq('bp_pdf_hash', hashArchivo(bpPdf)).eq('modelo_xlsx_hash', hashArchivo(modeloXlsx))
      .order('creado_en', { ascending: false }).limit(1).maybeSingle();
    // Y mismas reglas de compuertas: un análisis anterior a VERSION_QUICK_SCREEN
    // pudo bloquearse por una compuerta falsa o guardar un balance mal calculado.
    if (vigente && (vigente as any).version_cerebro === (await cargarCerebro()).version
      && (vigente as any).quick_screen?.version === VERSION_QUICK_SCREEN) {
      const v = vigente as any;
      return { analisis_id: v.id, quick: v.quick_screen, bloqueado: !v.resultado?.traits, reutilizado: true };
    }
  }

  const out = await analizarBuffers(bpPdf, modeloXlsx);

  // Descartar análisis previos de este proyecto (re-entrega / re-análisis).
  await supabaseAdmin.from('aol_analisis').update({ estado: 'descartado' }).eq('proyecto_plataforma_id', proyectoId).eq('estado', 'sugerencia');

  const { data: ins, error } = await supabaseAdmin.from('aol_analisis').insert({
    proyecto_plataforma_id: proyectoId,
    cohorte_codigo: cohorteId,
    bp_pdf_hash: out.bp_pdf_hash,
    modelo_xlsx_hash: out.modelo_xlsx_hash,
    quick_screen: out.quick,
    resultado: out.resultado ?? { bloqueado: true, compuertas: out.quick.compuertas_bloqueantes },
    version_cerebro: out.version_cerebro,
    estado: 'sugerencia',
  }).select('id').maybeSingle();
  if (error) throw new Error('AOL_ANALISIS_DB: ' + error.message);

  return { analisis_id: (ins as any)?.id ?? null, quick: out.quick, bloqueado: out.resultado === null, reutilizado: false };
}
