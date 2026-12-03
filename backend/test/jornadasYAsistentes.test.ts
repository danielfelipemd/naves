import { describe, it as test } from 'node:test';
import assert from 'node:assert/strict';
const expect = (v: unknown) => ({ toEqual: (e: unknown) => assert.deepEqual(v, e), toBe: (e: unknown) => assert.equal(v, e) });
import { normalizarAsistentes } from '../src/lib/asistentes.js';
import { jornadasDeLosHitos, sumarDias } from '../src/lib/jornadas.js';

describe('jornadas desde los hitos 12 y 13', () => {
  const hitos = new Map<number, string | null>([[12, '2027-06-11'], [13, '2027-06-18']]);
  test('un día por hito (como siempre)', () => {
    expect(jornadasDeLosHitos(hitos, false)).toEqual([
      { numero: 1, fecha: '2027-06-11' }, { numero: 2, fecha: '2027-06-18' },
    ]);
  });
  test('jornadas de dos días: MBA FS 25-27 → 11, 12, 18 y 19 de junio', () => {
    expect(jornadasDeLosHitos(hitos, true)).toEqual([
      { numero: 1, fecha: '2027-06-11' }, { numero: 2, fecha: '2027-06-12' },
      { numero: 3, fecha: '2027-06-18' }, { numero: 4, fecha: '2027-06-19' },
    ]);
  });
  test('un hito sin fecha no produce jornada', () => {
    expect(jornadasDeLosHitos(new Map([[12, '2027-06-11'], [13, null]]), true)).toEqual([
      { numero: 1, fecha: '2027-06-11' }, { numero: 2, fecha: '2027-06-12' },
    ]);
  });
  test('sumar días cruza el fin de mes sin zona horaria', () => {
    expect(sumarDias('2027-06-30', 1)).toBe('2027-07-01');
    expect(sumarDias('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('asistentes de programa', () => {
  test('limpia, pasa a minúsculas y quita repetidos y filas vacías', () => {
    const r = normalizarAsistentes([
      { nombre: ' Susana  Jaime ', email: ' Susana.Jaime@inalde.edu.co ' },
      { nombre: 'Susana', email: 'susana.jaime@inalde.edu.co' },
      { nombre: '', email: '' },
    ]);
    expect(r).toEqual({ ok: true, valor: [{ nombre: 'Susana Jaime', email: 'susana.jaime@inalde.edu.co' }] });
  });
  test('exige correo y nombre', () => {
    expect(normalizarAsistentes([{ nombre: 'Sin correo', email: '' }]).ok).toBe(false);
    expect(normalizarAsistentes([{ nombre: '', email: 'a@inalde.edu.co' }]).ok).toBe(false);
  });
  test('rechaza correos con tilde o mal escritos', () => {
    expect(normalizarAsistentes([{ nombre: 'X', email: 'cindy.pinzón@inalde.edu.co' }]).ok).toBe(false);
    expect(normalizarAsistentes([{ nombre: 'X', email: 'sin-arroba.com' }]).ok).toBe(false);
  });
  test('sin lista no hay asistentes', () => {
    expect(normalizarAsistentes(null)).toEqual({ ok: true, valor: [] });
  });
});
