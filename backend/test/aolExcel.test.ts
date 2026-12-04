import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { cargarXlsx, leerLibroExcel, quitarPrefijosXml } from '../src/lib/excel.js';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

/** Reescribe un .xlsx como lo guarda el SDK Open XML de .NET: todo con prefijo «x:» (CoAtelier). */
async function conPrefijoX(buf: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buf);
  for (const nombre of Object.keys(zip.files)) {
    if (!nombre.endsWith('.xml')) continue;
    const xml = await zip.file(nombre)!.async('string');
    if (!xml.includes(`xmlns="${NS}"`)) continue;
    const nuevo = xml
      .replace(`xmlns="${NS}"`, `xmlns:x="${NS}"`)
      .replace(/<(\/?)([A-Za-z]\w*)(?=[\s/>])/g, '<$1x:$2');
    zip.file(nombre, nuevo);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function libroDePrueba(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Balance');
  ws.addRow(['Total activos', 600, 700]);
  ws.addRow(['Total pasivos y patrimonio', 600, 700]);
  wb.addWorksheet('Flujo').addRow(['Ventas', 1000]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('cargarXlsx: .xlsx con prefijo x: (CoAtelier)', () => {
  it('ExcelJS solo no lo abre (si esto deja de fallar, la prueba no prueba nada)', async () => {
    const buf = await conPrefijoX(await libroDePrueba());
    const wb = new ExcelJS.Workbook();
    await assert.rejects(wb.xlsx.load(new Uint8Array(buf).buffer as ArrayBuffer));
  });

  it('cargarXlsx sí, con sus hojas y valores', async () => {
    const wb = await cargarXlsx(await conPrefijoX(await libroDePrueba()));
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Balance', 'Flujo']);
    assert.equal(wb.getWorksheet('Balance')!.getRow(2).getCell(3).value, 700);
    assert.equal(wb.getWorksheet('Flujo')!.getRow(1).getCell(1).value, 'Ventas');
  });

  it('un .xlsx normal se abre igual', async () => {
    const wb = await cargarXlsx(await libroDePrueba());
    assert.equal(wb.worksheets.length, 2);
  });

  it('un archivo que no es Excel sigue fallando (leerLibroExcel devuelve null)', async () => {
    await assert.rejects(cargarXlsx(Buffer.from('%PDF-1.7 no soy un excel')));
    assert.equal(await leerLibroExcel(Buffer.from('%PDF-1.7 no soy un excel')), null);
  });
});

describe('quitarPrefijosXml', () => {
  it('quita el prefijo del espacio de nombres de la hoja y deja los demás', () => {
    const xml = `<?xml version="1.0"?><x:workbook xmlns:x="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="A" r:id="R1"/></x:sheets></x:workbook>`;
    const limpio = quitarPrefijosXml(xml);
    assert.match(limpio, /<workbook xmlns="http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main"/);
    assert.match(limpio, /<sheets><sheet name="A" r:id="R1"\/><\/sheets><\/workbook>/);
  });
  it('un XML sin prefijos no cambia', () => {
    const xml = `<workbook xmlns="${NS}"><sheets/></workbook>`;
    assert.equal(quitarPrefijosXml(xml), xml);
  });
});
