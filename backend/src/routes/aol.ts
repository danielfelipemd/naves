import { Router } from 'express';
import { supabaseAdmin } from '../db/supabase.js';
import { codigoAolDeEtiqueta } from '../services/aol/cohorte-codigo.js';
import { requireAuth, requireRole, type AuthenticatedRequest } from '../auth/middleware.js';
import { analizarProyecto } from '../services/aol/pipeline.js';
import { normalizarResultado } from '../services/aol/resultado.js';
import { trabajosDeCohorte, porAnalizar } from '../services/aol/trabajos.js';
import { correrLote, nuevoEstadoLote, type EstadoLote } from '../services/aol/lote.js';
import { firmarCalificacion } from '../services/aol/firma.js';
import { generarReporteWord, generarReporteExcel, generarPaqueteCierre } from '../services/aol/export.js';
import { generarLecturaImpacto } from '../services/aol/impacto.js';
import { config } from '../config.js';

// =====================================================================
// Módulo AoL (Assurance of Learning) — Fase 2: pantalla Trabajos (§6).
//
// Lista los trabajos (Business Plan definitivos) de una cohorte con: integrantes,
// estado de ENTREGA (los 4 archivos: BP.pdf + one-pager + logo + modelo .xlsx),
// estado del ANÁLISIS IA (aol_analisis) y estado AoL (aol_calificacion firmada).
//
// Datos AoL viven en la MISMA base de la plataforma (opción B), así que se leen
// con supabaseAdmin. Solo super_admin (Director NAVES) por ahora; el acceso de
// profesor (solo sus trabajos) se agrega en una fase posterior.
// =====================================================================

const router = Router();
const soloAdmin = [requireAuth(), requireRole('super_admin')];

// Estado de las corridas del pipeline (§7) en curso. Vive en memoria del proceso:
// el análisis tarda 1-2 min (Opus + reintento R1), más que cualquier timeout HTTP,
// así que NO se puede resolver dentro del request. El POST dispara la corrida en
// segundo plano y el cliente sondea GET .../estado. Tras un reinicio del proceso el
// mapa se vacía (estado 'inactivo') y el cliente simplemente recarga la pantalla.
type JobAnalisis = { estado: 'procesando' | 'listo' | 'error'; error?: string; bloqueado?: boolean; reutilizado?: boolean };
const analisisJobs = new Map<string, JobAnalisis>();

// Nombre legible del usuario que firma (para medicion.autor / aol_calificacion.autor).
// Se resuelve server-side desde la BD (no se confía en el cliente); el id no lo
// conoce nadie salvo el sistema, por eso se guarda el nombre completo (QA #4).
async function nombreAutor(req: AuthenticatedRequest): Promise<string> {
  const u = req.user!;
  if (u.profesorId) {
    const { data } = await supabaseAdmin.from('profesores').select('nombre_completo').eq('id', u.profesorId).maybeSingle();
    if ((data as any)?.nombre_completo) return (data as any).nombre_completo;
  }
  if (u.participanteId) {
    const { data } = await supabaseAdmin.from('participantes_lista').select('nombre_completo').eq('id', u.participanteId).maybeSingle();
    if ((data as any)?.nombre_completo) return (data as any).nombre_completo;
  }
  return u.sub ?? 'Administrador NAVES';
}

// GET /api/aol/trabajos?cohorte_id=<id> — trabajos por calificar de la cohorte.
// La lista y sus estados salen de services/aol/trabajos.ts, la misma que usa
// «Analizar todos» para elegir qué analizar.
router.get('/trabajos', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const cohorteId = String(req.query.cohorte_id ?? '').trim();
  if (!cohorteId) return res.status(400).json({ error: 'FALTA_COHORTE' });

  const { data: coh } = await supabaseAdmin
    .from('cohortes').select('id, etiqueta').eq('id', cohorteId).maybeSingle();
  if (!coh) return res.status(404).json({ error: 'COHORTE_NO_ENCONTRADA' });

  try {
    const trabajos = await trabajosDeCohorte(cohorteId, (id) => analisisJobs.get(id));
    const por_calificar = trabajos.filter((t) => t.estado_aol === 'pendiente').length;
    const por_analizar = trabajos.filter(porAnalizar).length;
    res.json({ cohorte_id: cohorteId, etiqueta: (coh as any).etiqueta ?? cohorteId, por_calificar, por_analizar, trabajos });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? 'AOL_TRABAJOS' });
  }
});

