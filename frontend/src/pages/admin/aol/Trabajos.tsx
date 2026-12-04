import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, enSegundoPlano } from '../../../lib/api';
import { ThOrden, useOrdenTabla } from '../../../lib/useOrdenTabla';
import { avisar, confirmar } from '../../../components/inalde/Dialogos';
import { textoError } from './utilidades';

// AoL — Fase 2: pantalla "Trabajos por calificar" (§6). Lista los Business Plan
// definitivos de la cohorte con estado de entrega (4 archivos), análisis IA y AoL.

interface Entrega { bp: boolean; one_pager: boolean; logo: boolean; modelo: boolean; }
interface Trabajo {
  proyecto_id: string;
  proyecto: string;
  integrantes: string;
  entrega: Entrega;
  completa: boolean;
  estado_analisis: 'sin_entrega' | 'sin_analizar' | 'analizando' | 'error' | 'bloqueado' | 'revisar' | 'sugerencia';
  error_analisis: string | null;
  estado_aol: 'pendiente' | 'calificado';
}
interface Data { cohorte_id: string; etiqueta: string; por_calificar: number; por_analizar: number; trabajos: Trabajo[]; }
interface TrabajoLote { proyecto_id: string; proyecto: string }
interface EstadoLote {
  estado: 'procesando' | 'terminado' | 'detenido' | 'inactivo';
  total?: number;
  hechos?: number;
  analizados?: number;
  bloqueados?: number;
  errores?: Array<TrabajoLote & { error: string }>;
  en_curso?: TrabajoLote[];
  motivo?: string | null;
}

// Cada cuánto se pregunta por el avance del lote (cada análisis tarda 1-2 min).
const SONDEO_MS = 5000;

const ESTADO_ANALISIS: Record<Trabajo['estado_analisis'], { texto: string; clase: string }> = {
  sin_entrega: { texto: 'Falta entrega', clase: 'text-inalde-gray' },
  sin_analizar: { texto: 'Sin analizar', clase: 'font-semibold text-inalde-gold' },
  analizando: { texto: 'Analizando…', clase: 'font-semibold text-inalde-blue' },
  error: { texto: 'Falló el análisis', clase: 'font-semibold text-inalde-red' },
  bloqueado: { texto: 'Compuerta bloqueante', clase: 'font-semibold text-inalde-red' },
  revisar: { texto: '⚠ Revisar', clase: 'font-semibold text-inalde-red' },
  sugerencia: { texto: 'Sugerencia lista', clase: 'font-semibold text-inalde-blue' },
};
interface Cohorte { id: string; etiqueta: string; activa: boolean; }

const TABS = [
  { to: '/admin/aol', label: 'Trabajos', activo: true },
  { to: '/admin/aol/dashboard', label: 'Dashboard', activo: false },
  { to: '/admin/aol/export', label: 'Export AACSB', activo: false },
];

function chipEntrega(ok: boolean, label: string) {
  return (
    <span className={`inline-block text-[9px] uppercase tracking-wider font-semibold px-1.5 py-0.5 rounded mr-1 mb-1 ${
      ok ? 'bg-green-100 text-green-800' : 'bg-inalde-gray-bg text-inalde-gray line-through'
    }`}>{label}</span>
  );
}

