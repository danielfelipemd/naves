import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { supabaseAdmin } from '../db/supabase.js';
import { requireAuth, requireRole, type AuthenticatedRequest } from '../auth/middleware.js';
import { generarActasCohorte } from '../services/actas/generar.js';
import { buildActaPDF, buildLoteActasPDF } from '../services/actas/pdf-acta.js';
import JSZip from 'jszip';
import { firmar, ultimoHash, verificarCadena } from '../services/actas/firma.js';
import { sha256Hex } from '../auth/crypto.js';
import { ipCliente } from '../lib/ip-cliente.js';
import { validarFirmaImagen } from '../lib/formato-archivo.js';
import { sendEmail } from '../services/email.js';
import { decryptPII } from '../auth/crypto.js';
import { config } from '../config.js';
import { esCalificacion } from '../services/actas/calificacion.js';
import { nombreCanonico } from '../lib/nombresRegistrados.js';
import { enviarCopiaActaFirmada, enFilaDeCorreo, leerCopias, guardarCopias, normalizarCopias, copiaAlCompletar, copiaAutomaticaActiva, guardarCopiaAutomatica } from '../services/actas/copia-firmadas.js';

// =====================================================================
// Actas de Entrega de Trabajo de Grado.
//
// Una acta por participante, generada sin digitación desde el cronograma y la
// sábana. La firma es PROPIA del sistema (services/actas/firma.ts): cada firma
// lleva fecha del servidor, IP, el trazo y un código encadenado sellado con
// HMAC, conforme a la Ley 527/1999 y el Decreto 2364/2012. No hay proveedor
// externo ni modo simulación.
// =====================================================================

const router = Router();
const soloAdmin = [requireAuth(), requireRole('super_admin')];
// La impresión y el archivo en papel los hace la asistente del programa, no el
// super_admin: se le da acceso a lo suyo (ver estado y descargar), nunca a
// generar, firmar ni cambiar datos.
const adminOAsistente = [requireAuth(), requireRole('super_admin', 'asistente_programa')];

const ROLES_INTERNOS = ['profesor', 'director_proyecto', 'jurado'];

const PUBLIC_URL = config.frontendUrl; // dominio público (FRONTEND_URL)

/**
 * Correo con el enlace de firma. Quien lo recibe firma dos veces al año y no
 * conoce el sistema: se le dice qué tiene que hacer, cuánto le toma y hasta
 * cuándo, sin jerga ni instrucciones de varios pasos.
 */
function plantillaFirma(nombre: string, cuantas: number, url: string): string {
  return `
  <div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;max-width:560px;margin:0 auto">
    <div style="border-bottom:3px solid #e30613;padding-bottom:12px;margin-bottom:24px">
      <div style="font-weight:700;letter-spacing:1.5px;font-size:13px">INALDE BUSINESS SCHOOL</div>
      <div style="color:#6b6b6b;font-size:11px;text-transform:uppercase;letter-spacing:1px">Trabajo de grado · MBA</div>
    </div>
    <p style="font-size:15px">Estimado(a) <strong>${nombre}</strong>,</p>
    <p style="font-size:14px;line-height:1.6">
      Ya ${cuantas === 1 ? 'está lista un acta' : `están listas ${cuantas} actas`} de entrega de trabajo de grado
      que ${cuantas === 1 ? 'requiere su firma' : 'requieren su firma'}.
    </p>
    <p style="font-size:14px;line-height:1.6">
      Al abrir el enlace podrá <strong>leer cada acta</strong> y firmar${cuantas === 1 ? 'la' : 'las'} todas
      de una sola vez. Puede dibujar su firma, escribir su nombre o adjuntar una imagen.
    </p>
    <p style="text-align:center;margin:32px 0">
      <a href="${url}" style="background:#e30613;color:#fff;text-decoration:none;padding:14px 28px;border-radius:4px;font-weight:700;font-size:14px;display:inline-block">
        Revisar y firmar ${cuantas === 1 ? 'el acta' : `las ${cuantas} actas`}
      </a>
    </p>
    <p style="font-size:12px;color:#6b6b6b;line-height:1.6">
      El enlace es personal y vence en 7 días. Si no funciona el botón, copie esta dirección en su navegador:<br>
      <span style="word-break:break-all">${url}</span>
    </p>
    <p style="font-size:11px;color:#6b6b6b;border-top:1px solid #e8e8e8;padding-top:12px;margin-top:24px">
      Firma electrónica conforme a la Ley 527 de 1999 y el Decreto 2364 de 2012.
      Si tiene alguna duda, escriba a la asistente del programa.
    </p>
  </div>`;
}

/**
 * Correo al participante: su acta ya está lista para que la revise y la firme.
 * Se le escribe en cuanto termina su presentación, sin que tenga que entrar al
 * sistema a buscarla.
 */
/** El enlace del participante dura más que el del tribunal: lo abre una sola vez y a su ritmo. */
const DIAS_ENLACE_PARTICIPANTE = 30;
const DIAS_ENLACE_TRIBUNAL = 7;

function plantillaParticipante(nombre: string, url: string, recordatorio = false): string {
  return `
  <div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;max-width:560px;margin:0 auto">
    <div style="border-bottom:3px solid #e30613;padding-bottom:12px;margin-bottom:24px">
      <div style="font-weight:700;letter-spacing:1.5px;font-size:13px">INALDE BUSINESS SCHOOL</div>
      <div style="color:#6b6b6b;font-size:11px;text-transform:uppercase;letter-spacing:1px">Trabajo de grado · MBA</div>
    </div>
    <p style="font-size:15px">Hola <strong>${nombre}</strong>,</p>
    <p style="font-size:14px;line-height:1.6">
      ${recordatorio
        ? 'Te recordamos que tu acta de entrega de trabajo de grado <strong>sigue pendiente de tu firma</strong>. Firmarla toma menos de un minuto:'
        : 'Tu acta de entrega de trabajo de grado ya está lista. Ábrela, revísala y fírmala:'}
      es el paso que falta para que la firmen el tribunal y el Director de Cohorte.
    </p>
    <p style="text-align:center;margin:32px 0">
      <a href="${url}" style="background:#e30613;color:#fff;text-decoration:none;padding:14px 28px;border-radius:4px;font-weight:700;font-size:14px;display:inline-block">
        Revisar y firmar mi acta
      </a>
    </p>
    <p style="font-size:12px;color:#6b6b6b;line-height:1.6">
      El enlace es personal y vence en ${DIAS_ENLACE_PARTICIPANTE} días. También puedes firmarla entrando a NAVES con tu usuario: al entrar verás el aviso «Tu acta está lista para firmar».
      Si no funciona el botón, copia esta dirección en tu navegador:<br>
      <span style="word-break:break-all">${url}</span>
    </p>
    <p style="font-size:11px;color:#6b6b6b;border-top:1px solid #e8e8e8;padding-top:12px;margin-top:24px">
      Firma electrónica conforme a la Ley 527 de 1999 y el Decreto 2364 de 2012.
    </p>
  </div>`;
}

// Estado del acta según el avance de sus firmas (§2).
//
// «completa» exige TODAS las firmas: participante, tribunal y Director de
// Cohorte. Antes bastaba la del Director de Cohorte, y como su enlace firma de
// una vez todas las actas cuyo participante ya firmó, el 25/11/2026 dejó 40
// actas BP de la MBA INT 24-26 «completas» sin la firma del profesor. Esas
// actas salieron con la copia a «Copia de actas firmadas» y ya no se podían
// firmar: la firma en lote salta las completas.
//
// Si el Director de Cohorte firma antes que el tribunal, el acta se queda en
// firmas internas con su firma puesta, y se completa sola con la última firma
// del tribunal.
function avanzarEstado(firmas: any[], estadoActual: string): string {
  if (['faltan_datos', 'generada', 'anulada', 'archivada'].includes(estadoActual)) return estadoActual;
  const part = firmas.find((f) => f.rol === 'participante');
  const internos = firmas.filter((f) => ROLES_INTERNOS.includes(f.rol));
  const dirMba = firmas.find((f) => f.rol === 'director_mba');
  const partOk = part?.estado === 'firmada';
  // Sin casillas de tribunal (hoy no hay ninguna así) no hay a quién esperar.
  const internosOk = internos.every((f) => f.estado === 'firmada');
  if (partOk && internosOk && dirMba?.estado === 'firmada') return 'completa';
  if (partOk && internosOk) return 'lista_para_cierre';
  if (partOk) return 'en_firmas_internas';
  return 'enviada';
}

// POST /api/actas/generar/:cohorteId — genera/actualiza las actas de la cohorte.
router.post('/generar/:cohorteId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  try { res.json(await generarActasCohorte(req.params.cohorteId)); }
  catch (e: any) { res.status(400).json({ error: e?.message ?? 'GENERAR_FALLO' }); }
});

