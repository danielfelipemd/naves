import { useCallback, useEffect, useRef, useState } from 'react';
import { confirmar, pedirTexto } from '../../../components/inalde/Dialogos';
import { Link, useSearchParams } from 'react-router-dom';
import { elegirCohorte, guardarEstadoPanelActas, leerEstadoPanelActas } from '../../../lib/estadoPanelActas';
import { api } from '../../../lib/api';
import { formatBackendError } from '../../../lib/errors';
import { ThOrden, useOrdenTabla } from '../../../lib/useOrdenTabla';
import CopiasFirmadas from './CopiasFirmadas';
import { CopiarEnlace } from '../../../components/inalde/CopiarEnlace';
import { EnlacePdfActa } from '../../../components/inalde/DescargarPdfActa';

// Actas de Grado — panel administrativo (dentro de /admin, sin Header propio).
// Una acta por participante (Formato Acta Proyecto de Grado MBA v3). El panel
// permite configurar el Director de Cohorte, generar/enviar/archivar las actas, ver el
// avance de firmas y crear enlaces de microformulario para los directores de
// Caso / Proyecto de Investigación que aún no han fijado sus jurados.

type Modalidad = 'business_plan' | 'caso' | 'proyecto_investigacion';
type Estado =
  | 'faltan_datos'
  | 'generada'
  | 'enviada'
  | 'en_firmas_internas'
  | 'lista_para_cierre'
  | 'completa'
  | 'archivada'
  | 'anulada';

interface FirmaResumen { rol: string; nombre: string; estado: string; firmada_en?: string | null; }
interface Acta {
  id: string;
  nombre_participante: string;
  modalidad: Modalidad;
  nombre_proyecto: string;
  estado: Estado;
  firmas: FirmaResumen[];
  faltan: string[];
  enviada_en?: string | null;
  // Seguimiento del correo de firma al participante (sql/67).
  part_correo_en?: string | null;
  part_correo_estado?: string | null;
  part_recordatorios?: number | null;
  part_abierto_en?: string | null;
  proyecto_id?: string;
  equipo_id?: string;
}
interface Firmante { rol: string; nombre: string; total: number; firmadas: number; }
interface MicroPendiente { token: string; proyecto_id: string; director_nombre: string; }
interface Tiles {
  total: number;
  business_plan: number;
  caso: number;
  proyecto_investigacion: number;
  faltan_datos: number;
  firmadas_participante: number;
  firmas_internas_completas: number;
  completas: number;
  anuladas?: number;
  por_rol?: Record<string, { firmadas: number; total: number }>;
}
interface Data {
  cohorte_id: string;
  etiqueta: string;
  director_mba: { nombre: string; cargo: string; email: string | null };
  tiles: Tiles;
  actas: Acta[];
  firmantes: Firmante[];
  microformularios_pendientes: MicroPendiente[];
}
interface Cohorte { id: string; etiqueta: string; activa: boolean; }

// Firma del participante, para la columna de la tabla y el filtro rápido.
type EstadoPart = 'firmo' | 'enviada' | 'no_enviada';
function firmaParticipante(a: Acta): { estado: EstadoPart; texto: string; cuando: string | null } {
  const fs = a.firmas.filter((f) => f.rol === 'participante');
  if (fs.length && fs.every((f) => f.estado === 'firmada')) {
    const t = fs.map((f) => f.firmada_en).filter(Boolean).sort().pop() ?? null;
    return { estado: 'firmo', texto: 'Firmó', cuando: t };
  }
  if (a.enviada_en || !['generada', 'faltan_datos'].includes(a.estado)) return { estado: 'enviada', texto: 'Firma habilitada, sin firmar', cuando: null };
  return { estado: 'no_enviada', texto: 'Firma sin habilitar', cuando: null };
}
/**
 * En qué va el correo de firma del participante: si le llegó, si lo abrió y
 * cuántos recordatorios lleva. Para que INALDE sepa a quién llamar.
 */
function correoParticipante(a: Acta): { texto: string; tono: 'ok' | 'alerta' | 'neutro' } | null {
  if (firmaParticipante(a).estado === 'firmo') return null;
  if (['generada', 'faltan_datos', 'anulada', 'archivada'].includes(a.estado)) return null;
  const rec = a.part_recordatorios ? ` · ${a.part_recordatorios} recordatorio${a.part_recordatorios === 1 ? '' : 's'}` : '';
  if (a.part_abierto_en) return { texto: `👀 Abrió su acta ${fechaCorta(a.part_abierto_en)}${rec}`, tono: 'ok' };
  if (a.part_correo_estado === 'enviado' && a.part_correo_en) return { texto: `✉️ Correo ${fechaCorta(a.part_correo_en)}, sin abrir${rec}`, tono: 'neutro' };
  if (a.part_correo_estado === 'sin_correo') return { texto: '⚠️ Sin correo registrado', tono: 'alerta' };
  if (a.part_correo_estado) return { texto: '⚠️ El correo falló', tono: 'alerta' };
  return { texto: '✉️ Aún sin correo', tono: 'alerta' };
}

const fechaCorta = (iso: string) => new Date(iso).toLocaleString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

// Nombre legible del rol en «Avance por firmante» (antes salía «DIRECTOR_MBA»).
const ROL_CORTO: Record<string, string> = {
  participante: 'Participante',
  profesor: 'Profesor',
  director_proyecto: 'Dir. proyecto',
  jurado: 'Jurado',
  director_mba: 'Dir. Cohorte',
};

const MODALIDAD: Record<Modalidad, { corto: string; largo: string; pill: string }> = {
  business_plan: { corto: 'BP', largo: 'Business Plan', pill: 'bg-inalde-text text-white' },
  caso: { corto: 'Caso', largo: 'Caso', pill: 'bg-inalde-blue text-white' },
  proyecto_investigacion: { corto: 'PI', largo: 'Proyecto de Investigación', pill: 'bg-purple-700 text-white' },
};

