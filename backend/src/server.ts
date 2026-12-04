import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { ipCliente } from './lib/ip-cliente.js';
import { elegirConexionSupabase } from './db/supabase.js';
import multer from 'multer';
import { config } from './config.js';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import ciiuRouter from './routes/ciiu.js';
import adminRouter from './routes/admin.js';
import sabanaRouter from './routes/sabana.js';
import equiposRouter from './routes/equipos.js';
import participantesRouter from './routes/participantes.js';
import anteproyectosRouter from './routes/anteproyectos.js';
import panelistasRouter from './routes/panelistas.js';
import panelistasEnlaceRouter from './routes/panelistas-enlace.js';
import panelistasAccesoRouter from './routes/panelistas-acceso.js';
import programacionEnlacesRouter from './routes/programacion-enlaces.js';
import programacionRouter from './routes/programacion.js';
import programacionInternaRouter from './routes/programacion-interna.js';
import proyectosDbRouter from './routes/proyectos-db.js';
import notificacionesRouter from './routes/notificaciones.js';
import trabajosGradoRouter from './routes/trabajos-grado.js';
import archivosProxyRouter from './routes/archivos-proxy.js';
import seleccionRouter from './routes/seleccion.js';
import rolesRouter from './routes/roles.js';
import cohortesRouter from './routes/cohortes.js';
import directoresRouter from './routes/directores.js';
import profesorConsultaRouter from './routes/profesor-consulta.js';
import trabajosSectorRouter from './routes/trabajos-sector.js';
import actasRouter, { enviarRecordatoriosDeFirma } from './routes/actas.js';
import dashboardControlRouter from './routes/dashboard-control.js';
import aolRouter from './routes/aol.js';
import sectoresRouter from './routes/sectores.js';

// === Red de seguridad del proceso ==========================================
// Operaciones best-effort (notificaciones por correo, updates fire-and-forget a
// Supabase) pueden RECHAZAR ante un blip de red. Sin estos handlers, una promesa
// rechazada sin catch mata el proceso Node (comportamiento por defecto >=15) y
// tumba TODO el backend (502 hasta que el contenedor reinicia). Logueamos el
// problema y mantenemos el proceso vivo en vez de caer en un crash-loop.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const app = express();

// Detrás hay tres saltos (Cloudflare → Traefik → nginx). La IP real NO sale de
// req.ip sino de lib/ip-cliente.ts, que lee CF-Connecting-IP.
app.set('trust proxy', 1);

app.use(helmet());
app.use(cors({
  origin: config.cors.origins.length ? config.cors.origins : true,
  credentials: true,
  // Los listados paginados (p. ej. /admin/auditoria) mandan el total en una
  // cabecera; sin exponerla, un frontend en otro origen no podría leerla.
  exposedHeaders: ['X-Total-Count', 'X-Pagina', 'X-Actas', 'X-Filas'],
}));
app.use(express.json({ limit: '1mb' }));
app.use(morgan('combined'));

// Límites de intentos, POR PERSONA (IP real, ver lib/ip-cliente.ts) y solo en
// las rutas públicas: las que exigen sesión ya están protegidas por el token.
// Los topes asumen una cohorte entera entrando desde la MISMA red del campus
// (una sola IP pública para ~90 personas): un tope menor que la cohorte la deja
// fuera a mitad de clase.
// - verificar-cedula: el login solo la llama cuando la clave falla, para decir
//   si la cédula no está inscrita. Es la que deja averiguar nombres por cédula.
// - recovery y recovery/confirm: envían correos y cambian claves.
// - ciiu/listar: catálogo público, se pide una vez por pantalla.
const HORA = 60 * 60 * 1000;
const porPersona = { windowMs: HORA, keyGenerator: (req: express.Request) => ipCliente(req) ?? 'sin-ip' };
const cedulaLimiter = rateLimit({ ...porPersona, max: 200 });
const recoveryLimiter = rateLimit({ ...porPersona, max: 100 });
const ciiuLimiter = rateLimit({ ...porPersona, max: 5000 });

