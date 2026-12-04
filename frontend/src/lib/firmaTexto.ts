// El nombre escrito convertido en imagen de firma (cursiva), para que el acta
// siempre lleve un grafismo. INALDE devolvió actas firmadas en lote porque en
// la línea de firma no aparecía nada: «siempre debe aparecer o el grafismo o
// el nombre» (Daniel, 04/12/2026).

export function textoAImagenFirma(t: string): string {
  const c = document.createElement('canvas');
  c.width = 600; c.height = 160;
  const ctx = c.getContext('2d')!;
  // Se achica la letra hasta que el nombre completo quepa en el lienzo.
  let tam = 54;
  do {
    ctx.font = `italic ${tam}px Georgia, serif`;
    if (ctx.measureText(t).width <= c.width - 40) break;
    tam -= 2;
  } while (tam > 20);
  ctx.fillStyle = '#1a1a1a';
  ctx.textBaseline = 'middle';
  ctx.fillText(t, 20, 80);
  return c.toDataURL('image/png');
}