// POST /api/actas/cohorte/:cohorteId/director-mba — config del Director de Cohorte.
router.post('/cohorte/:cohorteId/director-mba', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const nombre = (req.body?.nombre ?? '').trim() || null;
  const cargo = (req.body?.cargo ?? '').trim() || null;
  // El correo es necesario para mandarle su enlace de firma: el Director de Cohorte
  // firma todas las actas de la cohorte y no es un usuario del sistema.
  const email = (req.body?.email ?? '').trim() || null;
  const { error } = await supabaseAdmin.from('cohortes')
    .update({ director_mba_nombre: nombre, director_mba_cargo: cargo, director_mba_email: email })
    .eq('id', req.params.cohorteId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// GET /api/actas?cohorte_id= — panel: actas + tiles + avance por firmante + pendientes.
router.get('/', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const cohorteId = String(req.query.cohorte_id ?? '').trim();
  if (!cohorteId) return res.status(400).json({ error: 'FALTA_COHORTE' });

  // Las actas se abren SOLAS cuando la sustentación ya terminó, según el
  // cronograma (fecha + hora de fin del slot). Al abrir el panel se regeneran,
  // así que nadie tiene que acordarse de pulsar "Generar" el día siguiente a
  // las presentaciones. Es idempotente y respeta lo ya firmado y lo anulado.
  // Si falla, se muestra igual lo que haya en base de datos: el panel no puede
  // quedarse en blanco por un fallo al regenerar.
  try { await generarActasCohorte(cohorteId); }
  catch (e: any) { console.error('[actas.panel] regeneración automática falló:', e?.message ?? e); }

  const { data: coh } = await supabaseAdmin.from('cohortes').select('etiqueta, director_mba_nombre, director_mba_cargo, director_mba_email').eq('id', cohorteId).maybeSingle();
  const { data: actas } = await supabaseAdmin.from('acta').select('*').eq('cohorte_id', cohorteId).order('nombre_participante');
  const rows = (actas ?? []) as any[];

  const porModalidad = (m: string) => rows.filter((a) => a.modalidad === m).length;
  const tiles = {
    total: rows.length,
    business_plan: porModalidad('business_plan'), caso: porModalidad('caso'), proyecto_investigacion: porModalidad('proyecto_investigacion'),
    faltan_datos: rows.filter((a) => a.estado === 'faltan_datos').length,
    firmadas_participante: rows.filter((a) => (a.firmas ?? []).find((f: any) => f.rol === 'participante')?.estado === 'firmada').length,
    firmas_internas_completas: rows.filter((a) => a.estado === 'lista_para_cierre' || a.estado === 'completa').length,
    completas: rows.filter((a) => ['completa', 'archivada'].includes(a.estado)).length,
    anuladas: rows.filter((a) => a.estado === 'anulada').length,
    // Avance POR ROL: cuántas firmas de cada rol están puestas y cuántas se
    // esperan. El total no es el número de actas: en un acta de Caso/PI hay
    // varios jurados, y el rol solo aplica a las actas de su modalidad (el
    // profesor NAVES firma los Business Plan; el director de proyecto, los
    // Caso/PI). Por eso se cuenta sobre las casillas de firma reales.
    // Las anuladas no suman: ya no esperan a nadie.
    por_rol: (() => {
      const ROLES = ['participante', 'profesor', 'director_proyecto', 'jurado', 'director_mba'] as const;
      const acc: Record<string, { firmadas: number; total: number }> =
        Object.fromEntries(ROLES.map((r) => [r, { firmadas: 0, total: 0 }]));
      for (const a of rows) {
        if (a.estado === 'anulada' || a.estado === 'faltan_datos') continue;
        for (const f of (a.firmas ?? []) as any[]) {
          const g = acc[f.rol];
          if (!g) continue;                       // un rol nuevo no rompe el panel
          g.total++;
          if (f.estado === 'firmada') g.firmadas++;
        }
      }
      return acc;
    })(),
  };

  // Avance por firmante (rol+nombre): pendientes vs firmadas de su lote.
  const firmantes = new Map<string, { rol: string; nombre: string; total: number; firmadas: number }>();
  for (const a of rows) for (const f of (a.firmas ?? []) as any[]) {
    if (a.estado === 'anulada') continue;    // una anulada ya no espera a nadie
    if (f.rol === 'participante') continue; // el participante firma su propia acta, no en lote
    const key = `${f.rol}|${f.nombre ?? '—'}`;
    const g = firmantes.get(key) ?? { rol: f.rol, nombre: f.nombre ?? '—', total: 0, firmadas: 0 };
    g.total++; if (f.estado === 'firmada') g.firmadas++;
    firmantes.set(key, g);
  }

  const { data: micros } = await supabaseAdmin.from('acta_microformulario').select('*').eq('cohorte_id', cohorteId).eq('usado', false);

  res.json({
    cohorte_id: cohorteId, etiqueta: (coh as any)?.etiqueta ?? cohorteId,
    director_mba: { nombre: (coh as any)?.director_mba_nombre ?? null, cargo: (coh as any)?.director_mba_cargo ?? null, email: (coh as any)?.director_mba_email ?? null },
    tiles, actas: rows,
    firmantes: [...firmantes.values()].sort((a, b) => (a.total - a.firmadas) - (b.total - b.firmadas) === 0 ? a.rol.localeCompare(b.rol) : (b.total - b.firmadas) - (a.total - a.firmadas)),
    microformularios_pendientes: micros ?? [],
  });
});

// GET /api/actas/:id — detalle del acta (para render v3).
router.get('/:id(\\d+)', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data } = await supabaseAdmin.from('acta').select('*').eq('id', Number(req.params.id)).maybeSingle();
  if (!data) return res.status(404).json({ error: 'ACTA_NO_ENCONTRADA' });
  res.json(data);
});

// POST /api/actas/:id — captura observaciones y/o nota (único capturable a mano, en revisión).
router.post('/:id(\\d+)', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const upd: any = {};
  if (typeof req.body?.observaciones === 'string') upd.observaciones = req.body.observaciones;
  if (['aceptado', 'rechazado'].includes(req.body?.nota)) upd.nota = req.body.nota;
  if (!Object.keys(upd).length) return res.status(400).json({ error: 'NADA_QUE_ACTUALIZAR' });
  const { error } = await supabaseAdmin.from('acta').update(upd).eq('id', Number(req.params.id));
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// POST /api/actas/:cohorteId/enviar — envía a firma las actas 'generada' (crea sobres
// por firmante; el envío de los enlaces se hace desde /actas/enlaces/:cohorteId).
router.post('/:cohorteId/enviar', ...soloAdmin, async (req: AuthenticatedRequest, res, next) => {
  // Un id numérico es UN acta (POST /:id/enviar, más abajo), no una cohorte:
  // los ids de cohorte son como «int-24-26».
  if (/^\d+$/.test(req.params.cohorteId)) return next();
  const { data: listas } = await supabaseAdmin.from('acta').select('id').eq('cohorte_id', req.params.cohorteId).eq('estado', 'generada');
  const ids = ((listas ?? []) as any[]).map((a) => a.id);
  if (!ids.length) return res.json({ enviadas: 0 });
  await supabaseAdmin.from('acta').update({ estado: 'enviada', enviada_en: new Date().toISOString() }).in('id', ids);
  // Al habilitar la firma, a cada participante le sale su correo con el enlace
  // (Daniel, 04/12/2026: antes no se enteraba y no encontraba cómo firmar).
  // Sale en segundo plano, en la fila de correos y espaciado, para no repetir
  // el bloqueo de Zoho del 03/12.
  avisarParticipantes(req.params.cohorteId, ids, req.user?.profesorId ?? null);
  res.json({ enviadas: ids.length, participantes_avisados: ids.length });
});

/** Correo de firma a cada participante de estas actas, uno por uno en la fila. */
function avisarParticipantes(cohorteId: string, actaIds: number[], creadoPor: string | null, recordatorio = false): void {
  for (const id of actaIds) {
    void enFilaDeCorreo(() => crearEnlacesFirma(cohorteId, { roles: ['participante'], actaIds: [id], enviar: true, creadoPor, recordatorio }))
      .catch((e) => console.error('[actas.aviso-participante] acta', id, e?.message ?? e));
  }
}

/**
 * Recordatorios al participante que no ha firmado: a los 3 días del último
 * correo, máximo 2. Lo revisa el servidor cada hora. Solo cohortes activas y
 * solo actas con un correo de firma ya enviado (el primero lo manda la
 * coordinación o «Habilitar firma», nunca este proceso).
 */
const RECORDATORIO_CADA_DIAS = 3;
const RECORDATORIOS_MAX = 2;
export async function enviarRecordatoriosDeFirma(): Promise<number> {
  const { data: cohs } = await supabaseAdmin.from('cohortes').select('id').eq('activa', true);
  const activas = ((cohs ?? []) as any[]).map((c) => c.id);
  if (!activas.length) return 0;
  const limite = new Date(Date.now() - RECORDATORIO_CADA_DIAS * 24 * 3600 * 1000).toISOString();
  const { data } = await supabaseAdmin.from('acta')
    .select('id, cohorte_id, firmas')
    .in('cohorte_id', activas).eq('estado', 'enviada').eq('part_correo_estado', 'enviado')
    .lt('part_correo_en', limite).lt('part_recordatorios', RECORDATORIOS_MAX);
  const pendientes = ((data ?? []) as any[]).filter((a) =>
    ((a.firmas ?? []) as any[]).some((f) => f.rol === 'participante' && f.estado !== 'firmada'));
  for (const a of pendientes) avisarParticipantes(a.cohorte_id, [a.id], null, true);
  if (pendientes.length) console.log(`[actas.recordatorios] ${pendientes.length} recordatorio(s) en la fila`);
  return pendientes.length;
}

/** Marca que el participante ya abrió su acta (enlace o «Mi acta»). */
async function marcarAbierta(actaIds: number[]): Promise<void> {
  if (!actaIds.length) return;
  await supabaseAdmin.from('acta').update({ part_abierto_en: new Date().toISOString() })
    .in('id', actaIds).is('part_abierto_en', null);
}

// GET /api/actas/lote/:cohorteId — actas agrupadas por firmante (para firma en lote).
router.get('/lote/:cohorteId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: actas } = await supabaseAdmin.from('acta').select('id, nombre_participante, modalidad, estado, firmas').eq('cohorte_id', req.params.cohorteId);
  const grupos = new Map<string, { rol: string; nombre: string; actas: any[] }>();
  for (const a of (actas ?? []) as any[]) for (const f of (a.firmas ?? []) as any[]) {
    if (f.rol === 'participante' || f.estado === 'firmada') continue;
    if (a.estado === 'anulada') continue;
    const key = `${f.rol}|${f.nombre ?? '—'}`;
    const g = grupos.get(key) ?? { rol: f.rol, nombre: f.nombre ?? '—', actas: [] as any[] };
    // `firmable`: si la firma en lote la firmaría AHORA. Una pendiente que
    // espera a otro (el participante, el tribunal) se lista pero no se firma,
    // y la pantalla tiene que poder decirlo en vez de prometer que firmó.
    g.actas.push({ id: a.id, participante: a.nombre_participante, modalidad: a.modalidad, estado: a.estado,
      firmable: esTurnoEnLote(f.rol, a.estado) });
    grupos.set(key, g);
  }
  res.json({ cohorte_id: req.params.cohorteId, firmantes: [...grupos.values()] });
});

/**
 * Qué actas firma la firma en lote para un rol, según el estado del acta.
 *
 * El tribunal (profesor, director de proyecto, jurados) firma en cuanto la
 * firma está habilitada, haya firmado o no el participante (Daniel,
 * 04/12/2026: «el director debe poder firmar en cualquier momento»). Antes
 * solo firmaba en «en_firmas_internas» y la directora de 6 Casos veía «FIRMAR
 * LAS 0 ACTAS». El acta no se completa hasta que firmen todos (avanzarEstado).
 */
function esTurnoEnLote(rol: string, estado: string): boolean {
  return rol === 'participante' ? estado === 'enviada'
    : ROLES_INTERNOS.includes(rol) ? ['enviada', 'en_firmas_internas'].includes(estado)
    : rol === 'director_mba' ? estado === 'lista_para_cierre' : false;
}

