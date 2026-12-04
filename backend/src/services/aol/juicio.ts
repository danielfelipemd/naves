import { config } from '../../config.js';
import { supabaseAdmin } from '../../db/supabase.js';

// =====================================================================
// AoL §7.4 — Juicio (JUZGAR) con Claude, salida estructurada.
//
// El cerebro se lee SIEMPRE de cerebro_documento (R5), nunca hardcodeado, y se
// cachea (cache_control ephemeral): es idéntico entre trabajos de una tanda.
// La salida se fuerza a esquema con tool-use (forzado en los modelos 4.x;
// estricto en los 5.x, que no aceptan forzarlo) — equivalente de R3; junto
// con la verificación R1 (substring) hace imposible la evidencia inventada.
// =====================================================================

export interface Cerebro { version: string; calificador: string; aacsb: string; }

// R5: cargar el cerebro vigente de la base.
export async function cargarCerebro(): Promise<Cerebro> {
  const { data, error } = await supabaseAdmin
    .from('cerebro_documento').select('nombre, version, contenido_md').eq('vigente', true);
  if (error || !data?.length) throw new Error('Cerebro no disponible: ' + (error?.message ?? 'sin filas vigentes'));
  const doc = (n: string) => (data as any[]).find((d) => d.nombre === n);
  const cal = doc('cerebro-calificador-aol');
  const aacsb = doc('aacsb-2026-lenguaje-aol');
  if (!cal) throw new Error('Falta cerebro-calificador-aol vigente');
  return { version: cal.version, calificador: cal.contenido_md, aacsb: aacsb?.contenido_md ?? '' };
}

// Esquema de salida (§7.4). Se pasa como input_schema del tool forzado. El objeto
// `chequeo` se inlinea (sin $ref) por compatibilidad con la API de tools.
const CHEQUEO = {
  type: 'object', additionalProperties: false,
  required: ['chequeo', 'estado', 'evidencia', 'nota'],
  properties: {
    chequeo: { type: 'integer' },
    estado: { type: 'string', enum: ['OK', 'ALERTA', 'NO_VERIFICABLE'] },
    evidencia: { type: 'string' },
    nota: { type: 'string' },
  },
} as const;

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['traits', 'modelo_financiero', 'parrafo', 'total', 'on_standard'],
  properties: {
    traits: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['trait', 'puntaje', 'razon', 'evidencia', 'ubicacion', 'sugerencia', 'confianza'],
        properties: {
          trait: { type: 'integer', enum: [1, 2, 3, 4, 5, 6] },
          puntaje: { type: 'integer', enum: [1, 2, 3] },
          razon: { type: 'string' },
          evidencia: { type: 'string' },
          ubicacion: { type: 'string' },
          sugerencia: { type: 'string' },
          confianza: { type: 'string', enum: ['alta', 'media', 'baja'] },
        },
      },
    },
    modelo_financiero: {
      type: 'object', additionalProperties: false,
      required: ['interna', 'coherencia_bp'],
      properties: {
        interna: { type: 'array', items: CHEQUEO },
        coherencia_bp: { type: 'array', items: CHEQUEO },
      },
    },
    parrafo: { type: 'string' },
    total: { type: 'integer' },
    on_standard: { type: 'boolean' },
  },
} as const;

const HERRAMIENTA = 'entregar_calificacion';

export interface ResultadoJuicio {
  traits: Array<{ trait: number; puntaje: number; razon: string; evidencia: string; ubicacion: string; sugerencia: string; confianza: string }>;
  modelo_financiero: { interna: any[]; coherencia_bp: any[] };
  parrafo: string; total: number; on_standard: boolean;
}

/** Tokens de una llamada, para saber lo que cuesta cada trabajo. */
export interface UsoJuicio { modelo: string; entrada: number; cache_lectura: number; cache_escritura: number; salida: number }

export interface OpcionesJuicio {
  /** Modelo a usar en vez del configurado (comparación de modelos). */
  modelo?: string;
  /** Recibe el consumo de tokens de cada llamada. */
  onUso?: (u: UsoJuicio) => void;
  /** Indicación adicional para un reintento (p. ej. faltaba o se repetía un trait). */
  instruccionExtra?: string;
}

/**
 * Los modelos de la familia 4.x aceptan forzar la herramienta (tool_choice
 * «tool»). Desde Opus 5.5 / Sonnet 5.5 eso devuelve 400: se usa tool_choice
 * «auto» con la herramienta en modo estricto (el esquema se garantiza igual) y
 * la instrucción explícita de llamarla.
 */
function admiteToolForzado(modelo: string): boolean {
  return /^claude-(opus|sonnet|haiku)-4/.test(modelo);
}

