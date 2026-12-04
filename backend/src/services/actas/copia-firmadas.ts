// Copia de las actas firmadas.
//
// Cuando un acta queda con TODAS sus firmas (estado 'completa'), el sistema
// manda sola una copia en PDF a los correos configurados para su modalidad.
// Lo pidió Daniel el 23/11/2026 para las actas de Caso (coordinación), y que el
// super admin pueda cambiar esos correos desde el panel de Actas.
//
// Los correos viven en config_sistema, clave 'actas_copia_firmadas'
// (sql/62_config_copia_actas.sql). Una modalidad sin correos no manda copia.

import { supabaseAdmin } from '../../db/supabase.js';
import { sendEmail, type EmailAttachment } from '../email.js';
import { buildActaPDF } from './pdf-acta.js';
import { normalizarAsistentes } from '../../lib/asistentes.js';

export const CLAVE_COPIAS = 'actas_copia_firmadas';
export const MODALIDADES = ['caso', 'business_plan', 'proyecto_investigacion'] as const;
export type ModalidadActa = (typeof MODALIDADES)[number];
export type CopiasConfig = Record<ModalidadActa, string[]>;

const ETIQUETA: Record<ModalidadActa, string> = {
  caso: 'Caso',
  business_plan: 'Business Plan',
  proyecto_investigacion: 'Proyecto de Investigación',
};

/** Máximo de correos por modalidad: evita que un error de pegado mande copias masivas. */
export const MAX_CORREOS = 10;
const RE_EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

const vacia = (): CopiasConfig => ({ caso: [], business_plan: [], proyecto_investigacion: [] });

/**
 * Valida y normaliza lo que manda el panel. Devuelve el error en español si
 * algún correo no sirve, para mostrarlo tal cual.
 */
export function normalizarCopias(entrada: unknown): { ok: true; valor: CopiasConfig } | { ok: false; mensaje: string } {
  const valor = vacia();
  const e = (entrada ?? {}) as Record<string, unknown>;
  for (const m of MODALIDADES) {
    const lista = e[m] ?? [];
    if (!Array.isArray(lista)) return { ok: false, mensaje: `${ETIQUETA[m]}: la lista de correos no es válida.` };
    const vistos = new Set<string>();
    for (const bruto of lista) {
      const correo = String(bruto ?? '').trim().toLowerCase();
      if (!correo) continue;
      if (!RE_EMAIL.test(correo)) return { ok: false, mensaje: `${ETIQUETA[m]}: «${correo}» no es un correo válido.` };
      // Una tilde o una ñ en el correo casi siempre es un error de tecleo y el
      // servidor de correo lo rechaza.
      if (/[^\x21-\x7e]/.test(correo)) return { ok: false, mensaje: `${ETIQUETA[m]}: «${correo}» tiene tildes o caracteres especiales. Escríbelo sin tildes.` };
      if (vistos.has(correo)) continue;
      vistos.add(correo);
      valor[m].push(correo);
    }
    if (valor[m].length > MAX_CORREOS) return { ok: false, mensaje: `${ETIQUETA[m]}: máximo ${MAX_CORREOS} correos.` };
  }
  return { ok: true, valor };
}

export { normalizarAsistentes, type AsistentePrograma } from '../../lib/asistentes.js';

export async function leerCopias(): Promise<CopiasConfig> {
  const { data } = await supabaseAdmin.from('config_sistema').select('valor').eq('clave', CLAVE_COPIAS).maybeSingle();
  const r = normalizarCopias((data as any)?.valor);
  return r.ok ? r.valor : vacia();
}

export async function guardarCopias(valor: CopiasConfig, por: string): Promise<{ error?: string }> {
  const { error } = await supabaseAdmin.from('config_sistema').upsert({
    clave: CLAVE_COPIAS, valor, actualizado_por: por, actualizado_en: new Date().toISOString(),
  });
  return error ? { error: error.message } : {};
}

// --- Copia automática: encendida o apagada -----------------------------
// Daniel, 04/12/2026: «se están enviando actas a la asistente de programa sin
// que yo lo haya ordenado». Al firmar en lote se completaron 11 actas y cada
// una salió sola. Desde entonces la copia automática está APAGADA salvo que el
// super admin la encienda en el panel; mientras tanto la copia sale solo con
// el botón «Enviar copia firmada» de cada acta.
export const CLAVE_COPIA_AUTO = 'actas_copia_auto';

