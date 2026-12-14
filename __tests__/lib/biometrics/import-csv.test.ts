// __tests__/lib/biometrics/import-csv.test.ts
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { deflateRawSync } from 'zlib'
import { join } from 'path'
import * as XLSX from 'xlsx'
import {
  CROSSCHEX_MAX_CSV_BYTES,
  CROSSCHEX_MAX_XLSX_BYTES,
  XLS_REFUSED,
  checkCrossChexUpload,
  crossChexReadErrorText,
  parseCrossChexCSV,
  parseCrossChexCsvBytes,
  parseCrossChexRows,
  parseCrossChexXlsx,
} from '@/lib/biometrics/import-csv'
import { MAX_CSV_ROWS } from '@/lib/biometrics/types'
import { ImportReadError, readXlsxRows, type ImportReadCode } from '@/lib/clients/client-id-import-read'

// SheetJS must never parse an upload: any read() call fails the test that made it. The workbook BUILDERS below
// (XLSX.write / utils) are the real ones.
const sheetJsRead = vi.hoisted(() => vi.fn(() => { throw new Error('SheetJS XLSX.read was called on an upload') }))
vi.mock('xlsx', async (importOriginal) => ({ ...(await importOriginal<typeof import('xlsx')>()), read: sheetJsRead }))

const fixture = readFileSync(
  join(__dirname, 'fixtures/crosschex-sample.csv'),
  'utf8',
)

describe('parseCrossChexCSV', () => {
  it('parses the 6 valid rows + collects 2 errors', () => {
    const result = parseCrossChexCSV(fixture)
    expect(result.scans).toHaveLength(7)
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toMatchObject({ row: 8, message: expect.stringContaining('User ID') })
    expect(result.errors[1]).toMatchObject({ row: 9, message: expect.stringContaining('Date-Time') })
  })

  it('preserves CSV row indices (1-based, header-skipped)', () => {
    const result = parseCrossChexCSV(fixture)
    expect(result.scans[0].csvRowIndex).toBe(1)
    expect(result.scans[6].csvRowIndex).toBe(7)
  })

  it('parses PHT timestamps to correct UTC instants', () => {
    const result = parseCrossChexCSV(fixture)
    // 2026-02-05 06:48:12 PHT = 2026-02-04 22:48:12 UTC
    expect(result.scans[0].scannedAt.toISOString()).toBe('2026-02-04T22:48:12.000Z')
  })

  it('tolerates column reordering (case-insensitive headers)', () => {
    const reordered = `Date-Time,USER ID,Status,Device No.,Verify Mode,Name
2026-02-05 06:48:12,G0001,IN,Device-A,FP,Tito Nene`
    const result = parseCrossChexCSV(reordered)
    expect(result.scans).toHaveLength(1)
    expect(result.scans[0].guardCode).toBe('G0001')
  })

  it('treats both "IN" and "I" / "OUT" and "O" as valid scan types', () => {
    const variants = `User ID,Device No.,Status,Date-Time
G0001,DA,I,2026-02-05 06:48:12
G0001,DA,O,2026-02-05 19:00:00`
    const result = parseCrossChexCSV(variants)
    expect(result.scans).toHaveLength(2)
    expect(result.scans[0].reportedType).toBe('IN')
    expect(result.scans[1].reportedType).toBe('OUT')
  })
})

describe('parseCrossChexRows (shared core)', () => {
  it('returns the empty-input error on []', () => {
    const result = parseCrossChexRows([])
    expect(result.scans).toHaveLength(0)
    expect(result.errors).toEqual([{ row: 0, message: 'empty input' }])
  })

  it('rejects header rows missing required columns', () => {
    const result = parseCrossChexRows([
      ['User ID', 'Name'],                   // missing Status + Date-Time
      ['G0001', 'Tito Nene'],
    ])
    expect(result.scans).toHaveLength(0)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0].message).toMatch(/missing required columns/)
  })
})