// POST /api/actas/lote/:cohorteId/firmar — firma en lote de UN solo acto: el firmante
// (rol+nombre) firma TODAS sus actas pendientes. Con el proveedor real esto lo
// firma con el mismo sellado que el enlace público: hash encadenado + HMAC.
router.post('/lote/:cohorteId/firmar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { rol, nombre } = req.body ?? {};
  if (!rol) return res.status(400).json({ error: 'FALTA_ROL' });
  const { data: actas } = await supabaseAdmin.from('acta').select('id, estado, firmas').eq('cohorte_id', req.params.cohorteId);
  const turno = (estado: string) => esTurnoEnLote(rol, estado);

  // Firma REAL, con el mismo sellado que la del enlace público: hash encadenado
  // + HMAC. Antes esto marcaba la casilla como firmada sin sello ni trazo, así
  // que dejaba firmas que no se podían verificar.
  const ip = ipCliente(req);
  const ua = (req.header('user-agent') ?? '').slice(0, 300) || null;
  const imagen = typeof req.body?.imagen === 'string' ? req.body.imagen : null;
  const errImagen = imagen ? validarFirmaImagen(imagen) : null;
  if (errImagen) return res.status(400).json({ error: 'FORMATO_NO_VALIDO', mensaje: errImagen });
  let firmadas = 0;
  const fallidas: string[] = [];
  // Las pendientes de este firmante que NO se firmaron porque esperan a otro:
  // la pantalla las cuenta en vez de decir que firmó todo.
  let sinTurno = 0;
  for (const a of (actas ?? []) as any[]) {
    const firmas = (a.firmas ?? []) as any[];
    const idx = firmas.findIndex((x) => x.rol === rol && (nombre ? x.nombre === nombre : true) && x.estado !== 'firmada');
    if (idx < 0) continue;
    if (!turno(a.estado)) { if (a.estado !== 'anulada') sinTurno++; continue; }
    const sellada = firmar(
      { actaId: a.id, rol, nombre: nombre ?? firmas[idx].nombre ?? '', imagen, ip, userAgent: ua },
      ultimoHash(firmas),
    );
    // Constancia de QUIÉN registró la firma: en lote no firma la persona en
    // pantalla, la registra un administrador a su nombre. Antes no quedaba
    // rastro de qué administrador fue (pregunta de INALDE, 03/12/2026).
    firmas[idx] = {
      ...firmas[idx], ...sellada,
      registrada_en_lote: { por: req.user?.sub ?? null, en: sellada.firmada_en },
    };
    const nuevoEstado = avanzarEstado(firmas, a.estado);
    // Sin mirar el {error} contábamos como firmadas actas que no se guardaron.
    const { error: upErr } = await supabaseAdmin.from('acta').update({ firmas, estado: nuevoEstado, ...(nuevoEstado === 'completa' ? { completa_en: new Date().toISOString() } : {}) }).eq('id', a.id);
    if (upErr) {
      console.error('[actas.firmar-lote] no se pudo guardar la firma del acta', a.id, upErr.message);
      fallidas.push(a.id);
      continue;
    }
    firmadas++;
    // Acta recién completa: copia a los correos configurados (en segundo plano).
    if (nuevoEstado === 'completa' && a.estado !== 'completa') void copiaAlCompletar(a.id);
  }
  // El conteo solo refleja lo realmente guardado; si algo falló se dice.
  if (fallidas.length > 0) {
    return res.status(500).json({
      error: 'FIRMA_NO_GUARDADA', firmadas, pendientes: fallidas.length, sin_turno: sinTurno,
      mensaje: `Se firmaron ${firmadas} actas, pero ${fallidas.length} no se pudieron guardar. Inténtalo de nuevo para las restantes.`,
    });
  }
  res.json({ firmadas, sin_turno: sinTurno });
});

/** Modalidad del equipo dueño de un proyecto (Caso o Proyecto de Investigación). */
async function modalidadDeProyecto(cohorteId: string, proyectoId: string | null): Promise<string | null> {
  if (!proyectoId) return null;
  const { data } = await supabaseAdmin.from('equipos').select('tipo_trabajo_grado')
    .eq('cohorte_id', cohorteId).eq('proyecto_definitivo_id', proyectoId).limit(1).maybeSingle();
  return (data as any)?.tipo_trabajo_grado ?? null;
}

// === Microformulario para jurados tardíos (Caso/PI) — PÚBLICO (sin login) ======
// POST admin: crea el enlace para el director del proyecto.
router.post('/micro/generar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { cohorte_id, equipo_id, proyecto_id, director_nombre, director_email } = req.body ?? {};
  if (!cohorte_id || !proyecto_id) return res.status(400).json({ error: 'FALTAN_DATOS' });
  const token = randomBytes(24).toString('hex');
  const expira = new Date(Date.now() + 21 * 24 * 3600 * 1000).toISOString();
  const { error } = await supabaseAdmin.from('acta_microformulario').insert({
    token, cohorte_id, equipo_id: equipo_id ?? null, proyecto_id, director_nombre: director_nombre ?? null, director_email: director_email ?? null, expira_en: expira,
  });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, token, enlace: `/actas/micro/${token}` });
});

// GET público: contexto del formulario.
router.get('/micro/:token', async (req, res) => {
  const { data: m } = await supabaseAdmin.from('acta_microformulario')
    .select('cohorte_id, proyecto_id, director_nombre, expira_en, usado').eq('token', req.params.token).maybeSingle();
  if (!m) return res.status(404).json({ error: 'ENLACE_NO_VALIDO' });
  if ((m as any).usado) return res.status(409).json({ error: 'YA_DILIGENCIADO' });
  if ((m as any).expira_en && new Date() > new Date((m as any).expira_en)) return res.status(410).json({ error: 'ENLACE_VENCIDO' });
  const { data: proy } = await supabaseAdmin.from('proyectos').select('nombre').eq('id', (m as any).proyecto_id).maybeSingle();
  const modalidad = await modalidadDeProyecto((m as any).cohorte_id, (m as any).proyecto_id);
  // Lista de posibles jurados: panelistas de la cohorte + directores.
  const { data: panelistas } = await supabaseAdmin.from('panelistas').select('nombre_completo').eq('cohorte_id', (m as any).cohorte_id).eq('activo', true);
  res.json({
    director_nombre: (m as any).director_nombre,
    proyecto: (proy as any)?.nombre ?? '',
    modalidad,
    sugeridos_jurados: ((panelistas ?? []) as any[]).map((p) => p.nombre_completo),
  });
});

// POST público: guarda fecha + jurados + resultado y regenera las actas del proyecto.
router.post('/micro/:token', async (req, res) => {
  const { data: m } = await supabaseAdmin.from('acta_microformulario').select('*').eq('token', req.params.token).maybeSingle();
  if (!m) return res.status(404).json({ error: 'ENLACE_NO_VALIDO' });
  if ((m as any).usado) return res.status(409).json({ error: 'YA_DILIGENCIADO' });
  const b = req.body ?? {};
  const registrados = await nombresRegistrados((m as any).cohorte_id);
  const jurados = Array.isArray(b.jurados)
    ? b.jurados.filter((j: any) => typeof j?.nombre === 'string' && j.nombre.trim())
        .map((j: any) => ({ ...j, nombre: nombreCanonico(j.nombre, registrados) }))
    : [];
  // El Caso se califica (A…C); el Proyecto de Investigación sigue con
  // aceptado/rechazado.
  const esCaso = (await modalidadDeProyecto((m as any).cohorte_id, (m as any).proyecto_id)) === 'caso';
  const resultadoOk = esCaso ? esCalificacion(b.calificacion) : ['aceptado', 'rechazado'].includes(b.nota);
  if (!b.fecha_sustentacion || !jurados.length || !resultadoOk) {
    return res.status(400).json({ error: 'DATOS_INCOMPLETOS', mensaje: `Fecha, al menos un jurado y ${esCaso ? 'la calificación' : 'el resultado'} son obligatorios.` });
  }
  const datos = esCaso
    ? { fecha_sustentacion: b.fecha_sustentacion, jurados, calificacion: b.calificacion }
    : { fecha_sustentacion: b.fecha_sustentacion, jurados, nota: b.nota };
  const { error } = await supabaseAdmin.from('acta_microformulario')
    .update({ usado: true, diligenciado_por: (m as any).director_nombre ?? 'director', diligenciado_en: new Date().toISOString(), datos })
    .eq('id', (m as any).id);
  if (error) return res.status(500).json({ error: error.message });
  // Regenerar las actas de la cohorte para que tomen los datos capturados.
  try { await generarActasCohorte((m as any).cohorte_id); } catch { /* best effort */ }
  res.json({ ok: true });
});

// POST /api/actas/:cohorteId/archivar — marca las completas como archivadas.
// El PDF con las firmas y su certificado lo genera el propio sistema
// (GET /actas/:id/pdf y el lote); aquí solo se cierra el ciclo de la cohorte.
router.post('/:cohorteId/archivar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: completas } = await supabaseAdmin.from('acta').select('id').eq('cohorte_id', req.params.cohorteId).eq('estado', 'completa');
  const ids = ((completas ?? []) as any[]).map((a) => a.id);
  if (ids.length) {
    const { error } = await supabaseAdmin.from('acta').update({ estado: 'archivada' }).in('id', ids);
    if (error) return res.status(500).json({ error: 'ARCHIVAR_FALLO', mensaje: error.message });
  }
  res.json({ archivadas: ids.length });
});

// =====================================================================
// PODER DEL SUPER ADMIN SOBRE CADA ACTA
//
// La generación es automática, pero el super admin manda: puede poner él los
// datos que falten (jurados de un Caso, fecha, proyecto, director,
// calificación), abrir un acta antes de que el cronograma la habilite y
// mandarla a firma en el momento que quiera, una por una.
// =====================================================================

/**
 * Nombres completos de profesores, directores y panelistas, para que un nombre
 * escrito a mano en el acta quede como está registrado (ver lib/nombresRegistrados).
 */
async function nombresRegistrados(cohorteId: string): Promise<string[]> {
  const [p, d, pa] = await Promise.all([
    supabaseAdmin.from('profesores').select('nombre_completo'),
    supabaseAdmin.from('directores').select('nombre_completo'),
    supabaseAdmin.from('panelistas').select('nombre_completo').eq('cohorte_id', cohorteId),
  ]);
  return [p.data, d.data, pa.data].flatMap((x) => ((x ?? []) as any[]).map((r) => r.nombre_completo)).filter(Boolean);
}

function canonizarAjuste(aj: Record<string, any>, registrados: string[]): void {
  if (aj.director_nombre) aj.director_nombre = nombreCanonico(aj.director_nombre, registrados);
  if (Array.isArray(aj.jurados)) aj.jurados = aj.jurados.map((j: any) => ({ ...j, nombre: nombreCanonico(j.nombre, registrados) }));
}

/** Campos que el super admin puede fijar a mano en un acta. */
function leerAjuste(b: any): { ajuste: Record<string, any>; error?: string } {
  const aj: Record<string, any> = {};
  const texto = (v: any) => (typeof v === 'string' ? v.trim() : '');
  if (b.nombre_proyecto !== undefined) aj.nombre_proyecto = texto(b.nombre_proyecto) || null;
  if (b.fecha_sustentacion !== undefined) {
    const f = texto(b.fecha_sustentacion);
    if (f && Number.isNaN(new Date(f).getTime())) return { ajuste: aj, error: 'La fecha de sustentación no es válida.' };
    // Solo fecha (AAAA-MM-DD): se guarda al mediodía de Bogotá para que ningún
    // huso horario la corra al día anterior.
    aj.fecha_sustentacion = f ? (/^\d{4}-\d{2}-\d{2}$/.test(f) ? `${f}T12:00:00-05:00` : f) : null;
  }
  if (b.director_nombre !== undefined) aj.director_nombre = texto(b.director_nombre) || null;
  if (b.director_email !== undefined) aj.director_email = texto(b.director_email) || null;
  if (b.jurados !== undefined) {
    if (!Array.isArray(b.jurados)) return { ajuste: aj, error: 'Los jurados deben ser una lista.' };
    const jurados = b.jurados
      .map((j: any) => ({ nombre: texto(j?.nombre), email: texto(j?.email) || null }))
      .filter((j: any) => j.nombre);
    const mal = jurados.find((j: any) => j.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(j.email));
    if (mal) return { ajuste: aj, error: `El correo de ${mal.nombre} no es válido.` };
    const nombres = jurados.map((j: any) => j.nombre.toLocaleLowerCase('es'));
    if (new Set(nombres).size !== nombres.length) return { ajuste: aj, error: 'Hay un jurado repetido.' };
    aj.jurados = jurados.length ? jurados : null;
  }
  if (b.calificacion !== undefined) {
    if (b.calificacion !== null && b.calificacion !== '' && !esCalificacion(b.calificacion)) {
      return { ajuste: aj, error: 'La calificación debe ser A, B+, B, B- o C.' };
    }
    aj.calificacion = b.calificacion || null;
  }
  if (aj.director_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(aj.director_email)) {
    return { ajuste: aj, error: 'El correo del director no es válido.' };
  }
  return { ajuste: aj };
}