export default function AolTrabajos() {
  const [cohortes, setCohortes] = useState<Cohorte[]>([]);
  const [cohorte, setCohorte] = useState('');
  const [data, setData] = useState<Data | null>(null);
  const orden = useOrdenTabla();
  const [loading, setLoading] = useState(false);
  const [lote, setLote] = useState<EstadoLote | null>(null);
  const [interrumpido, setInterrumpido] = useState(false);
  const [lanzando, setLanzando] = useState(false);
  const hechosVistos = useRef(-1);

  const recargarTrabajos = useCallback(async (id: string) => {
    try { const r = await api.get('/aol/trabajos', { params: { cohorte_id: id }, ...enSegundoPlano }); setData(r.data); }
    catch { /* el sondeo lo reintenta */ }
  }, []);

  useEffect(() => { (async () => {
    try {
      const r = await api.get('/admin/cohortes');
      const activas = (r.data as Cohorte[]).filter((c) => c.activa);
      setCohortes(activas);
      if (activas[0]) setCohorte(activas[0].id);
    } catch { /* noop */ }
  })(); }, []);

  useEffect(() => { if (!cohorte) return; (async () => {
    setLoading(true); setData(null); setLote(null); setInterrumpido(false); hechosVistos.current = -1;
    try {
      const [r, l] = await Promise.all([
        api.get('/aol/trabajos', { params: { cohorte_id: cohorte } }),
        api.get(`/aol/analizar-cohorte/${cohorte}/estado`),
      ]);
      setData(r.data);
      // Si hay un lote en curso (se recargó la página a mitad), se sigue mostrando.
      if ((l.data as EstadoLote).estado === 'procesando') setLote(l.data);
    }
    catch { /* noop */ }
    finally { setLoading(false); }
  })(); }, [cohorte]);

  // Sondeo del lote mientras está en curso. Va en segundo plano: no cuenta como
  // actividad de la persona (la sesión se cierra tras 1 h sin actividad real).
  const enCurso = lote?.estado === 'procesando';
  useEffect(() => {
    if (!enCurso || !cohorte) return;
    let vivo = true;
    const t = setInterval(async () => {
      try {
        const { data: l } = await api.get(`/aol/analizar-cohorte/${cohorte}/estado`, enSegundoPlano);
        if (!vivo) return;
        if ((l as EstadoLote).estado === 'inactivo') {
          // El servidor se reinició (p. ej., una actualización) y perdió el lote.
          setLote(null); setInterrumpido(true);
          await recargarTrabajos(cohorte);
          return;
        }
        setLote(l);
        if (l.hechos !== hechosVistos.current) { hechosVistos.current = l.hechos ?? 0; await recargarTrabajos(cohorte); }
      } catch { /* un fallo de red no corta el sondeo */ }
    }, SONDEO_MS);
    return () => { vivo = false; clearInterval(t); };
  }, [enCurso, cohorte, recargarTrabajos]);

  async function analizarTodos() {
    if (!data || !data.por_analizar) return;
    const n = data.por_analizar;
    const ok = await confirmar({
      titulo: 'Analizar todos',
      mensaje: `Se ${n === 1 ? 'analizará 1 trabajo' : `analizarán ${n} trabajos`}: los que tienen la entrega completa, no tienen análisis y no están calificados. Cada análisis tarda 1 o 2 minutos y se hacen de dos en dos.`,
      aceptar: 'Analizar',
    });
    if (!ok) return;
    setLanzando(true); setInterrumpido(false);
    try {
      const { data: l } = await api.post(`/aol/analizar-cohorte/${cohorte}`, {});
      setLote(l); hechosVistos.current = -1;
      await recargarTrabajos(cohorte);
    } catch (e: any) {
      await avisar({ titulo: 'No se pudo empezar', mensaje: textoError(e?.response?.data?.mensaje ?? e?.response?.data?.error ?? 'ANALISIS_FALLO') });
    } finally { setLanzando(false); }
  }

  return (
    <>
      <div className="border-b-[3px] border-inalde-red pb-5 mb-6">
        <p className="section-subtitle mb-2">Assurance of Learning</p>
        <h1 className="section-title">Trabajos por calificar</h1>
        <p className="text-sm text-inalde-gray mt-2">Medición del <strong>competency goal Entrepreneurship</strong> (direct measure) sobre los Business Plan definitivos de la cohorte.</p>
      </div>

      {/* Pestañas del módulo (las siguientes llegan en su fase) */}
      <div className="flex gap-1 mb-6 border-b border-inalde-gray-light">
        {TABS.map((t) => (
          <Link key={t.to} to={t.to}
            className={`px-4 py-2 text-sm font-primary font-semibold border-b-2 -mb-px ${
              t.activo ? 'border-inalde-red text-inalde-red' : 'border-transparent text-inalde-gray/60 hover:text-inalde-gray'
            }`}>
            {t.label}
          </Link>
        ))}
      </div>

      <div className="flex flex-wrap items-end gap-3 mb-6">
        <div className="max-w-xs flex-1">
          <label className="block font-primary font-semibold text-xs tracking-wider uppercase text-inalde-gray mb-1">Cohorte activa</label>
          <select value={cohorte} onChange={(e) => setCohorte(e.target.value)} className="input-inalde">
            {cohortes.map((c) => <option key={c.id} value={c.id}>{c.etiqueta}</option>)}
          </select>
        </div>
        {data && (
          <span className="text-sm text-inalde-gray">
            <strong className="text-inalde-red text-lg">{data.por_calificar}</strong> por calificar · {data.trabajos.length} trabajos
          </span>
        )}
        {data && (
          <button type="button" className="btn-inalde-primary ml-auto" onClick={analizarTodos}
            disabled={lanzando || enCurso || !data.por_analizar}
            title={data.por_analizar ? undefined : 'No hay trabajos con la entrega completa, sin análisis y sin calificar.'}>
            {enCurso ? 'Analizando…' : `Analizar todos (${data.por_analizar})`}
          </button>
        )}
      </div>

      {lote && lote.estado !== 'inactivo' && (
        <div className={`mb-6 border-l-4 px-4 py-3 bg-white ${lote.estado === 'detenido' ? 'border-inalde-red' : 'border-inalde-blue'}`} role="status" aria-live="polite">
          {enCurso ? (
            <>
              <p className="font-primary font-semibold text-sm text-inalde-text">Analizados {lote.hechos ?? 0} de {lote.total ?? 0}</p>
              <div className="h-2 bg-inalde-gray-bg rounded mt-2 overflow-hidden" aria-hidden>
                <div className="h-full bg-inalde-blue transition-[width] duration-500"
                  style={{ width: `${lote.total ? Math.round(((lote.hechos ?? 0) / lote.total) * 100) : 0}%` }} />
              </div>
              {!!lote.en_curso?.length && (
                <p className="text-xs text-inalde-gray mt-2">En curso: {lote.en_curso.map((t) => t.proyecto).join(' · ')}</p>
              )}
              <p className="text-[11px] text-inalde-gray mt-1">Puede salir de esta pantalla: el análisis sigue en el servidor.</p>
            </>
          ) : (
            <p className="font-primary font-semibold text-sm text-inalde-text">
              {lote.estado === 'detenido' ? 'Se detuvo el análisis' : 'Análisis terminado'}: {lote.analizados ?? 0} con sugerencia
              {' · '}{lote.bloqueados ?? 0} con compuerta bloqueante{' · '}{lote.errores?.length ?? 0} con error
              {lote.total ? ` (de ${lote.total})` : ''}.
            </p>
          )}
          {lote.estado === 'detenido' && lote.motivo && <p className="text-xs text-inalde-red mt-1">{textoError(lote.motivo)}</p>}
          {!!lote.errores?.length && (
            <ul className="text-xs text-inalde-gray mt-2 list-disc pl-5 space-y-0.5">
              {lote.errores.map((e) => <li key={e.proyecto_id}><strong>{e.proyecto}:</strong> {textoError(e.error)}</li>)}
            </ul>
          )}
        </div>
      )}
      {interrumpido && (
        <div className="mb-6 border-l-4 border-inalde-gold px-4 py-3 bg-white" role="status">
          <p className="text-sm text-inalde-text">El análisis se interrumpió porque el servidor se reinició. Lo ya analizado quedó guardado; pulse «Analizar todos» para seguir con lo que falta.</p>
        </div>
      )}

      {loading && <p className="text-inalde-gray text-sm">Cargando…</p>}
      {data && data.trabajos.length === 0 && !loading && (
        <p className="text-inalde-gray text-sm">Esta cohorte aún no tiene Business Plan definitivos entregados.</p>
      )}

      {data && data.trabajos.length > 0 && (
        <div className="overflow-auto max-h-[72vh]">
          <table className="w-full min-w-[860px] border-collapse bg-white">
            <thead>
              <tr className="bg-inalde-text text-white">
                <ThOrden orden={orden} campo="proyecto" variante="oscuro">Proyecto</ThOrden>
                <ThOrden orden={orden} campo="integrantes" variante="oscuro">Integrantes</ThOrden>
                <ThOrden orden={orden} campo="entrega" variante="oscuro">Entrega</ThOrden>
                <ThOrden orden={orden} campo="analisis" variante="oscuro">Análisis IA</ThOrden>
                <ThOrden orden={orden} campo="aol" variante="oscuro">AoL</ThOrden>
                <th className="px-3 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {orden.ordenar(data.trabajos, {
                proyecto: (t) => t.proyecto,
                integrantes: (t) => t.integrantes,
                entrega: (t) => [t.entrega.bp, t.entrega.one_pager, t.entrega.logo, t.entrega.modelo].filter(Boolean).length,
                analisis: (t) => t.estado_analisis,
                aol: (t) => t.estado_aol,
              }).map((t) => (
                <tr key={t.proyecto_id} className="border-b border-inalde-gray-light align-top">
                  <td className="px-3 py-3 font-primary font-bold text-sm text-inalde-text">{t.proyecto}</td>
                  <td className="px-3 py-3 text-[0.8rem] text-inalde-gray max-w-[240px]">{t.integrantes || '—'}</td>
                  <td className="px-3 py-3">
                    {chipEntrega(t.entrega.bp, 'BP')}
                    {chipEntrega(t.entrega.one_pager, 'One-pager')}
                    {chipEntrega(t.entrega.logo, 'Logo')}
                    {chipEntrega(t.entrega.modelo, 'Modelo $')}
                  </td>
                  <td className="px-3 py-3">
                    <span className={`text-[10px] uppercase tracking-wider ${ESTADO_ANALISIS[t.estado_analisis]?.clase ?? 'text-inalde-gray'}`}>
                      {ESTADO_ANALISIS[t.estado_analisis]?.texto ?? t.estado_analisis}
                    </span>
                    {t.estado_analisis === 'error' && t.error_analisis && (
                      <p className="text-[11px] text-inalde-gray mt-1 max-w-[220px]">{textoError(t.error_analisis)}</p>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {t.estado_aol === 'calificado' ? (
                      <span className="text-[10px] uppercase tracking-wider font-semibold text-green-700">✓ Calificado</span>
                    ) : (
                      <span className="text-[10px] uppercase tracking-wider text-inalde-gray">Pendiente</span>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right whitespace-nowrap">
                    <Link to={`/admin/aol/calificar/${t.proyecto_id}`} className="text-[10px] uppercase tracking-wider font-semibold text-inalde-red hover:text-inalde-red-hover">
                      {t.estado_aol === 'calificado' ? 'Ver →' : 'Calificar →'}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-[11px] text-inalde-gray mt-3">
            El análisis IA no se lanza solo al completarse la entrega: se lanza con «Analizar todos» o desde «Calificar» en cada trabajo. Un trabajo con compuerta bloqueante se califica a mano.
          </p>
        </div>
      )}
    </>
  );
}
