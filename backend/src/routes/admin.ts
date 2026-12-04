import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import crypto from 'node:crypto';
import { supabaseAdmin } from '../db/supabase.js';
import { encryptPII, decryptPII, sha256Hex, syntheticEmailFromCedula } from '../auth/crypto.js';
import { requireAuth, requireRole, type AuthenticatedRequest } from '../auth/middleware.js';
import { buildAnteproyectoPDF } from '../services/pdf.js';
import { sendEmail } from '../services/email.js';
import { AREAS_AFINIDAD } from '../lib/areas.js';
import { normalizeHeaderKey, findCol, cellStr, cellBool, buildTemplateXlsx, leerLibroExcel } from '../lib/excel.js';
import { traerTodasLasFilas } from '../lib/traerTodasLasFilas.js';
import { REGLAS, validarFormato, errorFormato, type ReglaFormato } from '../lib/formato-archivo.js';
import { entregaTrabajoGradoCompleta, notificarEntregaTrabajoGrado } from '../services/notificaciones-entrega.js';
import { programacionPublicadaAt } from '../services/escaleta.js';
import { normalizarAsistentes } from '../services/actas/copia-firmadas.js';
import { copyPerfilParticipanteAMiembro } from './equipos.js';
import { config } from '../config.js';
import { excelCvlacCohorte, separarApellidos } from '../services/cvlac.js';
import {
  uploadTrabajoGradoFile,
  uploadAssetNaves,
  deleteAssetNaves,
  type TipoArchivoTrabajo,
  type TipoAssetNaves,
} from '../services/storage.js';

const AREAS_LOWER = new Map<string, string>(AREAS_AFINIDAD.map((a) => [a.toLowerCase(), a]));
function matchAreas(raw: string[]): string[] {
  const out = new Set<string>();
  for (const r of raw) {
    const a = AREAS_LOWER.get(r.toLowerCase());
    if (a) out.add(a);
  }
  return Array.from(out);
}

function passwordAleatoria(len = 12): string {
  // Garantiza al menos una mayúscula, minúscula y número
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const buf = crypto.randomBytes(len);
  const chars: string[] = [
    upper[buf[0] % upper.length],
    lower[buf[1] % lower.length],
    digits[buf[2] % digits.length],
  ];
  for (let i = 3; i < len; i++) chars.push(all[buf[i] % all.length]);
  // Mezclar
  for (let i = chars.length - 1; i > 0; i--) {
    const j = buf[i] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

const areaEnum = z.enum(AREAS_AFINIDAD);

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Autenticacion a nivel router + chequeo de rol custom por path.
// La mayoria del panel admin es exclusivo de super_admin. Algunas
// pantallas (sabana, anteproyectos, solicitudes-desarchivado) tambien
// las usa el profesor desde su dashboard, asi que esos paths permiten
// 'profesor' tambien.
router.use(requireAuth());

// Endpoints GET que tambien puede consumir el profesor desde su panel.
// /cohortes y /profesores son necesarios porque la pantalla de la Sábana
// y la de Anteproyectos los usan para poblar el dropdown del filtro.
const PROFESOR_OK_PATHS = [
  /^\/cohortes$/,
  /^\/profesores$/,
  /^\/anteproyectos$/,
  /^\/anteproyectos\/[^/]+$/,
  /^\/anteproyectos\/[^/]+\/pdf$/,
  /^\/solicitudes-desarchivado$/,
];

router.use((req: AuthenticatedRequest, res, next) => {
  const isSuperAdmin = !!req.user?.isSuperAdmin;
  if (isSuperAdmin) return next();
  // /sabana queda en otro router (sabana.ts) — no aplica aqui.
  const isProfesorPath = PROFESOR_OK_PATHS.some((re) => re.test(req.path));
  const role = req.user?.role;
  if (isProfesorPath && role === 'profesor' && req.method === 'GET') return next();
  return res.status(403).json({ error: 'FORBIDDEN' });
});

// =====================================================================
// PARTICIPANTES — cargar Excel + crear usuarios Auth
// =====================================================================
/**
 * POST /api/admin/participantes/cargar-excel
 * Multipart: cohorte_id (form), file (xlsx).
 * Columnas aceptadas (flexible, sin importar mayúsculas/acentos):
 *   - Nombre completo: "nombre_completo", "nombre completo", "full name"
 *     O bien la combinación "nombre" + "apellido" (se concatenan)
 *   - Cédula: "cedula", "cédula", "cc", "documento", "identificacion", "dni"
 *   - Email: "email", "correo", "correo electronico", "mail"
 */
const FULL_NAME_KEYS = new Set([
  'nombre_completo', 'nombres_completos', 'nombre_y_apellido', 'nombre_y_apellidos',
  'nombres_y_apellidos', 'full_name', 'fullname',
]);
const FIRST_NAME_KEYS = new Set(['nombre', 'nombres', 'first_name', 'firstname', 'primer_nombre']);
const LAST_NAME_KEYS = new Set(['apellido', 'apellidos', 'last_name', 'lastname', 'surname']);
const CEDULA_KEYS = new Set([
  'cedula', 'cc', 'documento', 'numero_documento', 'no_documento',
  'numero_de_documento', 'identificacion', 'id', 'dni', 'nuip', 'cedula_ciudadania',
  'numero_de_identificacion', 'numero_identificacion', 'no_identificacion', 'documento_de_identidad',
]);
const EMAIL_KEYS = new Set(['email', 'correo', 'correo_electronico', 'e_mail', 'mail']);
// Datos para el CvLAC (sql/68), opcionales en el Excel de alta de participantes.
const PRIMER_APELLIDO_KEYS = new Set(['primer_apellido', 'apellido_1', 'apellido1', '1er_apellido']);
const SEGUNDO_APELLIDO_KEYS = new Set(['segundo_apellido', 'apellido_2', 'apellido2', '2do_apellido']);
const NACIONALIDAD_KEYS = new Set(['nacionalidad']);
const PAIS_NACIMIENTO_KEYS = new Set(['pais_de_nacimiento', 'pais_nacimiento', 'pais_natal', 'lugar_de_nacimiento_pais']);
const TIPO_ID_KEYS = new Set([
  'tipo_de_identificacion', 'tipo_identificacion', 'tipo_de_documento', 'tipo_documento', 'tipo_doc', 'tipo_id',
]);
const PASSWORD_KEYS = new Set(['clave', 'contrasena', 'contrasenia', 'password', 'clave_inicial', 'clave_temporal']);
const BOOKING_KEYS = new Set(['booking_url', 'booking', 'agenda', 'calendly', 'url_agenda']);
const SUPERADMIN_KEYS = new Set(['admin', 'es_admin', 'administrador', 'es_administrador', 'super_admin']);
const AREAS_KEYS = new Set(['areas', 'areas_afinidad', 'afinidad', 'sectores', 'especialidad']);
const AREA_1_KEYS = new Set(['area_de_afinidad_1', 'area_afinidad_1', 'area_1', 'area_principal']);
const AREA_2_KEYS = new Set(['area_de_afinidad_2', 'area_afinidad_2', 'area_2', 'area_secundaria_1', 'area_secundaria']);
const AREA_3_KEYS = new Set(['area_de_afinidad_3', 'area_afinidad_3', 'area_3', 'area_secundaria_2']);

/** Lee áreas: primero busca 3 columnas separadas; si no existen, intenta una columna comma-separated (legacy). */
function leerAreas(
  row: ExcelJS.Row,
  cols: { uno: number; dos: number; tres: number; legacy: number },
): string[] {
  const vals: string[] = [];
  for (const c of [cols.uno, cols.dos, cols.tres]) {
    if (c > 0) {
      const v = cellStr(row, c);
      if (v) vals.push(v);
    }
  }
  if (vals.length === 0 && cols.legacy > 0) {
    return cellStr(row, cols.legacy).split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  }
  return vals;
}

/**
 * Todas las cuentas de GoTrue como email → id. La API de administración
 * pagina (`page`, `per_page`) y por defecto devuelve solo 50; se recorre hasta
 * juntar las `x-total-count` (si un GoTrue futuro limitara `per_page` por
 * debajo de lo pedido, se sigue pidiendo páginas en vez de parar a medias).
 */
async function cargarCuentasAuth(supabaseUrl: string, svcKey: string): Promise<Map<string, string>> {
  const porEmail = new Map<string, string>();
  const POR_PAGINA = 1000;
  for (let page = 1; page <= 100; page++) {
    const resp = await fetch(`${supabaseUrl}/auth/v1/admin/users?page=${page}&per_page=${POR_PAGINA}`, {
      headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
    });
    if (!resp.ok) throw new Error(`No se pudo leer la lista de cuentas (HTTP ${resp.status})`);
    const users = (((await resp.json()) as any).users ?? []) as Array<{ id: string; email: string | null }>;
    for (const u of users) if (u.email) porEmail.set(u.email.toLowerCase(), u.id);
    const total = Number(resp.headers.get('x-total-count') ?? NaN);
    if (users.length === 0) break;
    if (Number.isFinite(total) ? porEmail.size >= total : users.length < POR_PAGINA) break;
  }
  return porEmail;
}

router.post('/participantes/cargar-excel', upload.single('file'), async (req: AuthenticatedRequest, res) => {
  const cohorteId = String(req.body?.cohorte_id ?? '').trim();
  if (!cohorteId) return res.status(400).json({ error: 'MISSING_COHORTE' });
  if (!req.file) return res.status(400).json({ error: 'MISSING_FILE' });

  const formato = validarFormato(req.file, REGLAS.cargaExcel);
  if (!formato.ok) return res.status(400).json(errorFormato(formato.mensaje, REGLAS.cargaExcel));

  const { data: coh } = await supabaseAdmin.from('cohortes').select('id').eq('id', cohorteId).maybeSingle();
  if (!coh) return res.status(404).json({ error: 'COHORTE_NOT_FOUND' });

  const wb = await leerLibroExcel(req.file.buffer);
  if (!wb) return res.status(400).json({ error: 'INVALID_XLSX' });
  const ws = wb.worksheets[0];
  if (!ws) return res.status(400).json({ error: 'EMPTY_WORKBOOK' });

  const header: string[] = [];
  ws.getRow(1).eachCell((c) => header.push(normalizeHeaderKey(c.value)));

  const fullCol  = findCol(header, FULL_NAME_KEYS);
  const firstCol = findCol(header, FIRST_NAME_KEYS);
  const lastCol  = findCol(header, LAST_NAME_KEYS);
  const cedulaCol = findCol(header, CEDULA_KEYS);
  const emailCol  = findCol(header, EMAIL_KEYS);
  const primerApCol  = findCol(header, PRIMER_APELLIDO_KEYS);
  const segundoApCol = findCol(header, SEGUNDO_APELLIDO_KEYS);
  const nacionalidadCol = findCol(header, NACIONALIDAD_KEYS);
  const paisNacCol = findCol(header, PAIS_NACIMIENTO_KEYS);
  const tipoIdCol  = findCol(header, TIPO_ID_KEYS);

  if (fullCol < 0 && firstCol < 0 && lastCol < 0 && primerApCol < 0) {
    return res.status(400).json({
      error: 'MISSING_COLUMN', column: 'nombre',
      detail: 'No encontré una columna de nombre. Acepto "Nombre completo" o las dos columnas "Nombre" y "Apellido".',
      header_recibido: header,
    });
  }
  if (cedulaCol < 0) {
    return res.status(400).json({
      error: 'MISSING_COLUMN', column: 'cedula',
      detail: 'No encontré una columna de cédula. Acepto "Cedula", "CC", "Documento", "DNI", "Identificación".',
      header_recibido: header,
    });
  }
  if (emailCol < 0) {
    return res.status(400).json({
      error: 'MISSING_COLUMN', column: 'email',
      detail: 'No encontré una columna de email. Acepto "Email", "Correo", "Correo electrónico".',
      header_recibido: header,
    });
  }

  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;

  let inserted = 0;
  const errors: Array<{ row: number; error: string }> = [];

  // Cuentas ya existentes (email → id), cargadas una sola vez y solo si hace
  // falta. Antes se pedía `?per_page=200` (la primera página) en cada fila
  // repetida, y GoTrue lista de la cuenta más NUEVA a la más vieja: al pasar
  // de 200 cuentas, las viejas dejaban de aparecer, userId quedaba en null y el
  // upsert de abajo borraba el auth_user_id del participante (sin error). Pasa
  // al recargar el Excel de una cohorte antigua o al inscribir a alguien que ya
  // estuvo en otra cohorte (misma cédula → mismo email sintético).
  const cuentas: { porEmail: Map<string, string> | null } = { porEmail: null };
  async function idDeCuentaExistente(email: string): Promise<string | null> {
    if (!cuentas.porEmail) cuentas.porEmail = await cargarCuentasAuth(supabaseUrl, svcKey);
    return cuentas.porEmail.get(email) ?? null;
  }

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    try {
      // Nombres y apellidos por separado (para el CvLAC): «Nombres» + «Primer
      // apellido» / «Segundo apellido», o «Nombres» + «Apellidos».
      const first = cellStr(row, firstCol);
      let primerAp = cellStr(row, primerApCol);
      let segundoAp = cellStr(row, segundoApCol);
      const apellidos = cellStr(row, lastCol);
      if (!primerAp && apellidos) {
        const s = separarApellidos(apellidos);
        primerAp = s.primer;
        if (!segundoAp) segundoAp = s.segundo;
      }
      let nombre: string;
      if (fullCol > 0) {
        nombre = cellStr(row, fullCol);
      } else {
        const last = apellidos || [primerAp, segundoAp].filter(Boolean).join(' ');
        nombre = [first, last].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      }
      const cedula = cellStr(row, cedulaCol).replace(/[\s.\-]/g, '');
      const email = cellStr(row, emailCol).toLowerCase();
      if (!nombre || !cedula || !email) continue;
      // Solo lo que venga lleno: recargar un Excel sin estas columnas no borra
      // lo que ya estaba.
      const datosCvlac: Record<string, string> = {};
      const poner = (k: string, v: string) => { const t = v.replace(/\s+/g, ' ').trim(); if (t) datosCvlac[k] = t; };
      if (first && (primerAp || apellidos)) poner('nombres', first);
      poner('primer_apellido', primerAp);
      poner('segundo_apellido', segundoAp);
      poner('nacionalidad', cellStr(row, nacionalidadCol));
      poner('pais_nacimiento', cellStr(row, paisNacCol));
      poner('tipo_identificacion', cellStr(row, tipoIdCol));

      const synth = syntheticEmailFromCedula(cedula);

      // 1) crear auth user via REST admin API
      //    Clave inicial = la cédula (el participante sera forzado a cambiarla al primer login)
      let userId: string | null = null;
      const createResp = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
        method: 'POST',
        headers: {
          apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: synth, password: cedula, email_confirm: true,
          app_metadata: { app_role: 'participante', cohorte_id: cohorteId },
        }),
      });
      if (createResp.ok) {
        userId = ((await createResp.json()) as any).id;
        // Por si la misma cédula se repite más abajo en el mismo Excel.
        if (userId) cuentas.porEmail?.set(synth, userId);
      } else {
        // Ya existe: se busca entre TODAS las cuentas (paginando), y si aun así
        // no aparece, en el vínculo que ya tiene esa cédula en otra cohorte.
        userId = await idDeCuentaExistente(synth);
        if (!userId) {
          const { data: previo } = await supabaseAdmin
            .from('participantes_lista')
            .select('auth_user_id')
            .eq('cedula_hash', sha256Hex(cedula))
            .not('auth_user_id', 'is', null)
            .order('fecha_creacion', { ascending: false }).order('id')
            .limit(1)
            .maybeSingle();
          userId = (previo?.auth_user_id as string | null) ?? null;
        }
      }

      // 2) upsert participantes_lista.
      // OJO: si este upsert falla y no lo miramos, ya existe una cuenta de auth
      // (creada arriba) que puede iniciar sesión pero SIN fila de participante:
      // el alumno no aparece en la lista de la cohorte y, aun así, abajo se
      // contaba como insertado. Reportamos la fila como error y seguimos con
      // las demás.
      // auth_user_id solo se manda si se conoce: mandar null sobre una fila que
      // ya existía la desconectaba de su cuenta y el participante no podía
      // entrar, sin que nadie se enterara.
      // Recargar el Excel (p. ej. para completar los datos del CvLAC) no debe
      // devolver a «pendiente de activación» a quien ya activó su cuenta: el
      // estado solo se pone al crear la fila.
      const { data: yaEstaba } = await supabaseAdmin
        .from('participantes_lista').select('id')
        .eq('cohorte_id', cohorteId).eq('cedula_hash', sha256Hex(cedula)).maybeSingle();
      const { data: pRow, error: errRow } = await supabaseAdmin
        .from('participantes_lista')
        .upsert({
          cohorte_id: cohorteId,
          ...(userId ? { auth_user_id: userId } : {}),
          nombre_completo: nombre,
          cedula_encriptada: encryptPII(cedula),
          cedula_hash: sha256Hex(cedula),
          email_encriptado: encryptPII(email),
          email_hash: sha256Hex(email),
          ...(yaEstaba ? {} : { estado: 'pendiente_activacion' }),
          ...datosCvlac,
        }, { onConflict: 'cohorte_id,cedula_hash' })
        .select('id').single();
      if (errRow || !pRow) {
        errors.push({ row: r, error: errRow?.message ?? 'NO_SE_PUDO_CREAR_PARTICIPANTE' });
        continue;
      }

      // 3) actualizar metadata del auth user con participante_id
      if (userId && pRow) {
        await fetch(`${supabaseUrl}/auth/v1/admin/users/${userId}`, {
          method: 'PUT',
          headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ app_metadata: { app_role: 'participante', cohorte_id: cohorteId, participante_id: pRow.id } }),
        });
      }

      if (!userId) {
        // La fila quedó guardada, pero sin cuenta con la que entrar: se avisa
        // en vez de contarla como cargada.
        errors.push({ row: r, error: 'CUENTA_NO_ENCONTRADA: la cédula ya tiene cuenta pero no se pudo vincular' });
        continue;
      }

      inserted++;
    } catch (e) {
      errors.push({ row: r, error: (e as Error).message });
    }
  }

  res.json({ inserted, errors: errors.slice(0, 50), nota: 'Clave inicial = número de cédula. El participante deberá crear su clave personal en el primer ingreso.' });
});

