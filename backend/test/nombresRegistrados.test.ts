import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nombreCanonico } from '../src/lib/nombresRegistrados.js';

const REG = ['Javier Tovar Márquez', 'Juan Manuel Vicaría Delgado', 'Juan Manuel Parra Torres', 'Juan Pablo Dávila Velásquez', 'Cindy Pinzón Rios'];

test('nombre incompleto → nombre registrado (acta 116)', () => {
  assert.equal(nombreCanonico('Javier Tovar', REG), 'Javier Tovar Márquez');
  assert.equal(nombreCanonico('  javier   tovar ', REG), 'Javier Tovar Márquez');
});

test('sin tildes o en otras mayúsculas → nombre registrado (acta 60)', () => {
  assert.equal(nombreCanonico('Juan Manuel Vicaria Delgado', REG), 'Juan Manuel Vicaría Delgado');
  assert.equal(nombreCanonico('JUAN PABLO DAVILA VELASQUEZ', REG), 'Juan Pablo Dávila Velásquez');
});

test('ambiguo o una sola palabra → se deja como se escribió', () => {
  assert.equal(nombreCanonico('Juan Manuel', REG), 'Juan Manuel');
  assert.equal(nombreCanonico('Javier', REG), 'Javier');
});

test('persona externa → se deja como se escribió', () => {
  assert.equal(nombreCanonico('María Fernanda Ruiz', REG), 'María Fernanda Ruiz');
  assert.equal(nombreCanonico('Tovar Márquez', REG), 'Tovar Márquez');
});

test('el mismo nombre repetido en dos listas no cuenta como ambiguo', () => {
  assert.equal(nombreCanonico('Juan Manuel Vicaria', [...REG, 'Juan Manuel Vicaría Delgado']), 'Juan Manuel Vicaría Delgado');
});
