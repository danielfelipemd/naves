import { useState } from 'react';
import { api } from '../../lib/api';
import { formatBackendError } from '../../lib/errors';
import { nombrePdfActa } from '../../lib/estadoPanelActas';

// PDF de UNA acta con sus firmas electrónicas: sello en la primera hoja y
// certificado de firmas con la verificación de integridad al final (Daniel,
// 04/12/2026). Lo arma el servidor: es el mismo documento que se archiva.

export async function descargarPdfActa(id: number | string, participante?: string | null) {
  const r = await api.get(`/actas/${id}/pdf`, { responseType: 'blob', timeout: 60000 });
  const url = URL.createObjectURL(r.data as Blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombrePdfActa(id, participante);
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  // Safari necesita el enlace vivo un momento después del clic.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Enlace compacto «PDF» para las filas del listado de actas. */
export function EnlacePdfActa({ id, participante, className = '' }: { id: number | string; participante?: string | null; className?: string }) {
  const [estado, setEstado] = useState<'' | 'bajando' | 'error'>('');
  return (
    <button type="button" disabled={estado === 'bajando'} title={estado === 'error' ? 'No se pudo generar el PDF' : 'Descargar el acta en PDF con sus firmas'}
      onClick={async () => {
        setEstado('bajando');
        try { await descargarPdfActa(id, participante); setEstado(''); } catch (e) { console.error(formatBackendError(e)); setEstado('error'); }
      }}
      className={`text-[10px] uppercase tracking-wider font-semibold text-inalde-gray hover:text-inalde-text disabled:opacity-50 ${className}`}>
      {estado === 'bajando' ? 'PDF…' : estado === 'error' ? '⚠️ PDF' : '📄 PDF'}
    </button>
  );
}