// POST /api/actas/:id/ajustes — el super admin pone los datos del acta.
// Con aplicar_equipo: true se aplica a todas las actas del equipo (un Caso
// sustenta en equipo: los mismos jurados y la misma fecha para todos).
// Si el acta ya tiene firmas, cambiar lo que dice dejaría esas firmas avalando
// un texto que nadie firmó: se exige reiniciar_firmas: true, que las borra y
// devuelve el acta a «Generada» para volver a firmarla.
router.post('/:id(\\d+)/ajustes', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { ajuste, error: errAjuste } = leerAjuste(req.body ?? {});
  if (errAjuste) return res.status(400).json({ error: 'DATO_NO_VALIDO', mensaje: errAjuste });
  if (!Object.keys(ajuste).length) return res.status(400).json({ error: 'NADA_QUE_ACTUALIZAR' });

  const { data: base } = await supabaseAdmin.from('acta').select('id, cohorte_id, equipo_id, modalidad').eq('id', Number(req.params.id)).maybeSingle();
  if (!base) return res.status(404).json({ error: 'ACTA_NO_ENCONTRADA' });
  const b = base as any;
  if (ajuste.director_nombre || ajuste.jurados) canonizarAjuste(ajuste, await nombresRegistrados(b.cohorte_id));
  if (ajuste.calificacion && b.modalidad !== 'caso') {
    return res.status(400).json({ error: 'DATO_NO_VALIDO', mensaje: 'La calificación A a C es solo para las actas de Caso.' });
  }

  let q = supabaseAdmin.from('acta').select('id, estado, firmas, ajuste_admin, nombre_participante').eq('cohorte_id', b.cohorte_id);
  q = req.body?.aplicar_equipo && b.equipo_id ? q.eq('equipo_id', b.equipo_id) : q.eq('id', b.id);
  const { data: objetivo } = await q;
  const actas = (objetivo ?? []) as any[];

  const cerradas = actas.filter((a) => ['archivada', 'anulada'].includes(a.estado));
  if (cerradas.length) {
    return res.status(409).json({ error: 'ACTA_CERRADA', mensaje: `No se puede cambiar: ${cerradas.map((a) => a.nombre_participante).join(', ')} tiene el acta ${cerradas[0].estado}.` });
  }
  const conFirmas = actas.filter((a) => ((a.firmas ?? []) as any[]).some((f) => f.estado === 'firmada'));
  if (conFirmas.length && req.body?.reiniciar_firmas !== true) {
    return res.status(409).json({
      error: 'TIENE_FIRMAS',
      con_firmas: conFirmas.map((a) => a.nombre_participante),
      mensaje: `${conFirmas.length === 1 ? 'El acta ya tiene firmas' : `${conFirmas.length} actas ya tienen firmas`}. Si cambias los datos, esas firmas se borran y hay que volver a firmar.`,
    });
  }

  const quien = req.user?.sub ?? null;
  for (const a of actas) {
    const upd: any = { ajuste_admin: { ...(a.ajuste_admin ?? {}), ...ajuste, por: quien, en: new Date().toISOString() } };
    if (conFirmas.includes(a)) {
      upd.firmas = [];
      upd.estado = 'generada';
      upd.completa_en = null;
    }
    const { error } = await supabaseAdmin.from('acta').update(upd).eq('id', a.id);
    if (error) return res.status(500).json({ error: 'AJUSTE_FALLO', mensaje: error.message });
  }

  try { await generarActasCohorte(b.cohorte_id); }
  catch (e: any) { return res.status(500).json({ error: 'GENERAR_FALLO', mensaje: e?.message ?? 'No se pudo regenerar el acta.' }); }

  const { data: actualizadas } = await supabaseAdmin.from('acta').select('id, nombre_participante, estado, faltan').in('id', actas.map((a) => a.id));
  res.json({ ok: true, actas: actualizadas ?? [], firmas_reiniciadas: conFirmas.length });
});

// POST /api/actas/:id/generar — abre el acta YA, sin esperar al cronograma.
// Si aún falta algún dato (fecha, jurados, calificación…), lo dice: esos sí
// tiene que ponerlos con «Editar datos».
// Las actas de los demás autores del mismo proyecto (o equipo, si el acta no
// tiene proyecto) y de la misma modalidad: cada autor tiene la suya.
async function actasHermanas(acta: { id: number; cohorte_id: string; modalidad: string; proyecto_id: string | null; equipo_id: string | null }) {
  if (!acta.proyecto_id && !acta.equipo_id) return [] as any[];
  let q = supabaseAdmin.from('acta').select('id, estado, nombre_participante, ajuste_admin')
    .eq('cohorte_id', acta.cohorte_id).eq('modalidad', acta.modalidad).neq('id', acta.id);
  q = acta.proyecto_id ? q.eq('proyecto_id', acta.proyecto_id) : q.eq('equipo_id', acta.equipo_id as string);
  const { data } = await q;
  return (data ?? []) as any[];
}

// Proyecto de varios autores: abre también las actas de sus compañeros. Antes
// solo se abría la del autor que estaba en pantalla, y al enviarla las otras
// salían «le faltan datos» (Energix e IGEM, 24/11/2026).
router.post('/:id(\\d+)/generar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: a } = await supabaseAdmin.from('acta').select('id, cohorte_id, estado, ajuste_admin, modalidad, proyecto_id, equipo_id').eq('id', Number(req.params.id)).maybeSingle();
  if (!a) return res.status(404).json({ error: 'ACTA_NO_ENCONTRADA' });
  const acta = a as any;
  if (['anulada', 'archivada'].includes(acta.estado)) return res.status(409).json({ error: 'ACTA_CERRADA', mensaje: `El acta está ${acta.estado}.` });

  const hermanas = (await actasHermanas(acta)).filter((h) => !['anulada', 'archivada'].includes(h.estado));
  const en = new Date().toISOString();
  for (const x of [acta, ...hermanas]) {
    const { error } = await supabaseAdmin.from('acta')
      .update({ ajuste_admin: { ...(x.ajuste_admin ?? {}), forzar: true, por: req.user?.sub ?? null, en } })
      .eq('id', x.id);
    if (error) return res.status(500).json({ error: 'GENERAR_FALLO', mensaje: error.message });
  }

  try { await generarActasCohorte(acta.cohorte_id); }
  catch (e: any) { return res.status(500).json({ error: 'GENERAR_FALLO', mensaje: e?.message ?? 'No se pudo generar.' }); }

  const { data: nueva } = await supabaseAdmin.from('acta').select('id, estado, faltan').eq('id', acta.id).maybeSingle();
  const n = nueva as any;
  if (n?.estado === 'faltan_datos') {
    return res.status(409).json({ error: 'FALTAN_DATOS', faltan: n.faltan ?? [], mensaje: `Todavía falta: ${(n.faltan ?? []).join(', ')}. Ponlo con «Editar datos».` });
  }
  res.json({ ok: true, estado: n?.estado });
});

// POST /api/actas/:id/enviar — manda ESTA acta a firma ahora mismo: la pasa a
// «Enviada» y escribe a sus firmantes con su enlace. Por defecto, al
// participante y a los que firman en el medio (profesor, director de proyecto,
// jurados); al Director de Cohorte solo cuando ya le toca (lista para cierre)
// o si se pide con roles (p. ej. roles: ['participante'] = solo al participante).
// Business Plan: solo al participante. Al profesor y al Director de Cohorte el
// super admin les manda sus actas en bloque (pedido de Daniel, 24/11/2026).
// Proyecto de varios autores: cada autor tiene su propia acta, y enviar una
// envía también las de sus compañeros del mismo proyecto (mismo paso de firma).
// Antes solo le llegaba al autor del acta abierta (Daniel, 24/11/2026).
router.post('/:id(\\d+)/enviar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: a0 } = await supabaseAdmin.from('acta').select('cohorte_id').eq('id', Number(req.params.id)).maybeSingle();
  if (!a0) return res.status(404).json({ error: 'ACTA_NO_ENCONTRADA' });
  // Recalcula antes de mirar qué falta: si la presentación ya terminó desde la
  // última generación, las actas de los compañeros ya están listas.
  try { await generarActasCohorte((a0 as any).cohorte_id); } catch { /* best effort */ }
  const { data: a } = await supabaseAdmin.from('acta').select('id, cohorte_id, estado, faltan, modalidad, proyecto_id, equipo_id').eq('id', Number(req.params.id)).maybeSingle();
  if (!a) return res.status(404).json({ error: 'ACTA_NO_ENCONTRADA' });
  const acta = a as any;
  if (acta.estado === 'faltan_datos') {
    return res.status(409).json({ error: 'FALTAN_DATOS', faltan: acta.faltan ?? [], mensaje: `Antes de enviarla falta: ${(acta.faltan ?? []).join(', ')}.` });
  }
  if (['anulada', 'archivada', 'completa'].includes(acta.estado)) {
    return res.status(409).json({ error: 'ACTA_CERRADA', mensaje: `El acta está ${acta.estado}: no hay nada que enviar.` });
  }
  // Las actas de los demás autores del mismo proyecto (o equipo, si el acta no
  // tiene proyecto), de la misma modalidad. Solo las que están en el mismo paso:
  // en el cierre el enlace va al Director de Cohorte, antes no.
  // Una compañera que ya salió a firma no se reenvía (le llegaría el correo
  // otra vez): solo van las que aún no se han enviado, o en el cierre las que
  // están listas para él. La que está en pantalla sí se reenvía siempre.
  const cierre = acta.estado === 'lista_para_cierre';
  const hermanas = await actasHermanas(acta);
  const ids: number[] = [acta.id];
  const sinEnviar: Array<{ id: number; participante: string; motivo: string }> = [];
  for (const h of hermanas) {
    if (h.estado === 'faltan_datos') sinEnviar.push({ id: h.id, participante: h.nombre_participante, motivo: 'le faltan datos' });
    else if (cierre ? h.estado === 'lista_para_cierre' : h.estado === 'generada') ids.push(h.id);
  }
  const ahora = new Date().toISOString();
  const { error: errEnv } = await supabaseAdmin.from('acta').update({ estado: 'enviada', enviada_en: ahora })
    .in('id', ids).eq('estado', 'generada');
  if (errEnv) return res.status(500).json({ error: 'ENVIAR_FALLO', mensaje: errEnv.message });
  const pedidos: string[] = Array.isArray(req.body?.roles) ? req.body.roles : [];
  // Por defecto: al participante (si aún no firma) y a los firmantes internos.
  const roles = pedidos.length ? pedidos
    : acta.modalidad === 'business_plan' ? ['participante']
    : acta.estado === 'lista_para_cierre' ? ['director_mba'] : ['participante', ...ROLES_INTERNOS];
  try {
    const creados = await crearEnlacesFirma(acta.cohorte_id, {
      roles, actaIds: ids, enviar: req.body?.enviar_correo !== false, creadoPor: req.user?.profesorId ?? null,
    });
    res.json({ ok: true, actas: ids, enlaces: creados, sin_enviar: sinEnviar });
  } catch (e: any) {
    res.status(500).json({ error: 'ENLACES_FALLO', mensaje: e?.message ?? 'No se pudieron crear los enlaces.' });
  }
});

