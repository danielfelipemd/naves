// Exportación «Datos para el CvLAC» de una cohorte (Daniel, 04/12/2026).
//
// Un Excel con una fila por participante y por cada profesor de su acta
// (director del proyecto / profesor NAVES y cada jurado), con lo que pide el
// formulario de «Trabajos dirigidos» del CvLAC:
//
//   Trabajo:      tipo de producto (fijo), nombre del trabajo, fecha de inicio
//                 (Kick Off de la cohorte), fecha de fin (entrega final de la
//                 cohorte), tipo de orientación (Director / Jurado), número de
//                 páginas del PDF de la entrega final, institución (fija).
//   Participante: nombres, primer apellido, nacionalidad, país de nacimiento,
//                 tipo de identificación, número de identificación, correo.
//   Profesor:     nombre completo y rol en el acta.
//
// Si faltan datos el listado sale igual: los nombres se separan del nombre
// completo y lo demás queda en blanco. Un participante sin acta todavía sale
// con el proyecto y el director de su equipo (si ya los tiene).

import ExcelJS from 'exceljs';
import { supabaseAdmin } from '../db/supabase.js';
import { decryptPII } from '../auth/crypto.js';
import { downloadTrabajoGradoFile } from './storage.js';

export const TIPO_PRODUCTO_CVLAC = 'Trabajo de grado de maestría';
export const INSTITUCION_CVLAC = 'INALDE Business School';

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

// ---------------------------------------------------------------------------
// Nombres y apellidos a partir del nombre completo
// ---------------------------------------------------------------------------

// Partículas que van pegadas a la palabra siguiente: «de la Torre», «del Castillo».
const PARTICULAS = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'san', 'van', 'von', 'da', 'do', 'dos', 'di']);

/** Agrupa las palabras del nombre, uniendo las partículas con la palabra que las sigue. */
function bloquesDeNombre(completo: string): string[] {
  const palabras = completo.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const out: string[] = [];
  let pendiente: string[] = [];
  for (const p of palabras) {
    pendiente.push(p);
    if (!PARTICULAS.has(p.toLowerCase())) { out.push(pendiente.join(' ')); pendiente = []; }
  }
  if (pendiente.length) {
    if (out.length) out[out.length - 1] += ' ' + pendiente.join(' ');
    else out.push(pendiente.join(' '));
  }
  return out;
}

/**
 * Separa un nombre completo colombiano en nombres y apellidos:
 *   4 o más bloques → los dos últimos son apellidos («Juan Pablo | Davila Velásquez»)
 *   3 bloques       → 1 nombre + 2 apellidos («Fernando | Tannus Serrano»)
 *   2 bloques       → 1 nombre + 1 apellido
 * Es una suposición: cuando el Excel de alta trae las columnas separadas, mandan esas.
 */
export function separarNombre(completo: string): { nombres: string; primerApellido: string; segundoApellido: string } {
  const b = bloquesDeNombre(completo ?? '');
  if (b.length <= 1) return { nombres: b[0] ?? '', primerApellido: '', segundoApellido: '' };
  if (b.length === 2) return { nombres: b[0], primerApellido: b[1], segundoApellido: '' };
  if (b.length === 3) return { nombres: b[0], primerApellido: b[1], segundoApellido: b[2] };
  return { nombres: b.slice(0, -2).join(' '), primerApellido: b[b.length - 2], segundoApellido: b[b.length - 1] };
}

/** «Pérez Gómez» → primer «Pérez», segundo «Gómez» (respetando «de la Torre»). */
export function separarApellidos(apellidos: string): { primer: string; segundo: string } {
  const b = bloquesDeNombre(apellidos ?? '');
  return { primer: b[0] ?? '', segundo: b.slice(1).join(' ') };
}

// ---------------------------------------------------------------------------
// Páginas del PDF de la entrega final (contadas una vez y guardadas)
// ---------------------------------------------------------------------------

