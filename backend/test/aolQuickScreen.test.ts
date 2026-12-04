import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {
  quickScreen, revisarBalance, tieneTablaDeContenido, tieneDeclaracionIa, pdfTieneTexto, unirLetrasEspaciadas,
  COMPUERTA_PDF_SIN_TEXTO, COMPUERTA_SIN_TDC, VERSION_QUICK_SCREEN,
} from '../src/services/aol/quick-screen.js';

const relleno = 'Texto del plan de negocio con análisis de mercado y proyecciones. '.repeat(40);

describe('tabla de contenido', () => {
  it('encuentra «C O N T E N I D O» en la página 2 (Cadencia, Ecofill)', () => {
    const pages = [{ num: 1, text: 'Portada\n' + relleno }, { num: 2, text: 'C O N T E N I D O\n1. Resumen ejecutivo ..... 3' }];
    assert.equal(tieneTablaDeContenido(pages.map((p) => p.text).join('\n'), pages), true);
  });
  it('sin índice al principio: false', () => {
    const pages = [{ num: 1, text: relleno }, { num: 2, text: relleno }];
    assert.equal(tieneTablaDeContenido(pages.map((p) => p.text).join('\n'), pages), false);
  });
  it('unir letras no estropea el texto normal', () => {
    assert.equal(unirLetrasEspaciadas('Í N D I C E general'), 'ÍNDICE general');
    assert.equal(unirLetrasEspaciadas('El mercado de la región'), 'El mercado de la región');
  });
});

describe('declaración de uso de IA', () => {
  it('con y sin «de» (Platea: «DECLARACIÓN USO INTELIGENCIA ARTIFICIAL (IA)»)', () => {
    for (const t of ['10.1 DECLARACIÓN USO INTELIGENCIA ARTIFICIAL (IA)', 'Declaración de uso de IA', 'declaracion de uso de la inteligencia artificial', 'Declaración del uso de IA', 'D E C L A R A C I Ó N  D E  U S O  D E  I A']) {
      assert.equal(tieneDeclaracionIa(`${relleno}\n${t}\n${relleno}`), true, t);
    }
  });
  it('mencionar la IA no es declararla (Fondo Centenario), y otra declaración tampoco', () => {
    assert.equal(tieneDeclaracionIa(`${relleno} se apoyó en la IA para la modelación demográfica. declaración anual de conflictos de interés`), false);
  });
});

describe('PDF sin texto (Workforce AI: 25 páginas de imagen)', () => {
  const vacias = Array.from({ length: 25 }, (_, i) => ({ num: i + 1, text: '  \n ' }));
  it('pdfTieneTexto lo detecta', () => {
    assert.equal(pdfTieneTexto(25, vacias), false);
    assert.equal(pdfTieneTexto(2, [{ num: 1, text: relleno }, { num: 2, text: relleno }]), true);
  });
  it('la compuerta lo dice con su nombre, no «sin tabla de contenido»', () => {
    const wb = new ExcelJS.Workbook(); wb.addWorksheet('Hoja');
    const q = quickScreen({ paginas: 25, textoCompleto: '', pages: vacias }, wb);
    assert.equal(q.version, VERSION_QUICK_SCREEN);
    assert.equal(q.texto_legible, false);
    assert.equal(q.toc, null);
    assert.equal(q.declaracion_ia, null);
    assert.ok(q.compuertas_bloqueantes.includes(COMPUERTA_PDF_SIN_TEXTO));
    assert.ok(!q.compuertas_bloqueantes.includes(COMPUERTA_SIN_TDC));
  });
});

// Un balance como los de la cohorte: «Total activo corriente» ANTES del total.
function libroBalance(opts: { hoja?: string; colEtiqueta?: number; pyp?: string; descuadre?: number; formulas?: boolean } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Supuestos').addRow(['Inflación', 0.05]);
  const ws = wb.addWorksheet(opts.hoja ?? 'Estados financieros');
  const c = opts.colEtiqueta ?? 1;
  const fila = (etq: string, vals: Array<number | ExcelJS.CellFormulaValue>) => {
    const r: any[] = []; r[c - 1] = etq; vals.forEach((v, i) => { r[c + i] = v; }); ws.addRow(r);
  };
  fila('Año', [2026, 2027, 2028] as any);                       // fila 1
  fila('Efectivo', [100, 150, 200]);                              // 2
  fila('Total activo corriente', [100, 150, 200]);                // 3
  fila('Propiedad, planta y equipo', [500, 450, 400]);            // 4
  const col = (k: number) => String.fromCharCode(64 + c + 1 + k);
  fila('Total activos', opts.formulas
    ? [0, 1, 2].map((k) => ({ formula: `${col(k)}3+${col(k)}4` }) as ExcelJS.CellFormulaValue)
    : [600, 600, 600]);                                            // 5
  fila('Total pasivos', [200, 180, 150]);                         // 6
  fila('Patrimonio', [400, 420, 450 + (opts.descuadre ?? 0)]);    // 7
  fila(opts.pyp ?? 'Total pasivos y patrimonio', [600, 600, 600 + (opts.descuadre ?? 0)]); // 8
  return wb;
}