// POST /api/aol/analizar/:proyectoId — dispara el pipeline calificador (§7) para
// un trabajo. Descarga BP.pdf + modelo .xlsx, corre quick-screen + IA + R1 y
// guarda aol_analisis (descartando el análisis previo). Lo lanzan «Analizar» y
// «Volver a analizar» del Director; no hay disparo automático al completar la
// entrega (para varios trabajos a la vez está POST /analizar-cohorte).
//
// La corrida es LENTA (1-2 min: Opus + reintento R1), más que cualquier timeout
// HTTP, así que se ejecuta en SEGUNDO PLANO: respondemos 202 al instante y el
// cliente sondea GET .../estado hasta que termina. Idempotente: si ya hay una
// corrida en curso para el trabajo, no arranca otra.
router.post('/analizar/:proyectoId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  if (!config.anthropic.apiKey) {
    return res.status(503).json({ error: 'IA_NO_CONFIGURADA', mensaje: 'Falta configurar ANTHROPIC_API_KEY en el servidor.' });
  }
  const id = req.params.proyectoId;
  if (analisisJobs.get(id)?.estado === 'procesando') {
    return res.status(202).json({ estado: 'procesando' });
  }
  analisisJobs.set(id, { estado: 'procesando' });
  // Fire-and-forget: el resultado (o el error) queda en el mapa para el sondeo.
  // forzar: volver a pagar el análisis aunque los archivos no hayan cambiado.
  // Sin él, un trabajo ya analizado con los mismos archivos y el mismo cerebro
  // reutiliza el análisis guardado (ver analizarProyecto).
  const forzar = req.body?.forzar === true;
  void analizarProyecto(id, { forzar })
    .then((r) => analisisJobs.set(id, { estado: 'listo', bloqueado: r.bloqueado, reutilizado: r.reutilizado }))
    .catch((e: any) => analisisJobs.set(id, { estado: 'error', error: e?.message ?? 'ANALISIS_FALLO' }));
  res.status(202).json({ estado: 'procesando' });
});

// GET /api/aol/analizar/:proyectoId/estado — sondeo de la corrida del pipeline.
// 'procesando' → sigue en curso; 'listo' → recargar la pantalla Calificar;
// 'error' → mostrar el mensaje; 'inactivo' → sin corrida en memoria (p. ej. tras
// un reinicio): el cliente recarga y decide según exista o no el análisis.
router.get('/analizar/:proyectoId/estado', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const j = analisisJobs.get(req.params.proyectoId);
  if (!j) return res.json({ estado: 'inactivo' });
  res.json({ estado: j.estado, error: j.error ?? null, bloqueado: j.bloqueado ?? false, reutilizado: j.reutilizado ?? false });
});

