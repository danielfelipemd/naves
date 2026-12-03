import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Header } from '../../components/inalde/Header';
import { api } from '../../lib/api';

// ── Cronograma del participante ───────────────────────────────────────────
// El backend (GET /cohortes/mi-cronograma) devuelve los 13 hitos de la cohorte
// del usuario autenticado: posicion + nombre + fecha.
//
// Un hito por línea, con el NOMBRE que escribe el administrador en cada cohorte
// (Cohortes → Editar) y su fecha, ordenados por fecha. Pedido de INALDE del
// 03/12/2026: las cohortes nuevas (desde la MBA FS 25-27, también el
// Intensivo) usan otra estructura de hitos, y los títulos fijos que vivían
// aquí —con los hitos 4-5, 7-8 y 12-13 agrupados y el 3 oculto— ya no
// correspondían. Los hitos sin fecha no se muestran.
type HitoDb = { posicion: number; nombre: string; fecha: string | null };

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

// Se parsea a mano para no depender de la zona horaria (new Date('YYYY-MM-DD')
// se interpreta en UTC y en Colombia (UTC-5) restaría un día).
function fechaTexto(s: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? `${+m[3]} ${MESES[+m[2] - 1]} ${m[1]}` : s;
}

/** Con fecha, de la más antigua a la más reciente; a igual fecha, por posición. */
function hitosParaMostrar(hitos: HitoDb[]): HitoDb[] {
  return hitos
    .filter((h) => !!h.fecha)
    .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || a.posicion - b.posicion);
}

export default function ConsultaCronograma() {
  const navigate = useNavigate();
  const [hitos, setHitos] = useState<HitoDb[]>([]);
  const [estado, setEstado] = useState<'cargando' | 'ok' | 'error'>('cargando');

  useEffect(() => {
    (async () => {
      try {
        const { data } = await api.get('/cohortes/mi-cronograma');
        setHitos(hitosParaMostrar((data?.hitos ?? []) as HitoDb[]));
        setEstado('ok');
      } catch {
        setEstado('error');
      }
    })();
  }, []);

  if (estado === 'cargando') {
    return (
      <>
        <Header />
        <main className="pt-36 text-center text-inalde-gray">Cargando cronograma…</main>
      </>
    );
  }

  return (
    <>
      <Header />
      <main className="pt-36 pb-16 px-4 sm:px-8">
        <div className="w-full bg-white rounded-lg shadow-inalde-card p-5 sm:p-10">
          <div className="border-b-[3px] border-inalde-red pb-5 mb-8">
            <p className="section-subtitle mb-2">Cronograma</p>
            <h1 className="section-title">Consulta Cronograma</h1>
            <p className="text-inalde-gray text-sm mt-3 leading-relaxed">
              Principales hitos del proceso NAVES, con las fechas clave de tu cohorte.
            </p>
          </div>

          {estado === 'error' && (
            <div className="rounded border-l-4 border-inalde-red bg-red-50 px-4 py-3 text-sm mb-6">
              No pudimos cargar el cronograma de tu cohorte. Inténtalo de nuevo más tarde.
            </div>
          )}
          {estado === 'ok' && hitos.length === 0 && (
            <div className="rounded border-l-4 border-inalde-gold bg-inalde-gold/10 px-4 py-3 text-sm mb-6">
              La coordinación todavía no ha publicado las fechas de tu cohorte.
            </div>
          )}

          {/* Línea de tiempo: riel vertical a la izquierda con puntos rojos. */}
          {hitos.length > 0 && (
            <ol className="relative">
              <div
                className="absolute left-[8px] top-2 bottom-2 w-0.5 bg-inalde-gray-light"
                aria-hidden="true"
              />
              {hitos.map((h) => (
                <li key={h.posicion} className="relative pl-10 pb-7 last:pb-0">
                  <span
                    className="absolute left-0 top-1 w-[18px] h-[18px] rounded-full bg-inalde-red ring-4 ring-white"
                    aria-hidden="true"
                  />
                  <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-4">
                    <span className="inline-block self-start text-inalde-red bg-inalde-red/[0.08] text-xs font-primary font-bold tracking-widest uppercase rounded px-3 py-1 whitespace-nowrap">
                      {fechaTexto(h.fecha as string)}
                    </span>
                    <h2 className="font-primary font-bold text-base sm:text-lg text-inalde-text mt-2 sm:mt-0">{h.nombre}</h2>
                  </div>
                </li>
              ))}
            </ol>
          )}

          <div className="mt-10 pt-6 border-t border-inalde-gray-light">
            <button onClick={() => navigate('/')} className="text-sm text-inalde-gray hover:text-inalde-text">
              ← Dashboard
            </button>
          </div>
        </div>
      </main>
    </>
  );
}