export async function copiaAutomaticaActiva(): Promise<boolean> {
  const { data } = await supabaseAdmin.from('config_sistema').select('valor').eq('clave', CLAVE_COPIA_AUTO).maybeSingle();
  return (data as any)?.valor?.activa === true;
}

export async function guardarCopiaAutomatica(activa: boolean, por: string): Promise<{ error?: string }> {
  const { error } = await supabaseAdmin.from('config_sistema').upsert({
    clave: CLAVE_COPIA_AUTO, valor: { activa }, actualizado_por: por, actualizado_en: new Date().toISOString(),
  });
  return error ? { error: error.message } : {};
}

/** Lo que llaman las rutas cuando un acta se completa: solo manda si está encendida. */
export async function copiaAlCompletar(actaId: number | string): Promise<void> {
  try {
    if (!(await copiaAutomaticaActiva())) return;
    await enviarCopiaActaFirmada(actaId);
  } catch (e) {
    console.error('[actas.copia] fallo la copia automática del acta', actaId, e);
  }
}

type Enviar = (to: string, subject: string, html: string, adj?: EmailAttachment[]) => Promise<{ ok: boolean; reason?: string }>;

function plantilla(a: any, modalidad: string, etiqueta: string): string {
  const fila = (k: string, v: string | null | undefined) => v
    ? `<tr><td style="padding:4px 12px 4px 0;color:#6b6b6b">${k}</td><td style="padding:4px 0"><strong>${v}</strong></td></tr>` : '';
  return `
  <div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;max-width:560px;margin:0 auto">
    <div style="border-bottom:3px solid #e30613;padding-bottom:12px;margin-bottom:24px">
      <div style="font-weight:700;letter-spacing:1.5px;font-size:13px">INALDE BUSINESS SCHOOL</div>
      <div style="color:#6b6b6b;font-size:11px;text-transform:uppercase;letter-spacing:1px">Trabajo de grado · MBA</div>
    </div>
    <p style="font-size:14px;line-height:1.6">
      El acta de <strong>${modalidad}</strong> quedó con todas sus firmas. Se adjunta la copia en PDF.
    </p>
    <table style="font-size:14px;border-collapse:collapse;margin:16px 0">
      ${fila('Participante', a.nombre_participante)}
      ${fila('Proyecto', a.nombre_proyecto)}
      ${fila('Calificación', a.calificacion)}
      ${fila('Cohorte', etiqueta)}
    </table>
    <p style="font-size:12px;color:#6b6b6b;border-top:1px solid #e8e8e8;padding-top:12px;margin-top:24px">
      Firma electrónica conforme a la Ley 527 de 1999 y el Decreto 2364 de 2012.
    </p>
  </div>`;
}

/**
 * Manda la copia del acta si está completa y su modalidad tiene correos
 * configurados. Nunca lanza: la firma ya quedó guardada y un fallo de correo
 * no debe deshacerla ni romper la respuesta al firmante.
 */
/**
 * Las copias salen EN FILA y espaciadas, nunca en ráfaga.
 *
 * El 03/12/2026 la firma en lote completó 40 actas a la vez y salieron 80
 * correos con PDF en 4 minutos: Zoho bloqueó la cuenta de envío («550 5.4.6
 * Unusual sending activity detected») y desde ahí no salió ningún correo del
 * sistema, tampoco los de firma. Una sola fila para todo el proceso, con una
 * pausa entre correo y correo (COPIAS_INTERVALO_MS, 10 s por defecto).
 */
const INTERVALO_MS = Number(process.env.COPIAS_INTERVALO_MS ?? 10_000);
let fila: Promise<unknown> = Promise.resolve();
let ultimoEnvio = 0;
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function turnoDeEnvio(): Promise<void> {
  const falta = ultimoEnvio + INTERVALO_MS - Date.now();
  if (falta > 0) await esperar(falta);
  ultimoEnvio = Date.now();
}

/**
 * Pone un envío cualquiera en la MISMA fila de correos, espaciado igual que las
 * copias. Para lo que sale solo, sin que nadie esté esperando en pantalla:
 * avisos y recordatorios de firma al participante.
 */
export function enFilaDeCorreo<T>(fn: () => Promise<T>): Promise<T> {
  const p = fila.then(async () => { await turnoDeEnvio(); return fn(); });
  fila = p.catch(() => undefined);
  return p;
}