/**
 * POST /api/admin/participantes/reset-pendientes-a-cedula
 * Para todas las cuentas con estado='pendiente_activacion', resetea la clave a la cédula
 * y se asegura del estado pendiente. Útil para corregir cuentas legacy con clave distinta.
 */
router.post('/participantes/reset-pendientes-a-cedula', async (_req, res) => {
  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;
  // Paginado: con más de 1000 pendientes, el reseteo dejaba fuera al resto y
  // aun así decía que había terminado.
  const { data, error } = await traerTodasLasFilas((desde, hasta) => supabaseAdmin
    .from('participantes_lista')
    .select('id, auth_user_id, cedula_encriptada')
    .eq('estado', 'pendiente_activacion')
    .order('id')
    .range(desde, hasta));
  if (error) return res.status(500).json({ error: error.message });
  let actualizados = 0; const fallos: any[] = [];
  for (const p of data ?? []) {
    if (!p.auth_user_id) continue;
    let cedula = '';
    try { cedula = decryptPII(p.cedula_encriptada); } catch { fallos.push({ id: p.id, error: 'DECRYPT_FAILED' }); continue; }
    try {
      const r = await fetch(`${supabaseUrl}/auth/v1/admin/users/${p.auth_user_id}`, {
        method: 'PUT',
        headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: cedula, email_confirm: true }),
      });
      if (r.ok) actualizados++;
      else fallos.push({ id: p.id, error: `AUTH_API_${r.status}`, detail: (await r.text()).slice(0, 100) });
    } catch (e: any) {
      fallos.push({ id: p.id, error: 'NETWORK', detail: e.message });
    }
  }
  res.json({ actualizados, total: data?.length ?? 0, fallos });
});

// =====================================================================
// COHORTES
// =====================================================================
router.get('/cohortes', async (_req, res) => {
  const { data, error } = await supabaseAdmin
    .from('cohortes')
    .select('*')
    .order('id');
  if (error) return res.status(500).json({ error: error.message });

  // Contar participantes por cohorte y traer hitos
  const enriched = await Promise.all((data ?? []).map(async (c) => {
    const [{ count: pc }, { count: ec }, { data: hitos }] = await Promise.all([
      supabaseAdmin.from('participantes_lista').select('*', { count: 'exact', head: true }).eq('cohorte_id', c.id),
      supabaseAdmin.from('equipos').select('*', { count: 'exact', head: true }).eq('cohorte_id', c.id),
      supabaseAdmin.from('cohorte_hitos').select('posicion, nombre, fecha').eq('cohorte_id', c.id).order('posicion'),
    ]);
    return {
      ...c,
      participantes_count: pc ?? 0,
      equipos_count: ec ?? 0,
      hitos: hitos ?? [],
    };
  }));
  res.json(enriched);
});

const hitoSchema = z.object({
  posicion: z.number().int().min(1).max(13),
  fecha: z.string().date().nullable(),
  // Nombre del hito tal como lo ve el participante. Lo escribe el
  // administrador en cada cohorte (pedido de INALDE, 03/12/2026): las cohortes
  // nuevas usan otra estructura de hitos y los títulos fijos ya no servían.
  nombre: z.string().trim().min(1).max(100).optional(),
});

const fechasSchema = z.object({
  fecha_limite_formacion_equipos: z.string().datetime().optional().nullable(),
  fecha_limite_entrega_anteproyecto: z.string().datetime().optional().nullable(),
  fecha_reunion_1: z.string().datetime().optional().nullable(),
  fecha_limite_seleccion_definitivo: z.string().datetime().optional().nullable(),
  fecha_limite_proyecto_final: z.string().datetime().optional().nullable(),
  fecha_limite_avance: z.string().datetime().optional().nullable(),
  activa: z.boolean().optional(),
  hitos: z.array(hitoSchema).max(13).optional(),
  // Asistentes de programa: reciben la copia de las actas completas de ESTA
  // cohorte. Se validan con normalizarAsistentes (mismas reglas de correo que
  // «Copia de actas firmadas»).
  asistentes_programa: z.array(z.object({ nombre: z.string().optional(), email: z.string().optional() })).max(20).optional(),
  // Cada hito de presentación (12 y 13) es una jornada de DOS días: la fecha
  // del hito y el día siguiente. La MBA FS 25-27 presenta el 11-12 y el 18-19
  // de junio de 2027 sin crear hitos nuevos.
  jornadas_dos_dias: z.boolean().optional(),
});
router.put('/cohortes/:id', async (req, res) => {
  const parsed = fechasSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });

  const { hitos, asistentes_programa, ...resto } = parsed.data;
  const cohorteFields: Record<string, unknown> = { ...resto };
  if (asistentes_programa !== undefined) {
    const a = normalizarAsistentes(asistentes_programa);
    if (!a.ok) return res.status(400).json({ error: 'ASISTENTES_INVALIDOS', mensaje: a.mensaje });
    cohorteFields.asistentes_programa = a.valor;
  }

  if (Object.keys(cohorteFields).length > 0) {
    const { error } = await supabaseAdmin.from('cohortes').update(cohorteFields).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
  }

  if (hitos && hitos.length) {
    for (const h of hitos) {
      const { error } = await supabaseAdmin
        .from('cohorte_hitos')
        .update({ fecha: h.fecha, ...(h.nombre ? { nombre: h.nombre } : {}) })
        .eq('cohorte_id', req.params.id)
        .eq('posicion', h.posicion);
      if (error) return res.status(500).json({ error: error.message, paso: 'update hito', posicion: h.posicion });
    }
  }

  res.json({ ok: true });
});

// =====================================================================
// COHORTES — plantilla Excel para cargar fechas masivamente
// =====================================================================

const FECHAS_OPERATIVAS: Array<{ key: string; label: string }> = [
  { key: 'fecha_limite_formacion_equipos',    label: 'Cierre formación de equipos' },
  { key: 'fecha_limite_entrega_anteproyecto', label: 'Cierre entrega anteproyecto' },
  { key: 'fecha_reunion_1',                   label: 'Reunión 1' },
  { key: 'fecha_limite_seleccion_definitivo', label: 'Cierre selección definitivo' },
];

const INALDE_RED_HEX = 'FFE30613';
const INALDE_GOLD_HEX = 'FFB89E5A';
const INALDE_GRAY_HEX = 'FFF6F6F6';

function fmtFechaCO(iso: string | null | undefined, conHora: boolean): string {
  if (!iso) return '';
  try {
    const d = new Date(iso.length === 10 ? iso + 'T12:00:00' : iso);
    return d.toLocaleString('es-CO', {
      timeZone: 'America/Bogota',
      year: 'numeric', month: '2-digit', day: '2-digit',
      ...(conHora ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
    });
  } catch { return ''; }
}

router.get('/cohortes/:id/plantilla', async (req, res) => {
  const cohorteId = req.params.id;
  const [{ data: coh }, { data: hitos }] = await Promise.all([
    supabaseAdmin.from('cohortes').select('*').eq('id', cohorteId).maybeSingle(),
    supabaseAdmin.from('cohorte_hitos').select('posicion, nombre, fecha').eq('cohorte_id', cohorteId).order('posicion'),
  ]);
  if (!coh) return res.status(404).json({ error: 'COHORTE_NOT_FOUND' });

  const wb = new ExcelJS.Workbook();
  wb.creator = 'INALDE Business School';
  wb.created = new Date();

  // === Hoja 1: Instrucciones ===========================================
  const iws = wb.addWorksheet('Instrucciones');
  iws.mergeCells('A1:C1');
  iws.getCell('A1').value = `Plantilla de fechas — Cohorte ${(coh as any).etiqueta} (${cohorteId})`;
  iws.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  iws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INALDE_RED_HEX } };
  iws.getCell('A1').alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  iws.getRow(1).height = 28;

  const lineas = [
    '',
    'Cómo llenar esta plantilla:',
    '',
    '1. Ve a la hoja "Fechas".',
    '2. En la columna "Nueva fecha", escribe la fecha que quieres aplicar al concepto correspondiente.',
    '   • Para las 4 primeras filas (Fechas operativas), incluye fecha + hora (formato: dd/mm/aaaa hh:mm).',
    '   • Para las 11 filas del Cronograma, solo escribe la fecha (formato: dd/mm/aaaa).',
    '3. Si dejas una celda vacía, esa fecha NO se modificará al cargar el archivo (se conserva la actual).',
    '4. Guarda el archivo (.xlsx) y súbelo desde la pantalla de edición de la cohorte.',
    '',
    'Atajos útiles dentro de Excel:',
    '• Ctrl + ;  →  Inserta la fecha de hoy en la celda.',
    '• Ctrl + Shift + ;  →  Inserta la hora actual.',
    '• Excel para Web suele mostrar un mini-calendario al hacer clic en la celda.',
    '',
    'Notas:',
    '• Las celdas de "Nueva fecha" tienen validación: si escribes algo que no sea una fecha, Excel te avisa.',
    '• La columna "Fecha actual" es solo informativa (no se valida al cargar).',
    '• Las fechas se interpretan en zona horaria America/Bogota.',
    '• Si Excel marca la celda como número, aplícale formato Fecha desde Inicio → Número.',
  ];
  for (const t of lineas) {
    const row = iws.addRow([t]);
    row.font = { size: 11, color: { argb: 'FF1A1A1A' } };
    row.alignment = { vertical: 'top', wrapText: true };
  }
  iws.getColumn(1).width = 100;

  // === Hoja 2: Fechas ===================================================
  const ws = wb.addWorksheet('Fechas', { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.columns = [
    { key: 'concepto',  width: 42 },
    { key: 'actual',    width: 26 },
    { key: 'nueva',     width: 26 },
  ];

  // Fila 1: título
  ws.mergeCells('A1:C1');
  ws.getCell('A1').value = `Fechas — ${(coh as any).etiqueta} (${cohorteId})`;
  ws.getCell('A1').font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
  ws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INALDE_RED_HEX } };
  ws.getCell('A1').alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 28;

  // Fila 2: encabezados
  ws.addRow(['Concepto', 'Fecha actual', 'Nueva fecha']);
  const head = ws.getRow(2);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  head.height = 22;
  head.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  head.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INALDE_RED_HEX } };
    c.border = { bottom: { style: 'medium', color: { argb: 'FF1A1A1A' } } };
  });

  function addSectionRow(label: string) {
    const row = ws.addRow([label, '', '']);
    ws.mergeCells(`A${row.number}:C${row.number}`);
    row.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    row.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INALDE_GOLD_HEX } };
    row.height = 20;
  }

  function addDataRow(concepto: string, actualIso: string | null | undefined, conHora: boolean) {
    const row = ws.addRow([concepto, fmtFechaCO(actualIso, conHora), '']);
    row.height = 20;
    row.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    row.getCell(1).font = { size: 11, color: { argb: 'FF1A1A1A' } };
    row.getCell(2).font = { size: 11, color: { argb: 'FF6B6B6B' } };
    const nueva = row.getCell(3);
    nueva.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: INALDE_GRAY_HEX } };
    nueva.numFmt = conHora ? 'dd/mm/yyyy hh:mm' : 'dd/mm/yyyy';
    nueva.border = { top: { style: 'thin', color: { argb: 'FFCCCCCC' } }, bottom: { style: 'thin', color: { argb: 'FFCCCCCC' } } };
    // Data validation tipo fecha: rango amplio 2020-2035 + tooltip de ayuda.
    // No es un 'datepicker' real (Excel no tiene uno nativo cross-platform),
    // pero da prompt al seleccionar la celda y rechaza texto invalido.
    nueva.dataValidation = {
      type: 'date',
      operator: 'between',
      formulae: [new Date(Date.UTC(2020, 0, 1)), new Date(Date.UTC(2035, 11, 31))],
      showInputMessage: true,
      promptTitle: 'Nueva fecha',
      prompt: conHora
        ? 'Escribe la fecha y hora (dd/mm/aaaa hh:mm). Atajo: Ctrl+; para hoy.'
        : 'Escribe la fecha (dd/mm/aaaa). Atajo: Ctrl+; para hoy.',
      showErrorMessage: true,
      errorStyle: 'warning',
      errorTitle: 'Formato inválido',
      error: 'Ingresa una fecha válida en formato dd/mm/aaaa.',
    };
  }

  // Sección 1: Fechas operativas
  addSectionRow('Fechas operativas (Business Plan) — incluir fecha + hora');
  for (const f of FECHAS_OPERATIVAS) {
    addDataRow(f.label, (coh as any)[f.key], true);
  }
  ws.addRow([]);

  // Sección 2: Cronograma
  addSectionRow('Cronograma — 13 hitos (solo fecha)');
  const hitosMap = new Map<number, { nombre: string; fecha: string | null }>(
    ((hitos as any[]) ?? []).map((h) => [h.posicion, { nombre: h.nombre, fecha: h.fecha }]),
  );
  for (let pos = 1; pos <= 13; pos++) {
    const h = hitosMap.get(pos);
    addDataRow(`${pos}. ${h?.nombre ?? `Hito ${pos}`}`, h?.fecha ?? null, false);
  }

  const buf = await wb.xlsx.writeBuffer();
  const filename = `plantilla-cohorte-${cohorteId}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(Buffer.from(buf));
});

// === GET /api/admin/cohortes/:id/cvlac ===================================
// «Exportar datos para el CvLAC»: una fila por participante y por cada profesor
// de su acta (services/cvlac.ts).
router.get('/cohortes/:id/cvlac', async (req, res) => {
  try {
    const r = await excelCvlacCohorte(req.params.id);
    if (!r) return res.status(404).json({ error: 'COHORTE_NOT_FOUND' });
    const ascii = r.nombreArchivo.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.nombreArchivo)}`);
    res.setHeader('X-Filas', String(r.filas));
    res.send(r.buffer);
  } catch (e) {
    console.error('[cvlac]', e);
    res.status(500).json({ error: 'CVLAC_FALLO', detail: (e as Error).message });
  }
});

// === POST /api/admin/cohortes/:id/cargar-excel ===========================
const cohorteExcelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