// GET /api/aol/calificar/:proyectoId — datos para la pantalla Calificar (§8):
// el trabajo + integrantes, el último análisis IA (sugerencias), la rúbrica de
// 6 traits (3 niveles + fuente_ia), los 12 chequeos del modelo, y si ya está firmado.
router.get('/calificar/:proyectoId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const proyectoId = req.params.proyectoId;
  const { data: proy } = await supabaseAdmin
    .from('proyectos').select('id, nombre, anteproyecto_id').eq('id', proyectoId).maybeSingle();
  if (!proy) return res.status(404).json({ error: 'PROYECTO_NO_ENCONTRADO' });

  // El equipo/integrantes salen del anteproyecto (proyectos.anteproyecto_id).
  const { data: ante } = await supabaseAdmin
    .from('anteproyectos').select('equipos(cohorte_id, cohortes(etiqueta), miembros_equipo(posicion, participantes_lista(nombre_completo)))')
    .eq('id', (proy as any).anteproyecto_id).maybeSingle();
  const eq = (ante as any)?.equipos;
  const integrantes = ((eq?.miembros_equipo ?? []) as any[])
    .sort((a, b) => (a.posicion ?? 0) - (b.posicion ?? 0))
    .map((m) => m.participantes_lista?.nombre_completo).filter(Boolean);

  const [{ data: analisis }, { data: criterios }, { data: niveles }, { data: modelo }, { data: calif }, { data: objetivos }] = await Promise.all([
    supabaseAdmin.from('aol_analisis').select('id, quick_screen, resultado, version_cerebro, creado_en').eq('proyecto_plataforma_id', proyectoId).eq('estado', 'sugerencia').order('creado_en', { ascending: false }).limit(1).maybeSingle(),
    supabaseAdmin.from('criterio').select('id, lo_id, nombre_en, nombre_corto, fuente_ia').order('id'),
    supabaseAdmin.from('rubrica_nivel').select('criterio_id, puntaje, descripcion').order('criterio_id').order('puntaje'),
    supabaseAdmin.from('criterio_modelo_financiero').select('id, dimension, orden, item, detalle').order('dimension').order('orden'),
    supabaseAdmin.from('aol_calificacion').select('puntajes, parrafo, total, on_standard, autor, firmado_en').eq('proyecto_plataforma_id', proyectoId).maybeSingle(),
    supabaseAdmin.from('learning_objective').select('id, codigo, nombre_es, nombre_en').order('id'),
  ]);

  const rubrica = ((criterios ?? []) as any[]).map((c) => ({
    ...c,
    niveles: ((niveles ?? []) as any[]).filter((n) => n.criterio_id === c.id).map((n) => ({ puntaje: n.puntaje, descripcion: n.descripcion })),
  }));

  // Normaliza: si el análisis fue bloqueado por compuerta, su `resultado` guardado
  // es {bloqueado:true} (la columna es NOT NULL). Al cliente le damos resultado:null
  // para que muestre la tarjeta de compuertas (desde quick_screen), no la rúbrica.
  // Con traits, se normaliza al leer (resultado.ts): los análisis guardados antes
  // del 04/12/2026 traen totales mal sumados y algún trait repetido.
  const analisisNorm = analisis
    ? { ...(analisis as any), resultado: (analisis as any).resultado?.traits ? normalizarResultado((analisis as any).resultado).resultado : null }
    : null;

  res.json({
    proyecto_id: proyectoId,
    proyecto: (proy as any).nombre,
    cohorte: (eq as any)?.cohortes?.etiqueta ?? '',
    integrantes,
    analisis: analisisNorm,
    rubrica,
    objetivos: objetivos ?? [],
    modelo_financiero: modelo ?? [],
    calificacion: calif ?? null,
  });
});

