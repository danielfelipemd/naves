import { useState } from 'react';

// «Copiar enlace»: el mismo enlace de firma que va en el correo, para mandarlo
// por WhatsApp u otro medio cuando el firmante dice que no le llegó el correo
// (Daniel, 04/12/2026). El enlace es personal: solo sirve para las actas de
// esa persona.

async function copiar(texto: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(texto);
    return true;
  } catch {
    // Sin permiso de portapapeles (o navegador viejo): el método antiguo.
    try {
      const t = document.createElement('textarea');
      t.value = texto; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(t);
      return ok;
    } catch { return false; }
  }
}

export function CopiarEnlace({ enlace }: { enlace: string }) {
  const url = enlace.startsWith('http') ? enlace : `${window.location.origin}${enlace}`;
  const [estado, setEstado] = useState<'' | 'ok' | 'mostrar'>('');
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button type="button"
        onClick={async () => { setEstado((await copiar(url)) ? 'ok' : 'mostrar'); }}
        className="text-[10px] uppercase tracking-wider font-semibold text-inalde-red hover:text-inalde-red-hover whitespace-nowrap">
        {estado === 'ok' ? '✓ Enlace copiado' : '🔗 Copiar enlace'}
      </button>
      {/* Si el navegador no deja copiar, el enlace se muestra para copiarlo a mano. */}
      {estado === 'mostrar' && (
        <input readOnly value={url} onFocus={(e) => e.currentTarget.select()} autoFocus
          className="input-inalde !py-1 !text-xs w-72" aria-label="Enlace de firma" />
      )}
    </span>
  );
}