router.post('/cohortes/:id/cargar-excel', cohorteExcelUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'MISSING_FILE' });
  const formato = validarFormato(req.file, REGLAS.cargaExcel);
  if (!formato.ok) return res.status(400).json(errorFormato(formato.mensaje, REGLAS.cargaExcel));
  const cohorteId = req.params.id;
  const { data: coh } = await supabaseAdmin.from('cohortes').select('id').eq('id', cohorteId).maybeSingle();
  if (!coh) return res.status(404).json({ error: 'COHORTE_NOT_FOUND' });

  let wb: ExcelJS.Workbook;
  try {
    wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer as any);
  } catch {
    return res.status(400).json({ error: 'INVALID_XLSX' });
  }

  const ws = wb.getWorksheet('Fechas');
  if (!ws) return res.status(400).json({ error: 'SHEET_NOT_FOUND', mensaje: 'El archivo no tiene la hoja "Fechas".' });

  function parseCellDate(cell: ExcelJS.Cell): Date | null {
    const v = cell.value;
    if (v == null || v === '') return null;
    if (v instanceof Date) return v;
    if (typeof v === 'number') {
      // Excel serial date
      const ms = (v - 25569) * 86400 * 1000;
      const d = new Date(ms);
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s) return null;
      // dd/mm/yyyy [hh:mm]
      const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?$/);
      if (m) {
        const [, dd, mm, yyyyRaw, hh, mi] = m;
        const yyyy = yyyyRaw.length === 2 ? 2000 + parseInt(yyyyRaw, 10) : parseInt(yyyyRaw, 10);
        // Construir en hora local Bogota: usamos toISOString despues
        const d = new Date(yyyy, parseInt(mm, 10) - 1, parseInt(dd, 10), hh ? parseInt(hh, 10) : 0, mi ? parseInt(mi, 10) : 0);
        return isNaN(d.getTime()) ? null : d;
      }
      const d = new Date(s);
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof v === 'object' && (v as any).text) {
      // RichText
      return null;
    }
    return null;
  }

  // Mapeo concepto (texto en columna A) -> destino
  const operativasByLabel = new Map(FECHAS_OPERATIVAS.map((f) => [f.label.toLowerCase(), f.key]));

  const operativasUpdate: Record<string, string | null> = {};
  const hitosUpdate: Array<{ posicion: number; fecha: string | null }> = [];

  let lastError: string | null = null;
  ws.eachRow((row) => {
    if (row.number <= 2) return; // titulo + header
    const concepto = String(row.getCell(1).value ?? '').trim();
    if (!concepto) return;
    const nueva = parseCellDate(row.getCell(3));
    if (nueva === null) return; // celda vacia o invalida -> no se toca

    const conceptoLower = concepto.toLowerCase();
    const opKey = operativasByLabel.get(conceptoLower);
    if (opKey) {
      operativasUpdate[opKey] = nueva.toISOString();
      return;
    }
    // Cronograma: "N. Nombre del hito"
    const m = concepto.match(/^(\d{1,2})\.\s*/);
    if (m) {
      const pos = parseInt(m[1], 10);
      if (pos >= 1 && pos <= 13) {
        // YYYY-MM-DD (sin hora) para cohorte_hitos.fecha (tipo date)
        const yyyy = nueva.getFullYear();
        const mm = String(nueva.getMonth() + 1).padStart(2, '0');
        const dd = String(nueva.getDate()).padStart(2, '0');
        hitosUpdate.push({ posicion: pos, fecha: `${yyyy}-${mm}-${dd}` });
        return;
      }
    }
    lastError = `Concepto no reconocido en fila ${row.number}: "${concepto}"`;
  });

  if (Object.keys(operativasUpdate).length === 0 && hitosUpdate.length === 0) {
    return res.status(400).json({ error: 'SIN_CAMBIOS', mensaje: 'No se encontraron fechas para aplicar en la columna "Nueva fecha".', detail: lastError });
  }

  if (Object.keys(operativasUpdate).length > 0) {
    const { error } = await supabaseAdmin.from('cohortes').update(operativasUpdate).eq('id', cohorteId);
    if (error) return res.status(500).json({ error: error.message });
  }
  for (const h of hitosUpdate) {
    const { error } = await supabaseAdmin
      .from('cohorte_hitos').update({ fecha: h.fecha }).eq('cohorte_id', cohorteId).eq('posicion', h.posicion);
    if (error) return res.status(500).json({ error: error.message, paso: `hito ${h.posicion}` });
  }

  res.json({
    ok: true,
    operativas_actualizadas: Object.keys(operativasUpdate).length,
    hitos_actualizados: hitosUpdate.length,
    nota: lastError ?? undefined,
  });
});

// GET /api/admin/participantes — TODOS los participantes con su cohorte
router.get('/participantes', async (_req, res) => {
  // Todas las cohortes juntas: crece ~90 por cohorte. Paginado para que, al
  // pasar de 1000, no desaparezcan en silencio los últimos del alfabeto.
  const { data, error } = await traerTodasLasFilas((desde, hasta) => supabaseAdmin
    .from('participantes_lista')
    .select(`
      id, auth_user_id, cohorte_id, nombre_completo, cedula_encriptada, email_encriptado,
      estado, fecha_creacion, tipo_trabajo_grado, ultimo_login,
      miembros_equipo ( equipo_id )
    `)
    .order('nombre_completo').order('id')
    .range(desde, hasta));
  if (error) return res.status(500).json({ error: error.message });
  const out = (data ?? []).map((p: any) => {
    let cedula = '', email = '';
    try { cedula = decryptPII(p.cedula_encriptada); } catch { /* ignore */ }
    try { email = decryptPII(p.email_encriptado); } catch { /* ignore */ }
    // miembros_equipo tiene UNIQUE(participante_id): PostgREST lo embebe como
    // OBJETO (o null), no como lista. Con Array.isArray esto daba siempre false
    // y la pantalla nunca marcaba «en equipo» (medido el 12/10/2026).
    const en_equipo = Array.isArray(p.miembros_equipo) ? p.miembros_equipo.length > 0 : !!p.miembros_equipo;
    return {
      id: p.id,
      auth_user_id: p.auth_user_id,
      cohorte_id: p.cohorte_id,
      nombre_completo: p.nombre_completo,
      cedula,
      email,
      estado: p.estado,
      tipo_trabajo_grado: p.tipo_trabajo_grado,
      ultimo_login: p.ultimo_login,
      en_equipo,
    };
  });
  res.json(out);
});

// GET /api/admin/cohortes/:id/participantes — listar para gestión (legacy, usado en flujo de carga)
router.get('/cohortes/:id/participantes', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('participantes_lista')
    .select(`
      id, auth_user_id, nombre_completo, cedula_encriptada, email_encriptado,
      estado, fecha_creacion, tipo_trabajo_grado,
      miembros_equipo ( equipo_id )
    `)
    .eq('cohorte_id', req.params.id)
    .order('nombre_completo');
  if (error) return res.status(500).json({ error: error.message });
  // Descifrar para mostrar al admin + flag "en_equipo"
  const out = (data ?? []).map((p: any) => {
    let cedula = '', email = '';
    try { cedula = decryptPII(p.cedula_encriptada); } catch { /* ignore */ }
    try { email = decryptPII(p.email_encriptado); } catch { /* ignore */ }
    // miembros_equipo tiene UNIQUE(participante_id): PostgREST lo embebe como
    // OBJETO (o null), no como lista. Con Array.isArray esto daba siempre false
    // y la pantalla nunca marcaba «en equipo» (medido el 12/10/2026).
    const en_equipo = Array.isArray(p.miembros_equipo) ? p.miembros_equipo.length > 0 : !!p.miembros_equipo;
    return {
      id: p.id,
      auth_user_id: p.auth_user_id,
      nombre_completo: p.nombre_completo,
      cedula,
      email,
      estado: p.estado,
      tipo_trabajo_grado: p.tipo_trabajo_grado,
      fecha_creacion: p.fecha_creacion,
      en_equipo,
    };
  });
  res.json(out);
});

// DELETE /api/admin/participantes/:id — borra participante + auth user
// Solo si NO está en ningún equipo y no es creador de ningún equipo
const updateParticipanteSchema = z.object({
  nombre_completo: z.string().min(2).max(150).optional(),
  cedula: z.string().min(6).max(20).regex(/^\d+$/).optional(),
  email: z.string().email().optional(),
});

router.put('/participantes/:id', async (req, res) => {
  const parsed = updateParticipanteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });

  const { data: cur } = await supabaseAdmin
    .from('participantes_lista')
    .select('id, cohorte_id, auth_user_id, cedula_hash')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!cur) return res.status(404).json({ error: 'NOT_FOUND' });

  const patch: any = {};
  if (parsed.data.nombre_completo) patch.nombre_completo = parsed.data.nombre_completo;
  if (parsed.data.email) {
    patch.email_encriptado = encryptPII(parsed.data.email.toLowerCase());
    patch.email_hash = sha256Hex(parsed.data.email.toLowerCase());
  }
  let nuevoSyntheticEmail: string | null = null;
  if (parsed.data.cedula) {
    const cedulaLimpia = parsed.data.cedula.replace(/[\s.\-]/g, '');
    const nuevoHash = sha256Hex(cedulaLimpia);
    if (nuevoHash !== cur.cedula_hash) {
      // Verificar que no exista otro participante con esa cédula en la misma cohorte
      const { data: dup } = await supabaseAdmin
        .from('participantes_lista')
        .select('id')
        .eq('cohorte_id', cur.cohorte_id)
        .eq('cedula_hash', nuevoHash)
        .neq('id', cur.id)
        .maybeSingle();
      if (dup) return res.status(409).json({ error: 'CEDULA_DUPLICADA' });
      patch.cedula_encriptada = encryptPII(cedulaLimpia);
      patch.cedula_hash = nuevoHash;
      nuevoSyntheticEmail = syntheticEmailFromCedula(cedulaLimpia);   // es síncrona
    }
  }

  if (Object.keys(patch).length === 0) return res.json({ ok: true, sin_cambios: true });

  const { error } = await supabaseAdmin
    .from('participantes_lista').update(patch).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });

  // Si cambió la cédula, actualizar el email sintético en auth.users (es por lo que el participante loguea)
  if (nuevoSyntheticEmail && cur.auth_user_id) {
    const supabaseUrl = config.supabase.internalUrl;
    const svcKey = config.supabase.serviceRoleKey;
    try {
      await fetch(`${supabaseUrl}/auth/v1/admin/users/${cur.auth_user_id}`, {
        method: 'PUT',
        headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: nuevoSyntheticEmail, email_confirm: true }),
      });
    } catch { /* best effort */ }
  }
  res.json({ ok: true });
});

// POST /api/admin/participantes/bulk-delete — borra varios en una sola operacion
router.post('/participantes/bulk-delete', async (req, res) => {
  const idsParsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }).safeParse(req.body);
  if (!idsParsed.success) return res.status(400).json({ error: 'INVALID', details: idsParsed.error.issues });
  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;
  let borrados = 0; const fallos: any[] = [];
  for (const id of idsParsed.data.ids) {
    const [{ count: enEq }, { count: esCre }] = await Promise.all([
      supabaseAdmin.from('miembros_equipo').select('id', { count: 'exact', head: true }).eq('participante_id', id),
      supabaseAdmin.from('equipos').select('id', { count: 'exact', head: true }).eq('creador_id', id),
    ]);
    if ((enEq ?? 0) > 0 || (esCre ?? 0) > 0) {
      fallos.push({ id, error: 'EN_EQUIPO' });
      continue;
    }
    const { data: p } = await supabaseAdmin.from('participantes_lista').select('auth_user_id').eq('id', id).maybeSingle();
    const { error } = await supabaseAdmin.from('participantes_lista').delete().eq('id', id);
    if (error) { fallos.push({ id, error: error.message }); continue; }
    if (p?.auth_user_id) {
      try {
        await fetch(`${supabaseUrl}/auth/v1/admin/users/${p.auth_user_id}`, {
          method: 'DELETE',
          headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
        });
      } catch { /* best effort */ }
    }
    borrados++;
  }
  res.json({ borrados, fallos });
});

// PUT /api/admin/participantes/:id/modalidad
// Cambia la modalidad de trabajo de grado de un participante (bypassa el trigger de inmutabilidad)
const cambiarModalidadSchema = z.object({
  modalidad: z.enum(['business_plan', 'caso', 'proyecto_investigacion']),
});
router.put('/participantes/:id/modalidad', async (req, res) => {
  const parsed = cambiarModalidadSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });
  const { error } = await supabaseAdmin.rpc('admin_set_modalidad', {
    p_id: req.params.id, p_modalidad: parsed.data.modalidad,
  });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

router.delete('/participantes/:id', async (req, res) => {
  const id = req.params.id;
  const [{ count: enEquipo }, { count: esCreador }] = await Promise.all([
    supabaseAdmin.from('miembros_equipo').select('id', { count: 'exact', head: true }).eq('participante_id', id),
    supabaseAdmin.from('equipos').select('id', { count: 'exact', head: true }).eq('creador_id', id),
  ]);
  if ((enEquipo ?? 0) > 0 || (esCreador ?? 0) > 0) {
    return res.status(409).json({
      error: 'PARTICIPANTE_EN_EQUIPO',
      en_equipo: enEquipo ?? 0,
      es_creador: esCreador ?? 0,
    });
  }
  // Auth user id
  const { data: p } = await supabaseAdmin
    .from('participantes_lista').select('auth_user_id').eq('id', id).maybeSingle();
  // Borrar participante (recovery_tokens cascadea solo)
  const { error } = await supabaseAdmin.from('participantes_lista').delete().eq('id', id);
  if (error) return res.status(500).json({ error: error.message });
  // Borrar auth user (best effort)
  if (p?.auth_user_id) {
    const supabaseUrl = config.supabase.internalUrl;
    const svcKey = config.supabase.serviceRoleKey;
    try {
      await fetch(`${supabaseUrl}/auth/v1/admin/users/${p.auth_user_id}`, {
        method: 'DELETE',
        headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
      });
    } catch { /* ignore */ }
  }
  res.json({ ok: true });
});

// POST /api/admin/cohortes — crea una cohorte desde cero.
// El id y la etiqueta siguen el patrón de las existentes ("fs-25-27" /
// "MBA FS 25-27") para que el orden de la pantalla y los filtros la reconozcan.
// Los 13 hitos vacíos los siembra el trigger trg_seed_cohorte_hitos
// (08_cohorte_hitos.sql); las fechas operativas se configuran después en Editar.
const dosDigitos = z.string().regex(/^\d{2}$/);
const crearCohorteSchema = z.object({
  modalidad: z.enum(['fs', 'int']),
  anio_inicio: dosDigitos,
  anio_fin: dosDigitos,
  fecha_inicio: z.string().date(),
  fecha_fin: z.string().date(),
  activa: z.boolean().default(true),
}).refine((d) => Number(d.anio_fin) > Number(d.anio_inicio), {
  message: 'El año final debe ser mayor que el inicial', path: ['anio_fin'],
}).refine((d) => d.fecha_fin >= d.fecha_inicio, {
  message: 'La fecha de fin no puede ser anterior a la de inicio', path: ['fecha_fin'],
});
router.post('/cohortes', async (req, res) => {
  const parsed = crearCohorteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });
  const d = parsed.data;
  const id = `${d.modalidad}-${d.anio_inicio}-${d.anio_fin}`;
  const etiqueta = `MBA ${d.modalidad.toUpperCase()} ${d.anio_inicio}-${d.anio_fin}`;

  const { data: existe } = await supabaseAdmin.from('cohortes').select('id').eq('id', id).maybeSingle();
  if (existe) return res.status(409).json({ error: 'COHORTE_YA_EXISTE', id });

  const { error } = await supabaseAdmin.from('cohortes').insert({
    id, etiqueta, fecha_inicio: d.fecha_inicio, fecha_fin: d.fecha_fin, activa: d.activa,
  });
  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'COHORTE_YA_EXISTE', id });
    return res.status(500).json({ error: error.message });
  }
  res.status(201).json({ ok: true, id, etiqueta });
});