// POST /api/actas/:id/anular — el participante no se gradúa.
// El acta ya salió a firma y no puede seguir su curso, pero tampoco se borra:
// ya circuló y puede tener firmas selladas. Se marca ANULADA, deja de pedir
// firmas y su PDF sale con marca de agua para que una copia impresa de antes
// no se confunda con una válida.
router.post('/:id(\\d+)/anular', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const motivo = String(req.body?.motivo ?? '').trim();
  if (!motivo) return res.status(400).json({ error: 'FALTA_MOTIVO', mensaje: 'Escribe por qué se anula. Queda en el acta y en la auditoría.' });

  const { data: a } = await supabaseAdmin.from('acta').select('id, estado, nombre_participante, cohorte_id').eq('id', req.params.id).maybeSingle();
  if (!a) return res.status(404).json({ error: 'NO_ENCONTRADA' });
  const acta = a as any;
  if (acta.estado === 'anulada') return res.status(409).json({ error: 'YA_ANULADA' });
  // Un acta archivada ya es documento cerrado: si hay que anularla, se hace
  // fuera del sistema. Aquí se frena para no tocar el archivo histórico.
  if (acta.estado === 'archivada') return res.status(409).json({ error: 'YA_ARCHIVADA', mensaje: 'Esta acta ya está archivada. Consulta con la coordinación antes de anularla.' });

  const { error } = await supabaseAdmin.from('acta').update({
    estado: 'anulada',
    anulada_en: new Date().toISOString(),
    anulada_motivo: motivo,
    anulada_por: req.user?.sub ?? null,   // id de auth del super admin que anuló
  }).eq('id', acta.id);
  if (error) return res.status(500).json({ error: 'ANULAR_FALLO', mensaje: error.message });

  // Los enlaces de firma que aún no se han usado dejan de servir: nadie debe
  // poder firmar un acta anulada por un enlace que recibió antes.
  const { data: enlaces } = await supabaseAdmin.from('acta_enlace_firma')
    .select('id, acta_ids').eq('cohorte_id', acta.cohorte_id).is('usado_en', null);
  for (const e of ((enlaces ?? []) as any[])) {
    if (Array.isArray(e.acta_ids) && e.acta_ids.includes(acta.id) && e.acta_ids.length === 1) {
      await supabaseAdmin.from('acta_enlace_firma').update({ revocado: true }).eq('id', e.id);
    }
  }

  res.json({ ok: true, id: acta.id, participante: acta.nombre_participante });
});

// POST /api/actas/:id/reactivar — deshacer una anulación hecha por error.
router.post('/:id(\\d+)/reactivar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: a } = await supabaseAdmin.from('acta').select('id, estado, firmas').eq('id', req.params.id).maybeSingle();
  if (!a) return res.status(404).json({ error: 'NO_ENCONTRADA' });
  if ((a as any).estado !== 'anulada') return res.status(409).json({ error: 'NO_ESTA_ANULADA' });

  // Vuelve al estado que le corresponda según las firmas que ya tenga, no a uno
  // fijo: si ya había firmado el participante, no debe retroceder a 'enviada'.
  const firmas = ((a as any).firmas ?? []) as any[];
  const estado = avanzarEstado(firmas, 'enviada');
  const { error } = await supabaseAdmin.from('acta').update({
    estado, anulada_en: null, anulada_motivo: null, anulada_por: null,
  }).eq('id', (a as any).id);
  if (error) return res.status(500).json({ error: 'REACTIVAR_FALLO', mensaje: error.message });
  res.json({ ok: true, estado });
});


