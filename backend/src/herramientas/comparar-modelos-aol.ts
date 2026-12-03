// Compara el calificador AoL con otro modelo contra lo que ya calificó Opus.
//
// Para decidir si se puede pasar AoL a un modelo más barato (Daniel, 03/12/2026:
// «se me hace muy costoso gastar más de 20 USD en eso»). Corre el pipeline con
// el modelo indicado sobre trabajos que ya tienen análisis guardado y muestra,
// trait por trait, la calificación guardada contra la nueva, más los tokens y
// lo que costó. NO escribe nada en la base: el análisis guardado no se toca.
//
// Uso, dentro del contenedor del backend (gasta saldo de la API: ~USD 0,1-0,3
// por trabajo con Sonnet 5.5):
//   node dist/herramientas/comparar-modelos-aol.js [modelo] [n | id1,id2,...]
//   node dist/herramientas/comparar-modelos-aol.js claude-sonnet-5-5 3

import { supabaseAdmin } from '../db/supabase.js';
import { downloadTrabajoGradoFile } from '../services/storage.js';
import { analizarBuffers } from '../services/aol/pipeline.js';
import type { UsoJuicio } from '../services/aol/juicio.js';

// USD por millón de tokens (entrada, salida). Lectura de caché ≈ 10 % de la entrada.
const PRECIOS: Record<string, { entrada: number; salida: number }> = {
  'claude-opus-4-8': { entrada: 5, salida: 25 },
  'claude-opus-5-5': { entrada: 4, salida: 20 },
  'claude-sonnet-5-5': { entrada: 2, salida: 10 },
  'claude-haiku-5-5': { entrada: 0.1, salida: 0.5 },
};

function costo(u: UsoJuicio): number {
  const p = PRECIOS[u.modelo];
  if (!p) return NaN;
  return (u.entrada * p.entrada + u.cache_escritura * p.entrada * 1.25
    + u.cache_lectura * p.entrada * 0.1 + u.salida * p.salida) / 1e6;
}

async function archivos(proyectoId: string): Promise<{ bp: Buffer; xlsx: Buffer } | null> {
  const { data: proy } = await supabaseAdmin.from('proyectos').select('anteproyecto_id').eq('id', proyectoId).maybeSingle();
  if (!(proy as any)?.anteproyecto_id) return null;
  const { data: ante } = await supabaseAdmin.from('anteproyectos')
    .select('archivo_proyecto_final_path').eq('id', (proy as any).anteproyecto_id).maybeSingle();
  const { data: cont } = await supabaseAdmin.from('proyecto_contenido')
    .select('modelo_financiero_path').eq('proyecto_id', proyectoId).maybeSingle();
  const bpPath = (ante as any)?.archivo_proyecto_final_path;
  const xlsxPath = (cont as any)?.modelo_financiero_path;
  if (!bpPath || !xlsxPath) return null;
  const [bp, xlsx] = await Promise.all([downloadTrabajoGradoFile(bpPath), downloadTrabajoGradoFile(xlsxPath)]);
  return { bp, xlsx };
}

async function main() {
  const modelo = process.argv[2] ?? 'claude-sonnet-5-5';
  const sel = process.argv[3] ?? '3';

  let q = supabaseAdmin.from('aol_analisis')
    .select('proyecto_plataforma_id, resultado, creado_en').eq('estado', 'sugerencia')
    .order('creado_en', { ascending: false });
  if (/^\d+$/.test(sel)) q = q.limit(40);
  else q = q.in('proyecto_plataforma_id', sel.split(','));
  const { data } = await q;
  // Trabajos calificados (no bloqueados por compuerta), uno por proyecto.
  const vistos = new Set<string>();
  const elegidos = ((data ?? []) as any[]).filter((a) => {
    if (!a.resultado?.traits || vistos.has(a.proyecto_plataforma_id)) return false;
    vistos.add(a.proyecto_plataforma_id);
    return true;
  }).slice(0, /^\d+$/.test(sel) ? Number(sel) : undefined);

  let total = 0;
  for (const a of elegidos) {
    const { data: p } = await supabaseAdmin.from('proyectos').select('nombre').eq('id', a.proyecto_plataforma_id).maybeSingle();
    const f = await archivos(a.proyecto_plataforma_id);
    if (!f) { console.log(`\n### ${(p as any)?.nombre}: sin archivos, se salta`); continue; }
    const usos: UsoJuicio[] = [];
    const out = await analizarBuffers(f.bp, f.xlsx, { modelo, onUso: (u) => usos.push(u) });
    const gastado = usos.reduce((s, u) => s + costo(u), 0);
    total += gastado;
    const antes = a.resultado;
    const ahora = out.resultado;
    console.log(`\n### ${(p as any)?.nombre} (${a.proyecto_plataforma_id})`);
    console.log(`trait | guardado | ${modelo}`);
    for (let t = 1; t <= 6; t++) {
      const x = antes.traits.find((y: any) => y.trait === t);
      const z = ahora?.traits?.find((y: any) => y.trait === t);
      console.log(`  ${t}   |    ${x?.puntaje ?? '-'}     |   ${z?.puntaje ?? '-'}${x && z && x.puntaje !== z.puntaje ? '   ← distinto' : ''}`);
    }
    console.log(`total ${antes.total}/18 (${antes.on_standard ? 'on' : 'below'}) → ${ahora?.total ?? '-'}/18 (${ahora ? (ahora.on_standard ? 'on' : 'below') : '-'})`);
    console.log(`citas rechazadas por R1: ${out.rechazados_r1.length}${out.rechazados_r1.length ? ' (' + out.rechazados_r1.join(', ') + ')' : ''}`);
    const alertas = (r: any) => [...(r?.modelo_financiero?.interna ?? []), ...(r?.modelo_financiero?.coherencia_bp ?? [])]
      .filter((c: any) => c.estado === 'ALERTA').length;
    console.log(`alertas del modelo financiero: ${alertas(antes)} → ${alertas(ahora)}`);
    console.log(`llamadas ${usos.length}, tokens ${JSON.stringify(usos.map(({ modelo: _m, ...r }) => r))}, costo ≈ USD ${gastado.toFixed(3)}`);
    console.log(`párrafo nuevo: ${ahora?.parrafo ?? '-'}`);
  }
  console.log(`\nTOTAL gastado en la comparación ≈ USD ${total.toFixed(2)} (${elegidos.length} trabajos, ${modelo})`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