describe('checkCrossChexUpload', () => {
  it('refuses a legacy .xls with the Save-As message, whatever the case or size', () => {
    for (const name of ['export.xls', 'EXPORT.XLS', 'Feb 2026.Xls']) {
      expect(checkCrossChexUpload(name, 1234)).toEqual({ ok: false, error: XLS_REFUSED })
    }
    expect(XLS_REFUSED).toMatch(/\.xls\) files can't be read safely/)
    expect(XLS_REFUSED).toMatch(/Save As → Excel Workbook \(\.xlsx\) or CSV/)
  })

  it('accepts .csv and .xlsx and reports the format for the audit record', () => {
    expect(checkCrossChexUpload('export.csv', 10)).toEqual({ ok: true, format: 'csv' })
    expect(checkCrossChexUpload('export.XLSX', 10)).toEqual({ ok: true, format: 'xlsx' })
  })

  it('refuses an oversized file before anything is read', () => {
    expect(checkCrossChexUpload('big.xlsx', CROSSCHEX_MAX_XLSX_BYTES + 1)).toMatchObject({ ok: false, error: expect.stringContaining('larger than 5 MB') })
    expect(checkCrossChexUpload('big.xlsx', CROSSCHEX_MAX_XLSX_BYTES)).toMatchObject({ ok: true })
    expect(checkCrossChexUpload('big.csv', CROSSCHEX_MAX_CSV_BYTES + 1)).toMatchObject({ ok: false, error: expect.stringContaining('larger than 10 MB') })
  })
})

// Zipped like a real Excel file (SheetJS stores uncompressed by default, which would trip the 5 MB cap on big sheets).
const writeXlsx = (wb: XLSX.WorkBook): Uint8Array =>
  new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx', compression: true }) as ArrayBuffer)