// DELETE /api/admin/cohortes/:id — solo si no tiene participantes ni equipos
router.delete('/cohortes/:id', async (req, res) => {
  const id = req.params.id;
  const [p, e] = await Promise.all([
    supabaseAdmin.from('participantes_lista').select('id', { count: 'exact', head: true }).eq('cohorte_id', id),
    supabaseAdmin.from('equipos').select('id', { count: 'exact', head: true }).eq('cohorte_id', id),
  ]);
  if ((p.count ?? 0) > 0 || (e.count ?? 0) > 0) {
    return res.status(409).json({
      error: 'COHORTE_TIENE_DATOS',
      participantes: p.count ?? 0,
      equipos: e.count ?? 0,
    });
  }
  // Limpiar dependencias sin CASCADE (sabanas, asignaciones)
  await supabaseAdmin.from('asignaciones_profesor').delete().eq('cohorte_id', id);
  await supabaseAdmin.from('sabanas').delete().eq('cohorte_id', id);
  // cohorte_hitos tiene ON DELETE CASCADE
  const { error } = await supabaseAdmin.from('cohortes').delete().eq('id', id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// =====================================================================
// PROFESORES — CRUD
// =====================================================================
router.get('/profesores', async (_req, res) => {
  const { data, error } = await supabaseAdmin
    .from('profesores')
    .select('id, auth_user_id, nombre_completo, email_encriptado, es_super_admin, activo, tipo, booking_url, areas_afinidad, puede_dirigir_cohorte, ultimo_login, fecha_creacion')
    .order('nombre_completo');
  if (error) return res.status(500).json({ error: error.message });
  const out = (data ?? []).map((p: any) => {
    let email = '';
    try { email = p.email_encriptado ? decryptPII(p.email_encriptado) : ''; } catch { email = ''; }
    const { email_encriptado: _omit, ...rest } = p;
    return { ...rest, email };
  });
  res.json(out);
});

// rol_area convierte el alta en "staff interno" en vez de docente: entra al
// sistema con login por correo (por eso vive en `profesores`), pero su app_role
// es el del área y NO aparece como director asignable en la sábana.
const rolAreaEnum = z.enum(['marketing', 'operaciones', 'asistente_programa']);

const createProfSchema = z.object({
  nombre_completo: z.string().min(2).max(150),
  email: z.string().email(),
  password: z.string().min(8).regex(/[A-Z]/).regex(/[a-z]/).regex(/\d/),
  es_super_admin: z.boolean().default(false),
  rol_area: rolAreaEnum.optional(),
  booking_url: z.string().url().optional().nullable(),
  areas_afinidad: z.array(areaEnum).default([]),
}).refine((d) => !(d.rol_area && d.es_super_admin), {
  message: 'Un usuario de área no puede ser administrador',
  path: ['rol_area'],
});

router.post('/profesores', async (req, res) => {
  const parsed = createProfSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });
  const { nombre_completo, email, password, es_super_admin, rol_area, booking_url, areas_afinidad } = parsed.data;
  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;

  const appRole = rol_area ?? 'profesor';
  const tipo = rol_area ? 'area' : 'profesor';

  // crear auth user
  const createResp = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true, app_metadata: { app_role: appRole, es_super_admin } }),
  });
  if (!createResp.ok) {
    return res.status(400).json({ error: 'AUTH_USER_CREATE_FAILED', detail: await createResp.text() });
  }
  const authUser = (await createResp.json()) as { id: string };

  // insertar profesor
  const { data: prof, error } = await supabaseAdmin.from('profesores').insert({
    auth_user_id: authUser.id,
    nombre_completo,
    email_encriptado: encryptPII(email),
    email_hash: sha256Hex(email),
    es_super_admin,
    activo: true,
    tipo,
    booking_url: booking_url ?? null,
    areas_afinidad: rol_area ? [] : areas_afinidad,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });

  // actualizar app_metadata con profesor_id
  await fetch(`${supabaseUrl}/auth/v1/admin/users/${authUser.id}`, {
    method: 'PUT',
    headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_metadata: { app_role: appRole, es_super_admin, profesor_id: prof.id } }),
  });

  // El permiso de la Programación Interna cuelga del rol RBAC, no del app_role.
  // Sin esta asignación el usuario entraría y no vería absolutamente nada, y el
  // admin no tendría forma de saber por qué: lo damos aquí en vez de exigir un
  // segundo paso manual en Roles y permisos.
  if (rol_area) {
    const { data: rol } = await supabaseAdmin.from('roles').select('id').eq('nombre', rol_area).maybeSingle();
    if (!rol) return res.status(500).json({ error: 'ROL_AREA_NO_EXISTE', detail: `Falta el rol '${rol_area}' (migración 30_programacion_interna.sql)` });
    const { error: errRol } = await supabaseAdmin.from('usuario_roles').insert({ auth_user_id: authUser.id, rol_id: rol.id });
    if (errRol) return res.status(500).json({ error: 'ROL_ASIGNACION_FALLIDA', detail: errRol.message });
  }

  res.status(201).json({ profesor: prof });
});

// =====================================================================
// PROFESORES — Plantilla Excel (profesional, con dropdowns)
// =====================================================================
router.get('/profesores/plantilla', async (_req, res) => {
  const totalCatalogo = AREAS_AFINIDAD.length;
  const rangoCatalogo = `$A$2:$A$${totalCatalogo + 1}`;

  const buf = await buildTemplateXlsx({
    sheetName: 'Profesores',
    titulo: 'Plantilla — Profesores',
    subtitulo: 'Programa MBA · INALDE Business School',
    instrucciones: [
      'Esta plantilla sirve para cargar profesores en lote al sistema de trabajos de grado.',
      '',
      'Cómo usarla:',
      '1. En la hoja "Profesores", llena una fila por cada profesor que vayas a cargar.',
      '2. Las columnas marcadas con * son obligatorias (Nombre completo y Email).',
      '3. Para "Es administrador" usa el menú desplegable: Sí / No.',
      '4. Para las áreas de afinidad usa los menús desplegables (1 principal + 2 opcionales). Si necesitas más, contacta al equipo técnico.',
      '5. Si dejas "Clave inicial" vacía, el sistema generará una clave aleatoria de 12 caracteres y te la mostrará al subir el archivo (cópiala: solo se muestra una vez).',
      '6. La columna "URL de booking" es opcional. Pega ahí el enlace de Calendly u otra plataforma de agenda del profesor.',
      '',
      'Notas:',
      '· Los emails deben ser válidos y únicos en el sistema.',
      '· Cada profesor recibirá un correo de bienvenida con sus credenciales (en una próxima versión).',
      '· Las áreas disponibles están en la hoja "Catálogo - Áreas".',
    ],
    catalogos: [{
      sheet: 'Catálogo - Áreas',
      titulo: 'Áreas de afinidad disponibles',
      valores: [...AREAS_AFINIDAD],
    }],
    columns: [
      { header: 'Nombre completo', width: 32, required: true, comment: 'Nombre y apellidos completos del profesor.' },
      { header: 'Email institucional', width: 34, required: true, comment: 'Correo institucional INALDE u otro. Será su usuario para ingresar al sistema.' },
      { header: 'Clave inicial', width: 22, comment: 'Opcional. Si la dejas en blanco, el sistema genera una al cargar el Excel.' },
      { header: 'URL de booking', width: 32, comment: 'Opcional. Enlace de Calendly u otra plataforma de agenda.' },
      { header: 'Es administrador', width: 18, comment: 'Sí = puede gestionar todo el sistema. No = solo es profesor.',
        dropdownValues: ['Sí', 'No'] },
      { header: 'Área de afinidad 1', width: 22, comment: 'Principal. Selecciona del menú desplegable.',
        dropdownRange: { sheet: 'Catálogo - Áreas', range: rangoCatalogo } },
      { header: 'Área de afinidad 2', width: 22, comment: 'Opcional. Selecciona del menú desplegable.',
        dropdownRange: { sheet: 'Catálogo - Áreas', range: rangoCatalogo } },
      { header: 'Área de afinidad 3', width: 22, comment: 'Opcional. Selecciona del menú desplegable.',
        dropdownRange: { sheet: 'Catálogo - Áreas', range: rangoCatalogo } },
    ],
    exampleRows: [
      ['Juan Pérez García', 'juan.perez@inalde.edu.co', '', 'https://calendly.com/jperez', 'No', AREAS_AFINIDAD[0], AREAS_AFINIDAD[1], ''],
      ['María Rodríguez Mejía', 'maria.rodriguez@inalde.edu.co', '', '', 'Sí', AREAS_AFINIDAD[2], '', ''],
    ],
    filasReservadas: 50,
  });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="plantilla-profesores.xlsx"');
  res.send(buf);
});

// =====================================================================
// PROFESORES — Cargar Excel
// =====================================================================
router.post('/profesores/cargar-excel', upload.single('file'), async (req: AuthenticatedRequest, res) => {
  if (!req.file) return res.status(400).json({ error: 'MISSING_FILE' });
  const formato = validarFormato(req.file, REGLAS.cargaExcel);
  if (!formato.ok) return res.status(400).json(errorFormato(formato.mensaje, REGLAS.cargaExcel));

  const wb = await leerLibroExcel(req.file.buffer);
  if (!wb) return res.status(400).json({ error: 'INVALID_XLSX' });
  const ws = wb.worksheets[0];
  if (!ws) return res.status(400).json({ error: 'EMPTY_WORKBOOK' });

  const header: string[] = [];
  ws.getRow(1).eachCell((c) => header.push(normalizeHeaderKey(c.value)));

  const fullCol = findCol(header, FULL_NAME_KEYS);
  const firstCol = findCol(header, FIRST_NAME_KEYS);
  const lastCol = findCol(header, LAST_NAME_KEYS);
  const emailCol = findCol(header, EMAIL_KEYS);
  const passwordCol = findCol(header, PASSWORD_KEYS);
  const bookingCol = findCol(header, BOOKING_KEYS);
  const superCol = findCol(header, SUPERADMIN_KEYS);
  const area1Col = findCol(header, AREA_1_KEYS);
  const area2Col = findCol(header, AREA_2_KEYS);
  const area3Col = findCol(header, AREA_3_KEYS);
  const areasLegacyCol = findCol(header, AREAS_KEYS);

  if (fullCol < 0 && firstCol < 0 && lastCol < 0) {
    return res.status(400).json({
      error: 'MISSING_COLUMN', column: 'nombre',
      detail: 'No encontré una columna de nombre. Acepto "Nombre completo" o "Nombre" + "Apellido".',
      header_recibido: header,
    });
  }
  if (emailCol < 0) {
    return res.status(400).json({
      error: 'MISSING_COLUMN', column: 'email',
      detail: 'No encontré una columna de email. Acepto "Email", "Correo".',
      header_recibido: header,
    });
  }

  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;

  let inserted = 0;
  const errors: Array<{ row: number; error: string }> = [];
  const claves: Array<{ email: string; nombre: string; clave: string }> = [];

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    try {
      let nombre: string;
      if (fullCol > 0) {
        nombre = cellStr(row, fullCol);
      } else {
        const first = cellStr(row, firstCol);
        const last = cellStr(row, lastCol);
        nombre = [first, last].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      }
      const email = cellStr(row, emailCol).toLowerCase();
      if (!nombre || !email) continue;

      const passwordExcel = cellStr(row, passwordCol);
      const password = passwordExcel || passwordAleatoria(12);
      const booking = cellStr(row, bookingCol) || null;
      const esAdmin = superCol > 0 ? cellBool(row, superCol) : false;
      const areas = matchAreas(
        leerAreas(row, { uno: area1Col, dos: area2Col, tres: area3Col, legacy: areasLegacyCol })
      );

      // Crear auth user
      const createResp = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
        method: 'POST',
        headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, email_confirm: true, app_metadata: { app_role: 'profesor', es_super_admin: esAdmin } }),
      });
      if (!createResp.ok) {
        errors.push({ row: r, error: `Auth user no creado (probablemente ya existe): ${email}` });
        continue;
      }
      const authUser = (await createResp.json()) as { id: string };

      const { data: prof, error: e1 } = await supabaseAdmin.from('profesores').insert({
        auth_user_id: authUser.id,
        nombre_completo: nombre,
        email_encriptado: encryptPII(email),
        email_hash: sha256Hex(email),
        es_super_admin: esAdmin,
        activo: true,
        booking_url: booking,
        areas_afinidad: areas,
      }).select('id').single();
      if (e1) { errors.push({ row: r, error: e1.message }); continue; }

      await fetch(`${supabaseUrl}/auth/v1/admin/users/${authUser.id}`, {
        method: 'PUT',
        headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_metadata: { app_role: 'profesor', es_super_admin: esAdmin, profesor_id: prof.id } }),
      });

      inserted++;
      // Si el admin no escribió la clave, devolverla para que pueda compartirla
      if (!passwordExcel) {
        claves.push({ email, nombre, clave: password });
      }
    } catch (e) {
      errors.push({ row: r, error: (e as Error).message });
    }
  }

  res.json({
    inserted,
    errors: errors.slice(0, 50),
    claves_generadas: claves,
    nota: claves.length > 0
      ? 'Se generaron claves aleatorias para los profesores sin "Clave inicial" en el Excel. Guárdalas: solo se muestran una vez.'
      : undefined,
  });
});

// === DELETE /api/admin/profesores/:id ====================================
router.delete('/profesores/:id', async (req, res) => {
  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;
  const { data: prof } = await supabaseAdmin.from('profesores').select('auth_user_id').eq('id', req.params.id).maybeSingle();
  if (!prof) return res.status(404).json({ error: 'NOT_FOUND' });
  // Borrar asignaciones primero (FK)
  await supabaseAdmin.from('asignaciones_profesor').delete().eq('profesor_id', req.params.id);
  const { error } = await supabaseAdmin.from('profesores').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  if (prof.auth_user_id) {
    try {
      await fetch(`${supabaseUrl}/auth/v1/admin/users/${prof.auth_user_id}`, {
        method: 'DELETE', headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
      });
    } catch { /* best effort */ }
  }
  res.json({ ok: true });
});

// === POST /api/admin/profesores/bulk-delete ==============================
router.post('/profesores/bulk-delete', async (req, res) => {
  const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });
  const supabaseUrl = config.supabase.internalUrl;
  const svcKey = config.supabase.serviceRoleKey;
  let borrados = 0; const fallos: any[] = [];
  for (const id of parsed.data.ids) {
    const { data: prof } = await supabaseAdmin.from('profesores').select('auth_user_id, nombre_completo').eq('id', id).maybeSingle();
    if (!prof) { fallos.push({ id, error: 'NOT_FOUND' }); continue; }
    await supabaseAdmin.from('asignaciones_profesor').delete().eq('profesor_id', id);
    const { error } = await supabaseAdmin.from('profesores').delete().eq('id', id);
    if (error) { fallos.push({ id, nombre: prof.nombre_completo, error: error.message }); continue; }
    if (prof.auth_user_id) {
      try {
        await fetch(`${supabaseUrl}/auth/v1/admin/users/${prof.auth_user_id}`, {
          method: 'DELETE', headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
        });
      } catch { /* best effort */ }
    }
    borrados++;
  }
  res.json({ borrados, fallos });
});

const updateProfSchema = z.object({
  nombre_completo: z.string().min(2).max(150).optional(),
  email: z.string().email().optional(),
  password: z.string().min(8).regex(/[A-Z]/).regex(/[a-z]/).regex(/\d/).optional(),
  es_super_admin: z.boolean().optional(),
  activo: z.boolean().optional(),
  booking_url: z.string().url().nullable().optional(),
  areas_afinidad: z.array(areaEnum).optional(),
  // Quién puede firmar el CIERRE de las actas de una cohorte. Es un encargo que
  // se asigna, no algo deducible de estar en la tabla (ver migración 46).
  puede_dirigir_cohorte: z.boolean().optional(),
});
router.put('/profesores/:id', async (req, res) => {
  const parsed = updateProfSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });

  // Cargar auth_user_id antes de actualizar (lo necesitamos para email/password)
  const { data: cur } = await supabaseAdmin
    .from('profesores').select('id, auth_user_id').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'NOT_FOUND' });

  // Construir patch para la tabla profesores
  const { email, password, ...rest } = parsed.data;
  const patch: Record<string, unknown> = { ...rest };
  if (email !== undefined) {
    patch.email_encriptado = encryptPII(email.toLowerCase().trim());
    patch.email_hash = sha256Hex(email.toLowerCase().trim());
  }

  if (Object.keys(patch).length) {
    const { error } = await supabaseAdmin.from('profesores').update(patch).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
  }

  // Sincronizar con Supabase Auth si cambio email, password o es_super_admin
  if (cur.auth_user_id && (email !== undefined || password !== undefined || parsed.data.es_super_admin !== undefined)) {
    const supabaseUrl = config.supabase.internalUrl;
    const svcKey = config.supabase.serviceRoleKey;
    const body: Record<string, unknown> = {};
    if (email !== undefined) { body.email = email.toLowerCase().trim(); body.email_confirm = true; }
    if (password !== undefined) body.password = password;
    if (parsed.data.es_super_admin !== undefined) {
      body.app_metadata = { app_role: 'profesor', profesor_id: cur.id, es_super_admin: parsed.data.es_super_admin };
    }
    const r = await fetch(`${supabaseUrl}/auth/v1/admin/users/${cur.auth_user_id}`, {
      method: 'PUT',
      headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) return res.status(400).json({ error: 'AUTH_USER_UPDATE_FAILED', detail: (await r.text()).slice(0, 200) });
  }

  const { data: out } = await supabaseAdmin
    .from('profesores').select('id, nombre_completo, es_super_admin, activo, booking_url, areas_afinidad, puede_dirigir_cohorte').eq('id', req.params.id).maybeSingle();
  res.json({ profesor: out });
});