// GET /api/actas/:id/pdf — el acta en PDF, lista para imprimir y archivar.
router.get('/:id(\\d+)/pdf', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: a } = await supabaseAdmin.from('acta').select('*').eq('id', req.params.id).maybeSingle();
  if (!a) return res.status(404).json({ error: 'NO_ENCONTRADA' });
  const pdf = await buildActaPDF(a as any);
  const nombre = String((a as any).nombre_participante ?? req.params.id).replace(/[^a-zA-Z0-9]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="acta-${nombre}.pdf"`);
  res.send(pdf);
});


// =====================================================================
// FIRMA ELECTRÓNICA — enlaces de alcance cerrado
//
// Un enlace de firma NO es una sesión. Solo permite ver y firmar las actas
// que tiene asignadas; cualquier otra operación del sistema le está vedada,
// porque estos endpoints no pasan por requireAuth ni miran req.user. Aunque
// el correo se filtre, con ese enlace no se puede tocar nada más.
// =====================================================================

/** Datos mínimos del acta que ve quien va a firmar. Nada de PII de terceros. */
const CAMPOS_FIRMANTE = 'id, nombre_participante, nombre_proyecto, modalidad, fecha_sustentacion, nota, calificacion, estado, firmas';

/**
 * Igual que abrirEnlace pero sin exigir que el enlace siga sin usar: quien ya
 * firmó puede volver a leer lo que firmó, que es lo razonable.
 */
async function abrirEnlaceParaLectura(token: string, res: any) {
  const { data: e } = await supabaseAdmin.from('acta_enlace_firma')
    .select('*').eq('token_hash', sha256Hex(token)).maybeSingle();
  if (!e) { res.status(404).json({ error: 'ENLACE_NO_VALIDO' }); return null; }
  const en = e as any;
  if (en.revocado) { res.status(410).json({ error: 'ENLACE_REVOCADO' }); return null; }
  if (new Date() > new Date(en.expira_en)) { res.status(410).json({ error: 'ENLACE_VENCIDO' }); return null; }
  return en;
}

/** Carga y valida el enlace. Devuelve null y responde el error si no sirve. */
async function abrirEnlace(token: string, res: any) {
  const { data: e } = await supabaseAdmin.from('acta_enlace_firma')
    .select('*').eq('token_hash', sha256Hex(token)).maybeSingle();
  if (!e) { res.status(404).json({ error: 'ENLACE_NO_VALIDO' }); return null; }
  const en = e as any;
  if (en.revocado) { res.status(410).json({ error: 'ENLACE_REVOCADO' }); return null; }
  if (en.usado_en) { res.status(409).json({ error: 'YA_FIRMADO' }); return null; }
  if (new Date() > new Date(en.expira_en)) { res.status(410).json({ error: 'ENLACE_VENCIDO' }); return null; }
  // Tras varios intentos fallidos de identidad, el enlace se cierra: evita
  // que alguien con el correo pruebe documentos hasta acertar.
  if (en.intentos_fallidos >= 5) { res.status(429).json({ error: 'ENLACE_BLOQUEADO' }); return null; }
  return en;
}


/**
 * Crea los enlaces de firma y, si se pide, manda el correo a cada firmante.
 * Agrupa por firmante: un enlace por persona con TODAS sus actas pendientes
 * dentro del alcance pedido (toda la cohorte, o solo `actaIds`).
 */
export async function crearEnlacesFirma(cohorteId: string, op: {
  roles?: string[]; actaIds?: number[]; enviar: boolean; creadoPor: string | null;
  // Envío masivo: profesores, directores y jurados solo reciben las actas que
  // el participante ya firmó (Daniel, 24/11/2026). Las demás se anotan aquí.
  soloConParticipanteFirmado?: boolean; esperandoParticipante?: number[];
  // Recordatorio al participante: otro asunto y texto, y cuenta en part_recordatorios.
  recordatorio?: boolean;
}) {
  const soloRoles = op.roles ?? [];
  let q = supabaseAdmin.from('acta').select('id, firmas, estado, participante_id, nombre_participante').eq('cohorte_id', cohorteId);
  if (op.actaIds?.length) q = q.in('id', op.actaIds);
  const { data: actas } = await q;

  // El participante solo recibe enlace si se pide expresamente (rol
  // 'participante'): el envío general de la cohorte sigue yendo a profesores,
  // directores y jurados, como antes.
  const conParticipante = soloRoles.includes('participante');
  const grupos = new Map<string, { rol: string; nombre: string; email: string | null; actaIds: number[]; participanteId?: string }>();
  for (const a of (actas ?? []) as any[]) {
    if (a.estado === 'faltan_datos' || a.estado === 'anulada') continue;
    const partFirmo = ((a.firmas ?? []) as any[]).filter((f) => f.rol === 'participante').every((f) => f.estado === 'firmada');
    for (const f of (a.firmas ?? []) as any[]) {
      if (f.estado === 'firmada') continue;
      if (f.rol === 'participante') {
        // Un enlace por acta: cada participante firma solo la suya.
        if (!conParticipante || !a.nombre_participante) continue;
        grupos.set(`participante|${a.id}`, { rol: 'participante', nombre: a.nombre_participante, email: null, actaIds: [a.id], participanteId: a.participante_id });
        continue;
      }
      if (soloRoles.length && !soloRoles.includes(f.rol)) continue;
      if (!f.nombre) continue;
      // El tribunal recibe TODAS sus actas con la firma habilitada, haya firmado
      // o no el participante: un solo correo, igual que en la firma en lote
      // (Daniel, 04/12/2026). Las «Generada» aún no tienen la firma habilitada.
      if (ROLES_INTERNOS.includes(f.rol) && a.estado === 'generada') continue;
      // El Director de Cohorte sigue recibiendo solo las que el participante ya firmó.
      if (op.soloConParticipanteFirmado && !partFirmo && !ROLES_INTERNOS.includes(f.rol)) {
        if (op.esperandoParticipante && !op.esperandoParticipante.includes(a.id)) op.esperandoParticipante.push(a.id);
        continue;
      }
      const key = `${f.rol}|${f.nombre}`;
      const g = grupos.get(key) ?? { rol: f.rol as string, nombre: f.nombre as string, email: null as string | null, actaIds: [] as number[] };
      // El correo que viene en la casilla (jurados y directores puestos a mano
      // por el super admin o por el microformulario). Antes se ignoraba y los
      // jurados, que no están en ninguna tabla, se quedaban sin enlace.
      if (!g.email && f.email) g.email = String(f.email).trim() || null;
      g.actaIds.push(a.id);
      grupos.set(key, g);
    }
  }

  // Correos de quienes van a firmar: profesores y directores de proyecto están
  // en tablas distintas y con el correo cifrado.
  const emailPorNombre = new Map<string, string>();
  for (const t of ['profesores', 'directores'] as const) {
    const { data } = await supabaseAdmin.from(t).select('nombre_completo, email_encriptado');
    for (const r of ((data ?? []) as any[])) {
      try {
        const mail = r.email_encriptado ? decryptPII(r.email_encriptado) : null;
        if (mail) emailPorNombre.set(r.nombre_completo, mail);
      } catch { /* un correo ilegible no debe frenar la creación de enlaces */ }
    }
  }

  // El Director de Cohorte no es un usuario del sistema: su nombre y su correo se
  // configuran en la cohorte. Sin esto no hay a dónde mandarle su enlace,
  // aunque firma todas las actas.
  const { data: coh } = await supabaseAdmin.from('cohortes')
    .select('director_mba_nombre, director_mba_email').eq('id', cohorteId).maybeSingle();
  const dirMba = coh as any;
  if (dirMba?.director_mba_nombre && dirMba?.director_mba_email) {
    emailPorNombre.set(dirMba.director_mba_nombre, dirMba.director_mba_email);
  }

  // Correos de los participantes (cifrados en su ficha).
  const idsPart = [...grupos.values()].map((g) => g.participanteId).filter(Boolean) as string[];
  const emailPart = new Map<string, string>();
  if (idsPart.length) {
    const { data } = await supabaseAdmin.from('participantes_lista').select('id, email_encriptado').in('id', idsPart);
    for (const r of ((data ?? []) as any[])) {
      try {
        const mail = r.email_encriptado ? decryptPII(r.email_encriptado) : null;
        if (mail) emailPart.set(r.id, mail);
      } catch { /* ilegible: se reporta como «sin correo» */ }
    }
  }

  const creados: any[] = [];
  for (const g of grupos.values()) {
    const token = randomBytes(32).toString('base64url');
    const email = g.participanteId
      ? (emailPart.get(g.participanteId) ?? null)
      : (emailPorNombre.get(g.nombre) ?? g.email ?? null);
    const { error } = await supabaseAdmin.from('acta_enlace_firma').insert({
      token_hash: sha256Hex(token),
      cohorte_id: cohorteId,
      rol: g.rol, firmante_nombre: g.nombre,
      firmante_email: email,
      acta_ids: g.actaIds,
      // Tribunal: 7 días. Participante: 30, porque firma una sola vez y a su
      // ritmo; si vence, igual puede firmar en NAVES → «Mi acta».
      expira_en: new Date(Date.now() + (g.rol === 'participante' ? DIAS_ENLACE_PARTICIPANTE : DIAS_ENLACE_TRIBUNAL) * 24 * 3600 * 1000).toISOString(),
      creado_por: op.creadoPor,
    });
    if (error) throw new Error(error.message);
    let correo: string | null = null;
    if (op.enviar && email) {
      const url = `${PUBLIC_URL}/actas/firmar/${token}`;
      const n = g.actaIds.length;
      const r = g.rol === 'participante'
        ? await sendEmail(email,
          op.recordatorio ? 'Recordatorio: tu acta de trabajo de grado está pendiente de tu firma' : 'Tu acta de trabajo de grado está lista para firmar',
          plantillaParticipante(g.nombre, url, !!op.recordatorio))
        : await sendEmail(
          email,
          `Actas por firmar — Trabajo de Grado MBA (${n})`,
          plantillaFirma(g.nombre, n, url),
        );
      correo = r.ok ? 'enviado' : (r.reason ?? 'no enviado');
    }
    // Seguimiento del participante para el panel (sql/67): cuándo le salió el
    // correo, o por qué no.
    if (g.rol === 'participante' && op.enviar) {
      const seg: any = email
        ? (correo === 'enviado'
          ? { part_correo_en: new Date().toISOString(), part_correo_estado: 'enviado' }
          : { part_correo_estado: String(correo ?? 'no enviado').slice(0, 200) })
        : { part_correo_estado: 'sin_correo' };
      if (op.recordatorio && correo === 'enviado') {
        const { data: act } = await supabaseAdmin.from('acta').select('part_recordatorios').in('id', g.actaIds);
        seg.part_recordatorios = Math.max(0, ...((act ?? []) as any[]).map((x) => x.part_recordatorios ?? 0)) + 1;
      }
      await supabaseAdmin.from('acta').update(seg).in('id', g.actaIds);
    }
    creados.push({
      rol: g.rol, nombre: g.nombre, actas: g.actaIds.length,
      email, correo, enlace: `/actas/firmar/${token}`,
    });
  }

  // Mandarle el acta al participante ES enviarla: pasa de «Generada» a
  // «Enviada», igual que con el botón de la cohorte.
  const enviadasPart = [...grupos.values()].filter((g) => g.rol === 'participante').flatMap((g) => g.actaIds);
  if (enviadasPart.length) {
    await supabaseAdmin.from('acta').update({ estado: 'enviada', enviada_en: new Date().toISOString() })
      .in('id', enviadasPart).eq('estado', 'generada');
  }
  return creados;
}

// POST /api/actas/enlaces/:cohorteId — el admin crea los enlaces de firma de la cohorte.
router.post('/enlaces/:cohorteId', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    // Envío masivo: profesores, directores y jurados reciben todas sus actas con
    // firma habilitada (Daniel, 04/12/2026; antes, 24/11, solo las que el
    // participante ya firmó). Al Director de Cohorte, solo las ya firmadas
    // por el participante.
    const esperando: number[] = [];
    const creados = await crearEnlacesFirma(req.params.cohorteId, {
      roles: Array.isArray(req.body?.roles) ? req.body.roles : [],
      enviar: req.body?.enviar_correo !== false,
      creadoPor: req.user?.profesorId ?? null,
      soloConParticipanteFirmado: true, esperandoParticipante: esperando,
    });
    res.json({ creados: creados.length, enlaces: creados, esperando_participante: esperando.length });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? 'ENLACES_FALLO' });
  }
});

// GET /api/actas/firmar/:token — PÚBLICO. Lo que ve el firmante: sus actas y
// nada más. No entrega datos de otras cohortes ni del resto del sistema.
router.get('/firmar/:token', async (req, res) => {
  const e = await abrirEnlace(req.params.token, res);
  if (!e) return;
  if (e.rol === 'participante') void marcarAbierta((e.acta_ids ?? []).map(Number)).catch(() => undefined);
  const { data: actas } = await supabaseAdmin.from('acta')
    .select(CAMPOS_FIRMANTE).in('id', e.acta_ids);
  res.json({
    firmante: { nombre: e.firmante_nombre, rol: e.rol },
    requiere_verificacion: !!e.verificacion_hash,
    expira_en: e.expira_en,
    actas: ((actas ?? []) as any[]).map((a) => ({
      id: a.id, participante: a.nombre_participante, proyecto: a.nombre_proyecto,
      modalidad: a.modalidad, fecha_sustentacion: a.fecha_sustentacion, nota: a.nota, calificacion: a.calificacion,
    })),
  });
});

// POST /api/actas/firmar/:token — PÚBLICO. Firma TODAS las actas del enlace
// en un solo acto. Es lo único que este enlace puede hacer.
router.post('/firmar/:token', async (req, res) => {
  const e = await abrirEnlace(req.params.token, res);
  if (!e) return;

  // Comprobación de identidad: el enlace filtrado no basta por sí solo.
  if (e.verificacion_hash) {
    const dado = String(req.body?.verificacion ?? '').trim();
    if (!dado || sha256Hex(dado) !== e.verificacion_hash) {
      await supabaseAdmin.from('acta_enlace_firma')
        .update({ intentos_fallidos: (e.intentos_fallidos ?? 0) + 1, ultimo_ip: ipCliente(req) })
        .eq('id', e.id);
      return res.status(403).json({ error: 'VERIFICACION_INCORRECTA' });
    }
  }

  const imagen = typeof req.body?.imagen === 'string' ? req.body.imagen : null;
  if (!imagen) return res.status(400).json({ error: 'FALTA_FIRMA', mensaje: 'Dibuja, escribe o adjunta tu firma.' });
  // Una firma es una imagen pequeña; el tope evita que alguien empuje un
  // archivo enorme por este endpoint público.
  if (imagen.length > 500_000) return res.status(413).json({ error: 'FIRMA_DEMASIADO_GRANDE' });
  const errImagen = validarFirmaImagen(imagen);
  if (errImagen) return res.status(400).json({ error: 'FORMATO_NO_VALIDO', mensaje: errImagen });

  const { data: actas } = await supabaseAdmin.from('acta')
    .select('id, estado, firmas').in('id', e.acta_ids);

  const ip = ipCliente(req);
  const ua = (req.header('user-agent') ?? '').slice(0, 300) || null;
  let firmadas = 0;
  // Actas cuyo guardado falló. Si queda alguna NO cerramos el enlace: el
  // firmante debe poder reintentar. Un update de supabase-js no lanza, devuelve
  // {error}: sin mirarlo contábamos como firmada un acta que nunca se guardó,
  // marcábamos el enlace como usado y el reintento moría en 409 YA_FIRMADO,
  // dejando el acta sin firma y la cadena de hash con un hueco.
  const fallidas: string[] = [];

  for (const a of (actas ?? []) as any[]) {
    const firmas = (a.firmas ?? []) as any[];
    // Solo la casilla que corresponde a ESTE firmante. El enlace no sirve
    // para firmar en nombre de otro rol ni de otra persona.
    // El participante es uno solo por acta y su casilla no lleva nombre: se
    // empareja por rol (el enlace ya está atado a SU acta y a nada más).
    const idx = firmas.findIndex((f) => f.rol === e.rol
      && (e.rol === 'participante' || f.nombre === e.firmante_nombre) && f.estado !== 'firmada');
    if (idx < 0) continue;
    const sellada = firmar(
      { actaId: a.id, rol: e.rol, nombre: e.firmante_nombre, imagen, ip, userAgent: ua },
      ultimoHash(firmas),
    );
    firmas[idx] = { ...firmas[idx], ...sellada };
    const nuevoEstado = avanzarEstado(firmas, a.estado === 'generada' ? 'enviada' : a.estado);
    const { error: upErr } = await supabaseAdmin.from('acta').update({
      firmas, estado: nuevoEstado,
      ...(nuevoEstado === 'completa' ? { completa_en: new Date().toISOString() } : {}),
    }).eq('id', a.id);
    if (upErr) {
      console.error('[actas.firmar] no se pudo guardar la firma del acta', a.id, upErr.message);
      fallidas.push(a.id);
      continue;
    }
    firmadas++;
    // Acta recién completa: copia a los correos configurados (en segundo plano).
    if (nuevoEstado === 'completa' && a.estado !== 'completa') void copiaAlCompletar(a.id);
  }

  // El enlace solo se quema si TODAS las actas quedaron guardadas. Las que ya
  // se firmaron no se repiten: el findIndex de arriba salta las 'firmada'.
  if (fallidas.length > 0) {
    await supabaseAdmin.from('acta_enlace_firma')
      .update({ ultimo_ip: ip, ultimo_user_agent: ua })
      .eq('id', e.id);
    return res.status(500).json({
      error: 'FIRMA_NO_GUARDADA',
      firmadas,
      pendientes: fallidas.length,
      mensaje: firmadas > 0
        ? `Guardamos ${firmadas} de tus actas, pero ${fallidas.length} no quedaron firmadas. Tu enlace sigue activo: vuelve a intentarlo en unos minutos.`
        : 'No pudimos registrar tu firma. Tu enlace sigue activo: vuelve a intentarlo en unos minutos.',
    });
  }

  const { error: enlaceErr } = await supabaseAdmin.from('acta_enlace_firma')
    .update({ usado_en: new Date().toISOString(), ultimo_ip: ip, ultimo_user_agent: ua })
    .eq('id', e.id);
  // Las firmas ya están guardadas: esto solo cierra el enlace. Si falla, el
  // firmante podrá reabrirlo y verá sus actas ya firmadas (no se duplican).
  if (enlaceErr) console.error('[actas.firmar] no se pudo marcar el enlace como usado', e.id, enlaceErr.message);

  res.json({ ok: true, firmadas });
});

// GET /api/actas/firmar/:token/acta/:actaId/pdf — PÚBLICO. El PDF del acta
// que el firmante va a firmar. Nadie debería firmar una lista a ciegas: aquí
// lee el documento completo antes de estampar su firma. Solo entrega las actas
// de SU enlace; cualquier otro id se rechaza.
router.get('/firmar/:token/acta/:actaId/pdf', async (req, res) => {
  const e = await abrirEnlaceParaLectura(req.params.token, res);
  if (!e) return;
  const actaId = Number(req.params.actaId);
  if (!e.acta_ids.includes(actaId)) return res.status(403).json({ error: 'ACTA_FUERA_DEL_ENLACE' });

  const { data: a } = await supabaseAdmin.from('acta').select('*').eq('id', actaId).maybeSingle();
  if (!a) return res.status(404).json({ error: 'NO_ENCONTRADA' });
  const pdf = await buildActaPDF(a as any);
  res.setHeader('Content-Type', 'application/pdf');
  // inline: se abre en el visor del navegador, no se descarga. El firmante
  // lo lee ahí mismo sin salir de la pantalla de firma.
  res.setHeader('Content-Disposition', 'inline; filename="acta.pdf"');
  res.send(pdf);
});


// =====================================================================
// ENTREGA A LA ASISTENTE — impresión por lotes
//
// Las 64 actas de Business Plan se cierran rápido (las firman 3 profesores y
// el Director de Cohorte, en bloque); las de Caso dependen de varios directores y de
// sus tribunales, así que llegan más tarde. Por eso se entrega POR LOTES: lo
// que ya está firmado se imprime sin esperar a lo que falta.
// =====================================================================

/** Nombre legible de cada rol, para decir a quién se está esperando. */
const ROL_LEGIBLE: Record<string, string> = {
  participante: 'el participante',
  profesor: 'el profesor',
  director_proyecto: 'el director del proyecto',
  jurado: 'los jurados',
  director_mba: 'el Director de Cohorte',
};

// =====================================================================
// MI ACTA — el participante firma la suya desde su propia sesión.
//
// No se le manda enlace por correo (a diferencia de profesores y jurados):
// ya tiene login, así que firma dentro del sistema. Su firma es la PRIMERA de
// la cadena; mientras no la ponga, el acta no avanza a firmas internas.
//
// La opción NO está siempre abierta: aparece cuando su sustentación ya terminó
// según el cronograma. Eso no se decide aquí —lo decide la generación del acta,
// que es la que sabe la hora de fin del slot—: si aún no ha pasado, el acta
// sigue en 'faltan_datos' y aquí se responde que todavía no es el momento.
// =====================================================================
const soloParticipante = [requireAuth(), requireRole('participante')];

/** El acta del participante de la sesión, o null. */
async function miActa(req: AuthenticatedRequest) {
  const pid = req.user?.participanteId;
  if (!pid) return null;
  const { data } = await supabaseAdmin.from('acta')
    .select('*').eq('participante_id', pid).maybeSingle();
  return (data as any) ?? null;
}

// GET /api/actas/mi-acta — estado de mi acta y si ya puedo firmarla.
router.get('/mi-acta', ...soloParticipante, async (req: AuthenticatedRequest, res) => {
  const a = await miActa(req);
  if (!a) return res.json({ existe: false, puede_firmar: false, motivo: 'SIN_ACTA' });

  const firmas = (a.firmas ?? []) as any[];
  const mia = firmas.find((f) => f.rol === 'participante');
  const yaFirme = mia?.estado === 'firmada';

  // 'faltan_datos' = la sustentación aún no ha terminado (o falta algún dato
  // de la programación). 'anulada' = el admin la anuló.
  const disponible = !['faltan_datos', 'anulada'].includes(a.estado);
  if (disponible && !yaFirme) void marcarAbierta([a.id]).catch(() => undefined);

  res.json({
    existe: true,
    acta_id: a.id,
    estado: a.estado,
    modalidad: a.modalidad,
    nombre_proyecto: a.nombre_proyecto,
    fecha_sustentacion: a.fecha_sustentacion,
    nota: a.nota,
    calificacion: a.calificacion,
    ya_firme: yaFirme,
    firmada_en: mia?.firmada_en ?? null,
    puede_firmar: disponible && !yaFirme,
    motivo: a.estado === 'anulada' ? 'ANULADA'
      : a.estado === 'faltan_datos' ? 'AUN_NO'
      : yaFirme ? 'YA_FIRMADA' : null,
    // Avance del resto de la cadena, para que vea en qué va sin preguntar.
    cadena: firmas.map((f) => ({ rol: f.rol, nombre: f.nombre, estado: f.estado })),
  });
});

// GET /api/actas/mi-acta/pdf — el PDF de MI acta. Nadie firma a ciegas.
router.get('/mi-acta/pdf', ...soloParticipante, async (req: AuthenticatedRequest, res) => {
  const a = await miActa(req);
  if (!a) return res.status(404).json({ error: 'SIN_ACTA' });
  if (a.estado === 'faltan_datos') return res.status(409).json({ error: 'AUN_NO' });
  const pdf = await buildActaPDF(a);
  const nombre = String(a.nombre_participante ?? 'acta').replace(/[^a-zA-Z0-9]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="acta-${nombre}.pdf"`);
  res.send(pdf);
});

