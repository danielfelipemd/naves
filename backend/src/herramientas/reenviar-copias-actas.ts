// Reenvía las copias de actas completas que NO llegaron a algún destinatario.
//
// El 03/12/2026 Zoho bloqueó la cuenta de envío en medio de una ráfaga de
// copias y 30 no salieron (15 actas BP de la MBA INT 24-26). Esto mira, para
// cada acta completa desde la fecha dada, a quién debía llegarle la copia (lista
// por modalidad + asistentes de su cohorte) y a quién le llegó según
// acta_copias_enviadas, y manda solo las que faltan, en fila y espaciadas.
//
// Uso, dentro del contenedor del backend:
//   node dist/herramientas/reenviar-copias-actas.js [desde ISO] [--enviar]
// Sin --enviar solo lista lo que mandaría (no envía nada).

import { supabaseAdmin } from '../db/supabase.js';
import { enviarCopiaActaFirmada, leerCopias, normalizarAsistentes, type ModalidadActa } from '../services/actas/copia-firmadas.js';
import { sendEmail } from '../services/email.js';

async function main() {
  const desde = process.argv.find((a) => /^\d{4}-\d{2}-\d{2}/.test(a)) ?? '2026-12-03T22:20:00Z';
  const enviar = process.argv.includes('--enviar');

  const { data: actas } = await supabaseAdmin.from('acta')
    .select('id, cohorte_id, modalidad, nombre_participante, completa_en')
    .eq('estado', 'completa').gte('completa_en', desde).order('completa_en');
  const copias = await leerCopias();
  const asistentesDe = new Map<string, string[]>();

  let total = 0;
  for (const a of (actas ?? []) as any[]) {
    if (!asistentesDe.has(a.cohorte_id)) {
      const { data: c } = await supabaseAdmin.from('cohortes').select('asistentes_programa').eq('id', a.cohorte_id).maybeSingle();
      const r = normalizarAsistentes((c as any)?.asistentes_programa);
      asistentesDe.set(a.cohorte_id, r.ok ? r.valor.map((x) => x.email) : []);
    }
    const esperados = new Set([...(copias[a.modalidad as ModalidadActa] ?? []), ...(asistentesDe.get(a.cohorte_id) ?? [])]);
    const { data: hechas } = await supabaseAdmin.from('acta_copias_enviadas')
      .select('email').eq('acta_id', a.id).eq('ok', true);
    for (const h of (hechas ?? []) as any[]) esperados.delete(h.email);
    if (!esperados.size) continue;
    const faltan = [...esperados];
    total += faltan.length;
    console.log(`acta ${a.id} (${a.nombre_participante}): falta ${faltan.join(', ')}`);
    if (enviar) {
      const r = await enviarCopiaActaFirmada(a.id, sendEmail, faltan);
      console.log(`  → enviada a ${r.enviada.join(', ') || '(nadie)'}${r.fallida.length ? `; FALLÓ ${r.fallida.join(', ')}` : ''}`);
    }
  }
  console.log(`\n${enviar ? 'Reenviadas' : 'Por reenviar'}: ${total} copias.`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
