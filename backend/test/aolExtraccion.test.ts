import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {
  textoBpParaIa, excelParaIa, MAX_TEXTO_BP, MAX_EXCEL, MAX_EXCEL_POR_HOJA,
} from '../src/services/aol/extraccion.js';

const TRAITS = [1, 2, 3, 4, 5, 6].map((id) => ({ id, nombre_en: `Trait ${id}`, fuente_ia: `Sección ${id}` }));

// Un BP de 25 páginas de ~3.000 caracteres (la mediana medida es ~68.000 en total),
// donde casi todas las páginas nombran mercado, cliente o lo financiero: con la
// extracción anterior, las páginas se repetían por trait y el corte de 120.000
// caracteres dejaba fuera los traits 5 y 6 (33 de 34 trabajos de INT 24-26).
const paginaTipo = (n: number) => ({
  num: n,
  text: `Página ${n}. Análisis de mercado, cliente y competidor; flujo de caja y VPN del proyecto; canvas y oferta de valor. `.repeat(25),
});
const BP = Array.from({ length: 25 }, (_, i) => paginaTipo(i + 1));

describe('textoBpParaIa', () => {
  it('cada página va una sola vez y llegan las 25, aunque todas sean «relevantes»', () => {
    const t = textoBpParaIa(BP, TRAITS);
    for (let n = 1; n <= 25; n++) assert.equal(t.split(`[p.${n}] `).length - 1, 1, `p.${n}`);
    assert.ok(!t.includes('RECORTADO'));
  });

  it('la guía nombra los 6 traits, con sus páginas, y el 5 apunta al Excel', () => {
    const t = textoBpParaIa([{ num: 1, text: 'Resumen ejecutivo' }, { num: 2, text: 'Sección 8. Flujo de caja y VPN' }, { num: 3, text: 'Canvas del negocio' }], TRAITS);
    for (const id of [1, 2, 3, 4, 5, 6]) assert.match(t, new RegExp(`- TRAIT ${id} — Trait ${id}\\. LA IA CONSULTA: Sección ${id}\\.`));
    assert.match(t, /TRAIT 4 .*todo el documento/);
    assert.match(t, /TRAIT 5 .*páginas p\.2; y el MODELO FINANCIERO EN EXCEL/);
    assert.match(t, /TRAIT 6 .*páginas p\.3\./);
    assert.match(t, /TRAIT 2 .*ninguna página lo nombra/);
  });

  it('una página sin texto se nombra, no desaparece', () => {
    const t = textoBpParaIa([{ num: 1, text: 'Hola' }, { num: 2, text: '   ' }], TRAITS);
    assert.match(t, /\[p\.2\] \(página sin texto legible/);
  });

  it('solo un documento enorme se recorta, y lo dice con las páginas que faltan', () => {
    const grande = Array.from({ length: 80 }, (_, i) => ({ num: i + 1, text: 'x'.repeat(3000) }));
    const t = textoBpParaIa(grande, TRAITS);
    assert.ok(t.length < MAX_TEXTO_BP + 5000);
    assert.match(t, /\[TEXTO RECORTADO POR TAMAÑO: no se incluyen las páginas \d+ a 80\]/);
  });
});

function libro(hojas: Array<[string, (ws: ExcelJS.Worksheet) => void]>) {
  const wb = new ExcelJS.Workbook();
  for (const [nombre, llenar] of hojas) llenar(wb.addWorksheet(nombre));
  return wb;
}

describe('excelParaIa', () => {
  it('las hojas de estados financieros van primero, aunque la portada esté antes', () => {
    const wb = libro([
      ['Portada', (ws) => { ws.getCell('A1').value = 'Modelo financiero'; }],
      ['Supuestos', (ws) => { ws.getCell('A1').value = 'Inflación'; ws.getCell('B1').value = 0.05; }],
      ['PyG', (ws) => { ws.getCell('A1').value = 'Ingresos'; ws.getCell('B1').value = 100; }],
      ['Balance General', (ws) => { ws.getCell('A1').value = 'Total activo'; ws.getCell('B1').value = 500; }],
    ]);
    const t = excelParaIa(wb);
    const pos = ['Balance General', 'PyG', 'Supuestos', 'Portada'].map((h) => t.indexOf(`--- Hoja ${h}`));
    assert.deepEqual([...pos].sort((a, b) => a - b), pos);
    assert.ok(pos.every((p) => p >= 0));
  });

  it('una celda combinada se lee una vez (antes se repetía en cada columna: Nutrición, Ecofill)', () => {
    const wb = libro([['Portada', (ws) => { ws.mergeCells('B2:K2'); ws.getCell('B2').value = 'MODELO FINANCIERO MANA'; }]]);
    const t = excelParaIa(wb);
    assert.equal(t.split('MODELO FINANCIERO MANA').length - 1, 1);
    assert.match(t, /Portada!B2=MODELO FINANCIERO MANA/);
  });

  it('usa el resultado guardado de la fórmula y quita decimales de más', () => {
    const wb = libro([['Flujo de caja', (ws) => {
      ws.getCell('A1').value = { formula: 'B1*2', result: 1.2812763392 } as any;
      ws.getCell('A2').value = 3.5;
    }]]);
    const t = excelParaIa(wb);
    assert.match(t, /Flujo de caja!A1=1\.2813/);
    assert.match(t, /Flujo de caja!A2=3\.5/);
  });

  it('una hoja enorme se recorta por filas y lo dice; las demás siguen llegando', () => {
    const wb = libro([
      ['Supuestos', (ws) => { for (let i = 1; i <= 140; i++) ws.getCell(`A${i}`).value = 'y'.repeat(200); }],
      ['Balance', (ws) => { ws.getCell('A1').value = 'Total activo'; ws.getCell('B1').value = 10; }],
    ]);
    const t = excelParaIa(wb);
    assert.match(t, /--- Hoja Supuestos \(recortada por tamaño/);
    assert.match(t, /Balance!A1=Total activo/);
    const bloque = t.slice(t.indexOf('--- Hoja Supuestos'));
    assert.ok(bloque.length < MAX_EXCEL_POR_HOJA + 500);
  });

  it('respeta el tope total y nombra las hojas que no cupieron', () => {
    const hojas: Array<[string, (ws: ExcelJS.Worksheet) => void]> = Array.from({ length: 12 }, (_, k) => [
      `Hoja${k + 1}`, (ws) => { for (let i = 1; i <= 50; i++) ws.getCell(`A${i}`).value = 'z'.repeat(200); },
    ]);
    const t = excelParaIa(libro(hojas));
    assert.ok(t.length <= MAX_EXCEL + 500, String(t.length));
    assert.match(t, /\[HOJAS NO INCLUIDAS POR TAMAÑO: .*Hoja12\]/);
  });
});