// GET /api/aol/dashboard/:cohorteId — Dashboard (§9): columna actual + histórico.
router.get('/dashboard/:cohorteId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const cohorteId = req.params.cohorteId;
  const { data: coh } = await supabaseAdmin.from('cohortes').select('id, etiqueta').eq('id', cohorteId).maybeSingle();
  if (!coh) return res.status(404).json({ error: 'COHORTE_NO_ENCONTRADA' });
  const etiqueta = (coh as any).etiqueta ?? cohorteId;
  const { codigo: codigoAol, modalidad, es_prueba: esPrueba } = codigoAolDeEtiqueta(etiqueta, cohorteId);

  // Población objeto de AoL: equipos BP de la cohorte; otras modalidades excluidas.
  const { data: equipos } = await supabaseAdmin
    .from('equipos').select('id, tipo_trabajo_grado, proyecto_definitivo_id').eq('cohorte_id', cohorteId);
  const eqs = (equipos ?? []) as any[];
  const bp = eqs.filter((e) => e.tipo_trabajo_grado === 'business_plan');
  const otras = eqs.length - bp.length;
  const proyDefinitivos = bp.map((e) => e.proyecto_definitivo_id).filter(Boolean);
  const { data: califs } = proyDefinitivos.length
    ? await supabaseAdmin.from('aol_calificacion').select('proyecto_plataforma_id, total, on_standard').in('proyecto_plataforma_id', proyDefinitivos)
    : { data: [] as any[] };
  const evaluados = ((califs ?? []) as any[]).length;

  // Medición AoL: v_resumen (por trait). Actual = la cohorte materializada (puede
  // estar vacía hasta que haya firmas); histórico = todas.
  // Ordenadas por número de trait (1 a 6), no por nombre.
  const [{ data: actual }, { data: historico }, { data: objetivos }] = await Promise.all([
    codigoAol ? supabaseAdmin.from('v_resumen').select('*').eq('cohorte', codigoAol).order('criterio_id') : Promise.resolve({ data: [] as any[] }),
    supabaseAdmin.from('v_resumen').select('*').order('anio_medicion').order('cohorte').order('criterio_id'),
    supabaseAdmin.from('learning_objective').select('id, codigo, nombre_es, nombre_en').order('id'),
  ]);

  // Comparación vs. la última cohorte cerrada de la MISMA modalidad.
  // Las cohortes de prueba (código con prefijo "QA ") no son datos reportables:
  // se excluyen del histórico para que no aparezcan junto a las cohortes reales.
  const hist = ((historico ?? []) as any[]).filter((r) => !String(r.cohorte ?? '').startsWith('QA '));
  const cohortesModalidad = [...new Set(hist.map((r) => r.cohorte))].filter((c: string) => c.startsWith(modalidad) && c !== codigoAol);
  const anioDe = (c: string) => Number((c.match(/(\d{4})\s*-\s*(\d{4})/) ?? [])[2] ?? 0);
  const cohorteComparacion = cohortesModalidad.sort((a, b) => anioDe(b) - anioDe(a))[0] ?? null;
  const comparacion = cohorteComparacion ? hist.filter((r) => r.cohorte === cohorteComparacion) : [];

  const [{ data: acciones }, { data: conclusiones }] = await Promise.all([
    supabaseAdmin.from('accion_mejora').select('*').order('anio', { ascending: false }),
    supabaseAdmin.from('conclusion_ciclo').select('*').order('anio', { ascending: false }),
  ]);

  res.json({
    cohorte_id: cohorteId, etiqueta, codigo_aol: codigoAol, modalidad, es_prueba: esPrueba,
    kpis: {
      participantes: null, // el dashboard de control ya lo cubre; aquí el foco es AoL
      equipos_bp: bp.length, otras_modalidades: otras,
      evaluados, poblacion_objeto: bp.length,
      pct_evaluados: bp.length ? Math.round((evaluados / bp.length) * 100) : 0,
    },
    actual: actual ?? [],
    comparacion: { cohorte: cohorteComparacion, filas: comparacion },
    historico: hist,
    objetivos: objetivos ?? [],
    acciones: acciones ?? [],
    conclusiones: conclusiones ?? [],
  });
});

// GET /api/aol/dashboard/:cohorteId/lectura-impacto — borrador IA editable del
// impacto de las acciones del ciclo anterior (closing the loop, §9).
router.get('/dashboard/:cohorteId/lectura-impacto', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  if (!config.anthropic.apiKey) return res.status(503).json({ error: 'IA_NO_CONFIGURADA' });
  try {
    const texto = await generarLecturaImpacto(req.params.cohorteId);
    res.json({ texto });
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? 'IMPACTO_FALLO' });
  }
});