const ESTADO: Record<Estado, { label: string; chip: string }> = {
  faltan_datos: { label: 'Faltan datos', chip: 'bg-red-100 text-inalde-red' },
  generada: { label: 'Generada', chip: 'bg-inalde-gray-bg text-inalde-gray' },
  // En la base sigue siendo 'enviada'; en pantalla «Firma habilitada»: «Enviada»
  // hacía pensar que los correos ya habían salido (INALDE, 03/12/2026).
  enviada: { label: 'Firma habilitada', chip: 'bg-blue-50 text-inalde-blue' },
  en_firmas_internas: { label: 'En firmas internas', chip: 'bg-amber-50 text-inalde-gold' },
  lista_para_cierre: { label: 'Lista para cierre', chip: 'bg-blue-100 text-inalde-blue' },
  completa: { label: 'Completa', chip: 'bg-green-100 text-green-800' },
  archivada: { label: 'Archivada', chip: 'bg-inalde-gray-light text-inalde-gray' },
  anulada: { label: 'Anulada', chip: 'bg-red-100 text-inalde-red line-through' },
};

function Tile({ label, valor, sub, acento }: { label: string; valor: number; sub?: string; acento?: boolean }) {
  return (
    <div className={`rounded-lg border-2 p-4 bg-white ${acento ? 'border-inalde-red' : 'border-inalde-gray-light'}`}>
      <p className="font-primary font-bold text-3xl text-inalde-text tabular-nums leading-none">{valor}</p>
      <p className="text-[0.7rem] uppercase tracking-wider font-semibold text-inalde-gray mt-2">{label}</p>
      {sub && <p className="text-[0.7rem] text-inalde-gray mt-1">{sub}</p>}
    </div>
  );
}

// Fila para crear el enlace de microformulario de un acta Caso/PI sin jurados.
function MicroGenerarRow({ acta, cohorteId, onError }: { acta: Acta; cohorteId: string; onError: (m: string) => void }) {
  const [nombre, setNombre] = useState('');
  const [email, setEmail] = useState('');
  const [enlace, setEnlace] = useState('');
  const [generando, setGenerando] = useState(false);
  const [copiado, setCopiado] = useState(false);

  async function generar() {
    if (!nombre.trim() || !email.trim()) return;
    setGenerando(true);
    onError('');
    try {
      const r = await api.post('/actas/micro/generar', {
        cohorte_id: cohorteId,
        proyecto_id: acta.proyecto_id,
        equipo_id: acta.equipo_id,
        director_nombre: nombre.trim(),
        director_email: email.trim(),
      });
      setEnlace(r.data?.enlace ?? '');
    } catch (e) {
      onError(formatBackendError(e));
    } finally {
      setGenerando(false);
    }
  }

  async function copiar() {
    try { await navigator.clipboard.writeText(enlace); setCopiado(true); setTimeout(() => setCopiado(false), 1800); } catch { /* noop */ }
  }

  // Una sola línea por acta: quién es, director, correo y el botón. Antes
  // eran dos líneas con etiquetas y la sección se hacía larguísima.
  return (
    <div className="border-b border-inalde-gray-light py-2 last:border-b-0 grid gap-2 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_auto] lg:items-center">
      <div className="min-w-0 flex items-center gap-2" title={acta.nombre_proyecto ? `${acta.nombre_participante} · ${acta.nombre_proyecto}` : acta.nombre_participante}>
        <span className={`shrink-0 text-[9px] uppercase tracking-wider font-bold px-2 py-0.5 rounded ${MODALIDAD[acta.modalidad].pill}`}>
          {MODALIDAD[acta.modalidad].corto}
        </span>
        <span className="min-w-0 truncate text-sm">
          <strong className="font-primary text-inalde-text">{acta.nombre_participante}</strong>
          {acta.nombre_proyecto && <span className="text-xs text-inalde-gray"> · {acta.nombre_proyecto}</span>}
        </span>
      </div>
      {!enlace ? (
        <>
          <input className="input-inalde !py-1.5 !text-xs" aria-label={`Director del proyecto de ${acta.nombre_participante}`}
            value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Director del proyecto" />
          <input className="input-inalde !py-1.5 !text-xs" type="email" aria-label={`Correo del director de ${acta.nombre_participante}`}
            value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Correo del director" />
          <button type="button" className="btn-inalde-secondary !px-3 !py-1.5 text-xs whitespace-nowrap" onClick={generar} disabled={generando || !nombre.trim() || !email.trim()}>
            {generando ? 'Creando…' : 'Crear enlace'}
          </button>
        </>
      ) : (
        <div className="lg:col-span-3 flex items-center gap-2 rounded bg-inalde-gray-bg px-3 py-1.5 min-w-0">
          <code className="text-xs text-inalde-blue truncate flex-1 min-w-0" title={enlace}>{enlace}</code>
          <button type="button" className="btn-inalde-ghost !py-1 text-xs" onClick={copiar}>{copiado ? '✓ Copiado' : 'Copiar'}</button>
        </div>
      )}
    </div>
  );
}