// POST /api/actas/mi-acta/firmar — firmo mi acta.
router.post('/mi-acta/firmar', ...soloParticipante, async (req: AuthenticatedRequest, res) => {
  const imagen = typeof req.body?.imagen === 'string' ? req.body.imagen : null;
  if (!imagen) return res.status(400).json({ error: 'FALTA_FIRMA', mensaje: 'Dibuja, escribe o adjunta tu firma.' });
  if (imagen.length > 500_000) return res.status(413).json({ error: 'FIRMA_DEMASIADO_GRANDE', mensaje: 'La firma pesa demasiado. Usa una imagen más liviana.' });
  const errImagen = validarFirmaImagen(imagen);
  if (errImagen) return res.status(400).json({ error: 'FORMATO_NO_VALIDO', mensaje: errImagen });

  const a = await miActa(req);
  if (!a) return res.status(404).json({ error: 'SIN_ACTA' });
  if (a.estado === 'anulada') return res.status(409).json({ error: 'ANULADA', mensaje: 'Esta acta fue anulada. Habla con la coordinación del programa.' });
  if (a.estado === 'faltan_datos') return res.status(409).json({ error: 'AUN_NO', mensaje: 'Tu acta se habilita cuando termine tu sustentación.' });

  const firmas = (a.firmas ?? []) as any[];
  const idx = firmas.findIndex((f) => f.rol === 'participante');
  if (idx < 0) return res.status(409).json({ error: 'SIN_CASILLA' });
  if (firmas[idx].estado === 'firmada') return res.status(409).json({ error: 'YA_FIRMADA', mensaje: 'Ya firmaste tu acta.' });

  const ip = ipCliente(req);
  const ua = (req.header('user-agent') ?? '').slice(0, 300) || null;
  const sellada = firmar(
    { actaId: a.id, rol: 'participante', nombre: a.nombre_participante ?? '', imagen, ip, userAgent: ua },
    ultimoHash(firmas),
  );
  firmas[idx] = { ...firmas[idx], ...sellada, nombre: a.nombre_participante ?? firmas[idx].nombre };
  const nuevoEstado = avanzarEstado(firmas, a.estado === 'generada' ? 'enviada' : a.estado);

  // Igual que en la firma pública: si el update falla NO se puede responder ok,
  // o el participante creería que firmó y su acta se quedaría sin firma.
  const { error } = await supabaseAdmin.from('acta')
    .update({ firmas, estado: nuevoEstado,
      ...(nuevoEstado === 'completa' ? { completa_en: new Date().toISOString() } : {}) }).eq('id', a.id);
  if (error) {
    console.error('[actas.mi-acta] no se pudo guardar la firma del participante', a.id, error.message);
    return res.status(500).json({ error: 'FIRMA_NO_GUARDADA', mensaje: 'No pudimos registrar tu firma. Inténtalo de nuevo en unos minutos.' });
  }
  if (nuevoEstado === 'completa' && a.estado !== 'completa') void copiaAlCompletar(a.id);

  res.json({ ok: true, estado: nuevoEstado });
});

// GET /api/actas/candidatos-director-mba — quiénes pueden firmar el cierre.
// Se ofrece elegir en vez de teclear el nombre: escribirlo a mano es como se
// llegó a tener "Álvaro Moreno García" en la cohorte y "Álvaro José Moreno
// García" en la tabla, que son la misma persona con dos textos distintos.
// GET/PUT /api/actas/config/copias — a quién le llega la copia en PDF de cada
// acta cuando queda con todas sus firmas, por modalidad. Lo configura el super
// admin en el panel de Actas (sql/62).
router.get('/config/copias', ...soloAdmin, async (_req: AuthenticatedRequest, res) => {
  res.json(await leerCopias());
});

router.put('/config/copias', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const r = normalizarCopias(req.body);
  if (!r.ok) return res.status(400).json({ error: 'CORREO_INVALIDO', mensaje: r.mensaje });
  const por = req.user?.sub ?? 'super_admin';
  const { error } = await guardarCopias(r.valor, String(por));
  if (error) return res.status(500).json({ error: 'NO_GUARDADO', mensaje: error });
  res.json(r.valor);
});

// GET/PUT /api/actas/config/copias/auto — si la copia sale sola al completarse
// el acta. Apagada por defecto (Daniel, 04/12/2026).
router.get('/config/copias/auto', ...soloAdmin, async (_req: AuthenticatedRequest, res) => {
  res.json({ activa: await copiaAutomaticaActiva() });
});

router.put('/config/copias/auto', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const activa = req.body?.activa === true;
  const { error } = await guardarCopiaAutomatica(activa, String(req.user?.sub ?? 'super_admin'));
  if (error) return res.status(500).json({ error: 'NO_GUARDADO', mensaje: error });
  res.json({ activa });
});

// POST /api/actas/:id/enviar-copia — manda la copia firmada de ESTA acta a los
// correos de «Copia de actas firmadas» y a las asistentes de su cohorte, cuando
// el super admin lo ordena. Solo actas completas.
router.post('/:id(\\d+)/enviar-copia', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const r = await enviarCopiaActaFirmada(req.params.id);
  if (r.omitida === 'NO_COMPLETA') return res.status(409).json({ error: 'NO_COMPLETA', mensaje: 'El acta aún no tiene todas sus firmas.' });
  if (r.omitida === 'SIN_CORREOS') return res.status(409).json({ error: 'SIN_CORREOS', mensaje: 'No hay correos configurados para esta modalidad ni asistentes en la cohorte.' });
  if (r.omitida) return res.status(404).json({ error: r.omitida });
  res.json(r);
});

router.get('/candidatos-director-mba', ...soloAdmin, async (_req: AuthenticatedRequest, res) => {
  const salida: Array<{ nombre: string; email: string | null; origen: string }> = [];

  // OJO: el "director de cohorte" (quien firma el cierre) NO es lo mismo que el
  // "director de proyecto" de un Caso o un Proyecto de Investigación. Aquí solo
  // se ofrece a quien puede firmar el cierre de TODA la cohorte.
  //
  // Ser director de cohorte es un ENCARGO que el super admin asigna, no algo
  // que se pueda deducir de "estar en la tabla de profesores". Deducirlo es lo
  // que llenaba el desplegable con 22-24 nombres, incluidas las cuentas de
  // prueba y el propio super admin. Ahora manda la marca puede_dirigir_cohorte,
  // que se administra en Profesores y en Directores (migración 46).
  const [profs, dirs] = await Promise.all([
    supabaseAdmin.from('profesores')
      .select('nombre_completo, email_encriptado, puede_dirigir_cohorte')
      .eq('activo', true).eq('tipo', 'profesor').eq('es_super_admin', false),
    supabaseAdmin.from('directores')
      .select('nombre_completo, email_encriptado, puede_dirigir_cohorte')
      .eq('estado', 'activo'),
  ]);

  const marcados = [
    ...((dirs.data ?? []) as any[]).filter((r) => r.puede_dirigir_cohorte),
    ...((profs.data ?? []) as any[]).filter((r) => r.puede_dirigir_cohorte),
  ].length;

  // Si todavía nadie está marcado, se ofrece la lista completa en vez de un
  // desplegable vacío: así el módulo sigue usable mientras se asignan los
  // encargos, y el aviso de abajo explica cómo dejar la lista corta.
  const filtrar = marcados > 0;

  // Los directores van primero: si alguien está en las dos tablas se queda con
  // el origen "Director", que es el que corresponde para firmar el cierre.
  const vistos = new Set<string>();
  for (const [data, origen] of [[dirs.data, 'Director'], [profs.data, 'Profesor']] as const) {
    for (const r of ((data ?? []) as any[])) {
      if (filtrar && !r.puede_dirigir_cohorte) continue;
      const nombre = (r.nombre_completo ?? '').trim();
      if (!nombre) continue;
      const clave = nombre.toLocaleLowerCase('es');
      if (vistos.has(clave)) continue;   // sin repetir a la misma persona
      vistos.add(clave);
      let email: string | null = null;
      try { email = r.email_encriptado ? decryptPII(r.email_encriptado) : null; } catch { /* ilegible */ }
      salida.push({ nombre, email, origen });
    }
  }

  salida.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  res.json({ candidatos: salida, sin_asignar: !filtrar });
});