// =====================================================================
// ANTEPROYECTOS — listar/detalle (todos)
// =====================================================================
router.get('/anteproyectos', async (req, res) => {
  const cohorte = String(req.query.cohorte ?? '').trim();
  const estado = String(req.query.estado ?? '').trim();

  // Sin cohorte recorre todas: paginado para no quedarse en 1000.
  const { data, error } = await traerTodasLasFilas((desde, hasta) => {
    let q = supabaseAdmin
      .from('anteproyectos')
      .select(`
        id, estado, fecha_envio, fecha_actualizacion,
        archivo_anteproyecto_path, archivo_avance_path, archivo_proyecto_final_path,
        anteproyecto_aprobado_at,
        equipos!inner ( id, nombre_equipo, cohorte_id, tipo_trabajo_grado,
          director:directores ( id, nombre_completo ),
          miembros_equipo ( posicion, participantes_lista ( nombre_completo ) ) ),
        proyectos ( id, nombre, sector, estado_seleccion )
      `);
    if (cohorte) q = q.eq('equipos.cohorte_id', cohorte);
    if (estado) q = q.eq('estado', estado);
    return q
      .order('fecha_actualizacion', { ascending: false }).order('id')
      .range(desde, hasta);
  });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data ?? []);
});

router.get('/anteproyectos/:id', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('anteproyectos')
    .select(`
      *,
      equipos (
        id, nombre_equipo, cohorte_id, tipo_trabajo_grado, director_id,
        director:directores ( id, nombre_completo ),
        miembros_equipo (
          posicion, fue_emprendedor, perfil,
          participantes_lista ( id, nombre_completo )
        )
      ),
      proyectos (
        *,
        hitos ( posicion, descripcion, fecha_inicio, fecha_fin )
      )
    `)
    .eq('id', req.params.id)
    .maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'NOT_FOUND' });
  // Estado de la entrega final de Business Plan (los 3 documentos de material
  // viven en proyecto_contenido, colgados del proyecto definitivo), para que la
  // pantalla del admin muestre los cuatro y su carga múltiple.
  const eqd = (data as any).equipos ?? {};
  let entregaFinal: Record<string, unknown> | null = null;
  if (eqd.tipo_trabajo_grado === 'business_plan') {
    const { data: eqx } = await supabaseAdmin.from('equipos').select('proyecto_definitivo_id').eq('id', eqd.id).maybeSingle();
    const proyectoId = (eqx as any)?.proyecto_definitivo_id ?? null;
    const { data: pc } = proyectoId
      ? await supabaseAdmin.from('proyecto_contenido').select('logo_path, one_pager_path, modelo_financiero_path').eq('proyecto_id', proyectoId).maybeSingle()
      : { data: null };
    entregaFinal = {
      proyecto_definitivo_id: proyectoId,
      // Sin definitivo pero con un solo proyecto: la carga del admin lo marca.
      unico_proyecto_id: proyectoId ? null : await unicoProyectoVigente((data as any).id),
      // Sin ningún proyecto: la carga del admin lo crea (con nombre_proyecto).
      sin_proyectos: proyectoId ? false : (await contarProyectos((data as any).id)) === 0,
      nombre_equipo: eqd.nombre_equipo ?? null,
      one_pager: !!(pc as any)?.one_pager_path,
      logo: !!(pc as any)?.logo_path,
      modelo_financiero: !!(pc as any)?.modelo_financiero_path,
      programacion_publicada_at: eqd.cohorte_id ? await programacionPublicadaAt(eqd.cohorte_id) : null,
    };
  }
  res.json({ ...data, entrega_final: entregaFinal });
});

// PDF del anteproyecto
router.get('/anteproyectos/:id/pdf', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('anteproyectos')
    .select(`
      estado, fecha_envio,
      equipos ( nombre_equipo, cohorte_id,
        miembros_equipo ( posicion, fue_emprendedor, perfil,
          participantes_lista ( nombre_completo ) ) ),
      proyectos ( *, hitos ( posicion, descripcion, fecha_inicio, fecha_fin ),
        proyecto_contenido ( resumen, linkedin ) )
    `)
    .eq('id', req.params.id)
    .maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'NOT_FOUND' });

  const pdf = await buildAnteproyectoPDF(data as any);
  const filename = `anteproyecto-${(data.equipos as any)?.nombre_equipo?.replace(/[^a-zA-Z0-9]/g, '_') ?? req.params.id.slice(0, 8)}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(pdf);
});

// =====================================================================
// SOLICITUDES DESARCHIVADO (listar pendientes)
// =====================================================================
router.get('/solicitudes-desarchivado', async (_req, res) => {
  const { data, error } = await supabaseAdmin
    .from('solicitudes_desarchivado')
    .select(`
      *,
      proyectos ( id, nombre, anteproyecto_id ),
      participantes_lista!solicitudes_desarchivado_solicitante_id_fkey ( nombre_completo )
    `)
    .order('fecha_solicitud', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data ?? []);
});

// =====================================================================
// AUDITORÍA (lectura)
// =====================================================================
router.get('/auditoria', async (req, res) => {
  // Paginación de servidor de verdad: la tabla tiene ~20.000 filas (12/10/2026)
  // y no se descargan enteras. Antes solo devolvía las últimas 100–500 acciones
  // sin forma de ver las anteriores. La respuesta sigue siendo la lista (como
  // antes) y el total va en la cabecera X-Total-Count para pintar el paginador.
  //   ?limit=100 (máx. 500) &pagina=1 &accion= &actor_id= &desde=AAAA-MM-DD &hasta=AAAA-MM-DD
  const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
  const pagina = Math.max(Math.floor(Number(req.query.pagina ?? 1)) || 1, 1);
  const accion = String(req.query.accion ?? '').trim();
  const actorId = String(req.query.actor_id ?? '').trim();
  const desde = String(req.query.desde ?? '').trim();
  const hasta = String(req.query.hasta ?? '').trim();

  // Los mismos filtros para la página y, si hace falta, para el conteo.
  const filtrar = <Q extends { ilike: any; eq: any; gte: any; lte: any }>(q: Q): Q => {
    let r: any = q;
    if (accion) r = r.ilike('accion', `%${accion}%`);
    if (/^[0-9a-f-]{36}$/i.test(actorId)) r = r.eq('actor_id', actorId);
    if (/^\d{4}-\d{2}-\d{2}$/.test(desde)) r = r.gte('timestamp', `${desde}T00:00:00-05:00`);
    if (/^\d{4}-\d{2}-\d{2}$/.test(hasta)) r = r.lte('timestamp', `${hasta}T23:59:59.999-05:00`);
    return r;
  };

  const inicio = (pagina - 1) * limit;
  const { data, error, count } = await filtrar(supabaseAdmin
    .from('auditoria')
    .select('id, actor_tipo, actor_id, accion, entidad_tipo, entidad_id, ip, timestamp', { count: 'exact' }))
    // El id desempata: varias acciones pueden compartir el mismo instante y
    // sin él una fila podría salir en dos páginas o en ninguna.
    .order('timestamp', { ascending: false })
    .order('id', { ascending: false })
    .range(inicio, inicio + limit - 1);

  // Una página después de la última no es un fallo: PostgREST responde 416
  // (PGRST103) cuando se pide el conteo exacto. Se devuelve vacía, con el total
  // real, para que el paginador pueda volver atrás (antes salía un 500).
  if (error?.code === 'PGRST103') {
    const { count: total, error: errTotal } = await filtrar(supabaseAdmin
      .from('auditoria').select('id', { count: 'exact', head: true }));
    if (errTotal) return res.status(500).json({ error: errTotal.message });
    res.setHeader('X-Total-Count', String(total ?? 0));
    res.setHeader('X-Pagina', String(pagina));
    return res.json([]);
  }
  if (error) return res.status(500).json({ error: error.message });
  res.setHeader('X-Total-Count', String(count ?? 0));
  res.setHeader('X-Pagina', String(pagina));
  res.json(data ?? []);
});

// =====================================================================
// SÁBANA — asignaciones profesor↔equipo + comunicar
// =====================================================================
const asignarSchema = z.object({
  asignaciones: z.array(z.object({
    equipo_id: z.string().uuid(),
    profesor_id: z.string().uuid(),
  })).min(1),
});

router.post('/sabanas/:cohorteId/asignar', async (req: AuthenticatedRequest, res) => {
  const parsed = asignarSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });

  const adminId = req.user!.profesorId;
  if (!adminId) return res.status(403).json({ error: 'NO_PROFESOR_ID' });

  const { cohorteId } = req.params;

  // Estado previo de cada equipo para detectar cambios de profesor: solo se
  // marca como pendiente de notificar (notificacion_enviada=false) lo nuevo o
  // lo que cambió de profesor; lo ya notificado sin cambios se preserva.
  const equipoIds = parsed.data.asignaciones.map((a) => a.equipo_id);
  const { data: previas, error: errPrev } = await supabaseAdmin
    .from('asignaciones_profesor')
    .select('equipo_id, profesor_id, notificacion_enviada, fecha_notificacion')
    .in('equipo_id', equipoIds);
  // Si no podemos leer el estado previo, abortamos: tratar todo como "cambio"
  // resetearía notificacion_enviada y re-notificaría asignaciones ya enviadas.
  if (errPrev) return res.status(500).json({ error: errPrev.message });
  const prevMap = new Map((previas ?? []).map((p: any) => [p.equipo_id, p]));

  // upsert por equipo (un equipo solo puede tener un profesor)
  const rows = parsed.data.asignaciones.map((a) => {
    const prev: any = prevMap.get(a.equipo_id);
    const cambioProfesor = !prev || prev.profesor_id !== a.profesor_id;
    return {
      equipo_id: a.equipo_id,
      profesor_id: a.profesor_id,
      cohorte_id: cohorteId,
      asignado_por: adminId,
      notificacion_enviada: cambioProfesor ? false : prev.notificacion_enviada,
      fecha_notificacion: cambioProfesor ? null : prev.fecha_notificacion,
    };
  });

  const { error } = await supabaseAdmin
    .from('asignaciones_profesor')
    .upsert(rows, { onConflict: 'equipo_id' });
  if (error) return res.status(500).json({ error: error.message });

  await supabaseAdmin
    .from('sabanas_proyectos')
    .upsert({ cohorte_id: cohorteId, estado: 'asignada', fecha_asignacion_completa: new Date().toISOString() },
      { onConflict: 'cohorte_id' });

  res.json({ ok: true, asignadas: rows.length });
});

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
// Pausa entre correos (ms) para no gatillar los límites de rate/timeout de Zoho.
const EMAIL_DELAY_MS = config.email.delayMs;
// Envía en SERIE, una tarea a la vez, con una pausa entre cada una.
async function enviarEnSerie<T>(tareas: Array<() => Promise<T>>, delayMs = EMAIL_DELAY_MS): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < tareas.length; i++) {
    out.push(await tareas[i]());
    if (i < tareas.length - 1 && delayMs > 0) await sleep(delayMs);
  }
  return out;
}

// Botón CTA de acceso al sistema para los correos: el dominio PÚBLICO de NAVES.
const PUBLIC_URL = config.frontendUrl; // dominio público (FRONTEND_URL)
function botonAccesoSistema(): string {
  return `
          <div style="text-align:center; margin:24pt 0 8pt;">
            <a href="${PUBLIC_URL}" style="display:inline-block; background:#e30613; color:#ffffff; text-decoration:none; font-weight:600; font-size:14px; padding:11px 28px; border-radius:6px;">Ingresar al sistema</a>
          </div>
          <p style="text-align:center; font-size:11px; color:#888; margin:6px 0 0 0;">O ingresa en <a href="${PUBLIC_URL}" style="color:#e30613;">${PUBLIC_URL.replace(/^https?:\/\//, '')}</a></p>`;
}

// El embed de anteproyectos llega como OBJETO (relación 1:1) o como arreglo
// según la consulta. Este helper devuelve los proyectos no archivados sin
// importar la forma.
function proyectosDeEquipo(equipo: any): any[] {
  const raw = equipo?.anteproyectos;
  const antes = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  return antes
    .flatMap((a: any) => (a?.proyectos ?? []) as any[])
    .filter((p) => p.estado_seleccion !== 'archivado')
    .sort((a, b) => (a.posicion ?? 0) - (b.posicion ?? 0));
}

// Nombres de proyecto(s) del equipo (nunca el nombre del equipo).
function nombresProyectosDeEquipo(equipo: any): string[] {
  return proyectosDeEquipo(equipo).map((p) => p.nombre).filter(Boolean);
}

// Plantillas de correo de "Comunicar" (reusadas por el envío masivo y el
// envío por equipo individual).
function htmlComunicadoParticipante(nombreParticipante: string, proyectos: string[], profesorNombre: string, bookingUrl: string | null): string {
  const agenda = bookingUrl
    ? `<div style="text-align:center; margin:16pt 0 4pt;"><a href="${bookingUrl}" style="display:inline-block; background:#1a1a1a; color:#ffffff; text-decoration:none; font-weight:600; font-size:14px; padding:11px 26px; border-radius:6px;">Agendar la Reunión 1 con el profesor</a></div>`
    : '';
  const frase = proyectos.length === 0
    ? `Se te asignó al profesor <strong>${profesorNombre}</strong>`
    : proyectos.length === 1
      ? `Tu proyecto <strong>${proyectos[0]}</strong> tiene asignado al profesor <strong>${profesorNombre}</strong>`
      : `Tus proyectos <strong>${proyectos.join(' y ')}</strong> tienen asignado al profesor <strong>${profesorNombre}</strong>`;
  return `
        <div style="font-family:Roboto,Arial,sans-serif;color:#1a1a1a;max-width:540px;margin:0 auto">
          <h2 style="color:#e30613;border-bottom:3px solid #e30613;padding-bottom:8pt;margin-bottom:14pt">
            Te asignaron profesor de trabajo de grado
          </h2>
          <p>Hola <strong>${nombreParticipante}</strong>,</p>
          <p>${frase} para acompañar el trabajo de grado.</p>
          <p style="margin-top:18pt">Próximos pasos:</p>
          <p style="margin:6pt 0">
            Coordinar la <strong>Reunión 1</strong> con tu profesor según el cronograma de la cohorte.
            <strong>IMPORTANTE:</strong> solamente un miembro del equipo debe solicitar la cita
            (aunque todos asistirán).
          </p>
          ${agenda}
          <p style="font-size:9pt;color:#6b6b6b;margin-top:24pt">
            NAVES — INALDE Business School · MBA<br>
            Este es un mensaje automático del sistema; por favor no respondas a este correo.
          </p>
        </div>`;
}

function htmlComunicadoProfesor(profesorNombre: string, cohorteId: string, equipos: any[]): string {
  const filasEquipos = equipos.map((eq: any) => {
    const miembrosList = ((eq?.miembros_equipo ?? []) as any[])
      .map((m) => m.participantes_lista?.nombre_completo)
      .filter(Boolean);
    const proyectos = proyectosDeEquipo(eq);
    const encabezado = proyectos.length
      ? proyectos.map((p) =>
          `<p style="margin:0 0 2px 0; font-weight:600; font-size:15px;">${p.nombre}${p.sector ? ` <span style="color:#888; font-weight:400; font-size:13px;">· ${p.sector}</span>` : ''}</p>`,
        ).join('')
      : '<p style="margin:0; font-weight:600; font-size:15px; color:#888; font-style:italic;">Proyecto sin nombre</p>';
    return `
        <div style="border-left:3px solid #e30613; padding: 10px 14px; margin: 12px 0; background:#fafafa;">
          ${encabezado}
          ${miembrosList.length ? `<p style="margin:6px 0 0 0; color:#555; font-size:12px;">Integrantes: ${miembrosList.join(' · ')}</p>` : ''}
        </div>`;
  }).join('');
  return `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;max-width:620px;margin:0 auto">
        <div style="border-bottom:3px solid #e30613; padding-bottom:14px; margin-bottom:22px;">
          <p style="color:#888; text-transform:uppercase; letter-spacing:1.5px; font-size:11px; margin:0;">Asignación de proyectos — Programa MBA</p>
          <h2 style="color:#1a1a1a; margin:6px 0 0 0; font-size:22px;">Proyectos asignados para acompañamiento</h2>
        </div>
        <p><strong>${profesorNombre}</strong>:</p>
        <p>Reciba un cordial saludo. Le informamos que la asignación de proyectos de la
        cohorte <strong>${cohorteId}</strong> fue aprobada y los siguientes proyectos quedaron
        bajo su acompañamiento como profesor de trabajo de grado:</p>

        ${filasEquipos}

        <p style="font-size:13px; color:#555; margin-top:18px;">
          Por favor coordine la <strong>Reunión 1</strong> con cada equipo dentro de la ventana
          establecida en el cronograma de la cohorte. Solamente un miembro de cada equipo
          solicitará la cita en su agenda.
        </p>
        ${botonAccesoSistema()}
        <p style="margin-top:18px;">Cordialmente,</p>
        <p style="margin:4px 0;"><strong>Programa MBA</strong><br/>INALDE Business School</p>
        <hr style="border:none; border-top:1px solid #ddd; margin:24px 0 16px;"/>
        <p style="font-size:11px; color:#888; line-height:1.5; margin:0;">
          <strong>INALDE Business School</strong> — Programa MBA<br/>
          Sistema de trabajos de grado. Este es un mensaje automático, por favor no responda a este correo.
        </p>
      </div>`;
}

// POST /api/admin/sabanas/equipos/:equipoId/comunicar
// Comunica UN solo equipo (proyecto): envía el correo de asignación a sus
// participantes + un correo al profesor sobre ese equipo. Marca la asignación
// como notificada si TODOS los correos a participantes salieron bien.
router.post('/sabanas/equipos/:equipoId/comunicar', async (req, res) => {
  const equipoId = req.params.equipoId;
  const ahora = new Date().toISOString();

  const { data: a, error } = await supabaseAdmin
    .from('asignaciones_profesor')
    .select(`
      id, equipo_id, profesor_id,
      profesores:profesor_id!inner ( id, nombre_completo, email_encriptado, booking_url ),
      equipos:equipo_id!inner ( id, nombre_equipo, cohorte_id,
        miembros_equipo ( participantes_lista ( id, nombre_completo, email_encriptado ) ),
        anteproyectos ( proyectos ( id, nombre, sector, estado_seleccion, posicion ) ) )
    `)
    .eq('equipo_id', equipoId)
    .maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!a) return res.status(404).json({ error: 'SIN_ASIGNACION', mensaje: 'Este equipo no tiene profesor asignado.' });

  const prof: any = (a as any).profesores;
  const equipo: any = (a as any).equipos;
  const profesorNombre = prof?.nombre_completo ?? 'tu profesor';
  const bookingUrl = prof?.booking_url ?? null;

  const fallos: Array<{ destinatario: string; razon: string }> = [];
  let emailsEnviados = 0;
  let emailsFallados = 0;
  let algunFalloParticipante = false;

  const tareas: Array<() => Promise<{ ok: boolean; destinatario: string; razon?: string }>> = [];
  for (const m of ((equipo?.miembros_equipo ?? []) as any[])) {
    const p = m.participantes_lista;
    if (!p?.email_encriptado) continue;
    tareas.push(async () => {
      let realEmail: string;
      try { realEmail = decryptPII(p.email_encriptado); }
      catch { return { ok: false, destinatario: p.nombre_completo ?? '?', razon: 'PII_DECRYPT_FAILED' }; }
      const html = htmlComunicadoParticipante(p.nombre_completo, nombresProyectosDeEquipo(equipo), profesorNombre, bookingUrl);
      const r = await sendEmail(realEmail, `Tu profesor de trabajo de grado: ${profesorNombre}`, html);
      return { ok: r.ok, destinatario: p.nombre_completo, razon: r.ok ? undefined : (r.reason ?? 'UNKNOWN') };
    });
  }
  for (const r of await enviarEnSerie(tareas)) {
    if (r.ok) emailsEnviados++;
    else { emailsFallados++; algunFalloParticipante = true; fallos.push({ destinatario: r.destinatario, razon: r.razon ?? 'UNKNOWN' }); }
  }

  // Correo al profesor con su lista COMPLETA de proyectos de la cohorte (no solo
  // este equipo), para que siempre sea completo. Best effort, no bloquea la marca.
  let profesorNotificado = false;
  let profEmail = '';
  try { profEmail = decryptPII(prof.email_encriptado); } catch { profEmail = ''; }
  if (profEmail) {
    const { data: todas } = await supabaseAdmin
      .from('asignaciones_profesor')
      .select(`equipos:equipo_id!inner ( nombre_equipo,
        miembros_equipo ( participantes_lista ( nombre_completo ) ),
        anteproyectos ( proyectos ( id, nombre, sector, estado_seleccion, posicion ) ) )`)
      .eq('cohorte_id', equipo?.cohorte_id ?? '')
      .eq('profesor_id', (a as any).profesor_id);
    const equiposDelProf = (todas as any[] | null)?.map((t) => t.equipos) ?? [equipo];
    const html = htmlComunicadoProfesor(prof.nombre_completo, equipo?.cohorte_id ?? '', equiposDelProf);
    const r = await sendEmail(profEmail, `Proyectos asignados — Cohorte ${equipo?.cohorte_id ?? ''}`, html);
    if (r.ok) profesorNotificado = true;
    else fallos.push({ destinatario: prof?.nombre_completo ?? '(profesor)', razon: r.reason ?? 'UNKNOWN' });
  } else {
    fallos.push({ destinatario: prof?.nombre_completo ?? '(profesor)', razon: 'EMAIL_VACIO' });
  }

  // Marcar notificado solo si no falló ningún correo a participantes.
  const comunicado = !algunFalloParticipante && emailsEnviados > 0;
  if (comunicado) {
    await supabaseAdmin
      .from('asignaciones_profesor')
      .update({ notificacion_enviada: true, fecha_notificacion: ahora })
      .eq('id', (a as any).id);
  }

  res.json({
    ok: true,
    comunicado,
    emails_enviados: emailsEnviados,
    emails_fallados: emailsFallados,
    profesor_notificado: profesorNotificado,
    fallos: fallos.slice(0, 10),
  });
});

