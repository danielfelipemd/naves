// El nombre escrito convertido en imagen de firma, en letra pegada (Great
// Vibes, licencia OFL, en public/fonts). Así el acta siempre lleva un
// grafismo: INALDE devolvió actas firmadas en lote porque en la línea de firma
// no aparecía nada, y Daniel pidió letra pegada y más pequeña (04/12/2026).

export const FUENTE_FIRMA = "'Great Vibes', 'Brush Script MT', cursive";

/** Espera a que la letra de la firma esté cargada (si no, el lienzo usa otra). */
export async function cargarFuenteFirma(): Promise<void> {
  try { await document.fonts.load("48px 'Great Vibes'"); } catch { /* se usa la de respaldo */ }
}

export async function textoAImagenFirma(t: string): Promise<string> {
  await cargarFuenteFirma();
  const c = document.createElement('canvas');
  c.width = 600; c.height = 160;
  const ctx = c.getContext('2d')!;
  // Se achica la letra hasta que el nombre completo quepa en el lienzo.
  let tam = 64;
  do {
    ctx.font = `${tam}px ${FUENTE_FIRMA}`;
    if (ctx.measureText(t).width <= c.width - 40) break;
    tam -= 2;
  } while (tam > 20);
  ctx.fillStyle = '#1a1a1a';
  ctx.textBaseline = 'middle';
  ctx.fillText(t, 20, 84);
  return c.toDataURL('image/png');
}
