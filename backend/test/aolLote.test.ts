import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { correrLote, nuevoEstadoLote, type TrabajoLote } from '../src/services/aol/lote.js';

// trabajos.ts importa el cliente de Supabase, que exige estas variables al cargar.
process.env.SUPABASE_URL ??= 'https://falso.supabase.invalid';
process.env.SUPABASE_ANON_KEY ??= 'x';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'x';
process.env.SUPABASE_JWT_SECRET ??= 'x';
let estadoAnalisis: typeof import('../src/services/aol/trabajos.js').estadoAnalisis;
let porAnalizar: typeof import('../src/services/aol/trabajos.js').porAnalizar;
before(async () => ({ estadoAnalisis, porAnalizar } = await import('../src/services/aol/trabajos.js')));

const trabajos = (n: number): TrabajoLote[] => Array.from({ length: n }, (_, i) => ({ proyecto_id: `p${i}`, proyecto: `Trabajo ${i}` }));
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('correrLote («Analizar todos»)', () => {
  it('analiza todos, de dos en dos como máximo, y cuenta analizados y bloqueados', async () => {
    let activos = 0, maxActivos = 0;
    const lista = trabajos(7);
    const estado = nuevoEstadoLote(lista.length);
    await correrLote(lista, async (t) => {
      activos++; maxActivos = Math.max(maxActivos, activos);
      await espera(5);
      activos--;
      return { bloqueado: t.proyecto_id === 'p3' };
    }, estado);
    assert.equal(maxActivos, 2);
    assert.equal(estado.estado, 'terminado');
    assert.equal(estado.hechos, 7);
    assert.equal(estado.analizados, 6);
    assert.equal(estado.bloqueados, 1);
    assert.deepEqual(estado.en_curso, []);
    assert.ok(estado.terminado_en);
  });

  it('un error no detiene el lote y se reinicia la cuenta con un éxito', async () => {
    const lista = trabajos(6);
    const estado = nuevoEstadoLote(lista.length);
    const fallan = new Set(['p0', 'p1', 'p3', 'p4']);
    await correrLote(lista, async (t) => {
      if (fallan.has(t.proyecto_id)) throw new Error(`fallo ${t.proyecto_id}`);
      return { bloqueado: false };
    }, estado, { concurrencia: 1 });
    assert.equal(estado.estado, 'terminado');
    assert.equal(estado.hechos, 6);
    assert.equal(estado.errores.length, 4);
    assert.equal(estado.analizados, 2);
  });

  it('se detiene tras 3 errores seguidos y no empieza más', async () => {
    const lista = trabajos(10);
    const estado = nuevoEstadoLote(lista.length);
    const llamados: string[] = [];
    await correrLote(lista, async (t) => { llamados.push(t.proyecto_id); throw new Error('IA_NO_CONFIGURADA'); }, estado, { concurrencia: 1 });
    assert.equal(estado.estado, 'detenido');
    assert.deepEqual(llamados, ['p0', 'p1', 'p2']);
    assert.equal(estado.hechos, 3);
    assert.match(estado.motivo ?? '', /3 errores seguidos.*IA_NO_CONFIGURADA/);
  });

  it('lista vacía: termina sin llamar a nadie', async () => {
    const estado = nuevoEstadoLote(0);
    await correrLote([], async () => { throw new Error('no debería llamarse'); }, estado);
    assert.equal(estado.estado, 'terminado');
    assert.equal(estado.hechos, 0);
  });
});

describe('estadoAnalisis y porAnalizar', () => {
  const traits = (confianza = 'alta') => ({ traits: [{ trait: 1, confianza }] });
  it('cada caso con su estado', () => {
    assert.equal(estadoAnalisis(true, false, undefined, undefined), 'sin_analizar');
    assert.equal(estadoAnalisis(false, false, undefined, undefined), 'sin_entrega');
    assert.equal(estadoAnalisis(true, false, undefined, { estado: 'procesando' }), 'analizando');
    assert.equal(estadoAnalisis(true, true, traits(), { estado: 'procesando' }), 'analizando');
    assert.equal(estadoAnalisis(true, false, undefined, { estado: 'error', error: 'x' }), 'error');
    assert.equal(estadoAnalisis(true, true, { bloqueado: true, compuertas: ['Sin tabla de contenido'] }, undefined), 'bloqueado');
    assert.equal(estadoAnalisis(true, true, traits('baja'), undefined), 'revisar');
    assert.equal(estadoAnalisis(true, true, traits(), undefined), 'sugerencia');
  });
  it('una corrida fallida no tapa el análisis que sigue vigente', () => {
    assert.equal(estadoAnalisis(true, true, traits(), { estado: 'error', error: 'x' }), 'sugerencia');
  });
  it('«Analizar todos» toma solo entrega completa, sin análisis y sin calificar', () => {
    const base = { proyecto_id: 'p', proyecto: 'P', integrantes: '', entrega: { bp: true, one_pager: true, logo: true, modelo: true }, completa: true, error_analisis: null };
    assert.equal(porAnalizar({ ...base, estado_analisis: 'sin_analizar', estado_aol: 'pendiente' }), true);
    assert.equal(porAnalizar({ ...base, estado_analisis: 'error', estado_aol: 'pendiente' }), true);
    assert.equal(porAnalizar({ ...base, estado_analisis: 'sin_analizar', estado_aol: 'calificado' }), false);
    for (const e of ['sugerencia', 'revisar', 'bloqueado', 'analizando'] as const) {
      assert.equal(porAnalizar({ ...base, estado_analisis: e, estado_aol: 'pendiente' }), false);
    }
    assert.equal(porAnalizar({ ...base, completa: false, estado_analisis: 'sin_entrega', estado_aol: 'pendiente' }), false);
  });
});