describe('parseCrossChexXlsx', () => {
  function buildXlsxBuffer(rows: string[][]): Uint8Array {
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet(rows)
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    return writeXlsx(wb)
  }
  const toCsv = (rows: string[][]) => rows.map(r => r.join(',')).join('\n')

  it('parses to exactly the same scans and errors as the equivalent CSV', () => {
    const rows: string[][] = [
      ['User ID', 'Name', 'Device No.', 'Verify Mode', 'Status', 'Date-Time'],
      ['G0001', 'Tito Nene', 'Device-A', 'FP', 'IN', '2026-02-05 06:48:12'],
      ['G0001', 'Tito Nene', 'Device-A', 'FP', 'OUT', '2026-02-05 19:02:10'],
      ['', 'Tito Nene', 'Device-A', 'FP', 'IN', '2026-02-05 06:48:13'],   // row 3: missing User ID
      ['G0002', 'Reyes Ana', 'Device-B', 'FP', 'I', 'not-a-date'],        // row 4: bad timestamp
      ['G0002', 'Reyes Ana', 'Device-B', 'FP', 'O', '2026-02-06 07:00:00'],
    ]
    const fromXlsx = parseCrossChexXlsx(buildXlsxBuffer(rows))
    const fromCsv = parseCrossChexCSV(toCsv(rows))
    expect(fromXlsx).toEqual(fromCsv)
    expect(fromXlsx.scans).toHaveLength(3)
    expect(fromXlsx.errors).toHaveLength(2)
    // PHT → UTC: 06:48:12 PHT = 22:48:12 UTC (previous day)
    expect(fromXlsx.scans[0].scannedAt.toISOString()).toBe('2026-02-04T22:48:12.000Z')
    expect(sheetJsRead).not.toHaveBeenCalled()
  })

  it('accepts an ArrayBuffer (what file.arrayBuffer() returns)', () => {
    const bytes = buildXlsxBuffer([['User ID', 'Status', 'Date-Time'], ['G0001', 'IN', '2026-02-05 06:48:12']])
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    expect(parseCrossChexXlsx(ab).scans).toHaveLength(1)
  })

  it('tolerates column reordering, spacer columns and the "Date/Time" header (matches CSV behavior)', () => {
    const rows: string[][] = [
      ['User ID', 'Device No.', 'Status', '', '', '', '', '', 'Date/Time'],
      ['10066', '42', 'IN', '', '', '', '', '', '2026-02-03 06:14:21'],
    ]
    const result = parseCrossChexXlsx(buildXlsxBuffer(rows))
    expect(result.errors).toHaveLength(0)
    expect(result.scans).toHaveLength(1)
    expect(result.scans[0]).toMatchObject({ guardCode: '10066', deviceNo: '42', reportedType: 'IN' })
    // 2026-02-03 06:14:21 PHT = 2026-02-02 22:14:21 UTC
    expect(result.scans[0].scannedAt.toISOString()).toBe('2026-02-02T22:14:21.000Z')
  })

  it('reads numeric User IDs and Excel date-serial timestamps (date-typed cells) like their text form', () => {
    const wb = XLSX.utils.book_new()
    const serial = (Date.UTC(2026, 1, 5) - Date.UTC(1899, 11, 30)) / 86_400_000 + (6 * 3600 + 48 * 60 + 12) / 86_400
    const ws: XLSX.WorkSheet = {
      A1: { t: 's', v: 'User ID' }, B1: { t: 's', v: 'Status' }, C1: { t: 's', v: 'Date-Time' },
      A2: { t: 'n', v: 10066 }, B2: { t: 's', v: 'IN' }, C2: { t: 'n', v: serial, z: 'yyyy-mm-dd hh:mm:ss' },
      '!ref': 'A1:C2',
    }
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    const result = parseCrossChexXlsx(writeXlsx(wb))
    expect(result.errors).toHaveLength(0)
    expect(result.scans[0].guardCode).toBe('10066')
    expect(result.scans[0].scannedAt.toISOString()).toBe('2026-02-04T22:48:12.000Z')
  })

  it('reads a numeric User ID with a "00000" number format as the zero-padded text Excel displayed, so the guard code matches', () => {
    const wb = XLSX.utils.book_new()
    const ws: XLSX.WorkSheet = {
      A1: { t: 's', v: 'User ID' }, B1: { t: 's', v: 'Status' }, C1: { t: 's', v: 'Date-Time' },
      A2: { t: 'n', v: 123, z: '00000' }, B2: { t: 's', v: 'IN' }, C2: { t: 's', v: '2026-02-05 06:48:12' },
      A3: { t: 'n', v: 124 }, B3: { t: 's', v: 'OUT' }, C3: { t: 's', v: '2026-02-05 19:02:10' },
      '!ref': 'A1:C3',
    }
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    const result = parseCrossChexXlsx(writeXlsx(wb))
    expect(result.errors).toHaveLength(0)
    expect(result.scans.map((x) => x.guardCode)).toEqual(['00123', '124'])   // an unformatted number stays as is
  })

  it('collects per-row errors with stable 1-based indices', () => {
    const result = parseCrossChexXlsx(buildXlsxBuffer([
      ['User ID', 'Device No.', 'Status', 'Date-Time'],
      ['G0001', 'DA', 'IN', '2026-02-05 06:48:12'],
      ['', 'DA', 'IN', '2026-02-05 06:48:13'],            // row 2: missing User ID
      ['G0001', 'DA', 'IN', 'not-a-date'],                // row 3: bad timestamp
    ]))
    expect(result.scans).toHaveLength(1)
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toMatchObject({ row: 2, message: expect.stringContaining('User ID') })
    expect(result.errors[1]).toMatchObject({ row: 3, message: expect.stringContaining('Date-Time') })
  })

  it('returns the empty-input error when the sheet has no rows', () => {
    const result = parseCrossChexXlsx(buildXlsxBuffer([]))
    expect(result.scans).toHaveLength(0)
    expect(result.errors[0].message).toMatch(/empty input/)
  })

  it('refuses a file over the size cap before reading it', () => {
    expect(() => parseCrossChexXlsx(new Uint8Array(CROSSCHEX_MAX_XLSX_BYTES + 1))).toThrow(/larger than 5 MB/)
  })

  it('refuses a legacy .xls (CFB) workbook and non-zip bytes, whatever they are called, with no SheetJS call', () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['User ID', 'Status', 'Date-Time']]), 'Sheet1')
    const biff8 = XLSX.write(wb, { type: 'array', bookType: 'biff8' }) as ArrayBuffer
    expect(() => parseCrossChexXlsx(biff8)).toThrow(/old \.xls/)
    expect(() => parseCrossChexXlsx(new TextEncoder().encode('User ID,Status,Date-Time\n'))).toThrow(/Could not read this file/)
    expect(sheetJsRead).not.toHaveBeenCalled()
  })

  it('reads a real-sized export (thousands of rows: far past the Client IDs 1,062-row window)', () => {
    const rows: string[][] = [['User ID', 'Status', 'Date-Time']]
    for (let i = 0; i < 5000; i++) rows.push([`G${i % 40}`, i % 2 ? 'OUT' : 'IN', '2026-02-05 06:48:12'])
    const result = parseCrossChexXlsx(buildXlsxBuffer(rows))
    expect(result.errors).toHaveLength(0)
    expect(result.scans).toHaveLength(5000)
    expect(result.scans[4999].csvRowIndex).toBe(5000)
  })

  it('refuses a sheet past the row window instead of reading it short', () => {
    const rows: string[][] = [['User ID', 'Status', 'Date-Time']]
    for (let i = 0; i < MAX_CSV_ROWS + 200; i++) rows.push(['G1', 'IN', '2026-02-05 06:48:12'])
    expect(() => parseCrossChexXlsx(buildXlsxBuffer(rows))).toThrow(/more than 50,100 rows/)
  })

  it('refuses a tiny file that declares a huge range, before allocating it', () => {
    const wb = XLSX.utils.book_new()
    const ws: XLSX.WorkSheet = { A1: { t: 's', v: 'User ID' }, '!ref': 'A1:C1048576' }
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    expect(() => parseCrossChexXlsx(writeXlsx(wb))).toThrow(/more than 50,100 rows/)
  })

  it('refuses a cell longer than the reader cap', () => {
    expect(() => parseCrossChexXlsx(buildXlsxBuffer([
      ['User ID', 'Status', 'Date-Time'],
      ['G'.repeat(600), 'IN', '2026-02-05 06:48:12'],
    ]))).toThrow(/longer than 500 characters/)
  })
})

