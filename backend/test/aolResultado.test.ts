import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizarResultado, corregirTotalEnParrafo } from '../src/services/aol/resultado.js';
import type { ResultadoJuicio } from '../src/services/aol/juicio.js';

// Casos reales de la MBA INT 24-26 (análisis del 03/12/2026), reducidos.
const linea = (trait: number, puntaje: number, razon = 'razón', evidencia = 'cita') =>
  ({ trait, puntaje, razon, evidencia, ubicacion: 'p. 1', sugerencia: '', confianza: 'alta' });
const juicio = (traits: ReturnType<typeof linea>[], total: number, on_standard: boolean, parrafo = ''): ResultadoJuicio =>
  ({ traits, total, on_standard, parrafo, modelo_financiero: { interna: [], coherencia_bp: [] } });

describe('normalizarResultado: la cuenta la hace el servidor', () => {
  it('total = suma de los 6 traits aunque la IA escriba otro (Consultoría: suma 13, total 15)', () => {
    const { resultado, faltantes } = normalizarResultado(juicio(
      [linea(1, 2), linea(2, 2), linea(3, 3), linea(4, 2), linea(5, 2), linea(6, 2)], 15, true));
    assert.deepEqual(faltantes, []);
    assert.equal(resultado.total, 13);
    assert.equal(resultado.on_standard, true);
    assert.ok(resultado.correcciones?.some((c) => c.includes('15') && c.includes('13')));
  });

  it('on_standard sale del corte de 12, no de la IA (Coemsa: suma 11 con on_standard = true)', () => {
    const { resultado } = normalizarResultado(juicio(
      [linea(1, 2), linea(2, 2), linea(3, 2), linea(4, 2), linea(5, 2), linea(6, 1)], 11, true));
    assert.equal(resultado.total, 11);
    assert.equal(resultado.on_standard, false);
  });

  it('12 exactos es on standard', () => {
    const { resultado } = normalizarResultado(juicio([1, 2, 3, 4, 5, 6].map((t) => linea(t, 2)), 12, false));
    assert.equal(resultado.on_standard, true);
  });

  it('un trait repetido queda una vez, con la línea más completa (Piscícola: 7 líneas, la copia sin razón)', () => {
    const { resultado, repetidos, faltantes } = normalizarResultado(juicio(
      [linea(1, 3), linea(2, 3), linea(2, 3, '', ''), linea(3, 3), linea(4, 2), linea(5, 2), linea(6, 2)], 15, true));
    assert.deepEqual(repetidos, [2]);
    assert.deepEqual(faltantes, []);
    assert.equal(resultado.traits.length, 6);
    assert.deepEqual(resultado.traits.map((t) => t.trait), [1, 2, 3, 4, 5, 6]);
    assert.equal(resultado.traits[1].razon, 'razón');
    assert.equal(resultado.total, 15);
  });

  it('si falta un trait lo dice y no da on standard ni toca el párrafo', () => {
    const { resultado, faltantes } = normalizarResultado(juicio(
      [linea(1, 3), linea(2, 3), linea(3, 3), linea(4, 3), linea(5, 3)], 18, true, 'Total 18/18, on standard.'));
    assert.deepEqual(faltantes, [6]);
    assert.equal(resultado.on_standard, false);
    assert.equal(resultado.parrafo, 'Total 18/18, on standard.');
  });

  it('ignora traits fuera de 1-6 y las ordena', () => {
    const { resultado, faltantes } = normalizarResultado(juicio(
      [linea(6, 1), linea(7, 3), linea(5, 1), linea(4, 1), linea(3, 1), linea(2, 1), linea(1, 1)], 9, false));
    assert.deepEqual(faltantes, []);
    assert.deepEqual(resultado.traits.map((t) => t.trait), [1, 2, 3, 4, 5, 6]);
    assert.equal(resultado.total, 6);
  });

  it('el párrafo dice el total calculado', () => {
    const { resultado } = normalizarResultado(juicio(
      [linea(1, 2), linea(2, 2), linea(3, 2), linea(4, 2), linea(5, 2), linea(6, 1)], 15, true,
      'El trabajo es sólido. Calificación sugerida: 15/18, on standard.'));
    assert.equal(resultado.parrafo, 'El trabajo es sólido. Calificación sugerida: 11/18, below standard.');
  });
});

describe('corregirTotalEnParrafo', () => {
  it('cambia la cifra y el estándar, respetando mayúsculas', () => {
    assert.equal(corregirTotalEnParrafo('Total: 15 / 18 — On Standard.', 11, false), 'Total: 11/18 — Below Standard.');
    assert.equal(corregirTotalEnParrafo('Suma 10/18, below-standard', 13, true), 'Suma 13/18, on-standard');
  });
  it('no toca otras cifras ni un texto sin total', () => {
    assert.equal(corregirTotalEnParrafo('Hay 3 de 6 traits y un TAM de 18 mil millones.', 12, true),
      'Hay 3 de 6 traits y un TAM de 18 mil millones.');
    assert.equal(corregirTotalEnParrafo('', 12, true), '');
  });
});