describe('el balance cuadra', () => {
  it('compara el TOTAL de activos, no «Total activo corriente» (los 4 «no cuadra» falsos)', () => {
    const b = revisarBalance(libroBalance());
    assert.equal(b.cuadra, true);
    assert.equal(b.detalle?.fila_activo, 5);
    assert.equal(b.detalle?.fila_pasivo_patrimonio, 8);
    assert.equal(b.detalle?.periodos, 3);
  });
  it('un descuadre real sale false con la diferencia', () => {
    const b = revisarBalance(libroBalance({ descuadre: 50 }));
    assert.equal(b.cuadra, false);
    assert.equal(b.detalle?.diferencia_maxima, 50);
  });
  it('hoja «EEFF», etiqueta en la columna C y «= Pasivo + Patrimonio»', () => {
    assert.equal(revisarBalance(libroBalance({ hoja: 'EEFF', colEtiqueta: 3, pyp: '= Pasivo + Patrimonio' })).cuadra, true);
  });
  it('fórmulas sin resultado guardado se evalúan', () => {
    assert.equal(revisarBalance(libroBalance({ formulas: true })).cuadra, true);
  });
  it('«TOTAL PAS+PAT» y «Total patrimonio y pasivos» (Lusatech)', () => {
    assert.equal(revisarBalance(libroBalance({ pyp: 'TOTAL PAS+PAT' })).cuadra, true);
    assert.equal(revisarBalance(libroBalance({ pyp: 'Total patrimonio y pasivos' })).cuadra, true);
  });
  it('sin fila combinada suma «Total pasivos» + «Total patrimonio»', () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Balance');
    ws.addRow(['Total activos', 600, 700]);
    ws.addRow(['Total pasivos corrientes', 50, 60]);
    ws.addRow(['TOTAL PASIVOS', 200, 250]);
    ws.addRow(['TOTAL PATRIMONIO', 400, 450]);
    const b = revisarBalance(wb);
    assert.equal(b.cuadra, true);
    assert.equal(b.detalle?.periodos, 2);
    ws.getRow(4).getCell(3).value = 400;
    assert.equal(revisarBalance(wb).cuadra, false);
  });
  it('si un período no se puede evaluar, no afirma que cuadra (Genómica: fórmulas a otra hoja sin resultado)', () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Balance');
    ws.addRow(['Total activos', 600, 700]);
    ws.addRow(['Total pasivo y patrimonio', 600, { formula: "'Flujo de caja'!C9" }]);
    assert.equal(revisarBalance(wb).cuadra, null);
    ws.getRow(2).getCell(2).value = 500;          // pero un descuadre comprobado sí es false
    assert.equal(revisarBalance(wb).cuadra, false);
  });
  it('prefiere la hoja del balance («ESF_Proyectado») a un resumen en la portada', () => {
    const wb = new ExcelJS.Workbook();
    const portada = wb.addWorksheet('Portada');
    portada.addRow(['Total activos', 1, 2]); portada.addRow(['Total pasivo y patrimonio', 1, 2]);
    const esf = wb.addWorksheet('ESF_Proyectado');
    esf.addRow(['Total activos', 10, 20, 30]); esf.addRow(['Total pasivo y patrimonio', 10, 20, 30]);
    assert.equal(revisarBalance(wb).detalle?.hoja, 'ESF_Proyectado');
  });
  it('sin balance: null («No verificado»), nunca false', () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Flujo de caja').addRow(['Ventas', 100, 200]);
    assert.deepEqual(revisarBalance(wb), { cuadra: null, detalle: null });
  });
});
