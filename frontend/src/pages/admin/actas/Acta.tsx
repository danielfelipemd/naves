import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../../lib/api';
import { formatBackendError } from '../../../lib/errors';
import { confirmar } from '../../../components/inalde/Dialogos';
import { CopiarEnlace } from '../../../components/inalde/CopiarEnlace';
import { descargarPdfActa } from '../../../components/inalde/DescargarPdfActa';
import { FUENTE_FIRMA } from '../../../lib/firmaTexto';

// Actas de Grado — vista fiel del Acta v3 (dentro de /admin, sin Header propio).
// Renderiza el Formato de Acta Proyecto de Grado MBA (versión 3) con la cadena de
// firmas, la nota y las observaciones. Permite editar observaciones y fijar la nota.
//
// El super admin manda sobre el acta: pone él los datos que falten (jurados,
// fecha, proyecto, director, calificación del Caso), la abre antes de tiempo
// («Generar ahora») y la manda a firma cuando quiera («Habilitar firma» y los botones de correo).

type Modalidad = 'business_plan' | 'caso' | 'proyecto_investigacion';
type Nota = 'aceptado' | 'rechazado' | null;
const ESCALA = ['A', 'B+', 'B', 'B-', 'C'] as const;
type Calificacion = (typeof ESCALA)[number];

interface Firma { rol: string; nombre: string; estado: string; fecha?: string | null; firmada_en?: string | null; imagen?: string | null; }
type Jurado = string | { nombre: string; email?: string };
interface Ajuste {
  nombre_proyecto?: string | null;
  fecha_sustentacion?: string | null;
  director_nombre?: string | null;
  director_email?: string | null;
  jurados?: { nombre: string; email?: string | null }[] | null;
  calificacion?: Calificacion | null;
  forzar?: boolean;
}
interface Acta {
  id: number;
  equipo_id: string | null;
  calificacion: Calificacion | null;
  ajuste_admin: Ajuste | null;
  cohorte_id: string;
  nombre_participante: string;
  nombre_proyecto: string;
  modalidad: Modalidad;
  fecha_sustentacion: string | null;
  lugar: string | null;
  director_nombre: string | null;
  jurados: Jurado[];
  nota: Nota;
  observaciones: string | null;
  director_mba_nombre: string | null;
  director_mba_cargo: string | null;
  firmas: Firma[];
  estado: string;
  faltan: string[];
}

const MODALIDADES: { key: Modalidad; label: string }[] = [
  { key: 'business_plan', label: 'Business Plan' },
  { key: 'caso', label: 'Caso' },
  { key: 'proyecto_investigacion', label: 'Proyecto de Investigación' },
];

function nombreJurado(j: Jurado): string {
  return typeof j === 'string' ? j : j.nombre;
}

/** AAAA-MM-DD de una fecha guardada, en hora de Bogotá, para un <input type="date">. */
function aInputFecha(f?: string | null): string {
  if (!f) return '';
  const d = new Date(f);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
}

function fmtFecha(f?: string | null): string {
  if (!f) return '—';
  const d = new Date(f);
  return isNaN(d.getTime()) ? f : d.toLocaleDateString('es-CO', { year: 'numeric', month: 'long', day: 'numeric' });
}

// Estado de una firma dentro del acta.
// Firmada: el grafismo al frente del nombre, o el nombre en letra pegada si la firma
// no tiene grafismo (firma en lote), igual que en el PDF (Daniel, 04/12/2026).
function FirmaEstado({ firma }: { firma?: Firma }) {
  if (firma && firma.estado === 'firmada') {
    const fecha = firma.firmada_en ?? firma.fecha;
    return (
      <span className="inline-flex items-center gap-2 shrink-0">
        {firma.imagen?.startsWith('data:image')
          ? <img src={firma.imagen} alt={`Firma de ${firma.nombre}`} className="h-8 max-w-[140px] object-contain" />
          : <span className="text-lg leading-none text-inalde-text whitespace-nowrap" style={{ fontFamily: FUENTE_FIRMA }}>{firma.nombre}</span>}
        <span className="text-xs text-green-700 font-semibold whitespace-nowrap">
          ✓ Firmada{fecha ? ` · ${fmtFecha(fecha)}` : ''}
        </span>
      </span>
    );
  }
  return <span className="text-xs text-inalde-gray whitespace-nowrap">○ Pendiente</span>;
}