export function enviarCopiaActaFirmada(
  actaId: number | string,
  enviar: Enviar = sendEmail,
  soloA?: string[],
): Promise<{ enviada: string[]; fallida: string[]; omitida?: string }> {
  const p = fila.then(() => enviarCopiaAhora(actaId, enviar, soloA));
  fila = p.catch(() => undefined);
  return p;
}

async function enviarCopiaAhora(
  actaId: number | string,
  enviar: Enviar,
  soloA?: string[],
): Promise<{ enviada: string[]; fallida: string[]; omitida?: string }> {
  try {
    const { data: a } = await supabaseAdmin.from('acta').select('*').eq('id', actaId).maybeSingle();
    if (!a) return { enviada: [], fallida: [], omitida: 'NO_ENCONTRADA' };
    if ((a as any).estado !== 'completa') return { enviada: [], fallida: [], omitida: 'NO_COMPLETA' };
    const modalidad = (a as any).modalidad as ModalidadActa;
    const { data: coh } = await supabaseAdmin.from('cohortes')
      .select('etiqueta, asistentes_programa').eq('id', (a as any).cohorte_id).maybeSingle();

    // Quién recibe: la lista de la modalidad (para todas las cohortes) y las
    // asistentes de programa de ESTA cohorte. Un correo que esté en las dos
    // recibe una sola copia.
    const destinos: Array<{ email: string; origen: 'modalidad' | 'asistente' }> = [];
    const vistos = new Set<string>();
    for (const email of (await leerCopias())[modalidad] ?? []) {
      if (!vistos.has(email)) { vistos.add(email); destinos.push({ email, origen: 'modalidad' }); }
    }
    const asistentes = normalizarAsistentes((coh as any)?.asistentes_programa);
    for (const as of asistentes.ok ? asistentes.valor : []) {
      if (!vistos.has(as.email)) { vistos.add(as.email); destinos.push({ email: as.email, origen: 'asistente' }); }
    }
    // Reenvío de copias que fallaron: solo a esos correos, no a todos otra vez.
    if (soloA?.length) {
      const pedir = new Set(soloA.map((e) => e.toLowerCase()));
      for (let i = destinos.length - 1; i >= 0; i--) if (!pedir.has(destinos[i].email)) destinos.splice(i, 1);
    }
    if (!destinos.length) return { enviada: [], fallida: [], omitida: 'SIN_CORREOS' };

    const pdf = await buildActaPDF(a as any);
    const nombre = String((a as any).nombre_participante ?? actaId).normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '_');
    const etq = ETIQUETA[modalidad] ?? modalidad;
    const asunto = `Acta de ${etq} firmada — ${(a as any).nombre_participante ?? `Acta ${actaId}`}`;
    const html = plantilla(a, etq, (coh as any)?.etiqueta ?? '');
    const adjunto = [{ filename: `acta-${modalidad}-${nombre}.pdf`, content: pdf, contentType: 'application/pdf' }];

    const enviada: string[] = [];
    const fallida: string[] = [];
    // Uno por uno: si un buzón rechaza, los demás igual reciben su copia.
    for (const { email: dest, origen } of destinos) {
      await turnoDeEnvio();
      const r = await enviar(dest, asunto, html, adjunto);
      (r.ok ? enviada : fallida).push(dest);
      if (!r.ok) console.error('[actas.copia] no se pudo enviar la copia del acta', actaId, 'a', dest, r.reason);
      // Constancia en la base: el log del servidor se pierde al reiniciar.
      const { error: regErr } = await supabaseAdmin.from('acta_copias_enviadas').insert({
        acta_id: Number(actaId), cohorte_id: (a as any).cohorte_id ?? null,
        email: dest, origen, ok: r.ok, motivo: r.ok ? null : (r.reason ?? null),
      });
      if (regErr) console.error('[actas.copia] no se pudo registrar la copia del acta', actaId, regErr.message);
    }
    console.log('[actas.copia] acta', actaId, 'copia enviada a', enviada.join(', ') || '(nadie)');
    return { enviada, fallida };
  } catch (e) {
    console.error('[actas.copia] error con el acta', actaId, (e as Error).message);
    return { enviada: [], fallida: [], omitida: 'ERROR' };
  }
}