async function contarPaginasPdf(buf: Buffer): Promise<number | null> {
  // Carga diferida: pdf-parse arrastra pdfjs (pesado).
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buf) });
  try {
    const info: any = await parser.getInfo();
    const n = Number(info?.total);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  } finally {
    try { await parser.destroy(); } catch { /* nada */ }
  }
}

async function paginasDe(paths: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unicos = [...new Set(paths.filter(Boolean))];
  if (!unicos.length) return out;
  const { data: guardadas } = await supabaseAdmin.from('pdf_paginas').select('path, paginas').in('path', unicos);
  for (const g of (guardadas ?? []) as any[]) out.set(g.path, g.paginas);
  const faltan = unicos.filter((p) => !out.has(p));
  // De a 3 a la vez: son PDF de varios MB y el servidor atiende a todos.
  for (let i = 0; i < faltan.length; i += 3) {
    await Promise.all(faltan.slice(i, i + 3).map(async (path) => {
      try {
        const n = await contarPaginasPdf(await downloadTrabajoGradoFile(path));
        if (n) {
          out.set(path, n);
          await supabaseAdmin.from('pdf_paginas').upsert({ path, paginas: n, contado_en: new Date().toISOString() });
        }
      } catch (e) {
        console.warn('[cvlac] no se pudieron contar las páginas de', path, (e as Error).message);
      }
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Excel
// ---------------------------------------------------------------------------

const ROL_EN_ACTA: Record<string, string> = {
  business_plan: 'Profesor NAVES',
  caso: 'Director del proyecto',
  proyecto_investigacion: 'Director del proyecto',
};

const NOMBRE_MODALIDAD: Record<string, string> = {
  business_plan: 'Business Plan',
  caso: 'Caso',
  proyecto_investigacion: 'Proyecto de investigación',
};

interface Profesor { nombre: string; orientacion: 'Director' | 'Jurado'; rol: string }

const dec = (s: string | null | undefined) => { try { return s ? decryptPII(s) : ''; } catch { return ''; } };

/** «2026-12-02» → «Diciembre 2026» (mes y año, como los pide el CvLAC). */
function mesAnio(fecha: string | null | undefined): string {
  if (!fecha) return '';
  const m = String(fecha).match(/^(\d{4})-(\d{2})/);
  if (!m) return '';
  return `${MESES[parseInt(m[2], 10) - 1]} ${m[1]}`;
}

function fechaBogota(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }); // AAAA-MM-DD
}

export async function excelCvlacCohorte(cohorteId: string): Promise<{ buffer: Buffer; nombreArchivo: string; filas: number } | null> {
  const { data: coh, error: errCoh } = await supabaseAdmin.from('cohortes')
    .select('id, etiqueta, fecha_inicio, fecha_limite_proyecto_final').eq('id', cohorteId).maybeSingle();
  if (errCoh) throw new Error(errCoh.message);
  if (!coh) return null;

  const consultas = await Promise.all([
    supabaseAdmin.from('cohorte_hitos').select('posicion, nombre, fecha').eq('cohorte_id', cohorteId),
    supabaseAdmin.from('participantes_lista')
      .select('id, nombre_completo, nombres, primer_apellido, nacionalidad, pais_nacimiento, tipo_identificacion, cedula_encriptada, email_encriptado')
      .eq('cohorte_id', cohorteId).order('nombre_completo').order('id'),
    supabaseAdmin.from('acta')
      .select('id, participante_id, equipo_id, modalidad, nombre_proyecto, director_nombre, jurados, creado_en')
      .eq('cohorte_id', cohorteId).is('anulada_en', null).order('creado_en'),
    supabaseAdmin.from('equipos')
      .select('id, tipo_trabajo_grado, director_id, proyecto_definitivo_id, miembros_equipo(participante_id)')
      .eq('cohorte_id', cohorteId),
  ]);
  // Un listado a medias (sin participantes o sin actas) pasaría por bueno: mejor fallar.
  const fallo = consultas.find((c) => c.error);
  if (fallo?.error) throw new Error(fallo.error.message);
  const [{ data: hitos }, { data: parts }, { data: actas }, { data: equipos }] = consultas;

  // Fechas del trabajo: Kick Off (hito 1) y Entrega final (hito 10); si el
  // cronograma no las tiene, el inicio de la cohorte y la fecha límite final.
  const hito = (pos: number, re: RegExp) => ((hitos ?? []) as any[]).find((h) => h.posicion === pos && re.test(h.nombre ?? ''))
    ?? ((hitos ?? []) as any[]).find((h) => re.test(h.nombre ?? ''));
  const kickOff = hito(1, /kick\s*off/i)?.fecha ?? (coh as any).fecha_inicio ?? null;
  const entregaFinal = hito(10, /entrega\s+final/i)?.fecha ?? fechaBogota((coh as any).fecha_limite_proyecto_final);
  const fechaInicio = mesAnio(kickOff);
  const fechaFin = mesAnio(entregaFinal);

  // Equipo de cada participante.
  const eqs = (equipos ?? []) as any[];
  const equipoDe = new Map<string, any>();
  for (const e of eqs) {
    const ms = Array.isArray(e.miembros_equipo) ? e.miembros_equipo : (e.miembros_equipo ? [e.miembros_equipo] : []);
    for (const m of ms) if (m?.participante_id) equipoDe.set(m.participante_id, e);
  }
  const equipoIds = eqs.map((e) => e.id);

  // Acta vigente de cada participante (la más reciente si hubiera varias).
  const actaDe = new Map<string, any>();
  for (const a of (actas ?? []) as any[]) actaDe.set(a.participante_id, a);

  // Para quien aún no tiene acta: proyecto definitivo y director del equipo.
  const proyIds = [...new Set(eqs.map((e) => e.proyecto_definitivo_id).filter(Boolean))];
  const directorIds = [...new Set(eqs.map((e) => e.director_id).filter(Boolean))];
  const [{ data: proys }, { data: asigs }, { data: dirs }, { data: antes }] = await Promise.all([
    proyIds.length ? supabaseAdmin.from('proyectos').select('id, nombre').in('id', proyIds) : Promise.resolve({ data: [] as any[] }),
    equipoIds.length ? supabaseAdmin.from('asignaciones_profesor').select('equipo_id, profesores:profesor_id(nombre_completo)').in('equipo_id', equipoIds) : Promise.resolve({ data: [] as any[] }),
    directorIds.length ? supabaseAdmin.from('directores').select('id, nombre_completo').in('id', directorIds) : Promise.resolve({ data: [] as any[] }),
    equipoIds.length ? supabaseAdmin.from('anteproyectos').select('equipo_id, archivo_proyecto_final_path').in('equipo_id', equipoIds) : Promise.resolve({ data: [] as any[] }),
  ]);
  const nombreProy = new Map(((proys ?? []) as any[]).map((p) => [p.id, p.nombre]));
  const profPorEquipo = new Map(((asigs ?? []) as any[]).map((a) => [a.equipo_id, a.profesores?.nombre_completo ?? null]));
  const dirPorId = new Map(((dirs ?? []) as any[]).map((d) => [d.id, d.nombre_completo]));
  const pdfPorEquipo = new Map(((antes ?? []) as any[]).map((a) => [a.equipo_id, a.archivo_proyecto_final_path as string | null]));

  const paginas = await paginasDe([...pdfPorEquipo.values()].filter((p): p is string => !!p));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'INALDE Business School';
  wb.created = new Date();
  const ws = wb.addWorksheet('CvLAC', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: 'Tipo de producto', key: 'tipo', width: 30 },
    { header: 'Nombre del trabajo', key: 'trabajo', width: 42 },
    // Daniel, 04/12/2026: «una columna en la que se identifique si fue caso o bp».
    { header: 'Modalidad', key: 'modalidad', width: 22 },
    { header: 'Fecha de inicio', key: 'inicio', width: 16 },
    { header: 'Fecha de fin', key: 'fin', width: 16 },
    { header: 'Tipo de orientación', key: 'orientacion', width: 18 },
    { header: 'Número de páginas', key: 'paginas', width: 12 },
    { header: 'Institución', key: 'institucion', width: 24 },
    { header: 'Nombres', key: 'nombres', width: 22 },
    { header: 'Primer apellido', key: 'apellido', width: 18 },
    { header: 'Nacionalidad', key: 'nacionalidad', width: 16 },
    { header: 'País de nacimiento', key: 'pais', width: 18 },
    { header: 'Tipo de identificación', key: 'tipoId', width: 22 },
    { header: 'Número de identificación', key: 'numId', width: 18 },
    { header: 'Correo', key: 'correo', width: 32 },
    { header: 'Profesor', key: 'profesor', width: 32 },
    { header: 'Rol en el acta', key: 'rol', width: 22 },
  ];
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.alignment = { vertical: 'middle', wrapText: true };
  head.height = 30;
  head.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFA6192E' } }; });

  let filas = 0;
  for (const p of (parts ?? []) as any[]) {
    const acta = actaDe.get(p.id);
    const eq = equipoDe.get(p.id) ?? (acta?.equipo_id ? eqs.find((e) => e.id === acta.equipo_id) : undefined);
    const modalidad: string | null = acta?.modalidad ?? eq?.tipo_trabajo_grado ?? null;

    const trabajo = acta?.nombre_proyecto ?? (eq?.proyecto_definitivo_id ? nombreProy.get(eq.proyecto_definitivo_id) ?? '' : '');
    const pdf = eq ? pdfPorEquipo.get(eq.id) : (acta?.equipo_id ? pdfPorEquipo.get(acta.equipo_id) : null);
    const numPaginas = pdf ? paginas.get(pdf) ?? null : null;

    const profesores: Profesor[] = [];
    const rolDirector = (modalidad && ROL_EN_ACTA[modalidad]) || 'Director del proyecto';
    const director = acta
      ? acta.director_nombre
      : (modalidad === 'business_plan' ? (eq ? profPorEquipo.get(eq.id) : null) : (eq?.director_id ? dirPorId.get(eq.director_id) : null));
    if (director) profesores.push({ nombre: director, orientacion: 'Director', rol: rolDirector });
    for (const j of (Array.isArray(acta?.jurados) ? acta.jurados : []) as any[]) {
      if (j?.nombre) profesores.push({ nombre: j.nombre, orientacion: 'Jurado', rol: 'Jurado' });
    }

    const sep = separarNombre(p.nombre_completo ?? '');
    const datos = {
      tipo: TIPO_PRODUCTO_CVLAC,
      trabajo,
      modalidad: (modalidad && NOMBRE_MODALIDAD[modalidad]) || '',
      inicio: fechaInicio,
      fin: fechaFin,
      paginas: numPaginas ?? '',
      institucion: INSTITUCION_CVLAC,
      nombres: p.nombres || sep.nombres,
      apellido: p.primer_apellido || sep.primerApellido,
      nacionalidad: p.nacionalidad ?? '',
      pais: p.pais_nacimiento ?? '',
      tipoId: p.tipo_identificacion ?? '',
      numId: dec(p.cedula_encriptada),
      correo: dec(p.email_encriptado),
    };
    for (const prof of profesores.length ? profesores : [null]) {
      ws.addRow({ ...datos, orientacion: prof?.orientacion ?? '', profesor: prof?.nombre ?? '', rol: prof?.rol ?? '' });
      filas++;
    }
  }
  // El número de identificación como texto (que Excel no lo vuelva 1,02E+09).
  ws.getColumn('numId').numFmt = '@';
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, nombreArchivo: `Participantes CvLAC ${(coh as any).etiqueta}.xlsx`, filas };
}