// Bloque de una línea de firma (nombre + cargo + estado).
function BloqueFirma({ titulo, nombre, cargo, firma }: { titulo: string; nombre?: string | null; cargo?: string | null; firma?: Firma }) {
  return (
    <div className="border-t-2 border-inalde-text pt-2 mt-8">
      <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray">{titulo}</p>
      <div className="flex items-center justify-between flex-wrap gap-x-3 gap-y-1 mt-1">
        <p className="font-primary font-bold text-sm text-inalde-text">{nombre || '—'}</p>
        <FirmaEstado firma={firma} />
      </div>
      {cargo && <p className="text-xs text-inalde-gray">{cargo}</p>}
    </div>
  );
}

interface JuradoForm { nombre: string; email: string }

/**
 * Lo que el super admin pone a mano. Se guarda como ajuste del acta y manda
 * sobre el cronograma y el microformulario del director.
 */
function EditarDatos({ acta, onGuardado, onCancelar }: { acta: Acta; onGuardado: (msg: string) => void; onCancelar: () => void }) {
  const esBP = acta.modalidad === 'business_plan';
  const esCaso = acta.modalidad === 'caso';
  const [proyecto, setProyecto] = useState(acta.nombre_proyecto ?? '');
  const [fecha, setFecha] = useState(aInputFecha(acta.fecha_sustentacion));
  const [director, setDirector] = useState(acta.director_nombre ?? '');
  const [directorEmail, setDirectorEmail] = useState(acta.ajuste_admin?.director_email ?? '');
  const [jurados, setJurados] = useState<JuradoForm[]>(() => {
    const base = acta.jurados.map((j) => (typeof j === 'string' ? { nombre: j, email: '' } : { nombre: j.nombre, email: j.email ?? '' }));
    return base.length ? base : [{ nombre: '', email: '' }, { nombre: '', email: '' }];
  });
  const [calificacion, setCalificacion] = useState<Calificacion | ''>(acta.calificacion ?? '');
  // Un Caso o un PI sustenta en equipo: lo normal es aplicar lo mismo a todos.
  const [aplicarEquipo, setAplicarEquipo] = useState(!esBP && !!acta.equipo_id);
  const [guardando, setGuardando] = useState(false);
  const [err, setErr] = useState('');

  const cambiarJurado = (i: number, campo: keyof JuradoForm, v: string) =>
    setJurados((js) => js.map((j, k) => (k === i ? { ...j, [campo]: v } : j)));

  async function guardar() {
    setGuardando(true); setErr('');
    const cuerpo: Record<string, unknown> = {
      nombre_proyecto: proyecto,
      fecha_sustentacion: fecha,
      director_nombre: director,
      aplicar_equipo: aplicarEquipo,
    };
    if (!esBP) {
      cuerpo.director_email = directorEmail;
      cuerpo.jurados = jurados.filter((j) => j.nombre.trim());
    }
    if (esCaso) cuerpo.calificacion = calificacion || null;
    try {
      let r;
      try {
        r = await api.post(`/actas/${acta.id}/ajustes`, cuerpo);
      } catch (e: any) {
        const d = e?.response?.data;
        if (d?.error !== 'TIENE_FIRMAS') throw e;
        // Cambiar un acta ya firmada deja esas firmas avalando un texto que
        // nadie firmó: se borran y se vuelve a firmar. Se pregunta antes.
        const ok = await confirmar({
          titulo: 'El acta ya tiene firmas',
          mensaje: `${d.mensaje}\n\n${(d.con_firmas ?? []).join(', ')}`,
          aceptar: 'Cambiar y volver a firmar',
          tono: 'peligro',
        });
        if (!ok) { setGuardando(false); return; }
        r = await api.post(`/actas/${acta.id}/ajustes`, { ...cuerpo, reiniciar_firmas: true });
      }
      const actas = (r.data as any)?.actas ?? [];
      const pendientes = actas.filter((a: any) => a.estado === 'faltan_datos');
      const reinicio = (r.data as any)?.firmas_reiniciadas ? ' Las firmas se borraron: hay que volver a enviarla.' : '';
      onGuardado(pendientes.length
        ? `Guardado en ${actas.length} acta${actas.length === 1 ? '' : 's'}. Aún falta: ${[...new Set(pendientes.flatMap((a: any) => a.faltan ?? []))].join(', ')}.${reinicio}`
        : `Guardado en ${actas.length} acta${actas.length === 1 ? '' : 's'}. Ya se puede habilitar la firma.${reinicio}`);
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setGuardando(false);
    }
  }

  const etiqueta = 'block text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1';
  return (
    <div className="card-inalde p-5 max-w-3xl mx-auto mb-6">
      <h2 className="font-primary font-bold text-sm uppercase tracking-widest text-inalde-red mb-1">Editar datos del acta</h2>
      <p className="text-xs text-inalde-gray mb-4">
        Lo que pongas aquí manda sobre el cronograma y sobre el formulario del director.
      </p>
      {err && <div className="mb-4 rounded border-l-4 border-inalde-red bg-red-50 px-4 py-3 text-sm whitespace-pre-wrap">{err}</div>}

      <div className="grid sm:grid-cols-2 gap-3 mb-3">
        <div className="sm:col-span-2">
          <label className={etiqueta}>Nombre del proyecto</label>
          <input className="input-inalde !py-2 !text-sm" value={proyecto} onChange={(e) => setProyecto(e.target.value)} />
        </div>
        <div>
          <label className={etiqueta}>Fecha de sustentación</label>
          <input type="date" className="input-inalde !py-2 !text-sm" value={fecha} onChange={(e) => setFecha(e.target.value)} />
        </div>
        <div>
          <label className={etiqueta}>{esBP ? 'Profesor NAVES' : 'Director del proyecto'}</label>
          <input className="input-inalde !py-2 !text-sm" value={director} onChange={(e) => setDirector(e.target.value)} />
        </div>
        {!esBP && (
          <div className="sm:col-span-2">
            <label className={etiqueta}>Correo del director (para su enlace de firma)</label>
            <input type="email" className="input-inalde !py-2 !text-sm" value={directorEmail} onChange={(e) => setDirectorEmail(e.target.value)}
              placeholder="Si lo dejas vacío se usa el de su ficha de director" />
          </div>
        )}
      </div>

      {!esBP && (
        <div className="mb-4">
          <label className={etiqueta}>Jurados</label>
          <div className="flex flex-col gap-2">
            {jurados.map((j, i) => (
              <div key={i} className="flex flex-wrap gap-2 items-center">
                <input className="input-inalde !py-2 !text-sm flex-1 min-w-[160px]" placeholder={`Jurado ${i + 1} — nombre`} value={j.nombre} onChange={(e) => cambiarJurado(i, 'nombre', e.target.value)} />
                <input type="email" className="input-inalde !py-2 !text-sm flex-1 min-w-[160px]" placeholder="correo" value={j.email} onChange={(e) => cambiarJurado(i, 'email', e.target.value)} />
                <button type="button" className="text-xs text-inalde-gray hover:text-inalde-red" onClick={() => setJurados((js) => js.filter((_, k) => k !== i))}>Quitar</button>
              </div>
            ))}
          </div>
          <button type="button" className="btn-inalde-ghost mt-2" onClick={() => setJurados((js) => [...js, { nombre: '', email: '' }])}>+ Agregar jurado</button>
          <p className="text-[11px] text-inalde-gray mt-1">El correo es a donde le llega su enlace para firmar.</p>
        </div>
      )}

      {esCaso && (
        <div className="mb-4">
          <label className={etiqueta}>Calificación</label>
          <div className="flex flex-wrap gap-2">
            {ESCALA.map((c) => (
              <button key={c} type="button" onClick={() => setCalificacion(c)}
                className={`min-w-[52px] px-3 py-2 rounded border-2 font-primary font-bold text-sm ${calificacion === c ? 'border-inalde-red bg-red-50 text-inalde-red' : 'border-inalde-gray-light text-inalde-text'}`}>
                {c}
              </button>
            ))}
          </div>
        </div>
      )}

      {!!acta.equipo_id && (
        <label className="flex items-center gap-2 text-sm text-inalde-text mb-4">
          <input type="checkbox" checked={aplicarEquipo} onChange={(e) => setAplicarEquipo(e.target.checked)} />
          Aplicar a todas las actas del equipo
        </label>
      )}

      <div className="flex flex-wrap gap-3">
        <button type="button" className="btn-inalde-primary" onClick={guardar} disabled={guardando}>{guardando ? 'Guardando…' : 'Guardar datos'}</button>
        <button type="button" className="btn-inalde-ghost" onClick={onCancelar} disabled={guardando}>Cancelar</button>
      </div>
    </div>
  );
}