// The shared reader's refusals are worded for Import Client IDs. A biometrics user must never be told about "Company and
// group names" or "client columns": every refusal is mapped by its stable code to CrossChex wording.
describe('crossChexReadErrorText', () => {
  const NOT_CLIENT_WORDING = /company|client|group name/i
  const refuse = (bytes: Uint8Array): unknown => {
    try { parseCrossChexXlsx(bytes) } catch (e) { return e }
    throw new Error('expected a refusal')
  }
  const sheetBytes = (ws: XLSX.WorkSheet): Uint8Array => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    return writeXlsx(wb)
  }

  it('an over-long cell is refused in CrossChex wording, naming the cell', () => {
    const e = refuse(sheetBytes(XLSX.utils.aoa_to_sheet([
      ['User ID', 'Status', 'Date-Time'],
      ['G'.repeat(600), 'IN', '2026-02-05 06:48:12'],
    ])))
    expect((e as ImportReadError).message).toMatch(/Company and group names/)   // the reader's own (Client IDs) sentence is unchanged
    const text = crossChexReadErrorText(e)
    expect(text).toMatch(/^Row 2 \(cell A2\) has text longer than 500 characters/)
    expect(text).toMatch(/CrossChex/)
    expect(text).not.toMatch(NOT_CLIENT_WORDING)
  })

  it('an over-wide sheet is refused in export wording', () => {
    const header = Array.from({ length: 31 }, (_, i) => (i === 0 ? 'User ID' : `C${i}`))
    const text = crossChexReadErrorText(refuse(sheetBytes(XLSX.utils.aoa_to_sheet([header]))))
    expect(text).toMatch(/more than 30 columns/)
    expect(text).not.toMatch(NOT_CLIENT_WORDING)
  })

  it('every reader refusal code maps to wording free of Client IDs text', () => {
    const clientWorded =
      'Save only the client columns. Copy the client sheet. Company and group names. Choose one from the list. Import Client IDs.'
    const codes: ImportReadCode[] = [
      'unpacked_too_large', 'zip_refused', 'not_csv', 'unreadable', 'too_many_sheets', 'no_worksheet', 'sheet_not_found',
      'old_workbook', 'cell_too_long', 'file_too_large', 'bad_extension', 'window_rows', 'window_columns', 'no_header',
      'too_many_rows', 'limit_cells',
    ]
    for (const code of codes) {
      expect(crossChexReadErrorText(new ImportReadError(clientWorded, code)), code).not.toMatch(NOT_CLIENT_WORDING)
    }
  })

  it('unmapped reader codes get the neutral fallback; its own uncoded refusals and foreign errors keep their sentences', () => {
    expect(crossChexReadErrorText(new ImportReadError('Client sheet trouble.', 'sheet_not_found')))
      .toBe("This workbook can't be read safely. Save it again as .xlsx or CSV and retry.")
    expect(crossChexReadErrorText(refuse(new Uint8Array(CROSSCHEX_MAX_XLSX_BYTES + 1))))
      .toBe('The workbook is larger than 5 MB. Split the export by week and upload each part.')
    expect(crossChexReadErrorText(new Error('boom: /srv/secret.xlsx'))).toBe('Could not read this file. Save it again as .xlsx or .csv and retry.')
  })
})