export default function ActasPanel() {
  const [cohortes, setCohortes] = useState<Cohorte[]>([]);
  const [cohorte, setCohorte] = useState('');
  const [data, setData] = useState<Data | null>(null);
  const orden = useOrdenTabla();
  // Cohorte, búsqueda y filtro se recuerdan al ir a un acta y volver
  // (lib/estadoPanelActas). La cohorte también va en la URL (?cohorte=), y
  // ?ver=<id> marca el acta de la que se viene para dejarla a la vista.
  const [params, setParams] = useSearchParams();
  const recordado = useRef(leerEstadoPanelActas()).current;
  const verActa = useRef(params.get('ver')).current;
  const [resaltada, setResaltada] = useState<string | null>(verActa);
  const [busca, setBusca] = useState(recordado.busca ?? '');
  const [filtroPart, setFiltroPart] = useState<'todas' | 'firmo' | 'falta'>(recordado.filtro ?? 'todas');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [okMsg, setOkMsg] = useState('');
  const [accion, setAccion] = useState('');

  // Config Director de Cohorte (editable).
  const [mbaNombre, setMbaNombre] = useState('');
  const [mbaCargo, setMbaCargo] = useState('');  const [mbaEmail, setMbaEmail] = useState('');
  // Candidatos a Director de Cohorte: se elige de la lista para no volver a tener el
  // mismo nombre escrito de dos formas distintas.
  const [candidatos, setCandidatos] = useState<Array<{ nombre: string; email: string | null; origen: string }>>([]);
  const [enviandoEnlaces, setEnviandoEnlaces] = useState(false);
  const [resultadoEnlaces, setResultadoEnlaces] = useState<any[] | null>(null);

  const [guardandoMba, setGuardandoMba] = useState(false);

  useEffect(() => { (async () => {
    try { setCandidatos(((await api.get('/actas/candidatos-director-mba')).data as any).candidatos ?? []); }
    catch { /* si falla, siempre se puede escribir a mano */ }
  })(); }, []);

  useEffect(() => { (async () => {
    try {
      const r = await api.get('/admin/cohortes');
      const activas = (r.data as Cohorte[]).filter((c) => c.activa);
      setCohortes(activas);
      const elegida = elegirCohorte(activas, params.get('cohorte'));
      if (elegida) setCohorte(elegida);
    } catch { /* noop */ }
  })(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Recordar lo elegido y dejar la cohorte en la URL (sin ?ver, que ya se usó).
  useEffect(() => {
    if (!cohorte) return;
    guardarEstadoPanelActas({ cohorte, busca, filtro: filtroPart });
    if (params.get('cohorte') !== cohorte || params.has('ver')) setParams({ cohorte }, { replace: true });
  }, [cohorte, busca, filtroPart]); // eslint-disable-line react-hooks/exhaustive-deps

  // Al volver de un acta, llevarla a la vista y marcarla un momento.
  useEffect(() => {
    if (!data || !resaltada) return;
    const fila = document.getElementById(`acta-${resaltada}`);
    if (fila) fila.scrollIntoView({ block: 'center' });
    const t = window.setTimeout(() => setResaltada(null), 2500);
    return () => window.clearTimeout(t);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const cargar = useCallback(async () => {
    if (!cohorte) return;
    setLoading(true); setErr(''); setData(null);
    try {
      const r = await api.get('/actas', { params: { cohorte_id: cohorte } });
      const d = r.data as Data;
      setData(d);
      setMbaNombre(d.director_mba?.nombre ?? '');
      setMbaCargo(d.director_mba?.cargo ?? '');
      setMbaEmail(d.director_mba?.email ?? '');
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setLoading(false);
    }
  }, [cohorte]);

  useEffect(() => { void cargar(); }, [cargar]);

  async function guardarMba() {
    if (!cohorte) return;
    setGuardandoMba(true); setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/cohorte/${cohorte}/director-mba`, { nombre: mbaNombre.trim(), cargo: mbaCargo.trim(), email: mbaEmail.trim() });
      setOkMsg('Director de Cohorte actualizado.');
      await cargar();
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setGuardandoMba(false);
    }
  }

  // «Exportar actas para Sedona»: ZIP con un PDF por acta completa (el acta y su
  // constancia de firmas). Lo arma el backend (GET /actas/lotes/:cohorte/zip).
  async function exportarSedona() {
    const etiqueta = cohortes.find((c) => c.id === cohorte)?.etiqueta ?? cohorte;
    setAccion('sedona'); setErr(''); setOkMsg('');
    try {
      const r = await api.get(`/actas/lotes/${cohorte}/zip`, { responseType: 'blob', timeout: 0 });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Actas ${etiqueta}.zip`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      const n = Number(r.headers?.['x-actas'] ?? 0);
      setOkMsg(n ? `ZIP descargado con ${n} acta${n === 1 ? '' : 's'} completa${n === 1 ? '' : 's'}.` : 'ZIP descargado.');
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setAccion('');
    }
  }

  // «Exportar datos para el CvLAC»: Excel con una fila por participante y por
  // cada profesor de su acta (backend: services/cvlac.ts). Todas las
  // exportaciones van en esta pantalla (Juan Manuel Vicaría, 04/12/2026).
  async function exportarCvlac() {
    const etiqueta = cohortes.find((c) => c.id === cohorte)?.etiqueta ?? cohorte;
    setAccion('cvlac'); setErr(''); setOkMsg('');
    try {
      // Sin tope de tiempo: la primera vez cuenta las páginas de cada PDF final.
      const r = await api.get(`/admin/cohortes/${cohorte}/cvlac`, { responseType: 'blob', timeout: 0 });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Participantes CvLAC ${etiqueta}.xlsx`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setOkMsg('Excel para el CvLAC descargado.');
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setAccion('');
    }
  }

  async function correr(nombre: string, fn: () => Promise<void>, exito: string) {
    setAccion(nombre); setErr(''); setOkMsg('');
    try { await fn(); setOkMsg(exito); await cargar(); }
    catch (e) { setErr(formatBackendError(e)); }
    finally { setAccion(''); }
  }

  /**
   * Crea los enlaces de firma y se los manda por correo a cada firmante.
   * Con `roles` se acota a quién se le escribe: el cierre lo firma el Director
   * de Cohorte al final, cuando ya firmaron los demás, así que casi nunca se
   * quiere escribirle a todo el mundo a la vez.
   */
  async function enviarEnlaces(roles?: string[]) {
    const aviso = roles?.length === 1 && roles[0] === 'director_mba'
      ? `Se enviará UN correo al Director de Cohorte${mbaNombre ? ` (${mbaNombre})` : ''} con su enlace para firmar el cierre. Nadie más lo recibirá. ¿Continuar?`
      : roles?.length === 1 && roles[0] === 'participante'
        ? 'Se enviará a cada participante cuya acta ya está lista (y que aún no la firmó) un correo con su enlace para revisarla y firmarla. ¿Continuar?'
        : 'Se enviará a cada profesor, director y jurado UN correo con su enlace para firmar todas sus actas pendientes con firma habilitada, también las que el participante aún no firmó. ¿Continuar?';
    if (!(await confirmar({ titulo: 'Enviar correos de firma', mensaje: aviso, aceptar: 'Enviar' }))) return;
    setEnviandoEnlaces(true); setResultadoEnlaces(null); setErr(''); setOkMsg('');
    try {
      const r = await api.post(`/actas/enlaces/${cohorte}`, roles?.length ? { roles } : {});
      const enlaces = (r.data as any)?.enlaces ?? [];
      const esperando: number = (r.data as any)?.esperando_participante ?? 0;
      setResultadoEnlaces(enlaces);
      const fallaron = enlaces.filter((e: any) => e.correo !== 'enviado').length;
      if (fallaron) setErr(`${fallaron} de ${enlaces.length} correos no se pudieron enviar. Revisa la lista de abajo.`);
      if (esperando > 0) {
        setOkMsg(`${esperando} acta${esperando === 1 ? '' : 's'} no se incluy${esperando === 1 ? 'ó' : 'eron'}: espera${esperando === 1 ? '' : 'n'} la firma del participante.`);
      }
      if (!enlaces.length) {
        setErr(roles?.length === 1 && roles[0] === 'director_mba'
          ? 'No se creó ningún enlace. El cierre solo se puede firmar cuando las actas ya pasaron por las firmas internas (estado "Lista para cierre").'
          : roles?.length === 1 && roles[0] === 'participante'
            ? 'No se envió nada: ningún participante tiene el acta lista y sin firmar. Las actas se generan al terminar cada presentación; para adelantar una, usa «Generar ahora» en el acta.'
            : 'No se creó ningún enlace: no hay firmas pendientes.');
      }
    } catch (e) {
      setErr(formatBackendError(e));
    } finally { setEnviandoEnlaces(false); }
  }

  /**
   * Anula un acta: el participante no se gradúa. No se borra (ya circuló y
   * puede tener firmas selladas): queda marcada y su PDF sale con marca de
   * agua, para que una copia impresa de antes no pase por válida.
   */
  async function anularActa(id: string, participante: string) {
    const motivo = await pedirTexto({
      titulo: 'Anular acta',
      mensaje: `Vas a anular el acta de ${participante}.`,
      etiqueta: '¿Por qué se anula? Queda escrito en el acta y en la auditoría.',
      multilinea: true,
      aceptar: 'Anular acta',
      tono: 'peligro',
    });
    if (motivo === null) return;                  // canceló
    if (!motivo.trim()) { setErr('Hace falta el motivo para anular.'); return; }
    setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/${id}/anular`, { motivo: motivo.trim() });
      setOkMsg(`Acta de ${participante} anulada.`);
      await cargar();
    } catch (e) { setErr(formatBackendError(e)); }
  }

  /** Deshace una anulación hecha por error. */
  async function reactivarActa(id: string, participante: string) {
    if (!(await confirmar({
      titulo: 'Reactivar acta',
      mensaje: `¿Reactivar el acta de ${participante}? Volverá a pedir firmas.`,
      aceptar: 'Reactivar',
    }))) return;
    setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/${id}/reactivar`, {});
      setOkMsg(`Acta de ${participante} reactivada.`);
      await cargar();
    } catch (e) { setErr(formatBackendError(e)); }
  }

  // Ya no hay botón de "Generar": las actas se abren solas cuando la
  // sustentación termina, según el cronograma. El backend las regenera al
  // cargar esta pantalla.
  // Ambos cambian el estado de muchas actas de un golpe: se confirma con el
  // número, igual que los botones «✉️ Enviar…». Antes «Enviar a firma» actuaba
  // al primer clic (INALDE lo señaló el 03/12/2026: con la MBA INT 24-26
  // habría pasado a «enviada» 18 actas de Caso ya firmadas en papel).
  const enviar = async () => {
    const n = (data?.actas ?? []).filter((a) => a.estado === 'generada').length;
    if (n === 0) { setErr(''); setOkMsg('No hay actas en estado «Generada» para habilitar.'); return; }
    if (!(await confirmar({
      titulo: 'Habilitar firma',
      mensaje: `Se habilitará la firma de las ${n} acta${n === 1 ? '' : 's'} en estado «Generada» de esta cohorte, `
        + `y a cada participante le llegará un correo con su enlace para firmar (${n} correo${n === 1 ? '' : 's'}, uno cada 10 segundos). `
        + 'Al tribunal no se le escribe: eso sigue con los botones «✉️ Enviar correo…». '
        + 'Si un participante no firma, recibe un recordatorio a los 3 días (máximo 2). ¿Continuar?',
      aceptar: `Habilitar ${n} acta${n === 1 ? '' : 's'}`,
    }))) return;
    await correr('enviar', () => api.post(`/actas/${cohorte}/enviar`).then(() => {}), `${n} acta${n === 1 ? '' : 's'} con firma habilitada. Los correos a los participantes están saliendo uno por uno; en la columna «Firma participante» verás a quién le llegó.`);
  };
  const archivar = async () => {
    const n = (data?.actas ?? []).filter((a) => a.estado === 'completa').length;
    if (!(await confirmar({
      titulo: 'Archivar actas completas',
      mensaje: `Se archivarán las ${n} acta${n === 1 ? '' : 's'} completas de esta cohorte. ¿Continuar?`,
      aceptar: 'Archivar',
    }))) return;
    await correr('archivar', () => api.post(`/actas/${cohorte}/archivar`).then(() => {}), 'Actas completas archivadas.');
  };

  const pendientesJurados = data?.actas.filter((a) => a.modalidad !== 'business_plan' && a.estado === 'faltan_datos') ?? [];

  // Buscador de la tabla: sin tildes ni mayúsculas, y cada palabra debe aparecer
  // en algún dato del acta (participante, proyecto, firmantes, modalidad, estado).
  const sinTildes = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const palabras = sinTildes(busca).split(/\s+/).filter(Boolean);
  const actasFiltradas = (data?.actas ?? []).filter((a) => {
    const fp = firmaParticipante(a);
    if (filtroPart === 'firmo' && fp.estado !== 'firmo') return false;
    // «Falta el participante»: acta ya enviada que el participante aún no firma.
    if (filtroPart === 'falta' && (fp.estado !== 'enviada' || ['anulada', 'archivada'].includes(a.estado))) return false;
    if (!palabras.length) return true;
    const texto = sinTildes([
      a.nombre_participante, a.nombre_proyecto, fp.texto,
      MODALIDAD[a.modalidad]?.corto, MODALIDAD[a.modalidad]?.largo, ESTADO[a.estado]?.label,
      ...a.firmas.map((f) => f.nombre),
    ].filter(Boolean).join(' '));
    return palabras.every((p) => texto.includes(p));
  });

  return (
    <>
      <div className="border-b-[3px] border-inalde-red pb-5 mb-6">
        <p className="section-subtitle mb-2">Actas de grado</p>
        <h1 className="section-title">Actas de Proyecto de Grado MBA</h1>
        <p className="text-sm text-inalde-gray mt-2">
          Un acta por participante (Formato v3). Genera las actas, configura el Director de Cohorte, envíalas a firma y sigue el avance de la cadena de firmas.
        </p>
      </div>

      {/* Selector de cohorte */}
      <div className="flex flex-wrap items-end gap-3 mb-6">
        <div className="max-w-xs flex-1">
          <label className="block font-primary font-semibold text-xs tracking-wider uppercase text-inalde-gray mb-1">Cohorte activa</label>
          <select value={cohorte} onChange={(e) => setCohorte(e.target.value)} className="input-inalde">
            {cohortes.map((c) => <option key={c.id} value={c.id}>{c.etiqueta}</option>)}
          </select>
        </div>
        {data && <span className="text-sm text-inalde-gray"><strong className="text-inalde-red text-lg">{data.tiles.total}</strong> actas · {data.etiqueta}</span>}
      </div>

      {err && <div className="mb-6 rounded border-l-4 border-inalde-red bg-red-50 px-4 py-3 text-sm whitespace-pre-wrap">{err}</div>}
      {okMsg && <div className="mb-6 rounded border-l-4 border-green-600 bg-green-50 px-4 py-3 text-sm text-green-800">{okMsg}</div>}

      {loading && <p className="text-inalde-gray text-sm">Cargando…</p>}

      {data && (
        <div className="flex flex-col gap-8">

          {/* Tiles — avance general de la cohorte */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
            <Tile label="Total de actas" valor={data.tiles.total} sub={`BP ${data.tiles.business_plan} · Caso ${data.tiles.caso} · PI ${data.tiles.proyecto_investigacion}`} acento />
            <Tile label="Faltan datos" valor={data.tiles.faltan_datos} />
            <Tile label="Firmas internas completas" valor={data.tiles.firmas_internas_completas} />
            <Tile label="Completas" valor={data.tiles.completas} />
            <Tile label="Anuladas" valor={data.tiles.anuladas ?? 0} />
          </div>

          {/* Firmas por rol: quién ya firmó y a quién falta esperar.
              El denominador NO es el total de actas: cada rol solo firma las de
              su modalidad (el profesor NAVES los BP, el director de proyecto los
              Caso/PI), y en un acta de Caso/PI hay varios jurados. */}
          {data.tiles.por_rol && (
            <section>
              <h2 className="font-primary font-bold text-sm uppercase tracking-widest text-inalde-red mb-1">Firmas por rol</h2>
              <p className="text-xs text-inalde-gray mb-4">
                Firmas puestas sobre las que se esperan. No cuenta las actas anuladas ni las que aún no tienen datos.
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
                {([
                  ['participante', 'Participante'],
                  ['profesor', 'Profesor NAVES'],
                  ['director_proyecto', 'Director de proyecto'],
                  ['jurado', 'Jurados'],
                  ['director_mba', 'Director de Cohorte'],
                ] as const).map(([rol, etiqueta]) => {
                  const r = data.tiles.por_rol?.[rol] ?? { firmadas: 0, total: 0 };
                  return (
                    <Tile
                      key={rol}
                      label={etiqueta}
                      valor={r.firmadas}
                      sub={r.total ? `de ${r.total}${r.firmadas >= r.total ? ' · al día' : ` · faltan ${r.total - r.firmadas}`}` : 'no aplica'}
                      acento={r.total > 0 && r.firmadas >= r.total}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {/* Acciones de la cohorte */}
          <div className="card-inalde p-5">
            <h2 className="font-primary font-bold text-sm uppercase tracking-widest text-inalde-red mb-4">Acciones de la cohorte</h2>
            <p className="text-xs text-inalde-gray mb-4">
              Las actas se generan <strong>solas</strong> cuando termina la sustentación de cada
              equipo, según el cronograma. Si quieres adelantarte, en <strong>Ver acta</strong> puedes
              poner tú los datos (jurados, fecha, calificación), generarla y enviar los correos de firma
              una por una, en cualquier momento.
            </p>
            <div className="flex flex-wrap gap-3">
              <button type="button" className="btn-inalde-secondary" onClick={enviar} disabled={!!accion}>
                {accion === 'enviar' ? 'Habilitando…' : 'Habilitar firma y avisar a participantes'}
              </button>
              <button type="button" className="btn-inalde-primary" onClick={() => { void enviarEnlaces(['participante']); }} disabled={enviandoEnlaces || !!accion}>
                {enviandoEnlaces ? 'Enviando…' : '✉️ Enviar correo a participantes'}
              </button>
              <button type="button" className="btn-inalde-secondary" onClick={() => { void enviarEnlaces(); }} disabled={enviandoEnlaces || !!accion}>
                {enviandoEnlaces ? 'Enviando…' : '✉️ Enviar correo a profesores, directores y jurados'}
              </button>
              {/* El cierre se pide aparte: el Director de Cohorte firma al
                  final, cuando ya pasaron las firmas internas. Mandarle su
                  enlace junto con los de todos le llegaría demasiado pronto. */}
              <button type="button" className="btn-inalde-secondary" onClick={() => { void enviarEnlaces(['director_mba']); }} disabled={enviandoEnlaces || !!accion}>
                {enviandoEnlaces ? 'Enviando…' : '✉️ Enviar correo al Director de Cohorte'}
              </button>
              <Link to={`/admin/actas/lote?cohorte=${cohorte}`} className="btn-inalde-secondary">Ir a firma en lote →</Link>
              <button type="button" className="btn-inalde-ghost" onClick={archivar} disabled={!!accion}>
                {accion === 'archivar' ? 'Archivando…' : 'Archivar completas'}
              </button>
            </div>

            {/* Exportaciones: todas aquí (Juan Manuel Vicaría, 04/12/2026). */}
            <div className="mt-5 border-t border-inalde-gray-light pt-4">
              <p className="text-xs uppercase tracking-wider font-semibold text-inalde-gray mb-3">Exportar</p>
              <div className="flex flex-wrap gap-3">
                <button type="button" className="btn-inalde-secondary" onClick={() => { void exportarSedona(); }} disabled={!!accion}
                  title="Un PDF por cada acta completa (acta y constancia de firmas), todos en un ZIP">
                  {accion === 'sedona' ? 'Preparando ZIP…' : '📦 Exportar actas para Sedona'}
                </button>
                <button type="button" className="btn-inalde-secondary" onClick={() => { void exportarCvlac(); }} disabled={!!accion}
                  title="Excel con una fila por participante y por cada profesor de su acta (director o jurado)">
                  {accion === 'cvlac' ? 'Preparando Excel…' : '📊 Exportar datos para el CvLAC'}
                </button>
                <Link to={`/admin/actas/impresion?cohorte=${cohorte}`} className="btn-inalde-secondary">🖨️ Impresión por lotes (PDF) →</Link>
              </div>
            </div>

            {resultadoEnlaces && (
              <div className="mt-4 border-t border-inalde-gray-light pt-3">
                <p className="text-xs uppercase tracking-wider font-semibold text-inalde-gray mb-2">
                  {(() => {
                    // Cuántos correos salieron y cuántos fallaron: antes solo
                    // decía cuántos enlaces se crearon, aunque Zoho rechazara
                    // los correos (03/12/2026).
                    const ok = resultadoEnlaces.filter((e) => e.correo === 'enviado').length;
                    const mal = resultadoEnlaces.length - ok;
                    return `${ok} correo${ok === 1 ? '' : 's'} enviado${ok === 1 ? '' : 's'}${mal ? ` · ${mal} fallaron` : ''}`;
                  })()}
                </p>
                <div className="space-y-1 max-h-[260px] overflow-auto">
                  {resultadoEnlaces.map((e, i) => (
                    <div key={i} className="text-xs flex items-baseline justify-between gap-2">
                      <span className="truncate">
                        <strong>{e.nombre}</strong> <span className="text-inalde-gray">· {e.actas} acta{e.actas === 1 ? '' : 's'}</span>
                      </span>
                      <span className="inline-flex items-baseline gap-3">
                        <span className={`whitespace-nowrap ${e.correo === 'enviado' ? 'text-green-700' : 'text-inalde-red'}`}>
                          {e.correo === 'enviado' ? '✓ enviado' : (e.email ? 'no enviado' : 'sin correo')}
                        </span>
                        {e.enlace && <CopiarEnlace enlace={e.enlace} />}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Tabla de actas */}
          <section>
            <h2 className="font-primary font-bold text-sm uppercase tracking-widest text-inalde-red mb-4 pb-2 border-b border-inalde-gray-light">Actas de la cohorte</h2>
            {data.actas.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 mb-3">
                <input type="search" value={busca} onChange={(e) => setBusca(e.target.value)}
                  placeholder="Buscar por participante, proyecto, firmante, modalidad o estado…"
                  aria-label="Buscar actas" className="input-inalde !py-2 flex-1 min-w-[220px]" />
                <div className="flex rounded border border-inalde-gray-light overflow-hidden text-xs" role="group" aria-label="Filtrar por firma del participante">
                  {([['todas', 'Todas'], ['firmo', 'Firmó el participante'], ['falta', 'Falta el participante']] as const).map(([v, t]) => (
                    <button key={v} type="button" onClick={() => setFiltroPart(v)} aria-pressed={filtroPart === v}
                      className={`px-3 py-2 whitespace-nowrap ${filtroPart === v ? 'bg-inalde-text text-white' : 'bg-white text-inalde-gray hover:text-inalde-text'}`}>
                      {t}
                    </button>
                  ))}
                </div>
                {(busca.trim() || filtroPart !== 'todas') && (
                  <span className="text-xs text-inalde-gray whitespace-nowrap">{actasFiltradas.length} de {data.actas.length}</span>
                )}
              </div>
            )}
            {data.actas.length === 0 ? (
              <p className="text-inalde-gray text-sm">Aún no hay actas. Usa «Generar/actualizar actas».</p>
            ) : actasFiltradas.length === 0 ? (
              <p className="text-inalde-gray text-sm">Ninguna acta coincide{busca.trim() ? ` con «${busca.trim()}»` : ''} con ese filtro.</p>
            ) : (
              <div className="overflow-auto max-h-[72vh]">
                <table className="w-full min-w-[940px] border-collapse bg-white">
                  <thead>
                    <tr className="bg-inalde-text text-white">
                      <ThOrden orden={orden} campo="participante" variante="oscuro">Participante</ThOrden>
                      <ThOrden orden={orden} campo="modalidad" variante="oscuro">Modalidad</ThOrden>
                      <ThOrden orden={orden} campo="proyecto" variante="oscuro">Proyecto</ThOrden>
                      <ThOrden orden={orden} campo="estado" variante="oscuro">Estado</ThOrden>
                      <ThOrden orden={orden} campo="participante_firma" variante="oscuro">Participante: firma y correo</ThOrden>
                      <ThOrden orden={orden} campo="firmas" variante="oscuro">Firmas</ThOrden>
                      <th className="px-3 py-2.5" />
                    </tr>
                  </thead>
                  <tbody>
                    {orden.ordenar(actasFiltradas, {
                      participante: (a) => a.nombre_participante,
                      modalidad: (a) => a.modalidad,
                      proyecto: (a) => a.nombre_proyecto,
                      estado: (a) => a.estado,
                      participante_firma: (a) => { const f = firmaParticipante(a); return f.estado === 'firmo' ? `0${f.cuando ?? ''}` : f.estado === 'enviada' ? '1' : '2'; },
                      firmas: (a) => a.firmas.filter((s) => s.estado === 'firmada').length,
                    }).map((a) => {
                      const firmadas = a.firmas.filter((s) => s.estado === 'firmada').length;
                      return (
                        <tr key={a.id} id={`acta-${a.id}`}
                          className={`border-b border-inalde-gray-light align-top transition-colors duration-700 ${resaltada === String(a.id) ? 'bg-amber-50' : ''}`}>
                          <td className="px-3 py-3 font-primary font-bold text-sm text-inalde-text">{a.nombre_participante}</td>
                          <td className="px-3 py-3">
                            <span className={`inline-block text-[9px] uppercase tracking-wider font-bold px-2 py-0.5 rounded ${MODALIDAD[a.modalidad].pill}`} title={MODALIDAD[a.modalidad].largo}>
                              {MODALIDAD[a.modalidad].corto}
                            </span>
                          </td>
                          <td className="px-3 py-3 text-[0.8rem] text-inalde-gray max-w-[220px]">{a.nombre_proyecto || '—'}</td>
                          <td className="px-3 py-3">
                            <span className={`inline-block text-[9px] uppercase tracking-wider font-semibold px-2 py-0.5 rounded ${ESTADO[a.estado].chip}`}>{ESTADO[a.estado].label}</span>
                            {a.faltan.length > 0 && (
                              <p className="text-[10px] text-inalde-red mt-1" title={a.faltan.join(', ')}>Falta: {a.faltan.join(', ')}</p>
                            )}
                          </td>
                          <td className="px-3 py-3 text-[0.75rem] whitespace-nowrap">
                            {(() => {
                              const fp = firmaParticipante(a);
                              if (fp.estado === 'firmo') return (
                                <span className="text-green-700 font-semibold">✓ Firmó{fp.cuando && <span className="block font-normal text-[0.7rem] text-inalde-gray tabular-nums">{fechaCorta(fp.cuando)}</span>}</span>
                              );
                              const c = correoParticipante(a);
                              return (
                                <>
                                  <span className={fp.estado === 'enviada' ? 'text-inalde-text' : 'text-inalde-gray'}>{fp.texto}</span>
                                  {c && (
                                    <span className={`block text-[0.7rem] mt-0.5 ${c.tono === 'alerta' ? 'text-amber-700' : c.tono === 'ok' ? 'text-green-700' : 'text-inalde-gray'}`}
                                      title={a.part_correo_estado && !['enviado', 'sin_correo'].includes(a.part_correo_estado) ? a.part_correo_estado : undefined}>
                                      {c.texto}
                                    </span>
                                  )}
                                </>
                              );
                            })()}
                          </td>
                          <td className="px-3 py-3 text-sm text-inalde-text tabular-nums">{firmadas}/{a.firmas.length}</td>
                          <td className="px-3 py-3 text-right whitespace-nowrap">
                            {a.estado === 'anulada' ? (
                              <button type="button" onClick={() => { void reactivarActa(a.id, a.nombre_participante); }}
                                className="text-[10px] uppercase tracking-wider font-semibold text-inalde-gray hover:text-inalde-text mr-3">
                                Reactivar
                              </button>
                            ) : a.estado !== 'archivada' && (
                              <button type="button" onClick={() => { void anularActa(a.id, a.nombre_participante); }}
                                className="text-[10px] uppercase tracking-wider font-semibold text-inalde-gray hover:text-inalde-red mr-3">
                                Anular
                              </button>
                            )}
                            {a.estado !== 'faltan_datos' && <EnlacePdfActa id={a.id} participante={a.nombre_participante} className="mr-3" />}
                            <Link to={`/admin/actas/${a.id}`} className="text-[10px] uppercase tracking-wider font-semibold text-inalde-red hover:text-inalde-red-hover">{a.estado === 'faltan_datos' ? 'Completar →' : 'Ver acta →'}</Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Pendientes de datos — Caso/PI sin jurados */}
          {(pendientesJurados.length > 0 || data.microformularios_pendientes.length > 0) && (
            <details open className="border border-inalde-gray-light rounded">
              <summary className="cursor-pointer px-4 py-3 bg-inalde-gray-bg font-primary font-semibold text-sm">
                Pendientes de datos — Caso/PI sin jurados{' '}
                <span className="text-inalde-gray font-normal">
                  · {pendientesJurados.length} acta{pendientesJurados.length === 1 ? '' : 's'}
                  {data.microformularios_pendientes.length > 0 && ` · ${data.microformularios_pendientes.length} microformulario${data.microformularios_pendientes.length === 1 ? '' : 's'} sin diligenciar`}
                </span>
              </summary>
              <div className="p-4">
              <p className="text-xs text-inalde-gray mb-3">
                Ponlos tú mismo en <strong>Ver acta → Editar datos</strong>, o crea un enlace de microformulario
                para que el director del proyecto registre la fecha de sustentación, los jurados y la calificación.
              </p>

              {pendientesJurados.length > 0 && (
                <div className="mb-4 max-h-[50vh] overflow-auto pr-1">
                  {pendientesJurados.map((a) => (
                    <MicroGenerarRow key={a.id} acta={a} cohorteId={cohorte} onError={setErr} />
                  ))}
                </div>
              )}

              {data.microformularios_pendientes.length > 0 && (
                <div>
                  <p className="text-[0.7rem] uppercase tracking-wider font-semibold text-inalde-gray mb-2">Microformularios ya enviados y pendientes de diligenciar</p>
                  <ul className="flex flex-col gap-1">
                    {data.microformularios_pendientes.map((m) => (
                      <li key={m.token} className="text-sm text-inalde-gray flex items-center gap-2">
                        <span className="text-inalde-blue">●</span>
                        {m.director_nombre} <span className="text-inalde-gray/70">· token {m.token.slice(0, 8)}…</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              </div>
            </details>
          )}

          {/* Avance por firmante: compacto y plegable (una línea por persona) */}
          {data.firmantes.length > 0 && (
            <details className="border border-inalde-gray-light rounded">
              <summary className="cursor-pointer px-4 py-3 bg-inalde-gray-bg font-primary font-semibold text-sm">
                Avance por firmante <span className="text-inalde-gray font-normal">· {data.firmantes.length} firmantes</span>
              </summary>
              <div className="p-4 grid sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2">
                {data.firmantes.map((f, i) => {
                  const pct = f.total > 0 ? Math.round((f.firmadas / f.total) * 100) : 0;
                  return (
                    <div key={i} className="min-w-0">
                      <div className="flex items-baseline justify-between gap-2">
                        <p className="text-[0.8rem] text-inalde-text truncate">
                          <strong className="font-primary">{f.nombre}</strong>{' '}
                          <span className="text-[0.65rem] uppercase tracking-wider text-inalde-gray">{ROL_CORTO[f.rol] ?? f.rol}</span>
                        </p>
                        <span className="text-[0.8rem] font-semibold text-inalde-text tabular-nums shrink-0">{f.firmadas}/{f.total}</span>
                      </div>
                      <div className="h-1 rounded-full bg-inalde-gray-light overflow-hidden mt-1">
                        <div className="h-full bg-inalde-red transition-all" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </details>
          )}

          {/* Configuración de la cohorte: plegada, se usa poco */}
          <details className="border border-inalde-gray-light rounded">
            <summary className="cursor-pointer px-4 py-3 bg-inalde-gray-bg font-primary font-semibold text-sm">
              Configuración <span className="text-inalde-gray font-normal">· Director de Cohorte{data.director_mba?.nombre ? ` (${data.director_mba.nombre})` : ''} y copia de actas firmadas</span>
            </summary>
            <div className="p-4 grid lg:grid-cols-2 gap-6 items-start">
            <div className="card-inalde p-5">
              <h2 className="font-primary font-bold text-sm uppercase tracking-widest text-inalde-red mb-4">Config Director de Cohorte</h2>
              <p className="text-xs text-inalde-gray mb-4">
                Firma el cierre de todas las actas de la cohorte. No es el director de un
                Caso o un Proyecto de Investigación: ese firma solo las actas de su proyecto.
              </p>
              {candidatos.length > 0 && (
                <div className="mb-3">
                  <label className="block text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1">
                    Seleccionar de la lista
                  </label>
                  <select
                    className="input-inalde !py-2 !text-sm"
                    value={candidatos.find((c) => c.nombre === mbaNombre) ? mbaNombre : ''}
                    onChange={(e) => {
                      const c = candidatos.find((x) => x.nombre === e.target.value);
                      if (!c) return;
                      setMbaNombre(c.nombre);
                      // El correo se trae solo: tecleado a mano es donde se cuelan
                      // las erratas que luego impiden enviarle su enlace.
                      if (c.email) setMbaEmail(c.email);
                    }}
                  >
                    <option value="">— Elegir profesor o director —</option>
                    {candidatos.map((c) => (
                      <option key={`${c.origen}-${c.nombre}`} value={c.nombre}>
                        {c.nombre} · {c.origen}{c.email ? '' : ' (sin correo)'}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-inalde-gray mt-1">O escribe los datos a mano abajo.</p>
                </div>
              )}

              <div className="grid sm:grid-cols-2 gap-3 mb-3">
                <div>
                  <label className="block text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1">Nombre</label>
                  <input className="input-inalde !py-2 !text-sm" value={mbaNombre} onChange={(e) => setMbaNombre(e.target.value)} placeholder="Nombre del Director de Cohorte" />
                </div>
                <div>
                  <label className="block text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1">Cargo</label>
                  <input className="input-inalde !py-2 !text-sm" value={mbaCargo} onChange={(e) => setMbaCargo(e.target.value)} placeholder="Director de Cohorte" />
                </div>
              </div>
              <div className="mb-3">
                <label className="block text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1">
                  Correo electrónico
                </label>
                <input className="input-inalde !py-2 !text-sm" type="email" value={mbaEmail}
                  onChange={(e) => setMbaEmail(e.target.value)} placeholder="director.cohorte@inalde.edu.co" />
                <p className="text-[11px] text-inalde-gray mt-1">
                  Ahí le llega su enlace para firmar. Sin correo no se le puede pedir la firma.
                </p>
              </div>
              <button type="button" className="btn-inalde-secondary" onClick={guardarMba} disabled={guardandoMba || !mbaNombre.trim() || !mbaCargo.trim()}>
                {guardandoMba ? 'Guardando…' : 'Guardar Director de Cohorte'}
              </button>
            </div>

              <CopiasFirmadas />
            </div>
          </details>
        </div>
      )}

      <div className="mt-10 pt-6 border-t border-inalde-gray-light">
        <Link to="/admin" className="text-xs text-inalde-gray hover:text-inalde-red">← Volver al panel administrativo</Link>
      </div>
    </>
  );
}
