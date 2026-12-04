import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';

// Aviso al participante con el acta lista para firmar.
//
// Los participantes no encontraban dónde firmar (Daniel, 04/12/2026): «Mi acta»
// era la penúltima tarjeta del menú y siempre decía «se habilita cuando
// termina tu sustentación», también cuando ya estaba lista. Ahora, si puede
// firmar, lo primero que ve al entrar es este aviso con el botón para firmar.

export type EstadoMiActa = 'cargando' | 'por_firmar' | 'firmada' | 'no_disponible';

export function useEstadoMiActa(activo: boolean): EstadoMiActa {
  const [estado, setEstado] = useState<EstadoMiActa>('cargando');
  useEffect(() => {
    if (!activo) return;
    let vivo = true;
    api.get('/actas/mi-acta')
      .then((r) => {
        const d = r.data as { existe?: boolean; puede_firmar?: boolean; ya_firme?: boolean };
        if (!vivo) return;
        setEstado(d?.puede_firmar ? 'por_firmar' : d?.ya_firme ? 'firmada' : 'no_disponible');
      })
      .catch(() => { if (vivo) setEstado('no_disponible'); });
    return () => { vivo = false; };
  }, [activo]);
  return estado;
}

export function AvisoActaPendiente({ estado }: { estado: EstadoMiActa }) {
  if (estado !== 'por_firmar') return null;
  return (
    <Link to="/mi-acta"
      className="flex flex-col sm:flex-row sm:items-center gap-4 rounded-lg border-2 border-inalde-red bg-inalde-red/5 p-5 mb-8 hover:bg-inalde-red/10 transition">
      <div className="text-4xl" aria-hidden>✍️</div>
      <div className="flex-1">
        <p className="font-primary font-bold text-lg text-inalde-text">Tu acta está lista para firmar</p>
        <p className="text-sm text-inalde-gray">Revísala y fírmala aquí mismo. Toma menos de un minuto.</p>
      </div>
      <span className="btn-inalde-primary text-center whitespace-nowrap">Firmar ahora →</span>
    </Link>
  );
}