router.post('/sabanas/:cohorteId/comunicar', async (req, res) => {
  const { cohorteId } = req.params;
  const ahora = new Date().toISOString();

  // 1. Traer todas las asignaciones de la cohorte con datos del profesor,
  //    los miembros del equipo y los proyectos no archivados del anteproyecto.
  const { data: asignaciones, error: errAsign } = await supabaseAdmin
    .from('asignaciones_profesor')
    .select(`
      id, equipo_id, profesor_id,
      profesores:profesor_id!inner ( id, nombre_completo, email_encriptado, booking_url, areas_afinidad ),
      equipos:equipo_id!inner (
        id, nombre_equipo, cohorte_id, buscando_socios, buscando_asociacion_otro_proyecto,
        miembros_equipo (
          participantes_lista ( id, nombre_completo, email_encriptado )
        ),
        anteproyectos (
          proyectos ( id, nombre, sector, tipo, estado_seleccion, posicion )
        )
      )
    `)
    .eq('cohorte_id', cohorteId)
    // Solo proyectos con profesor asignado PENDIENTE de notificar
    // (recién asignados o con profesor cambiado). Los ya notificados sin
    // cambios y los equipos SIN profesor (no tienen fila) quedan fuera.
    .eq('notificacion_enviada', false);
  if (errAsign) return res.status(500).json({ error: errAsign.message });

  if (!asignaciones || asignaciones.length === 0) {
    // Marcar la sábana como comunicada igual (estado), pero sin enviar nada.
    await supabaseAdmin
      .from('sabanas_proyectos')
      .update({ estado: 'comunicada', fecha_comunicacion: ahora })
      .eq('cohorte_id', cohorteId);
    return res.json({
      ok: true,
      emails_enviados: 0,
      emails_fallados: 0,
      profesores_notificados: 0,
      profesores_fallados: 0,
      fallos: [],
      nota: 'No hay asignaciones nuevas o modificadas por comunicar. Solo se notifican los proyectos con profesor asignado pendiente.',
    });
  }

  // 2. Enviar en SEGUNDO PLANO, en serie y con pausa entre correos (evita los
  //    límites de rate/timeout de Zoho) sin bloquear el request. Respondemos de
  //    inmediato; el frontend refresca la tabla para ver el progreso (✉️).
  res.json({
    ok: true,
    iniciado: true,
    total: asignaciones.length,
    mensaje: `Comunicación iniciada para ${asignaciones.length} equipo(s). Los correos se envían en serie en segundo plano; la tabla se actualiza sola a medida que cada proyecto queda "Comunicado" (✉️).`,
  });

  const fallos: Array<{ destinatario: string; razon: string }> = [];
  void (async () => {
    // 2a. Correos a participantes. Se marca CADA asignación como notificada
    //     apenas TODOS sus participantes salieron OK, para que el botón de la
    //     fila pase a "Comunicado" progresivamente.
    for (const a of asignaciones) {
      const prof: any = a.profesores;
      const equipo: any = a.equipos;
      const profesorNombre = prof?.nombre_completo ?? 'tu profesor';
      const bookingUrl = prof?.booking_url ?? null;
      const miembros = (equipo?.miembros_equipo ?? []) as Array<{ participantes_lista: any }>;
      let falloEnEquipo = false;
      let algunEnviado = false;
      for (const m of miembros) {
        const p = m.participantes_lista;
        if (!p?.email_encriptado) continue;
        let realEmail: string;
        try { realEmail = decryptPII(p.email_encriptado); }
        catch { falloEnEquipo = true; fallos.push({ destinatario: p.nombre_completo ?? '?', razon: 'PII_DECRYPT_FAILED' }); continue; }
        const html = htmlComunicadoParticipante(p.nombre_completo, nombresProyectosDeEquipo(equipo), profesorNombre, bookingUrl);
        const r = await sendEmail(realEmail, `Tu profesor de trabajo de grado: ${profesorNombre}`, html);
        if (r.ok) algunEnviado = true;
        else { falloEnEquipo = true; fallos.push({ destinatario: p.nombre_completo, razon: r.reason ?? 'UNKNOWN' }); }
        await sleep(EMAIL_DELAY_MS);
      }
      if (!falloEnEquipo && algunEnviado) {
        await supabaseAdmin.from('asignaciones_profesor')
          .update({ notificacion_enviada: true, fecha_notificacion: new Date().toISOString() })
          .eq('id', a.id);
      }
    }

    // 2b. Correo consolidado por profesor — DESPUÉS de TODOS los participantes —
    //     con la lista COMPLETA de sus proyectos de la cohorte (no solo los de
    //     esta tanda), para que el profesor siempre reciba un correo completo.
    const profesorIds = [...new Set((asignaciones as any[]).map((a) => a.profesor_id).filter(Boolean))];
    for (const profId of profesorIds) {
      const { data: todas } = await supabaseAdmin
        .from('asignaciones_profesor')
        .select(`
          profesores:profesor_id!inner ( nombre_completo, email_encriptado ),
          equipos:equipo_id!inner ( nombre_equipo,
            miembros_equipo ( participantes_lista ( nombre_completo ) ),
            anteproyectos ( proyectos ( id, nombre, sector, estado_seleccion, posicion ) ) )
        `)
        .eq('cohorte_id', cohorteId)
        .eq('profesor_id', profId);
      if (!todas || !todas.length) continue;
      const prof: any = (todas[0] as any).profesores;
      let profEmail = '';
      try { profEmail = decryptPII(prof.email_encriptado); } catch { continue; }
      if (!profEmail) continue;
      const equiposDelProf = (todas as any[]).map((t) => t.equipos);
      const html = htmlComunicadoProfesor(prof.nombre_completo, cohorteId, equiposDelProf);
      await sendEmail(profEmail, `Proyectos asignados — Cohorte ${cohorteId}`, html);
      await sleep(EMAIL_DELAY_MS);
    }

    // 2c. Marcar la sábana como comunicada y cerrar el proceso en background.
    const { error: sabErr } = await supabaseAdmin
      .from('sabanas_proyectos')
      .update({ estado: 'comunicada', fecha_comunicacion: new Date().toISOString() })
      .eq('cohorte_id', cohorteId);
    if (sabErr) console.error(`[comunicar] cohorte=${cohorteId}: no se pudo marcar la sábana como comunicada:`, sabErr.message);
    console.log(`[comunicar] cohorte=${cohorteId} completado en segundo plano. fallos=${fallos.length}`);
  })().catch((e) => console.error(`[comunicar] cohorte=${cohorteId} falló en segundo plano:`, e?.message ?? e));
});

// =====================================================================
// GESTION DE EQUIPOS DESDE EL PANEL DEL SUPER_ADMIN
// =====================================================================

// POST /api/admin/equipos
// El super_admin crea un equipo nuevo seleccionando entre 1 y 4 participantes
// que ya tengan modalidad fijada y NO esten en otro equipo. Mismas reglas
// que el flujo normal salvo el tope (4 vs 3) -- usado como excepcion para
// casos puntuales autorizados.
const adminCrearEquipoSchema = z.object({
  cohorte_id: z.string().min(1),
  modalidad: z.enum(['business_plan', 'caso', 'proyecto_investigacion']),
  nombre_equipo: z.string().max(120).optional().nullable(),
  miembros_ids: z.array(z.string().uuid()).min(1).max(4),
});
router.post('/equipos', async (req, res) => {
  const parsed = adminCrearEquipoSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });
  const { cohorte_id, modalidad, nombre_equipo, miembros_ids } = parsed.data;

  // Verificar que todos los participantes existen, son de la cohorte, tienen
  // la modalidad indicada y no estan en otro equipo.
  const { data: participantes } = await supabaseAdmin
    .from('participantes_lista')
    .select('id, cohorte_id, tipo_trabajo_grado')
    .in('id', miembros_ids);
  if (!participantes || participantes.length !== miembros_ids.length) {
    return res.status(404).json({ error: 'ALGUNO_NO_EXISTE' });
  }
  for (const p of participantes) {
    if (p.cohorte_id !== cohorte_id) {
      return res.status(400).json({ error: 'COHORTE_MISMATCH', participante_id: p.id });
    }
    if (p.tipo_trabajo_grado !== modalidad) {
      return res.status(400).json({
        error: 'MODALIDAD_MISMATCH',
        participante_id: p.id,
        modalidad_target: p.tipo_trabajo_grado,
        modalidad_equipo: modalidad,
      });
    }
  }
  const { data: ocupados } = await supabaseAdmin
    .from('miembros_equipo').select('participante_id').in('participante_id', miembros_ids);
  if ((ocupados ?? []).length > 0) {
    return res.status(409).json({
      error: 'ALGUNO_EN_OTRO_EQUIPO',
      participantes: (ocupados ?? []).map((m: any) => m.participante_id),
    });
  }

  // Crear el equipo. El creador es el primero del listado (decision arbitraria
  // del admin; despues puede transferirse via remover-miembro).
  const { data: nuevoEquipo, error: errEq } = await supabaseAdmin
    .from('equipos')
    .insert({
      cohorte_id,
      tipo_trabajo_grado: modalidad,
      creador_id: miembros_ids[0],
      nombre_equipo: nombre_equipo?.trim() || null,
    })
    .select().single();
  if (errEq || !nuevoEquipo) return res.status(500).json({ error: errEq?.message || 'ERROR_CREATE_TEAM' });

  // Inscribir miembros con posicion ordenada
  const filas = miembros_ids.map((pid, idx) => ({
    equipo_id: nuevoEquipo.id, participante_id: pid, posicion: idx + 1,
  }));
  const { data: miembrosInsertados, error: errM } = await supabaseAdmin
    .from('miembros_equipo').insert(filas).select('id, participante_id');
  if (errM) {
    // Rollback manual del equipo huerfano
    await supabaseAdmin.from('equipos').delete().eq('id', nuevoEquipo.id);
    return res.status(500).json({ error: errM.message });
  }

  // Crear el anteproyecto en borrador — IGUAL que el flujo del participante
  // (POST /api/equipos). Falto durante mucho tiempo aqui: los equipos creados
  // desde el panel nacian sin anteproyecto y sus miembros quedaban atrapados
  // (el formulario cargaba sin id, el autoguardado no subia nada y "Enviar"
  // no hacia nada). Se verifica el error y se revierte para no dejar el equipo
  // a medias.
  const { error: errAnte } = await supabaseAdmin
    .from('anteproyectos')
    .insert({ equipo_id: nuevoEquipo.id, ultimo_editor_id: miembros_ids[0] });
  if (errAnte) {
    await supabaseAdmin.from('equipos').delete().eq('id', nuevoEquipo.id); // miembros caen por cascade
    return res.status(500).json({ error: 'ANTEPROYECTO_CREATE_FAILED', detail: errAnte.message });
  }

  // Copiar perfil emprendedor de cada participante a su fila de miembros_equipo
  for (const m of miembrosInsertados ?? []) {
    await copyPerfilParticipanteAMiembro(m.participante_id, m.id);
  }

  // Limpiar flag de espera de los participantes recien incorporados
  await supabaseAdmin.from('participantes_lista')
    .update({ esperando_equipo_at: null }).in('id', miembros_ids);

  res.status(201).json({ equipo_id: nuevoEquipo.id, miembros: miembrosInsertados });
});