// GET /api/actas/lotes/:cohorteId — semáforo de impresión.
router.get('/lotes/:cohorteId', ...adminOAsistente, async (req: AuthenticatedRequest, res) => {
  const { data: actas } = await supabaseAdmin.from('acta')
    .select('id, nombre_participante, modalidad, estado, firmas, completa_en')
    .eq('cohorte_id', req.params.cohorteId);

  const completas: any[] = [];
  const pendientes: any[] = [];
  const esperandoA = new Map<string, number>();

  for (const a of (actas ?? []) as any[]) {
    if (a.estado === 'faltan_datos' || a.estado === 'anulada') continue;
    const firmas = (a.firmas ?? []) as any[];
    const faltan = firmas.filter((f) => f.estado !== 'firmada');
    const fila = {
      id: a.id, participante: a.nombre_participante, modalidad: a.modalidad,
      estado: a.estado, completa_en: a.completa_en,
    };
    if (!faltan.length) { completas.push(fila); continue; }
    pendientes.push({ ...fila, faltan: faltan.map((f) => ({ rol: f.rol, nombre: f.nombre })) });
    for (const f of faltan) {
      // Se agrupa por PERSONA: "esperando a Fulano (12 actas)" es accionable;
      // "esperando 12 firmas" no dice a quién hay que perseguir.
      const clave = f.nombre ? `${ROL_LEGIBLE[f.rol] ?? f.rol}: ${f.nombre}` : (ROL_LEGIBLE[f.rol] ?? f.rol);
      esperandoA.set(clave, (esperandoA.get(clave) ?? 0) + 1);
    }
  }

  // Lotes por modalidad: es como se imprimen y archivan en papel.
  const porModalidad = (lista: any[]) => {
    const m = new Map<string, number>();
    for (const x of lista) m.set(x.modalidad, (m.get(x.modalidad) ?? 0) + 1);
    return [...m.entries()].map(([modalidad, total]) => ({ modalidad, total }));
  };

  res.json({
    cohorte_id: req.params.cohorteId,
    listas: { total: completas.length, por_modalidad: porModalidad(completas), actas: completas },
    pendientes: {
      total: pendientes.length,
      esperando: [...esperandoA.entries()]
        .map(([quien, actas]) => ({ quien, actas }))
        .sort((a, b) => b.actas - a.actas),
      actas: pendientes,
    },
  });
});

// GET /api/actas/lotes/:cohorteId/pdf — un solo PDF con todas las actas
// completas, una por página, listo para mandar a la impresora.
// POST /api/actas/lotes/:cohorteId/enviar — manda el lote de actas completas por
// correo, normalmente a la asistente del programa, que es quien imprime y
// archiva en papel. Antes solo podía descargarlas entrando al sistema.
router.post('/lotes/:cohorteId/enviar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const destino = String(req.body?.email ?? '').trim();
  if (!destino || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destino)) {
    return res.status(400).json({ error: 'EMAIL_INVALIDO', mensaje: 'Escribe un correo válido.' });
  }
  const modalidad = String(req.body?.modalidad ?? '').trim();

  let q = supabaseAdmin.from('acta').select('*').eq('cohorte_id', req.params.cohorteId);
  if (modalidad) q = q.eq('modalidad', modalidad);
  const { data: actas } = await q;

  // Mismo criterio que la descarga: solo las que tienen TODAS las firmas. Una
  // anulada no se manda a archivar.
  const completas = ((actas ?? []) as any[])
    .filter((a) => !['faltan_datos', 'anulada'].includes(a.estado)
      && ((a.firmas ?? []) as any[]).length > 0
      && ((a.firmas ?? []) as any[]).every((f) => f.estado === 'firmada'))
    .sort((a, b) => String(a.nombre_participante ?? '').localeCompare(String(b.nombre_participante ?? ''), 'es'));

  if (!completas.length) {
    return res.status(409).json({
      error: 'SIN_ACTAS_COMPLETAS',
      mensaje: 'Todavía no hay actas con todas las firmas. Cuando las haya, podrás enviarlas.',
    });
  }

  const { data: coh } = await supabaseAdmin.from('cohortes').select('etiqueta').eq('id', req.params.cohorteId).maybeSingle();
  const etiqueta = (coh as any)?.etiqueta ?? req.params.cohorteId;
  const pdf = await buildLoteActasPDF(completas as any);

  const html = `
  <div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;max-width:560px;margin:0 auto">
    <div style="border-bottom:3px solid #e30613;padding-bottom:12px;margin-bottom:24px">
      <div style="font-weight:700;letter-spacing:1.5px;font-size:13px">INALDE BUSINESS SCHOOL</div>
      <div style="color:#6b6b6b;font-size:11px;text-transform:uppercase;letter-spacing:1px">Trabajo de grado · MBA</div>
    </div>
    <p style="font-size:15px">Actas de grado — <strong>${etiqueta}</strong></p>
    <p style="font-size:14px;line-height:1.6">
      Se adjuntan <strong>${completas.length} acta${completas.length === 1 ? '' : 's'}</strong>
      ${modalidad ? `de la modalidad indicada ` : ''}con todas sus firmas completas, en un solo PDF
      listo para imprimir y archivar.
    </p>
    <p style="font-size:12px;color:#6b6b6b;border-top:1px solid #e8e8e8;padding-top:12px;margin-top:24px">
      Firma electrónica conforme a la Ley 527 de 1999 y el Decreto 2364 de 2012.
    </p>
  </div>`;

  const nombre = `actas-${req.params.cohorteId}${modalidad ? `-${modalidad}` : ''}.pdf`;
  const r = await sendEmail(destino, `Actas de grado — ${etiqueta} (${completas.length})`, html, [
    { filename: nombre, content: pdf, contentType: 'application/pdf' },
  ]);
  if (!r.ok) return res.status(502).json({ error: 'ENVIO_FALLIDO', mensaje: `No se pudo enviar: ${r.reason ?? 'error de correo'}.` });

  res.json({ ok: true, enviadas: completas.length, destino });
});

router.get('/lotes/:cohorteId/pdf', ...adminOAsistente, async (req: AuthenticatedRequest, res) => {
  const modalidad = String(req.query.modalidad ?? '').trim();
  let q = supabaseAdmin.from('acta').select('*').eq('cohorte_id', req.params.cohorteId);
  if (modalidad) q = q.eq('modalidad', modalidad);
  const { data: actas } = await q;

  // Solo las que tienen TODAS las firmas: imprimir un acta a medias obligaría
  // a reimprimirla, y en papel eso significa rehacer la carpeta.
  const completas = ((actas ?? []) as any[])
    .filter((a) => a.estado !== 'faltan_datos'
      && ((a.firmas ?? []) as any[]).length > 0
      && ((a.firmas ?? []) as any[]).every((f) => f.estado === 'firmada'))
    .sort((a, b) => String(a.nombre_participante ?? '').localeCompare(String(b.nombre_participante ?? ''), 'es'));

  if (!completas.length) {
    return res.status(404).json({ error: 'SIN_ACTAS_COMPLETAS', mensaje: 'Todavía no hay actas con todas las firmas.' });
  }

  const pdf = await buildLoteActasPDF(completas as any[]);
  const sufijo = modalidad ? `-${modalidad}` : '';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="actas-${req.params.cohorteId}${sufijo}.pdf"`);
  res.send(pdf);
});

// GET /api/actas/lotes/:cohorteId/zip — «Exportar actas para Sedona» (Juan
// Manuel Vicaría vía Daniel, 04/12/2026): un PDF por acta completa (el acta y
// su constancia de firmas, el mismo PDF de «Descargar PDF con firmas»), todos
// en un ZIP «Actas <cohorte>.zip». Cada PDF: «<participante> - <cohorte>.pdf».
router.get('/lotes/:cohorteId/zip', ...adminOAsistente, async (req: AuthenticatedRequest, res) => {
  const { data: coh } = await supabaseAdmin.from('cohortes').select('etiqueta').eq('id', req.params.cohorteId).maybeSingle();
  if (!coh) return res.status(404).json({ error: 'COHORTE_NO_ENCONTRADA' });
  const etiqueta = String((coh as any).etiqueta ?? req.params.cohorteId);

  const { data: actas, error } = await supabaseAdmin.from('acta').select('*').eq('cohorte_id', req.params.cohorteId);
  if (error) return res.status(500).json({ error: error.message });
  // Completa = con TODAS sus firmas; una anulada no va.
  const completas = ((actas ?? []) as any[])
    .filter((a) => !['faltan_datos', 'anulada'].includes(a.estado) && !a.anulada_en
      && ((a.firmas ?? []) as any[]).length > 0
      && ((a.firmas ?? []) as any[]).every((f) => f.estado === 'firmada'))
    .sort((a, b) => String(a.nombre_participante ?? '').localeCompare(String(b.nombre_participante ?? ''), 'es'));
  if (!completas.length) {
    return res.status(404).json({ error: 'SIN_ACTAS_COMPLETAS', mensaje: 'Todavía no hay actas con todas las firmas.' });
  }

  // Nombre de archivo válido en Windows y Mac, sin repetir.
  const limpio = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const usados = new Set<string>();
  const zip = new JSZip();
  for (const a of completas) {
    const base = limpio(`${a.nombre_participante || `Acta ${a.id}`} - ${etiqueta}`);
    let nombre = `${base}.pdf`;
    for (let n = 2; usados.has(nombre.toLowerCase()); n++) nombre = `${base} (${n}).pdf`;
    usados.add(nombre.toLowerCase());
    zip.file(nombre, await buildActaPDF(a));
  }
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });

  const archivo = limpio(`Actas ${etiqueta}`) + '.zip';
  const ascii = archivo.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, '');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(archivo)}`);
  res.setHeader('X-Actas', String(completas.length));
  res.send(buf);
});

// GET /api/actas/:id(\\d+)/verificar — comprueba que la cadena de firmas no
// fue alterada. Dice exactamente dónde se rompe, si se rompe.
router.get('/:id(\\d+)/verificar', ...soloAdmin, async (req: AuthenticatedRequest, res) => {
  const { data: a } = await supabaseAdmin.from('acta').select('id, firmas').eq('id', req.params.id).maybeSingle();
  if (!a) return res.status(404).json({ error: 'NO_ENCONTRADA' });
  res.json(verificarCadena((a as any).id, (a as any).firmas ?? []));
});

export default router;