export default function Acta() {
  const { id } = useParams<{ id: string }>();
  const [acta, setActa] = useState<Acta | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [okMsg, setOkMsg] = useState('');

  const [obs, setObs] = useState('');
  const [guardandoObs, setGuardandoObs] = useState(false);
  const [guardandoNota, setGuardandoNota] = useState(false);
  const [editando, setEditando] = useState(false);
  const [accion, setAccion] = useState<'' | 'generar' | 'enviar' | 'enlaces'>('');
  const [enlaces, setEnlaces] = useState<any[] | null>(null);
  // Los enlaces de la lista se crearon sin correo («Copiar enlaces de firma»).
  const [sinCorreo, setSinCorreo] = useState(false);

  const cargar = useCallback(async () => {
    if (!id) return;
    setLoading(true); setErr('');
    try {
      const r = await api.get(`/actas/${id}`);
      const d = r.data as Acta;
      setActa(d);
      setObs(d.observaciones ?? '');
    } catch (e) {
      setErr(formatBackendError(e));
      setActa(null);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { void cargar(); }, [cargar]);

  // Busca la firma por rol (coincidencia flexible).
  function firmaDe(...roles: string[]): Firma | undefined {
    if (!acta) return undefined;
    return acta.firmas.find((f) => roles.some((r) => f.rol.toLowerCase().includes(r)));
  }

  /**
   * La firma de UN jurado concreto. No vale buscar por rol: en un Caso o un PI
   * todos los jurados tienen `rol: 'jurado'`, así que el primero se llevaría la
   * firma de todos. Y "jurado 1" no es un rol de nada, así que antes ninguno
   * mostraba su firma aunque hubiera firmado. Se empareja por rol + nombre, que
   * es lo que distingue a una persona de otra (mismo arreglo que en el PDF).
   */
  function firmaDeJurado(nombre: string): Firma | undefined {
    if (!acta) return undefined;
    // Sin tildes ni mayúsculas: «Vicaria» y «Vicaría» son la misma persona.
    const norm = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase('es');
    const n = norm(nombre);
    return acta.firmas.find((f) => f.rol.toLowerCase().includes('jurado') && norm(f.nombre ?? '') === n);
  }

  async function guardarObs() {
    if (!id) return;
    setGuardandoObs(true); setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/${id}`, { observaciones: obs });
      setOkMsg('Observaciones guardadas.');
      await cargar();
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setGuardandoObs(false);
    }
  }

  async function guardarNota(nota: Exclude<Nota, null>) {
    if (!id) return;
    setGuardandoNota(true); setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/${id}`, { nota });
      setOkMsg('Resultado registrado.');
      await cargar();
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setGuardandoNota(false);
    }
  }

  async function guardarCalificacion(c: Calificacion) {
    if (!id) return;
    setGuardandoNota(true); setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/${id}/ajustes`, { calificacion: c });
      setOkMsg(`Calificación ${c} registrada.`);
      await cargar();
    } catch (e: any) {
      if (e?.response?.data?.error === 'TIENE_FIRMAS') {
        setErr('El acta ya tiene firmas. Para cambiar la calificación usa «Editar datos»: te pedirá confirmar que se vuelva a firmar.');
      } else setErr(formatBackendError(e));
    } finally {
      setGuardandoNota(false);
    }
  }

  async function generarAhora() {
    if (!id) return;
    setAccion('generar'); setErr(''); setOkMsg('');
    try {
      await api.post(`/actas/${id}/generar`);
      setOkMsg('Acta generada (también las de los demás autores del proyecto). Ya se puede habilitar la firma.');
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setAccion('');
      await cargar();
    }
  }

  // PDF de ESTA acta con sus firmas electrónicas y la hoja de certificado
  // (Daniel, 04/12/2026). Lo arma el servidor, igual al que se archiva.
  const [bajandoPdf, setBajandoPdf] = useState(false);
  async function descargarPdf() {
    if (!id || !acta) return;
    setBajandoPdf(true); setErr('');
    try {
      await descargarPdfActa(acta.id, acta.nombre_participante);
    } catch (e) {
      setErr(formatBackendError(e));
    } finally { setBajandoPdf(false); }
  }

  // Copia firmada a coordinación y asistentes, solo cuando el super admin la
  // ordena (la automática quedó apagada: Daniel, 04/12/2026).
  const [enviandoCopia, setEnviandoCopia] = useState(false);
  async function enviarCopia() {
    if (!id || !acta) return;
    if (!(await confirmar('Se enviará el PDF firmado de esta acta a los correos de «Copia de actas firmadas» de su modalidad y a las asistentes de programa de su cohorte. ¿Enviar?'))) return;
    setEnviandoCopia(true); setErr(''); setOkMsg('');
    try {
      const r = await api.post(`/actas/${id}/enviar-copia`, {}, { timeout: 120000 });
      const d = r.data as { enviada?: string[]; fallida?: string[] };
      const ok = d.enviada?.length ?? 0; const mal = d.fallida?.length ?? 0;
      if (mal) setErr(`Copia enviada a ${ok} correo${ok === 1 ? '' : 's'}; falló en ${mal}: ${d.fallida!.join(', ')}`);
      else setOkMsg(`Copia firmada enviada a ${ok} correo${ok === 1 ? '' : 's'}.`);
    } catch (e) {
      setErr(formatBackendError(e));
    } finally { setEnviandoCopia(false); }
  }

  // Enlaces de firma SIN mandar correo, para pasarlos por WhatsApp u otro medio
  // cuando alguien dice que no le llegó (Daniel, 04/12/2026). Los enlaces que ya
  // se mandaron por correo siguen sirviendo.
  async function obtenerEnlaces() {
    if (!id || !acta) return;
    setAccion('enlaces'); setErr(''); setOkMsg(''); setEnlaces(null);
    try {
      const r = await api.post(`/actas/${id}/enviar`, { enviar_correo: false });
      const lista = (r.data as any)?.enlaces ?? [];
      setSinCorreo(true);
      setEnlaces(lista);
      if (lista.length) setOkMsg(`${lista.length} enlace${lista.length === 1 ? '' : 's'} de firma listo${lista.length === 1 ? '' : 's'}. No se envió ningún correo: usa «🔗 Copiar enlace» al lado de cada firmante.`);
      else setOkMsg('No hay firmantes pendientes en este paso: no se creó ningún enlace.');
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setAccion('');
      await cargar();
    }
  }

  // soloParticipante: el correo va SOLO al participante (y a los demás autores
  // del proyecto), no al director ni a los jurados. Lo pidió Daniel el
  // 03/12/2026 para las actas de Caso cuyos jurados firmaron en papel.
  async function enviarAFirma(soloParticipante = false) {
    if (!id || !acta) return;
    const cierre = acta.estado === 'lista_para_cierre';
    const bp = acta.modalidad === 'business_plan';
    if (!(await confirmar({
      titulo: soloParticipante ? 'Enviar correo solo a los participantes de este proyecto' : 'Enviar correos de firma de este proyecto',
      mensaje: soloParticipante
        ? 'Se enviará SOLO a cada autor del proyecto que aún no firma un correo con el enlace de su acta para revisarla y firmarla. Al director y a los jurados no se les escribe.'
        : bp
        ? 'Se enviará a cada autor del proyecto que aún no firma un correo con el enlace de su acta para revisarla y firmarla. Al profesor y al Director de Cohorte se les manda en bloque.'
        : cierre
        ? 'Se enviará el enlace de firma del cierre al Director de Cohorte.'
        : 'Se enviará a cada autor del proyecto y a cada firmante pendiente (profesor o director y jurados) un correo con su enlace para revisar y firmar.',
      aceptar: 'Enviar',
    }))) return;
    setAccion('enviar'); setErr(''); setOkMsg(''); setEnlaces(null); setSinCorreo(false);
    try {
      const r = await api.post(`/actas/${id}/enviar`, soloParticipante ? { roles: ['participante'] } : {});
      const lista = (r.data as any)?.enlaces ?? [];
      const sinEnviar: Array<{ participante: string; motivo: string }> = (r.data as any)?.sin_enviar ?? [];
      const nActas = ((r.data as any)?.actas ?? [id]).length;
      setEnlaces(lista);
      // Lo que dice la pantalla sale de lo que pasó con CADA correo. Antes
      // decía «Correos de firma enviados» también cuando Zoho los rechazaba
      // (03/12/2026, cuenta bloqueada por «actividad inusual»).
      const salieron = lista.filter((e: any) => e.correo === 'enviado').length;
      const fallaron = lista.length - salieron;
      const proyecto = nActas > 1 ? ` (${nActas} actas del proyecto)` : '';
      const base = lista.length
        ? `${salieron} correo${salieron === 1 ? '' : 's'} de firma enviado${salieron === 1 ? '' : 's'}${fallaron ? `, ${fallaron} fallaron` : ''}${proyecto}.`
        : bp ? 'Los autores ya firmaron: no había a quién escribir. Al profesor y al Director de Cohorte se les manda en bloque.'
        : 'No se envió ningún correo: no había firmantes pendientes en este paso.';
      const aviso = sinEnviar.length
        ? ` No se envió la de ${sinEnviar.map((s) => `${s.participante} (${s.motivo})`).join(', ')}.`
        : '';
      if (fallaron) setErr(base + ' Revisa abajo a quién no le llegó.' + aviso);
      else setOkMsg(base + aviso);
    } catch (e) {
      setErr(formatBackendError(e));
    } finally {
      setAccion('');
      await cargar();
    }
  }

  if (loading) return <p className="text-inalde-gray text-sm">Cargando acta…</p>;

  if (!acta) {
    return (
      <>
        {err && <div className="mb-6 rounded border-l-4 border-inalde-red bg-red-50 px-4 py-3 text-sm whitespace-pre-wrap">{err}</div>}
        <Link to="/admin/actas" className="text-xs text-inalde-gray hover:text-inalde-red">← Volver al panel</Link>
      </>
    );
  }

  // Volver a la MISMA cohorte, con esta acta a la vista (no a la primera cohorte).
  const volverAlPanel = `/admin/actas?cohorte=${encodeURIComponent(acta.cohorte_id)}&ver=${acta.id}`;
  const esBP = acta.modalidad === 'business_plan';
  const esCaso = acta.modalidad === 'caso';
  const cerrada = ['anulada', 'archivada'].includes(acta.estado);
  const puedeEnviar = !cerrada && !['faltan_datos', 'completa'].includes(acta.estado);

  return (
    <>
      <div className="flex items-center justify-between gap-4 mb-6">
        <Link to={volverAlPanel} className="text-xs text-inalde-gray hover:text-inalde-red">← Volver al panel</Link>
        {acta.faltan.length > 0 && (
          <span className="text-[10px] uppercase tracking-wider font-semibold text-inalde-red">Faltan datos: {acta.faltan.join(', ')}</span>
        )}
      </div>

      {err && <div className="mb-6 rounded border-l-4 border-inalde-red bg-red-50 px-4 py-3 text-sm whitespace-pre-wrap">{err}</div>}
      {okMsg && <div className="mb-6 rounded border-l-4 border-green-600 bg-green-50 px-4 py-3 text-sm text-green-800">{okMsg}</div>}

      {/* Acciones del super admin sobre ESTA acta */}
      <div className="max-w-3xl mx-auto mb-6 flex flex-wrap gap-3">
          {/* El PDF sale en cualquier estado, también archivada o anulada (con su marca). */}
          <button type="button" className="btn-inalde-secondary" onClick={() => { void descargarPdf(); }} disabled={bajandoPdf}>
            {bajandoPdf ? 'Preparando PDF…' : '📄 Descargar PDF con firmas'}
          </button>
          {acta.estado === 'completa' && (
            <button type="button" className="btn-inalde-secondary" onClick={() => { void enviarCopia(); }} disabled={enviandoCopia}>
              {enviandoCopia ? 'Enviando copia…' : '✉️ Enviar copia firmada'}
            </button>
          )}
          {!cerrada && (
          <button type="button" className="btn-inalde-secondary" onClick={() => setEditando((v) => !v)} disabled={!!accion}>
            {editando ? 'Cerrar edición' : '✏️ Editar datos'}
          </button>
          )}
          {acta.estado === 'faltan_datos' && (
            <button type="button" className="btn-inalde-secondary" onClick={() => { void generarAhora(); }} disabled={!!accion}>
              {accion === 'generar' ? 'Generando…' : 'Generar ahora'}
            </button>
          )}
          {puedeEnviar && (
            <button type="button" className="btn-inalde-primary" onClick={() => { void enviarAFirma(); }} disabled={!!accion}>
              {accion === 'enviar' ? 'Enviando…' : '✉️ Enviar correos de firma de este proyecto'}
            </button>
          )}
          {/* En Business Plan el botón de correos ya escribe solo a los autores. */}
          {puedeEnviar && !esBP && acta.estado !== 'lista_para_cierre'
            && acta.firmas.find((f) => f.rol === 'participante')?.estado !== 'firmada' && (
            <button type="button" className="btn-inalde-secondary" onClick={() => { void enviarAFirma(true); }} disabled={!!accion}>
              {accion === 'enviar' ? 'Enviando…' : '✉️ Enviar correo solo a los participantes'}
            </button>
          )}
          {puedeEnviar && (
            <button type="button" className="btn-inalde-secondary" onClick={() => { void obtenerEnlaces(); }} disabled={!!accion}>
              {accion === 'enlaces' ? 'Creando…' : '🔗 Copiar enlaces de firma (sin correo)'}
            </button>
          )}
      </div>

      {enlaces && enlaces.length > 0 && (
        <div className="card-inalde p-4 max-w-3xl mx-auto mb-6 space-y-1">
          <p className="text-[11px] text-inalde-gray mb-2">
            «Copiar enlace» copia el mismo enlace del correo, para mandarlo por WhatsApp u otro medio si a alguien no le llegó.
            Es personal: solo sirve para las actas de esa persona.
          </p>
          {enlaces.map((e, i) => (
            <div key={i} className="text-xs flex items-baseline justify-between gap-2">
              <span className="truncate"><strong>{e.nombre}</strong> <span className="text-inalde-gray">· {e.rol}</span></span>
              <span className="inline-flex items-baseline gap-3">
                <span className={`whitespace-nowrap ${e.correo === 'enviado' ? 'text-green-700' : e.correo == null && sinCorreo ? 'text-inalde-gray' : 'text-inalde-red'}`}>
                  {e.correo === 'enviado' ? '✓ correo enviado'
                    : e.correo == null && sinCorreo ? 'enlace listo, sin correo'
                    : (e.email ? `no enviado (${e.correo ?? 'error'})` : 'sin correo: ponlo en «Editar datos»')}
                </span>
                {e.enlace && <CopiarEnlace enlace={e.enlace} />}
              </span>
            </div>
          ))}
        </div>
      )}

      {editando && (
        <EditarDatos
          acta={acta}
          onCancelar={() => setEditando(false)}
          onGuardado={(msg) => { setEditando(false); setOkMsg(msg); void cargar(); }}
        />
      )}

      {/* Hoja del acta v3 */}
      <div className="bg-white border-2 border-inalde-gray-light rounded-lg shadow-inalde-card max-w-3xl mx-auto">
        {/* Encabezado institucional */}
        <div className="border-b-[3px] border-inalde-red px-6 sm:px-10 py-5 flex items-center gap-4">
          <img src="/inalde-logo.jpg" alt="INALDE Business School" className="h-12 w-auto" />
          <div className="border-l border-inalde-gray-light pl-4">
            <p className="font-primary font-extrabold text-[0.7rem] tracking-widest uppercase text-inalde-text">INALDE Business School</p>
            <p className="text-[0.62rem] uppercase tracking-wider text-inalde-gray leading-tight mt-0.5">
              Proceso Ejecución de Programas · Formato de Acta Proyecto de Grado MBA · Versión 3
            </p>
          </div>
        </div>

        <div className="px-6 sm:px-10 py-8">
          <h1 className="font-primary font-extrabold text-lg text-center text-inalde-text uppercase tracking-wide mb-8">
            Acta de Evaluación — Sustentación Proyecto de Grado
          </h1>

          {/* Modalidad (checkbox X en la que aplica) */}
          <div className="flex flex-wrap gap-5 justify-center mb-8">
            {MODALIDADES.map((m) => {
              const marcada = acta.modalidad === m.key;
              return (
                <span key={m.key} className="inline-flex items-center gap-2 text-sm">
                  <span className={`inline-flex items-center justify-center w-5 h-5 border-2 font-bold ${marcada ? 'border-inalde-red text-inalde-red' : 'border-inalde-gray-light text-transparent'}`}>X</span>
                  <span className={marcada ? 'font-semibold text-inalde-text' : 'text-inalde-gray'}>{m.label}</span>
                </span>
              );
            })}
          </div>

          {/* Fecha y lugar */}
          <div className="grid sm:grid-cols-2 gap-4 mb-6">
            <div>
              <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray">Fecha de sustentación</p>
              <p className="text-sm text-inalde-text border-b border-inalde-gray-light py-1">{fmtFecha(acta.fecha_sustentacion)}</p>
            </div>
            <div>
              <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray">Lugar</p>
              <p className="text-sm text-inalde-text border-b border-inalde-gray-light py-1">{acta.lugar || '—'}</p>
            </div>
          </div>

          {/* Participante */}
          <div className="mb-6">
            <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray">Nombre del participante</p>
            <div className="flex items-center justify-between flex-wrap gap-x-3 gap-y-1 border-b border-inalde-gray-light py-1">
              <p className="text-sm font-semibold text-inalde-text">{acta.nombre_participante}</p>
              <FirmaEstado firma={firmaDe('participante')} />
            </div>
          </div>

          {/* Proyecto */}
          <div className="mb-6">
            <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray">Nombre del proyecto</p>
            <p className="text-sm text-inalde-text border-b border-inalde-gray-light py-1">{acta.nombre_proyecto || '—'}</p>
          </div>

          {/* Director del proyecto */}
          <div className="mb-6">
            {/* En Business Plan firma el Profesor NAVES, con rol «profesor»: buscar
                solo «director de proyecto» dejaba su firma en «Pendiente» aunque ya
                había firmado y no había cómo volver a firmar (Daniel, 04/12/2026). */}
            <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray">{esBP ? 'Profesor NAVES' : 'Director del proyecto'}</p>
            <div className="flex items-center justify-between flex-wrap gap-x-3 gap-y-1 border-b border-inalde-gray-light py-1">
              <p className="text-sm text-inalde-text">{acta.director_nombre || '—'}</p>
              <FirmaEstado firma={esBP ? firmaDe('profesor') : firmaDe('director de proyecto', 'director_proyecto', 'director del proyecto')} />
            </div>
          </div>

          {/* Sustentación / jurados */}
          <div className="mb-6">
            <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-2">Sustentación</p>
            {esBP ? (
              <p className="text-sm text-inalde-gray italic">Business Plan — sin jurados.</p>
            ) : acta.jurados.length === 0 ? (
              <p className="text-sm text-inalde-red">Pendiente: aún no se han registrado los jurados.</p>
            ) : (
              <div className="flex flex-col gap-1">
                {acta.jurados.map((j, i) => {
                  const nombre = nombreJurado(j);
                  return (
                    <div key={i} className="flex items-center justify-between flex-wrap gap-x-3 gap-y-1 border-b border-inalde-gray-light py-1">
                      <p className="text-sm text-inalde-text">Jurado {i + 1}: {nombre}</p>
                      <FirmaEstado firma={firmaDeJurado(nombre)} />
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Nota */}
          <div className="mb-6">
            <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1">{esCaso ? 'Calificación' : 'Nota / resultado'}</p>
            {esCaso ? (
              <div className="flex flex-wrap items-center gap-2">
                {ESCALA.map((c) => (
                  <button key={c} type="button" onClick={() => { void guardarCalificacion(c); }} disabled={guardandoNota || cerrada}
                    className={`min-w-[48px] px-3 py-1.5 rounded border-2 font-primary font-bold text-sm ${acta.calificacion === c ? 'border-inalde-red bg-red-50 text-inalde-red' : 'border-inalde-gray-light text-inalde-text hover:border-inalde-gray'}`}>
                    {c}
                  </button>
                ))}
                <span className="text-xs text-inalde-gray">
                  {acta.calificacion
                    ? (acta.nota === 'aceptado' ? 'Aprobado' : 'No aprobado')
                    : acta.nota ? `Registrado antes de la escala: ${acta.nota}` : 'Selecciona la calificación.'}
                </span>
              </div>
            ) : acta.nota ? (
              <span className={`inline-block text-sm font-primary font-bold uppercase tracking-wider px-3 py-1 rounded ${acta.nota === 'aceptado' ? 'bg-green-100 text-green-800' : 'bg-red-100 text-inalde-red'}`}>
                {acta.nota === 'aceptado' ? 'Aceptado' : 'Rechazado'}
              </span>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-inalde-secondary" onClick={() => guardarNota('aceptado')} disabled={guardandoNota}>Aceptado</button>
                <button type="button" className="btn-inalde-ghost" onClick={() => guardarNota('rechazado')} disabled={guardandoNota}>Rechazado</button>
                <span className="text-xs text-inalde-gray self-center">Selecciona el resultado de la sustentación.</span>
              </div>
            )}
          </div>

          {/* Observaciones (editable) */}
          <div className="mb-8">
            <p className="text-[0.65rem] uppercase tracking-wider font-semibold text-inalde-gray mb-1">Observaciones</p>
            <textarea className="input-inalde min-h-[110px] resize-y !text-sm" value={obs} onChange={(e) => setObs(e.target.value)} placeholder="Observaciones del jurado / director…" />
            <div className="mt-2">
              <button type="button" className="btn-inalde-secondary" onClick={guardarObs} disabled={guardandoObs || obs === (acta.observaciones ?? '')}>
                {guardandoObs ? 'Guardando…' : 'Guardar observaciones'}
              </button>
            </div>
          </div>

          {/* Cierre — Director de Cohorte */}
          <BloqueFirma
            titulo="Cierre — Director de Cohorte"
            nombre={acta.director_mba_nombre}
            cargo={acta.director_mba_cargo}
            firma={firmaDe('director mba', 'director_mba', 'mba')}
          />
        </div>
      </div>

      <div className="mt-8 text-center">
        <Link to={volverAlPanel} className="text-xs text-inalde-gray hover:text-inalde-red">← Volver al panel</Link>
      </div>
    </>
  );
}