// GET /api/admin/equipos?cohorte_id=...
// Lista equipos de la cohorte con sus miembros + datos de descifrado.
router.get('/equipos', async (req, res) => {
  const cohorteId = String(req.query.cohorte_id ?? '').trim();
  if (!cohorteId) return res.status(400).json({ error: 'MISSING_COHORTE' });
  const { data, error } = await supabaseAdmin
    .from('equipos')
    .select(`
      id, nombre_equipo, cohorte_id, tipo_trabajo_grado, creador_id, fecha_creacion,
      miembros_equipo (
        id, posicion, perfil, fue_emprendedor,
        participantes_lista ( id, nombre_completo, estado, perfil_completo_at )
      ),
      anteproyectos ( id, estado )
    `)
    .eq('cohorte_id', cohorteId)
    .order('fecha_creacion', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ equipos: data ?? [] });
});

// GET /api/admin/equipos/:id
// Detalle del equipo (igual que list pero un solo registro).
router.get('/equipos/:id', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('equipos')
    .select(`
      id, nombre_equipo, cohorte_id, tipo_trabajo_grado, creador_id, fecha_creacion,
      miembros_equipo (
        id, posicion, perfil, fue_emprendedor,
        participantes_lista ( id, nombre_completo, estado, perfil_completo_at )
      ),
      anteproyectos ( id, estado )
    `)
    .eq('id', req.params.id)
    .maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'NOT_FOUND' });
  res.json({ equipo: data });
});

// GET /api/admin/cohortes/:id/participantes-disponibles?modalidad=...
// Lista participantes de la cohorte que tienen la modalidad indicada y no
// estan en ningun equipo. Sirve para el dropdown "agregar miembro".
router.get('/cohortes/:id/participantes-disponibles', async (req, res) => {
  const modalidad = String(req.query.modalidad ?? '').trim();
  if (!modalidad) return res.status(400).json({ error: 'MISSING_MODALIDAD' });

  const { data: participantes } = await supabaseAdmin
    .from('participantes_lista')
    .select('id, nombre_completo, estado, perfil_completo_at')
    .eq('cohorte_id', req.params.id)
    .eq('tipo_trabajo_grado', modalidad)
    .order('nombre_completo');

  // Quitar los que ya estan en un equipo
  const ids = (participantes ?? []).map((p) => p.id);
  if (ids.length === 0) return res.json({ participantes: [] });
  const { data: enEquipo } = await supabaseAdmin
    .from('miembros_equipo')
    .select('participante_id')
    .in('participante_id', ids);
  const ocupados = new Set((enEquipo ?? []).map((m: any) => m.participante_id));
  res.json({
    participantes: (participantes ?? []).filter((p) => !ocupados.has(p.id)),
  });
});

// POST /api/admin/equipos/:id/agregar-miembro { participante_id }
// El super_admin agrega un participante al equipo. Mismas reglas que el
// flujo del participante (misma cohorte, misma modalidad, no estar en otro
// equipo). Si el participante no completo perfil, NO bloqueamos al admin
// pero copiamos lo que haya.
const adminAgregarMiembroSchema = z.object({
  participante_id: z.string().uuid(),
});
router.post('/equipos/:id/agregar-miembro', async (req, res) => {
  const parsed = adminAgregarMiembroSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });

  const { data: equipo } = await supabaseAdmin
    .from('equipos').select('id, cohorte_id, tipo_trabajo_grado').eq('id', req.params.id).maybeSingle();
  if (!equipo) return res.status(404).json({ error: 'TEAM_NOT_FOUND' });

  const { data: target } = await supabaseAdmin
    .from('participantes_lista')
    .select('id, cohorte_id, tipo_trabajo_grado')
    .eq('id', parsed.data.participante_id)
    .maybeSingle();
  if (!target) return res.status(404).json({ error: 'PARTICIPANT_NOT_FOUND' });
  if (target.cohorte_id !== equipo.cohorte_id) return res.status(400).json({ error: 'COHORTE_MISMATCH' });
  if (!target.tipo_trabajo_grado) return res.status(400).json({ error: 'TARGET_SIN_MODALIDAD' });
  if (target.tipo_trabajo_grado !== equipo.tipo_trabajo_grado) {
    return res.status(400).json({
      error: 'MODALIDAD_MISMATCH',
      equipo: equipo.tipo_trabajo_grado,
      target: target.tipo_trabajo_grado,
    });
  }

  const { data: alreadyIn } = await supabaseAdmin
    .from('miembros_equipo').select('equipo_id').eq('participante_id', target.id).maybeSingle();
  if (alreadyIn) return res.status(409).json({ error: 'ALREADY_IN_TEAM', equipo_id: alreadyIn.equipo_id });

  // Tamaño max del equipo: 4 personas (super_admin tiene la excepcion;
  // el flujo del participante sigue topado en 3).
  const { count } = await supabaseAdmin
    .from('miembros_equipo').select('id', { count: 'exact', head: true }).eq('equipo_id', req.params.id);
  if ((count ?? 0) >= 4) return res.status(409).json({ error: 'TEAM_FULL', max: 4 });

  // Calcular siguiente posicion libre (1..4)
  const { data: posiciones } = await supabaseAdmin
    .from('miembros_equipo').select('posicion').eq('equipo_id', req.params.id);
  const usadas = new Set((posiciones ?? []).map((p) => p.posicion));
  let nuevaPos = 1;
  while (usadas.has(nuevaPos)) nuevaPos++;

  const { data: nuevoMiembro, error } = await supabaseAdmin
    .from('miembros_equipo')
    .insert({ equipo_id: req.params.id, participante_id: target.id, posicion: nuevaPos })
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  if (nuevoMiembro) await copyPerfilParticipanteAMiembro(target.id, nuevoMiembro.id);

  // Quitar el flag de espera
  await supabaseAdmin.from('participantes_lista')
    .update({ esperando_equipo_at: null }).eq('id', target.id);

  res.status(201).json({ miembro: nuevoMiembro });
});

// POST /api/admin/equipos/:id/remover-miembro { participante_id }
// Quita un miembro del equipo. Si era el creador y quedan otros miembros,
// promueve al siguiente (por posicion) como nuevo creador. Si era el ultimo,
// el equipo queda vacio (el admin decidio mantenerlo asi).
const adminRemoverMiembroSchema = z.object({
  participante_id: z.string().uuid(),
});
router.post('/equipos/:id/remover-miembro', async (req, res) => {
  const parsed = adminRemoverMiembroSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID', details: parsed.error.issues });

  const { data: equipo } = await supabaseAdmin
    .from('equipos').select('id, creador_id').eq('id', req.params.id).maybeSingle();
  if (!equipo) return res.status(404).json({ error: 'TEAM_NOT_FOUND' });

  const { data: miembro } = await supabaseAdmin
    .from('miembros_equipo').select('id')
    .eq('equipo_id', req.params.id).eq('participante_id', parsed.data.participante_id)
    .maybeSingle();
  if (!miembro) return res.status(404).json({ error: 'NOT_IN_TEAM' });

  // Si el saliente era el creador, promover al miembro de menor posicion entre los restantes
  if (equipo.creador_id === parsed.data.participante_id) {
    const { data: restantes } = await supabaseAdmin
      .from('miembros_equipo')
      .select('participante_id, posicion')
      .eq('equipo_id', req.params.id)
      .neq('participante_id', parsed.data.participante_id)
      .order('posicion');
    const sucesor = (restantes ?? [])[0]?.participante_id;
    if (sucesor) {
      // Si el traspaso falla y seguimos, borramos igual al miembro y creador_id
      // queda apuntando a alguien que ya no está: el equipo se queda sin dueño
      // y ese participante no se puede borrar nunca más (DELETE lo bloquea por
      // ser "creador"). Abortamos antes de tocar nada más.
      const { error: errSuc } = await supabaseAdmin.from('equipos').update({ creador_id: sucesor }).eq('id', req.params.id);
      if (errSuc) return res.status(500).json({ error: 'TRASPASO_CREADOR_FALLIDO', detail: errSuc.message });
    } else {
      // No hay sucesor: dejamos el equipo sin creador (queda vacio).
      // Importante: equipos.creador_id es NOT NULL, asi que no podemos
      // hacer null. En su lugar dejamos el creador_id apuntando al que
      // se va (huerfano funcional) — el equipo queda sin miembros pero
      // mantiene el registro historico.
    }
  }

  // Esta es LA razón de ser del endpoint: si su error se ignora, la UI confirma
  // "miembro removido" y el estudiante sigue en el equipo.
  const { error: errDel } = await supabaseAdmin.from('miembros_equipo').delete().eq('id', miembro.id);
  if (errDel) return res.status(500).json({ error: 'REMOVER_MIEMBRO_FALLIDO', detail: errDel.message });

  // Si el equipo queda vacio, el participante removido recupera su flag de
  // espera (puede volver a unirse a otro equipo). Best-effort: si falla, solo
  // queda sin la marca de "buscando equipo" (el admin puede re-agregarlo igual).
  const { error: errFlag } = await supabaseAdmin.from('participantes_lista')
    .update({ esperando_equipo_at: new Date().toISOString() })
    .eq('id', parsed.data.participante_id);
  if (errFlag) console.warn('[remover-miembro] no se pudo marcar esperando_equipo_at:', errFlag.message);

  res.json({ ok: true });
});

// DELETE /api/admin/equipos/:id
// Borra un equipo COMPLETO: anteproyecto + proyectos + hitos + miembros +
// asignacion de profesor. Los participantes NO se borran: se liberan
// (esperando_equipo_at) para volver al pool de la cohorte. Solo super_admin
// (el middleware del router ya restringe a profesor a GETs puntuales).
// Pensado para limpiar equipos/anteproyectos creados por error.
// PATCH /api/admin/proyectos/:id/nombre — el súper admin corrige el nombre de
// un proyecto (17/11/2026: «Electrocarga» debía llamarse «CharGo» y no había
// cómo hacerlo desde el sistema). Queda en la auditoría con el nombre anterior.
const renombrarProyectoSchema = z.object({ nombre: z.string().trim().min(1).max(200) });
router.patch('/proyectos/:id/nombre', async (req: AuthenticatedRequest, res) => {
  const parsed = renombrarProyectoSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'NOMBRE_INVALIDO', mensaje: 'Escribe un nombre (máximo 200 caracteres).' });
  const { data: p } = await supabaseAdmin.from('proyectos').select('id, nombre, anteproyecto_id').eq('id', req.params.id).maybeSingle();
  if (!p) return res.status(404).json({ error: 'PROYECTO_NO_ENCONTRADO' });
  const nuevo = parsed.data.nombre;
  if (nuevo === (p as any).nombre) return res.json({ ok: true, nombre: nuevo, sin_cambios: true });
  const { error } = await supabaseAdmin.from('proyectos').update({ nombre: nuevo }).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: 'RENOMBRAR_FALLIDO', detail: error.message });
  await supabaseAdmin.from('auditoria').insert({
    actor_tipo: 'super_admin',
    actor_id: req.user?.profesorId ?? null,
    accion: 'ADMIN_RENOMBRAR_PROYECTO',
    entidad_tipo: 'proyectos',
    entidad_id: req.params.id,
    detalles: { antes: (p as any).nombre, despues: nuevo, anteproyecto_id: (p as any).anteproyecto_id },
    timestamp: new Date().toISOString(),
  }).then(() => { /* el rastro no debe tumbar el cambio */ }, () => { /* idem */ });
  res.json({ ok: true, nombre: nuevo });
});

router.delete('/equipos/:id', async (req, res) => {
  const equipoId = req.params.id;

  // 1. Cargar miembros y proyectos (via anteproyecto) ANTES de borrar.
  const { data: equipo, error: errEq } = await supabaseAdmin
    .from('equipos')
    .select(`id, miembros_equipo ( participante_id ), anteproyectos ( id, proyectos ( id ) )`)
    .eq('id', equipoId)
    .maybeSingle();
  if (errEq) return res.status(500).json({ error: errEq.message });
  if (!equipo) return res.status(404).json({ error: 'TEAM_NOT_FOUND' });

  const miembrosIds: string[] = (((equipo as any).miembros_equipo ?? []) as any[])
    .map((m) => m.participante_id).filter(Boolean);
  const antRaw = (equipo as any).anteproyectos;
  const ant = Array.isArray(antRaw) ? antRaw[0] : antRaw;
  const proyectoIds: string[] = (((ant?.proyectos ?? []) as any[]).map((p) => p.id)).filter(Boolean);

  // 2. Quitar dependencias NO ACTION que bloquearian el delete en cascada.
  if (proyectoIds.length) {
    const { error } = await supabaseAdmin.from('solicitudes_desarchivado').delete().in('proyecto_id', proyectoIds);
    if (error) return res.status(500).json({ error: error.message, paso: 'solicitudes_desarchivado' });
  }
  {
    const { error } = await supabaseAdmin.from('asignaciones_profesor').delete().eq('equipo_id', equipoId);
    if (error) return res.status(500).json({ error: error.message, paso: 'asignaciones_profesor' });
  }
  {
    const { error } = await supabaseAdmin.from('historial_equipos').delete()
      .or(`equipo_nuevo_id.eq.${equipoId},equipo_anterior_id.eq.${equipoId}`);
    if (error) return res.status(500).json({ error: error.message, paso: 'historial_equipos' });
  }
  // Evitar el conflicto con la FK proyecto_definitivo_id (NO ACTION) durante el cascade.
  {
    const { error } = await supabaseAdmin.from('equipos').update({ proyecto_definitivo_id: null }).eq('id', equipoId);
    if (error) return res.status(500).json({ error: error.message, paso: 'null proyecto_definitivo_id' });
  }

  // 3. Borrar el equipo -> cascada a anteproyectos -> proyectos -> hitos y miembros_equipo.
  const { error: errDel } = await supabaseAdmin.from('equipos').delete().eq('id', equipoId);
  if (errDel) return res.status(500).json({ error: errDel.message, paso: 'delete equipo' });

  // 4. Liberar a los participantes: vuelven al pool de la cohorte.
  if (miembrosIds.length) {
    await supabaseAdmin.from('participantes_lista')
      .update({ esperando_equipo_at: new Date().toISOString() })
      .in('id', miembrosIds);
  }

  res.json({ ok: true, miembros_liberados: miembrosIds.length, proyectos_borrados: proyectoIds.length });
});


// =====================================================================
// CARGA POR EL ADMINISTRADOR — documentos del trabajo de grado
// =====================================================================
/**
 * POST /api/admin/equipos/:equipoId/archivo/:tipo
 * Multipart: file
 *
 * Sube el anteproyecto, el avance o el proyecto final EN NOMBRE de un equipo.
 *
 * Existe para los casos que el flujo normal no cubre: un equipo que no alcanzó
 * a entregar a tiempo, un archivo corrupto que hay que reemplazar, una entrega
 * que llegó por correo. Por eso, a diferencia de la ruta del participante:
 *
 *  - NO se aplican las fechas límite del cronograma.
 *  - SÍ se puede reemplazar un documento ya entregado (el participante no
 *    puede: recibe 409 ALREADY_SUBMITTED).
 *
 * Como es una excepción a las reglas que todos los demás cumplen, queda
 * registrada en `auditoria` con el administrador que la hizo.
 */
const TIPOS_ARCHIVO_ADMIN = new Set(['anteproyecto', 'avance', 'proyecto-final']);

const COL_ADMIN: Record<string, { path: string; mime: string; size: string; uploaded: string }> = {
  'anteproyecto': {
    path: 'archivo_anteproyecto_path', mime: 'archivo_anteproyecto_mime',
    size: 'archivo_anteproyecto_size_bytes', uploaded: 'archivo_anteproyecto_uploaded_at',
  },
  'avance': {
    path: 'archivo_avance_path', mime: 'archivo_avance_mime',
    size: 'archivo_avance_size_bytes', uploaded: 'archivo_avance_uploaded_at',
  },
  'proyecto-final': {
    path: 'archivo_proyecto_final_path', mime: 'archivo_proyecto_final_mime',
    size: 'archivo_proyecto_final_size_bytes', uploaded: 'archivo_proyecto_final_uploaded_at',
  },
};

// 25 MB, el mismo tope que el participante.
const uploadTrabajo = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