// Hand-built workbooks (a minimal deflated zip with inline-string cells), for the parts SheetJS cannot write: the 1904 date
// system, t="d" date text, and dense sheets.
const crc32 = (b: Buffer): number => {
  let c = ~0
  for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) }
  return ~c >>> 0
}
function zipOf(files: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [], centrals: Buffer[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8'), data = deflateRawSync(raw), nm = Buffer.from(name, 'latin1'), crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nm.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nm.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, nm, data); centrals.push(central, nm)
    offset += 30 + nm.length + data.length
  }
  const cd = Buffer.concat(centrals), eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]))
}
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
function workbookZip(sheetData: string, workbookPr = '', styles?: string): Uint8Array {
  return zipOf({
    ...(styles === undefined ? {} : { 'xl/styles.xml': `<?xml version="1.0"?>${styles.startsWith('<styleSheet') ? styles : `<styleSheet xmlns="${SHEET_NS}">${styles}</styleSheet>`}` }),
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="${SHEET_NS}" xmlns:r="${REL_NS}">${workbookPr}<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="${SHEET_NS}"><sheetData>${sheetData}</sheetData></worksheet>`,
  })
}
const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
const HEADER_ROW = `<row r="1">${inline('A1', 'User ID')}${inline('B1', 'Status')}${inline('C1', 'Date-Time')}</row>`

describe('parseCrossChexXlsx date systems and date text', () => {
  // 2026-02-05 06:48:12 and 2026-02-06 19:02:10 as Excel serials in the 1900 system.
  const serial1900 = (y: number, m: number, d: number, secs: number) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000 + secs / 86_400
  const A = serial1900(2026, 2, 5, 6 * 3600 + 48 * 60 + 12), B = serial1900(2026, 2, 6, 19 * 3600 + 2 * 60 + 10)
  const numRows = (a: number, b: number) =>
    HEADER_ROW +
    `<row r="2">${inline('A2', 'G0001')}${inline('B2', 'IN')}<c r="C2"><v>${a}</v></c></row>` +
    `<row r="3">${inline('A3', 'G0001')}${inline('B3', 'OUT')}<c r="C3"><v>${b}</v></c></row>`
  const csv = 'User ID,Status,Date-Time\nG0001,IN,2026-02-05 06:48:12\nG0001,OUT,2026-02-06 19:02:10'

  it('a date1904 workbook yields the same scans as the 1900 one and the CSV (not 1,462 days early)', () => {
    const from1900 = parseCrossChexXlsx(workbookZip(numRows(A, B)))
    const from1904 = parseCrossChexXlsx(workbookZip(numRows(A - 1462, B - 1462), '<workbookPr date1904="1"/>'))
    const fromTrue = parseCrossChexXlsx(workbookZip(numRows(A - 1462, B - 1462), '<workbookPr date1904="true"/>'))
    expect(from1904).toEqual(from1900)
    expect(fromTrue).toEqual(from1900)
    expect(from1904).toEqual(parseCrossChexCSV(csv))
    expect(from1904.scans[0].scannedAt.toISOString()).toBe('2026-02-04T22:48:12.000Z')
  })

  it('date1904="0"/"false" and a missing flag stay on the 1900 system', () => {
    const want = parseCrossChexXlsx(workbookZip(numRows(A, B)))
    for (const pr of ['<workbookPr date1904="0"/>', '<workbookPr date1904="false"/>', '<workbookPr/>']) {
      expect(parseCrossChexXlsx(workbookZip(numRows(A, B), pr)), pr).toEqual(want)
    }
  })

  it('readXlsxRows exposes the date system', () => {
    const limits = { maxRows: 100, maxColumns: 30, maxCells: 1000 }
    expect(readXlsxRows(Buffer.from(workbookZip(numRows(A, B), '<workbookPr date1904="1"/>')), limits).date1904).toBe(true)
    expect(readXlsxRows(Buffer.from(workbookZip(numRows(A, B))), limits).date1904).toBe(false)
  })

  it('t="d" ISO date cells (Strict Open XML) read as wall-clock, incl. fractional seconds', () => {
    const d = (ref: string, v: string) => `<c r="${ref}" t="d"><v>${v}</v></c>`
    const rows = HEADER_ROW +
      `<row r="2">${inline('A2', 'G0001')}${inline('B2', 'IN')}${d('C2', '2026-02-05T06:48:12.000')}</row>` +
      `<row r="3">${inline('A3', 'G0001')}${inline('B3', 'OUT')}${d('C3', '2026-02-06T19:02:10.5')}</row>` +
      `<row r="4">${inline('A4', 'G0002')}${inline('B4', 'IN')}${d('C4', '2026-02-05T06:48:13')}</row>` +
      `<row r="5">${inline('A5', 'G0002')}${inline('B5', 'IN')}${d('C5', '2026-02-05T06:48')}</row>` +
      `<row r="6">${inline('A6', 'G0002')}${inline('B6', 'IN')}${d('C6', '2026-02-05')}</row>`
    const result = parseCrossChexXlsx(workbookZip(rows))
    // The digits are the wall-clock PHT time: 06:48:12 PHT = 22:48:12 UTC the day before.
    expect(result.scans.map((s) => s.scannedAt.toISOString())).toEqual([
      '2026-02-04T22:48:12.000Z', '2026-02-06T11:02:10.000Z', '2026-02-04T22:48:13.000Z', '2026-02-04T22:48:00.000Z',
    ])
    // A date with no time is not a scan time: it stays a per-row error, as in a CSV.
    expect(result.errors).toEqual([{ row: 5, message: expect.stringContaining('invalid Date-Time') }])
  })

  it('t="d" ISO text with an explicit Z or offset is a per-row error, never read as PHT wall-clock (R2-F1)', () => {
    const d = (ref: string, v: string) => `<c r="${ref}" t="d"><v>${v}</v></c>`
    const rows = HEADER_ROW +
      `<row r="2">${inline('A2', 'G0001')}${inline('B2', 'IN')}${d('C2', '2026-02-06T19:02:10Z')}</row>` +
      `<row r="3">${inline('A3', 'G0001')}${inline('B3', 'IN')}${d('C3', '2026-02-06T19:02:10.5Z')}</row>` +
      `<row r="4">${inline('A4', 'G0001')}${inline('B4', 'IN')}${d('C4', '2026-02-06T19:02:10+08:00')}</row>`
    const result = parseCrossChexXlsx(workbookZip(rows))
    expect(result.scans).toHaveLength(0)
    expect(result.errors.map((e) => e.row)).toEqual([1, 2, 3])
  })
})

describe('.csv upload that is really a workbook (R1-F1)', () => {
  const withSheet = (): Uint8Array => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['User ID', 'Status', 'Date-Time']]), 'Sheet1')
    return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer)
  }
  const refusal = (bytes: Uint8Array): string => {
    try { parseCrossChexCsvBytes(bytes) } catch (e) { return crossChexReadErrorText(e) }
    throw new Error('expected a refusal')
  }

  it('a zip (.xlsx/.xlsm/.xlsb) and a CFB (.xls) saved as .csv are refused with a CrossChex-worded sentence', () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['User ID']]), 'Sheet1')
    const biff8 = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'biff8' }) as ArrayBuffer)
    for (const bytes of [withSheet(), biff8]) {
      const text = refusal(bytes)
      expect(text).toBe('This file is a spreadsheet, not CSV. Upload it with its .xlsx name, or save it as CSV.')
      expect(text).not.toMatch(/company|client|group name/i)
    }
  })

  it('real CSV bytes (plain, UTF-8 BOM) are still parsed', () => {
    const text = 'User ID,Status,Date-Time\nG0001,IN,2026-02-05 06:48:12\n'
    const plain = new TextEncoder().encode(text)
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...plain])
    expect(parseCrossChexCsvBytes(plain)).toEqual(parseCrossChexCSV(text))
    expect(parseCrossChexCsvBytes(bom).scans).toHaveLength(1)
    expect(parseCrossChexCsvBytes(plain.buffer.slice(0) as ArrayBuffer).scans).toHaveLength(1)
  })

  it('a UTF-16LE / UTF-16BE CSV with a BOM yields the same scans as the UTF-8 one (R2-F3)', () => {
    const text = 'User ID,Status,Date-Time\nG0001,IN,2026-02-05 06:48:12\nG0002,OUT,2026-02-05 19:02:10\n'
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()])
    const expected = parseCrossChexCSV(text)
    expect(expected.scans).toHaveLength(2)
    expect(parseCrossChexCsvBytes(new Uint8Array(le))).toEqual(expected)
    expect(parseCrossChexCsvBytes(new Uint8Array(be))).toEqual(expected)
  })
})

describe('stored-cell cap (R1-F2)', () => {
  const cellsRow = (r: number, n: number) => `<row r="${r}">${Array.from({ length: n }, (_, c) => `<c><v>1</v></c>`).join('')}</row>`

  it('parseCrossChexXlsx refuses a dense sheet over the cell cap with CrossChex wording', () => {
    // 17,000 rows x 30 cells = 510,000 stored cells: inside the row and column windows, over the 501,000-cell cap.
    const rows = HEADER_ROW + Array.from({ length: 17_000 }, (_, i) => cellsRow(i + 2, 30)).join('')
    const bytes = workbookZip(rows)
    let err: unknown
    try { parseCrossChexXlsx(bytes) } catch (e) { err = e }
    expect(err).toBeInstanceOf(ImportReadError)
    expect((err as ImportReadError).code).toBe('limit_cells')
    const text = crossChexReadErrorText(err)
    expect(text).toMatch(/CrossChex scan export/)
    expect(text).not.toMatch(/company|client|group name/i)
  }, 30_000)

  it('the cap counts distinct stored cells: at the cap passes, one over is refused (readXlsxRows limits)', () => {
    const rows = cellsRow(1, 3) + cellsRow(2, 3)
    const at = { maxRows: 10, maxColumns: 10, maxCells: 6 }
    expect(readXlsxRows(Buffer.from(workbookZip(rows)), at).rows).toHaveLength(2)
    expect(() => readXlsxRows(Buffer.from(workbookZip(rows)), { ...at, maxCells: 5 })).toThrowError(/more than 5 filled cells/)
  })

  it('a cell written twice counts once', () => {
    const dup = '<row r="1"><c r="A1"><v>1</v></c><c r="A1"><v>2</v></c></row>'
    expect(readXlsxRows(Buffer.from(workbookZip(dup)), { maxRows: 10, maxColumns: 10, maxCells: 1 }).rows).toEqual([[2]])
  })
})

// What Excel displayed for a numeric User ID depends on the cell's number format (styles.xml). A format that cannot be resolved
// must be refused (shownText null), never read as General: "123" would match a different guard than the "00123" on screen.
describe('readXlsxRows shownText: number formats resolved from styles.xml', () => {
  const limits = { maxRows: 100, maxColumns: 30, maxCells: 1000 }
  const sheet = (s?: number) => `<row r="1">${inline('A1', 'User ID')}</row><row r="2"><c r="A2"${s === undefined ? '' : ` s="${s}"`}><v>123</v></c></row>`
  const shown = (xfs: string, s?: number, numFmts = '') =>
    readXlsxRows(Buffer.from(workbookZip(sheet(s), '', `${numFmts}<cellXfs count="2">${xfs}</cellXfs>`)), limits).shownText(1, 0)
  const xf = (id: string) => `<xf numFmtId="${id}"/>`
  const ZEROS = '<numFmts count="1"><numFmt numFmtId="164" formatCode="00000"/></numFmts>'

  it('a custom format id with no numFmt definition is refused (null), not read as General', () => {
    expect(shown(`${xf('0')}${xf('164')}`, 1)).toBeNull()
  })

  it('an unparsable numFmtId is refused (null), not read as General', () => {
    expect(shown(`${xf('0')}${xf('x1')}`, 1)).toBeNull()
  })

  it('a format code longer than Excel\'s 255 characters is refused (null) without being formatted', () => {
    const long = '<numFmts count="1"><numFmt numFmtId="164" formatCode="' + '*a'.repeat(200) + '0"/></numFmts>'
    expect(shown(`${xf('0')}${xf('164')}`, 1, long)).toBeNull()
  })

  it('a cell with no style uses the first cell format: a "00000" there reads 00123', () => {
    expect(shown(`${xf('164')}${xf('0')}`, undefined, ZEROS)).toBe('00123')
  })

  it('a workbook with no styles part, or an unformatted first style, stays General (use the cell as is)', () => {
    const noStyles = readXlsxRows(Buffer.from(workbookZip(sheet())), limits).shownText(1, 0)
    expect(noStyles).toBeUndefined()
    expect(shown(`${xf('0')}${xf('164')}`, undefined, ZEROS)).toBeUndefined()
  })

  it('a defined "00000" format on a styled cell still reads 00123', () => {
    expect(shown(`${xf('0')}${xf('164')}`, 1, ZEROS)).toBe('00123')
  })

  it('an id an EARLIER workbook defined in SheetJS\'s process-wide table is not built in: a file that only references it is refused (null)', () => {
    XLSX.SSF.load('00000', 164)   // what reading another workbook that defines format 164 leaves behind
    try {
      expect(shown(`${xf('0')}${xf('164')}`, 1)).toBeNull()
    } finally {
      delete XLSX.SSF.get_table()[164]
    }
  })

  it('a styles part that cannot be read is refused (null) even for an unstyled cell, unlike an absent styles part (General)', () => {
    const broken = readXlsxRows(Buffer.from(workbookZip(sheet(), '', `${ZEROS}<cellXfs count="1">${xf('164')}</cellXfs>\0`)), limits).shownText(1, 0)
    expect(broken).toBeNull()
  })

  it('a styles part that ends inside <cellXfs> (cut short, no closing tag) is refused (null), not read as the partial list it holds', () => {
    const cut = readXlsxRows(Buffer.from(workbookZip(sheet(1), '', `<styleSheet xmlns="${SHEET_NS}">${ZEROS}<cellXfs count="2">${xf('0')}${xf('164')}`)), limits).shownText(1, 0)
    expect(cut).toBeNull()
  })

  it('a styles part cut short BEFORE <cellXfs> (no root close) is refused (null), not read as an empty list (General)', () => {
    const cut = `<styleSheet xmlns="${SHEET_NS}">${ZEROS}<fonts>`
    expect(readXlsxRows(Buffer.from(workbookZip(sheet(), '', cut)), limits).shownText(1, 0)).toBeNull()
    expect(readXlsxRows(Buffer.from(workbookZip(sheet(1), '', cut)), limits).shownText(1, 0)).toBeNull()
  })

  it('a <dxfs> numFmt outside <numFmts> never overwrites the real custom format, even when it comes before <cellXfs>', () => {
    // Only a <numFmt> inside <numFmts> defines a format: without that gate this dxf's "General" replaces "00000" and 123 imports as "123".
    const dxfs = '<dxfs count="1"><dxf><numFmt numFmtId="164" formatCode="General"/></dxf></dxfs>'
    const before = `<styleSheet xmlns="${SHEET_NS}">${ZEROS}${dxfs}<cellXfs count="2">${xf('0')}${xf('164')}</cellXfs></styleSheet>`
    expect(readXlsxRows(Buffer.from(workbookZip(sheet(1), '', before)), limits).shownText(1, 0)).toBe('00123')
  })

  it('a root that closes while <cellXfs> is still open is refused (null), and a later <dxfs> numFmt never overwrites the real custom format', () => {
    const dxfs = '<dxfs count="1"><dxf><numFmt numFmtId="164" formatCode="General"/></dxf></dxfs>'
    const open = `<styleSheet xmlns="${SHEET_NS}">${ZEROS}<cellXfs count="2">${xf('0')}${xf('164')}${dxfs}</styleSheet>`
    expect(readXlsxRows(Buffer.from(workbookZip(sheet(1), '', open)), limits).shownText(1, 0)).toBeNull()
    const closed = `<styleSheet xmlns="${SHEET_NS}">${ZEROS}<cellXfs count="2">${xf('0')}${xf('164')}</cellXfs>${dxfs}</styleSheet>`
    expect(readXlsxRows(Buffer.from(workbookZip(sheet(1), '', closed)), limits).shownText(1, 0)).toBe('00123')
  })
})

