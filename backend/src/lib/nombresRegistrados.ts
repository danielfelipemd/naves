// Nombre completo de una persona registrada (profesor, director, panelista).
//
// En las actas, el profesor, el director y los jurados se pueden escribir a
// mano («Editar datos» del super admin, microformulario del director). El
// nombre escrito queda en el acta Y dentro de la firma sellada, así que un
// nombre incompleto o sin tildes sale firmado así para siempre: el 24/11/2026
// se escribió «Javier Tovar» en el acta 116 y las otras 23 decían «Javier Tovar
// Márquez»; el acta 60 quedó con «Vicaria» sin tilde.
//
// Si lo escrito corresponde a UNA sola persona registrada (mismo nombre sin
// importar tildes ni mayúsculas, o sus palabras en orden dentro del nombre
// completo y empezando igual), se usa el nombre registrado. Si no corresponde a
// nadie o es ambiguo, se deja tal cual: puede ser alguien externo.

export function normalizarNombre(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLocaleLowerCase('es').replace(/\s+/g, ' ').trim();
}

/** ¿Las palabras de `corto` aparecen en orden dentro de `largo`, empezando por la primera? */
function contenidoEnOrden(corto: string[], largo: string[]): boolean {
  if (!corto.length || corto[0] !== largo[0]) return false;
  let j = 0;
  for (const w of largo) if (j < corto.length && w === corto[j]) j++;
  return j === corto.length;
}

export function nombreCanonico(escrito: string, registrados: string[]): string {
  const limpio = escrito.replace(/\s+/g, ' ').trim();
  if (!limpio) return limpio;
  const n = normalizarNombre(limpio);
  const unicos = [...new Set(registrados.map((r) => r?.replace(/\s+/g, ' ').trim()).filter(Boolean))];

  const exactos = [...new Set(unicos.filter((r) => normalizarNombre(r) === n))];
  if (exactos.length === 1) return exactos[0];
  if (exactos.length > 1) return exactos.includes(limpio) ? limpio : exactos[0];

  const palabras = n.split(' ');
  if (palabras.length < 2) return limpio; // «Javier» solo no identifica a nadie
  const candidatos = unicos.filter((r) => contenidoEnOrden(palabras, normalizarNombre(r).split(' ')));
  const porNombre = new Set(candidatos.map(normalizarNombre));
  return porNombre.size === 1 ? candidatos[0] : limpio;
}