export async function juzgar(
  cerebro: Cerebro,
  quick: unknown,
  paquetes: string,
  extractosExcel: string,
  reintentoCitas?: string[],
  opts: OpcionesJuicio = {},
): Promise<ResultadoJuicio> {
  if (!config.anthropic.apiKey) throw new Error('IA_NO_CONFIGURADA');
  const modelo = opts.modelo ?? config.anthropic.aolModel;
  const forzado = admiteToolForzado(modelo);

  // Todo lo que no cambia entre la primera pasada y el reintento: va cacheado.
  const extractos =
`Califique este trabajo NAVES siguiendo EXACTAMENTE el cerebro del sistema (documento del system prompt, versión ${cerebro.version}).

REGLAS INQUEBRANTABLES:
- Solo puede usar lo que está en los extractos de abajo. Si algo no está, dígalo y baje el puntaje. NUNCA invente citas: cada campo "evidencia" debe ser una cita textual copiada carácter a carácter de los extractos.
- La "sugerencia" es obligatoria si el puntaje es 1 o 2 (cadena vacía "" si es 3).
- El "parrafo" sigue las reglas de la sección 7 del cerebro (5-8 frases, los 6 traits en orden, alertas del modelo financiero, cierre con total/18 y on/below standard, calificación siempre "sugerida").
RESULTADO DEL QUICK SCREEN (determinístico, ya computado — no lo recalcule):
${JSON.stringify(quick)}

BUSINESS PLAN (guía por trait y texto de cada página con su número):
${paquetes}

EXTRACTOS DEL MODELO FINANCIERO (hoja!celda):
${extractosExcel}`;

  // Lo que cambia en el reintento R1 va aparte, después del bloque cacheado.
  const base = reintentoCitas?.length
    ? `SEGUNDA PASADA: estas evidencias NO se encontraron literalmente en los extractos y fueron rechazadas — rehágalas con una cita EXACTA del extracto o baje la confianza a "baja": ${reintentoCitas.join(', ')}.`
    : 'Califique ahora el trabajo.';
  const cola = opts.instruccionExtra ? `${base}\n\n${opts.instruccionExtra}` : base;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': config.anthropic.apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      // 5.x: si el modelo declina por política, la API reintenta sola en el
      // modelo de respaldo dentro de la misma llamada.
      ...(forzado ? {} : { 'anthropic-beta': 'server-side-fallback-2026-07-01' }),
    },
    body: JSON.stringify({
      model: modelo,
      max_tokens: 16000,
      // El cerebro va SIEMPRE en contexto (R5) y se cachea entre trabajos.
      system: [{ type: 'text', text: cerebro.calificador, cache_control: { type: 'ephemeral' } }],
      tools: [{
        name: HERRAMIENTA, description: 'Entrega la calificación estructurada del trabajo.', input_schema: SCHEMA,
        ...(forzado ? {} : { strict: true }),
      }],
      tool_choice: forzado ? { type: 'tool', name: HERRAMIENTA } : { type: 'auto' },
      ...(forzado ? {} : { output_config: { effort: config.anthropic.aolEffort }, fallbacks: 'default' }),
      // Los extractos (~40.000 tokens) van en un bloque cacheado: si R1 obliga
      // a rehacer citas, el reintento los lee de caché (10 % del precio) en vez
      // de pagarlos completos otra vez. Lo variable (la lista de citas
      // rechazadas) va después, en otro bloque.
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: extractos, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: forzado ? cola
            : `${cola}\n\nEntregue la calificación llamando a la herramienta ${HERRAMIENTA}; no responda en texto.` },
        ],
      }],
    }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`IA_ERROR ${resp.status}: ${body.slice(0, 300)}`);
  }
  const data = (await resp.json()) as any;
  const u = data?.usage ?? {};
  const uso: UsoJuicio = {
    modelo, entrada: u.input_tokens ?? 0, cache_lectura: u.cache_read_input_tokens ?? 0,
    cache_escritura: u.cache_creation_input_tokens ?? 0, salida: u.output_tokens ?? 0,
  };
  // El consumo queda en el log: es lo que permite saber cuánto cuesta calificar.
  console.log('[aol.juicio] tokens', JSON.stringify(uso));
  opts.onUso?.(uso);
  if (data?.stop_reason === 'refusal') throw new Error('Modelo declinó la solicitud');
  const bloque = (data?.content ?? []).find((b: any) => b.type === 'tool_use' && b.name === HERRAMIENTA);
  if (!bloque?.input) throw new Error('IA_RESPUESTA_VACIA');
  return bloque.input as ResultadoJuicio;
}