// POST /api/aol/calificar/:proyectoId/firmar — la firma (R7). Inserta
// aol_calificacion + medicion por integrante × trait. Nada en firme sin este clic.
router.post('/calificar/:proyectoId/firmar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const b = req.body ?? {};
  const puntajes = b.puntajes ?? {};
  const traits = [1, 2, 3, 4, 5, 6];
  if (!traits.every((t) => [1, 2, 3].includes(Number(puntajes[String(t)])))) {
    return res.status(400).json({ error: 'PUNTAJES_INVALIDOS', mensaje: 'Los 6 traits deben tener un puntaje 1, 2 o 3.' });
  }
  if (typeof b.parrafo !== 'string' || !b.parrafo.trim()) {
    return res.status(400).json({ error: 'PARRAFO_VACIO', mensaje: 'El párrafo de calificación no puede estar vacío.' });
  }
  try {
    const r = await firmarCalificacion(req.params.proyectoId, {
      puntajes,
      parrafo: b.parrafo.trim(),
      autor: await nombreAutor(req),
      analisisId: b.analisis_id ?? null,
      versionCerebro: b.version_cerebro ?? '1.0',
      versionRubrica: b.version_rubrica ?? '1.0',
      sugerenciaIa: b.sugerencia_ia ?? undefined,
      ajustesIndividuales: b.ajustes_individuales ?? undefined,
    });
    res.json(r);
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? 'FIRMA_FALLO' });
  }
});

// GET /api/aol/export/:cohorteId — datos de la pantalla Export AACSB (§11):
// tabla 5-1 (histórico) + registro acumulado (conclusion_ciclo) + resumen actual.
router.get('/export/:cohorteId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const cohorteId = req.params.cohorteId;
  const { data: coh } = await supabaseAdmin.from('cohortes').select('etiqueta').eq('id', cohorteId).maybeSingle();
  if (!coh) return res.status(404).json({ error: 'COHORTE_NO_ENCONTRADA' });
  const etiqueta = (coh as any).etiqueta ?? cohorteId;
  const codigoAol = codigoAolDeEtiqueta(etiqueta, cohorteId).codigo || etiqueta;

  const [{ data: aacsb }, { data: conclusiones }, { data: resumen }] = await Promise.all([
    supabaseAdmin.from('aacsb_tabla').select('*').order('id'),
    supabaseAdmin.from('conclusion_ciclo').select('*').order('anio', { ascending: false }),
    supabaseAdmin.from('v_resumen').select('*').eq('cohorte', codigoAol).order('criterio_id'),
  ]);
  res.json({ cohorte_id: cohorteId, etiqueta, codigo_aol: codigoAol, aacsb: aacsb ?? [], conclusiones: conclusiones ?? [], resumen_actual: resumen ?? [] });
});

// POST /api/aol/export/:cohorteId/word — genera y descarga el reporte Word (§11.3).
// Recibe los campos editables ([EDITABLE]/[PROFESOR]) capturados en la UI.
router.post('/export/:cohorteId/word', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { buffer, filename } = await generarReporteWord(req.params.cohorteId, req.body ?? {});
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? 'EXPORT_FALLO' });
  }
});

// POST /api/aol/export/:cohorteId/archivar — cierra el ciclo: genera el paquete
// (docx + DATOS BRUTOS.xlsx + trazabilidad.json) y lo devuelve para descarga. El
// registro permanente del ciclo vive en la base de datos (Supabase, única fuente).
router.post('/export/:cohorteId/archivar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const p = await generarPaqueteCierre(req.params.cohorteId, req.body ?? {});

    // Registro longitudinal (§11.2): al cerrar el ciclo se alimenta conclusion_ciclo
    // con la fila del ciclo (año, cohorte, % del goal, resumen = lectura de closing
    // the loop). Solo si ya hay mediciones firmadas de esta cohorte.
    const { data: vres } = await supabaseAdmin.from('v_resumen').select('pct_on_standard, anio_medicion').eq('cohorte', p.codigoAol);
    const filas = (vres ?? []) as any[];
    if (filas.length) {
      const goalPct = Math.round((filas.reduce((s, r) => s + Number(r.pct_on_standard), 0) / filas.length) * 10) / 10;
      const anio = Number(filas[0].anio_medicion) || Number((p.codigoAol.match(/(\d{4})\s*-\s*(\d{4})/) ?? [])[2]) || null;
      const resumen = (typeof req.body?.lectura_impacto === 'string' && req.body.lectura_impacto.trim())
        ? req.body.lectura_impacto.trim().slice(0, 800)
        : `Cierre del ciclo ${p.codigoAol}: competency goal Entrepreneurship en ${goalPct}% de learners on standard.`;
      const { data: existe } = await supabaseAdmin.from('conclusion_ciclo').select('id').eq('cohorte_codigo', p.codigoAol).eq('anio', anio).maybeSingle();
      const payload = { anio, cohorte_codigo: p.codigoAol, goal_pct: goalPct, resumen, fuente: 'Plataforma naves-inalde.com (cierre de ciclo)' };
      if (existe) await supabaseAdmin.from('conclusion_ciclo').update(payload).eq('id', (existe as any).id);
      else await supabaseAdmin.from('conclusion_ciclo').insert(payload);
    }

    res.json({ archivado: true, archivos: p.archivos.map((a) => ({ nombre: a.nombre, base64: a.buffer.toString('base64') })) });
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? 'ARCHIVAR_FALLO' });
  }
});