router.post('/equipos/:equipoId/archivo/:tipo', uploadTrabajo.single('file'), async (req: AuthenticatedRequest, res) => {
  const tipo = req.params.tipo;
  if (!TIPOS_ARCHIVO_ADMIN.has(tipo)) return res.status(400).json({ error: 'TIPO_INVALIDO' });
  if (!req.file) return res.status(400).json({ error: 'NO_FILE' });
  const formato = validarFormato(req.file, REGLAS.documentoPdf);
  if (!formato.ok) return res.status(400).json(errorFormato(formato.mensaje, REGLAS.documentoPdf));

  const { data: ant } = await supabaseAdmin
    .from('anteproyectos')
    .select('id, equipo_id, equipos:equipos!inner ( id, nombre_equipo, cohorte_id, tipo_trabajo_grado )')
    .eq('equipo_id', req.params.equipoId)
    .maybeSingle();
  if (!ant) return res.status(404).json({ error: 'EQUIPO_SIN_ANTEPROYECTO' });

  const eq = (ant as any).equipos ?? {};
  const modalidad = eq.tipo_trabajo_grado as string | null;
  const esCasoPI = modalidad === 'caso' || modalidad === 'proyecto_investigacion';

  // El anteproyecto y el avance solo existen como archivo en caso/PI: en
  // Business Plan el anteproyecto es el formulario y no hay avance.
  if ((tipo === 'anteproyecto' || tipo === 'avance') && !esCasoPI) {
    return res.status(400).json({
      error: 'MODALIDAD_NO_USA_ARCHIVOS',
      modalidad,
      mensaje: 'En Business Plan el anteproyecto se diligencia en el formulario; no se carga como archivo.',
    });
  }

  const cols = COL_ADMIN[tipo];
  const { data: previo } = await supabaseAdmin
    .from('anteproyectos').select(cols.path).eq('id', ant.id).maybeSingle();
  const reemplaza = !!(previo as any)?.[cols.path];

  let subida: { path: string; size: number };
  try {
    subida = await uploadTrabajoGradoFile(
      ant.equipo_id, tipo as TipoArchivoTrabajo,
      req.file.buffer, formato.mime,
      req.file.originalname || 'documento.pdf',
    );
  } catch (e: any) {
    return res.status(500).json({ error: 'UPLOAD_FAILED', detail: e?.message });
  }

  const ahora = new Date().toISOString();
  const { error: errDb } = await supabaseAdmin
    .from('anteproyectos')
    .update({
      [cols.path]: subida.path,
      [cols.mime]: formato.mime,
      [cols.size]: subida.size,
      [cols.uploaded]: ahora,
    })
    .eq('id', ant.id);
  // Si el update falla, el archivo queda en Storage sin referencia: se avisa en
  // vez de devolver un ok que no se corresponde con lo guardado.
  if (errDb) return res.status(500).json({ error: 'DB_UPDATE_FAILED', detail: errDb.message });

  // Rastro de la excepción: quién la hizo, sobre qué equipo y si reemplazó algo.
  await supabaseAdmin.from('auditoria').insert({
    actor_tipo: 'super_admin',
    actor_id: req.user?.profesorId ?? null,
    accion: 'ADMIN_CARGA_DOCUMENTO',
    entidad_tipo: 'anteproyectos',
    entidad_id: ant.id,
    detalles: {
      tipo,
      equipo: eq.nombre_equipo,
      cohorte_id: eq.cohorte_id,
      reemplazo: reemplaza,
      size_bytes: subida.size,
      fuera_de_plazo: true,
    },
    timestamp: ahora,
  }).then(() => { /* el rastro no debe tumbar la carga */ }, () => { /* idem */ });

  res.status(201).json({
    ok: true, tipo, equipo: eq.nombre_equipo,
    path: subida.path, size: subida.size, reemplazo: reemplaza,
  });
});

/**
 * POST /api/admin/equipos/:equipoId/entrega-final
 *
 * La entrega final de Business Plan (los CUATRO documentos) en UNA sola
 * petición, en nombre del equipo. El súper admin escoge varios archivos a la
 * vez y en una ventana dice qué es cada uno; llegan aquí como `files` (en
 * orden) y `tipos` (JSON, mismo orden): 'proyecto-final' | 'one_pager' |
 * 'logo' | 'modelo_financiero'.
 *
 * Mismas excepciones que la carga de un documento (arriba): sin fechas límite
 * y reemplazando lo que haya. Además (decisión de Daniel, 16/11/2026):
 *  - Puede cambiar el material aunque la programación ya esté publicada (al
 *    equipo eso le está congelado); queda marcado en la auditoría.
 *  - Si con esta carga la entrega queda COMPLETA y antes no lo estaba, sale el
 *    mismo correo de «entrega completa» que cuando la sube el equipo.
 *
 * Todo o nada en la validación: si un archivo no es del formato de lo que se
 * dijo que es, no se sube ninguno.
 */
const TIPOS_ENTREGA_FINAL = ['proyecto-final', 'one_pager', 'logo', 'modelo_financiero'] as const;
type TipoEntregaFinal = typeof TIPOS_ENTREGA_FINAL[number];
const REGLA_ENTREGA_FINAL: Record<TipoEntregaFinal, ReglaFormato> = {
  'proyecto-final': REGLAS.documentoPdf,
  one_pager: REGLAS.onePager,
  logo: REGLAS.logo,
  modelo_financiero: REGLAS.modeloFinanciero,
};
const NOMBRE_ENTREGA_FINAL: Record<TipoEntregaFinal, string> = {
  'proyecto-final': 'Business Plan',
  one_pager: 'Resumen · One Pager',
  logo: 'Logo',
  modelo_financiero: 'Modelo Financiero',
};
const COL_ASSET: Record<TipoAssetNaves, string> = {
  logo: 'logo_path', one_pager: 'one_pager_path', modelo_financiero: 'modelo_financiero_path',
};

/** El id del único proyecto no archivado del anteproyecto; null si hay ninguno o varios. */
async function unicoProyectoVigente(anteproyectoId: string): Promise<string | null> {
  const { data } = await supabaseAdmin.from('proyectos').select('id, estado_seleccion').eq('anteproyecto_id', anteproyectoId);
  const vigentes = ((data ?? []) as any[]).filter((p) => p.estado_seleccion !== 'archivado');
  return vigentes.length === 1 ? vigentes[0].id : null;
}

/** Cuántos proyectos tiene el anteproyecto (archivados incluidos). */
async function contarProyectos(anteproyectoId: string): Promise<number> {
  const { count } = await supabaseAdmin.from('proyectos').select('id', { count: 'exact', head: true }).eq('anteproyecto_id', anteproyectoId);
  return count ?? 0;
}

router.post('/equipos/:equipoId/entrega-final', uploadTrabajo.array('files', 4), async (req: AuthenticatedRequest, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (!files.length) return res.status(400).json({ error: 'NO_FILE', mensaje: 'No llegó ningún archivo.' });

  let tipos: unknown;
  try { tipos = JSON.parse(String(req.body?.tipos ?? '[]')); } catch { tipos = null; }
  if (!Array.isArray(tipos) || tipos.length !== files.length
    || !tipos.every((t) => (TIPOS_ENTREGA_FINAL as readonly string[]).includes(t))) {
    return res.status(400).json({ error: 'TIPOS_INVALIDOS', mensaje: 'Falta decir qué documento es cada archivo.' });
  }
  const lista = tipos as TipoEntregaFinal[];
  if (new Set(lista).size !== lista.length) {
    return res.status(400).json({ error: 'TIPO_REPETIDO', mensaje: 'Dos archivos quedaron como el mismo documento. Cada documento lleva un solo archivo.' });
  }

  // 1. Formatos (por contenido) de TODOS antes de subir nada.
  const formatos = files.map((f, i) => ({ f, tipo: lista[i], v: validarFormato(f, REGLA_ENTREGA_FINAL[lista[i]]) }));
  const malos = formatos.filter((x) => !x.v.ok);
  if (malos.length) {
    return res.status(400).json({
      error: 'FORMATO_INVALIDO',
      mensaje: malos.map((x) => `«${x.f.originalname}» no sirve como ${NOMBRE_ENTREGA_FINAL[x.tipo]}: debe ser ${REGLA_ENTREGA_FINAL[x.tipo].descripcion}.`).join(' '),
      archivos: malos.map((x) => ({ nombre: x.f.originalname, tipo: x.tipo })),
    });
  }

  // 2. Equipo, modalidad y proyecto definitivo.
  const { data: ant } = await supabaseAdmin
    .from('anteproyectos')
    .select('id, equipo_id, archivo_proyecto_final_path, equipos:equipos!inner ( id, nombre_equipo, cohorte_id, tipo_trabajo_grado, proyecto_definitivo_id )')
    .eq('equipo_id', req.params.equipoId)
    .maybeSingle();
  if (!ant) return res.status(404).json({ error: 'EQUIPO_SIN_ANTEPROYECTO', mensaje: 'Este equipo todavía no tiene anteproyecto.' });
  const eq = (ant as any).equipos ?? {};
  if (eq.tipo_trabajo_grado !== 'business_plan') {
    return res.status(400).json({ error: 'SOLO_BUSINESS_PLAN', mensaje: 'La entrega de cuatro documentos es solo de Business Plan. En caso y proyecto de investigación se carga únicamente el PDF.' });
  }
  let proyectoId = eq.proyecto_definitivo_id as string | null;
  if (!proyectoId && lista.some((t) => t !== 'proyecto-final')) {
    // Un equipo con UN solo proyecto lo tiene como definitivo al enviar el
    // anteproyecto (anteproyectos.ts). Si el anteproyecto nunca se envió (caso
    // Habitta, 16/11/2026: quedó en borrador), no hay definitivo y el material
    // no tenía dónde colgarse. En la carga del admin se aplica la misma regla:
    // el único proyecto queda como definitivo, y se deja rastro.
    let unico = await unicoProyectoVigente(ant.id);
    let creado = false;
    if (!unico && (await contarProyectos(ant.id)) === 0) {
      // Equipo sin ningún proyecto (p. ej. rehecho por el admin después del
      // plazo del anteproyecto, 17/11/2026): el admin carga todo por el
      // equipo, así que se crea el proyecto con el nombre que dé.
      const nombre = String(req.body?.nombre_proyecto ?? '').trim().slice(0, 200)
        || String(eq.nombre_equipo ?? '').trim() || 'Proyecto del equipo';
      const { data: nuevo, error: errNuevo } = await supabaseAdmin.from('proyectos')
        .insert({ anteproyecto_id: ant.id, posicion: 1, nombre, estado_seleccion: 'definitivo' })
        .select('id').single();
      if (errNuevo || !nuevo) {
        return res.status(500).json({ error: 'PROYECTO_NO_CREADO', mensaje: 'No se pudo crear el proyecto del equipo. Inténtalo de nuevo.', detail: errNuevo?.message });
      }
      unico = (nuevo as any).id as string;
      creado = true;
    }
    if (!unico) {
      return res.status(409).json({ error: 'ESPERA_PROYECTO_DEFINITIVO', mensaje: 'El equipo tiene varios proyectos y aún no se ha elegido el definitivo: el One Pager, el logo y el modelo financiero se cuelgan de él. Elige primero el proyecto definitivo.' });
    }
    const ahoraSel = new Date().toISOString();
    const rp = creado ? { error: null } : await supabaseAdmin.from('proyectos').update({ estado_seleccion: 'definitivo' }).eq('id', unico);
    const re = rp.error ? null : await supabaseAdmin.from('equipos')
      .update({ proyecto_definitivo_id: unico, fecha_seleccion_definitivo: ahoraSel }).eq('id', ant.equipo_id);
    if (rp.error || re?.error) {
      return res.status(500).json({ error: 'SELECCION_FALLIDA', mensaje: 'No se pudo marcar el proyecto del equipo como definitivo. Inténtalo de nuevo.', detail: (rp.error ?? re?.error)?.message });
    }
    await supabaseAdmin.from('auditoria').insert({
      actor_tipo: 'super_admin',
      actor_id: req.user?.profesorId ?? null,
      accion: 'ADMIN_SELECCION_DEFINITIVO',
      entidad_tipo: 'equipos',
      entidad_id: ant.equipo_id,
      detalles: { proyecto_id: unico, cohorte_id: eq.cohorte_id, motivo: creado ? 'proyecto_creado_en_carga_entrega_final' : 'unico_proyecto_en_carga_entrega_final' },
      timestamp: ahoraSel,
    }).then(() => { /* el rastro no debe tumbar la carga */ }, () => { /* idem */ });
    proyectoId = unico;
  }
  const publicada = eq.cohorte_id ? await programacionPublicadaAt(eq.cohorte_id) : null;
  const completaAntes = await entregaTrabajoGradoCompleta(ant.id);

  const { data: contenidoPrevio } = proyectoId
    ? await supabaseAdmin.from('proyecto_contenido').select('logo_path, one_pager_path, modelo_financiero_path').eq('proyecto_id', proyectoId).maybeSingle()
    : { data: null };

  // 3. Subir uno por uno. Si uno falla, los anteriores quedan (cada uno es
  //    completo por sí mismo) y se informa cuál falló.
  const resultados: { tipo: TipoEntregaFinal; nombre: string; ok: boolean; reemplazo?: boolean; error?: string }[] = [];
  const ahora = new Date().toISOString();
  for (const { f, tipo, v } of formatos) {
    const mime = (v as { ok: true; mime: string }).mime;
    try {
      let reemplazo: boolean;
      let size = f.size;
      if (tipo === 'proyecto-final') {
        reemplazo = !!(ant as any).archivo_proyecto_final_path;
        const subida = await uploadTrabajoGradoFile(ant.equipo_id, 'proyecto-final', f.buffer, mime, f.originalname || 'business-plan.pdf');
        size = subida.size;
        const { error } = await supabaseAdmin.from('anteproyectos').update({
          archivo_proyecto_final_path: subida.path,
          archivo_proyecto_final_mime: mime,
          archivo_proyecto_final_size_bytes: subida.size,
          archivo_proyecto_final_uploaded_at: ahora,
        }).eq('id', ant.id);
        if (error) throw new Error(error.message);
      } else {
        const previo = (contenidoPrevio as any)?.[COL_ASSET[tipo]] as string | null | undefined;
        reemplazo = !!previo;
        const { path } = await uploadAssetNaves(proyectoId!, tipo, f.buffer, mime);
        const { error } = await supabaseAdmin.from('proyecto_contenido')
          .upsert({ proyecto_id: proyectoId, [COL_ASSET[tipo]]: path, updated_at: ahora }, { onConflict: 'proyecto_id' });
        if (error) throw new Error(error.message);
        // Un logo .png reemplazado por un .jpg deja el viejo con otro nombre: se borra.
        if (previo && previo !== path) await deleteAssetNaves(previo).catch(() => { /* huérfano inofensivo */ });
      }
      resultados.push({ tipo, nombre: f.originalname, ok: true, reemplazo });
      await supabaseAdmin.from('auditoria').insert({
        actor_tipo: 'super_admin',
        actor_id: req.user?.profesorId ?? null,
        accion: 'ADMIN_CARGA_DOCUMENTO',
        entidad_tipo: 'anteproyectos',
        entidad_id: ant.id,
        detalles: {
          tipo, equipo: eq.nombre_equipo, cohorte_id: eq.cohorte_id, reemplazo, size_bytes: size,
          fuera_de_plazo: true, carga_multiple: true, programacion_publicada: !!publicada,
        },
        timestamp: ahora,
      }).then(() => { /* el rastro no debe tumbar la carga */ }, () => { /* idem */ });
    } catch (e: any) {
      resultados.push({ tipo, nombre: f.originalname, ok: false, error: e?.message ?? 'UPLOAD_FAILED' });
    }
  }

  // 4. ¿Quedó completa con esta carga? Entonces el correo al equipo (una vez).
  let correo = false;
  if (!completaAntes && resultados.some((r) => r.ok)) {
    try {
      if (await entregaTrabajoGradoCompleta(ant.id)) {
        correo = true;
        void notificarEntregaTrabajoGrado({ equipoId: ant.equipo_id, fechaIso: ahora })
          .catch((e) => console.error('[admin] aviso de entrega completa falló:', e?.message ?? e));
      }
    } catch (e: any) {
      console.error('[admin] no se pudo revisar si la entrega quedó completa:', e?.message ?? e);
    }
  }

  const fallos = resultados.filter((r) => !r.ok);
  res.status(fallos.length ? 500 : 201).json({
    ok: !fallos.length,
    equipo: eq.nombre_equipo,
    resultados,
    completa: completaAntes || correo,
    correo_entrega: correo,
    programacion_publicada: !!publicada,
    ...(fallos.length ? { error: 'CARGA_PARCIAL', mensaje: `No se pudo subir: ${fallos.map((r) => `${NOMBRE_ENTREGA_FINAL[r.tipo]} («${r.nombre}»)`).join(', ')}. Lo demás sí quedó. Inténtalo de nuevo con lo que falló.` } : {}),
  });
});

export default router;