// Health: montado en '/' y tambien bajo '/api'. El '/api' importa porque el
// proxy solo enruta /api/* al backend (en '/' contesta el frontend con su HTML),
// y va ANTES del catch-all `app.use('/api', seleccionRouter)`, que aplica
// requireAuth global y devolvia MISSING_BEARER a los sondeos de monitoreo.
app.use('/', healthRouter);
app.use('/api', healthRouter);
// Proxy publico (auth via token efimero en query string) — antes de cualquier
// router con requireAuth para que no se aplique el middleware global de auth.
app.use('/api/archivos', archivosProxyRouter);
// La vista de trabajos por sector tiene una ruta PÚBLICA (/publico/:cohorteId,
// protegida por clave, no por sesión). Debe montarse ANTES del catch-all
// '/api' de seleccionRouter (que aplica requireAuth global); si no, un visitante
// sin sesión recibe MISSING_BEARER aunque tenga la clave. Sus rutas /admin/*
// llevan su propio requireAuth+super_admin.
app.use('/api/trabajos-sector', trabajosSectorRouter);
// Actas: el microformulario de jurados (/micro/:token) es PÚBLICO (sin login),
// por eso el router va antes del catch-all '/api' de seleccionRouter (que aplica
// requireAuth global). Sus rutas de administración llevan su propio auth.
app.use('/api/actas', actasRouter);
// Catálogo de sectores: rutas con su propio requireAuth (y super_admin en /admin).
app.use('/api/sectores', sectoresRouter);
app.use('/api/auth/verificar-cedula', cedulaLimiter);
app.use('/api/auth/recovery', recoveryLimiter); // incluye /recovery/confirm
app.use('/api/auth', authRouter);
app.use('/api/ciiu', ciiuLimiter, ciiuRouter);
app.use('/api/admin', adminRouter);
app.use('/api/sabana', sabanaRouter);
app.use('/api/equipos', equiposRouter);
app.use('/api/participantes', participantesRouter);
app.use('/api/anteproyectos', anteproyectosRouter);
app.use('/api/panelistas', panelistasRouter);
// Enlace compartido de panelistas (sql/55): parte pública sin sesión + admin.
app.use('/api/panelistas-enlace', panelistasEnlaceRouter);
// Acceso por enlace mágico de la asistente al panel de Panelistas (sql/57).
app.use('/api/panelistas-acceso', panelistasAccesoRouter);
// Enlaces mágicos de la programación por público (sql/58).
app.use('/api/programacion-enlaces', programacionEnlacesRouter);
app.use('/api/programacion', programacionRouter);
app.use('/api/programacion-interna', programacionInternaRouter);
app.use('/api/proyectos-db', proyectosDbRouter);
app.use('/api/notificaciones', notificacionesRouter);
app.use('/api/anteproyectos', trabajosGradoRouter);
app.use('/api', seleccionRouter); // monta /equipos/:id/marcar-reunion-1, /equipos/:id/seleccionar-proyecto-definitivo, /proyectos/:id/solicitar-desarchivar, /admin/solicitudes-desarchivado/:id/(aprobar|rechazar)
app.use('/api/admin/roles', rolesRouter);
app.use('/api/cohortes', cohortesRouter);
app.use('/api/directores', directoresRouter);
app.use('/api/profesor-consulta', profesorConsultaRouter);
app.use('/api/dashboard-control', dashboardControlRouter);
app.use('/api/aol', aolRouter);

// 404 + error handlers
app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Errores de subida (multer). Sin esto caian en el 500 generico y el usuario
  // veia "problema del lado del servidor" al mandar un PDF grande, en vez de
  // enterarse de que el archivo pesa demasiado.
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      // El tope depende del endpoint (25 MB los trabajos de grado, 5-8 MB los
      // Excel y assets), asi que el mensaje NO puede citar una cifra fija.
      return res.status(413).json({
        error: 'FILE_TOO_LARGE',
        mensaje: 'El archivo pesa más de lo permitido para esta carga. Comprímelo o divídelo e inténtalo de nuevo.',
      });
    }
    return res.status(400).json({ error: 'UPLOAD_ERROR', mensaje: `No pudimos recibir el archivo (${err.code}).` });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'INTERNAL', message: err.message });
});

// Antes de abrir el puerto se decide por dónde hablar con Supabase (red interna
// o dominio público): así ninguna petición sale con una conexión sin probar.
elegirConexionSupabase().finally(() => {
  app.listen(config.port, () => {
    console.log(`naves-backend listening on :${config.port} (${config.nodeEnv}) — Supabase por la red ${config.supabase.via}`);
  });
  // Recordatorios de firma al participante (routes/actas.ts): cada hora; el
  // primero 10 min después de arrancar, para no sumar correos a un despliegue.
  // ACTAS_RECORDATORIOS=off los apaga.
  if (process.env.ACTAS_RECORDATORIOS !== 'off') {
    const revisar = () => { enviarRecordatoriosDeFirma().catch((e) => console.error('[actas.recordatorios]', e?.message ?? e)); };
    setTimeout(revisar, 10 * 60 * 1000);
    setInterval(revisar, 60 * 60 * 1000);
  }
});