// GET /api/aol/export/:cohorteId/excel — descarga el reporte en Excel (§11.3).
router.get('/export/:cohorteId/excel', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { buffer, filename } = await generarReporteExcel(req.params.cohorteId);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? 'EXPORT_FALLO' });
  }
});

// --- «Analizar todos» (por cohorte) -----------------------------------------
// Corre el pipeline sobre los trabajos con entrega completa, sin análisis y sin
// calificar (porAnalizar), de dos en dos y en segundo plano. El estado vive en
// memoria, como el de cada trabajo: un reinicio del servidor lo borra, pero lo
// ya analizado queda guardado y volver a pulsar sigue con lo que falte.
const lotesCohorte = new Map<string, EstadoLote>();

// POST /api/aol/analizar-cohorte/:cohorteId — arranca el lote (202) o devuelve
// el que ya está en curso para esa cohorte.
router.post('/analizar-cohorte/:cohorteId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  if (!config.anthropic.apiKey) {
    return res.status(503).json({ error: 'IA_NO_CONFIGURADA', mensaje: 'Falta configurar ANTHROPIC_API_KEY en el servidor.' });
  }
  const cohorteId = req.params.cohorteId;
  const enCurso = lotesCohorte.get(cohorteId);
  if (enCurso?.estado === 'procesando') return res.status(202).json(enCurso);

  let trabajos;
  try {
    trabajos = (await trabajosDeCohorte(cohorteId, (id) => analisisJobs.get(id))).filter(porAnalizar);
  } catch (e: any) {
    return res.status(500).json({ error: e?.message ?? 'AOL_TRABAJOS' });
  }
  const estado = nuevoEstadoLote(trabajos.length);
  lotesCohorte.set(cohorteId, estado);
  if (!trabajos.length) {
    estado.estado = 'terminado';
    estado.terminado_en = estado.iniciado_en;
    return res.json(estado);
  }

  // Cada trabajo también queda en analisisJobs: así la pantalla Calificar y el
  // botón individual ven que está en curso y no lanzan otra corrida encima.
  void correrLote(trabajos, async (t) => {
    if (analisisJobs.get(t.proyecto_id)?.estado === 'procesando') throw new Error('YA_EN_CURSO: este trabajo ya se estaba analizando.');
    analisisJobs.set(t.proyecto_id, { estado: 'procesando' });
    try {
      const r = await analizarProyecto(t.proyecto_id);
      analisisJobs.set(t.proyecto_id, { estado: 'listo', bloqueado: r.bloqueado, reutilizado: r.reutilizado });
      return r;
    } catch (e: any) {
      analisisJobs.set(t.proyecto_id, { estado: 'error', error: e?.message ?? 'ANALISIS_FALLO' });
      throw e;
    }
  }, estado);
  res.status(202).json(estado);
});

// GET /api/aol/analizar-cohorte/:cohorteId/estado — sondeo del lote.
// 'inactivo' = no hay lote en memoria (nunca se lanzó, o el servidor se reinició).
router.get('/analizar-cohorte/:cohorteId/estado', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const estado = lotesCohorte.get(req.params.cohorteId);
  if (!estado) return res.json({ estado: 'inactivo' });
  res.json(estado);
});

export default router;
