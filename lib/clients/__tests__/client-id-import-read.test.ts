import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('server-only', () => ({}))
// Every inflate the reader runs is recorded, so a bomb test can prove no call ever produced more than the budget.
const inflates = vi.hoisted(() => [] as { max: number; out: number; code?: string }[])
vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:zlib')>()
  const inflateRawSync = (data: Buffer, opts: { maxOutputLength: number }) => {
    const rec: { max: number; out: number; code?: string } = { max: opts.maxOutputLength, out: 0 }
    inflates.push(rec)
    try {
      const out = actual.inflateRawSync(data, opts); rec.out = out.length; return out
    } catch (e) {
      rec.code = (e as { code?: string }).code; throw e
    }
  }
  return { ...actual, default: { ...actual, inflateRawSync }, inflateRawSync }
})
// Hard guard for the timing tests (A1/A2/R1): while `on`, any CSV text or zip directory rebuild that reaches SheetJS throws
// at once (while `noRead`, any XLSX.read does), so a regression fails fast instead of pinning the worker for minutes on the crafted inputs.
const sheetjsGuard = vi.hoisted(() => ({ on: false, noRead: false }))
vi.mock('xlsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('xlsx')>()
  const read: typeof actual.read = (data, opts) => {
    if (sheetjsGuard.on && opts?.type === 'string') throw new Error('CSV text reached the SheetJS format sniffer')
    if (sheetjsGuard.noRead) throw new Error('a workbook that should be refused reached XLSX.read')
    return actual.read(data, opts)
  }
  const write = (...a: Parameters<typeof actual.CFB.write>) => {
    if (sheetjsGuard.on) throw new Error('an upload reached SheetJS CFB.write')
    return actual.CFB.write(...a)
  }
  const CFB = { ...actual.CFB, write } as typeof actual.CFB
  return { ...actual, default: { ...actual, read, CFB }, read, CFB }
})
import { deflateRawSync } from 'node:zlib'
import * as XLSX from 'xlsx'
import { readGrid, unzipParts, csvToSheet, ImportReadError, IMPORT_MAX_BYTES } from '../client-id-import-read'
import { EXCEL_MAC_PARTS } from './fixtures/excel-mac-client-ids'

const csv = (s: string, bom: 'utf8' | 'utf16le' | 'utf16be' | 'none' = 'none') => {
  if (bom === 'utf8') return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')])
  if (bom === 'utf16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])
  if (bom === 'utf16be') { const le = Buffer.from(s, 'utf16le'); const be = Buffer.alloc(le.length); for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i] } return Buffer.concat([Buffer.from([0xfe, 0xff]), be]) }
  return Buffer.from(s, 'utf8')
}

describe('readGrid CSV', () => {
  it.each(['utf8', 'utf16le', 'utf16be', 'none'] as const)('BOM %s', (bom) => {
    const g = readGrid(csv('Client Name,Client ID\nAlveo,131\n', bom), 'x.csv')
    expect(g.headers).toEqual(['Client Name', 'Client ID'])
    expect(g.rows).toEqual([['Alveo', '131']])
  })
  it('windows-1252 fallback keeps accents', () => {
    const buf = Buffer.from([0x4e, 0x61, 0x6d, 0x65, 0x2c, 0x49, 0x44, 0x0a, 0x50, 0x65, 0xf1, 0x61, 0x2c, 0x35, 0x0a]) // "Name,ID\nPeña,5\n" in cp1252
    expect(readGrid(buf, 'x.csv').rows[0][0]).toBe('Peña')
  })
  it('title row above the header is skipped (first row with >= 2 cells)', () => {
    const g = readGrid(csv('Client Master List\n\nName,Client ID\nOmega,53\n'), 'x.csv')
    expect(g.headerRowIndex).toBe(2)
    expect(g.headers).toEqual(['Name', 'Client ID'])
    expect(g.rowNumbers).toEqual([4])
  })
  it('no header row -> fixed error', () => expect(() => readGrid(csv('just one cell\n'), 'x.csv')).toThrow(ImportReadError))
  it('unsupported type', () => expect(() => readGrid(Buffer.from('x'), 'x.pdf')).toThrow('Upload a .csv or .xlsx file.'))
})

describe('readGrid XLSX', () => {
  const book = (aoa: unknown[][], extraSheet = false) => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Clients')
    if (extraSheet) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['a', 'b']]), 'Other')
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  }
  it('numeric cell stays a number (Review Focus 5)', () => {
    const g = readGrid(book([['Name', 'Client ID'], ['Omega', 53]]), 'x.xlsx')
    expect(g.rows[0]).toEqual(['Omega', 53])
  })
  it('lists sheets and reads the chosen one', () => {
    const buf = book([['Name', 'Client ID'], ['Omega', 53]], true)
    expect(readGrid(buf, 'x.xlsx').sheets).toEqual(['Clients', 'Other'])
    expect(readGrid(buf, 'x.xlsx', 'Other').headers).toEqual(['a', 'b'])
  })
  // Completeness (Codex recheck R2-1): a sheet whose used range runs past the scan window is REFUSED, never read as a
  // silently shorter file. Fixtures stay small (cheap to write): the second company sits on row 1100.
  it('data beyond the scan window (row 1100) is refused, not dropped', () => {
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])
    ws['A1100'] = { t: 's', v: 'Late Co' }
    ws['B1100'] = { t: 'n', v: 7 }
    ws['!ref'] = 'A1:B1100'
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S')
    expect(() => readGrid(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, 'x.xlsx'))
      .toThrow('This sheet runs past row 1,062. Delete the unused rows below your data (or save it as .csv) and retry.')
  })
  it('a CSV with blank gaps pushing data past the window is refused', () => {
    const lines = ['Name,Client ID', 'Omega,53', ...Array.from({ length: 1100 }, () => ''), 'Late Co,7']
    expect(() => readGrid(csv(lines.join('\n')), 'x.csv')).toThrow(ImportReadError)
  })
  it('a sheet wider than 50 columns is refused, not clamped', () => {
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])
    ws['BZ1'] = { t: 's', v: 'Group' }
    ws['!ref'] = 'A1:BZ2'
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S')
    expect(() => readGrid(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, 'x.xlsx'))
      .toThrow('This sheet has more than 50 columns. Keep only the client columns and retry.')
  })
  it('more than 1,000 data rows is refused with the fixed text', () => {
    const aoa = [['Name', 'Client ID'], ...Array.from({ length: 1001 }, (_, i) => [`Site ${i}`, i + 1])]
    expect(() => readGrid(book(aoa), 'x.xlsx')).toThrow('The file has more than 1,000 rows. Split it and import each part.')
  })
  it('formula with no cached value is flagged, not blank', () => {
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', null]])
    ws['B2'] = { t: 'n', f: 'A1+1' }   // formula, no v
    XLSX.utils.book_append_sheet(wb, ws, 'S')
    const g = readGrid(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, 'x.xlsx')
    expect(g.rows[0][1]).toEqual({ formulaWithoutValue: true })
  })
})

describe('readGrid review fixes', () => {
  const toBuf = (ws: XLSX.WorkSheet, name = 'S') => {
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, name)
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  }
  // Rewrites the sheet XML of a generated workbook (to craft stale dimension tags) and re-zips it.
  const withSheetXml = (buf: Buffer, edit: (xml: string) => string) => {
    const cfb = XLSX.CFB.read(buf, { type: 'buffer' })
    const i = cfb.FullPaths.findIndex((p: string) => p.endsWith('sheet1.xml'))
    const content = Buffer.from(edit(Buffer.from(cfb.FileIndex[i].content as Uint8Array).toString('utf8')))
    cfb.FileIndex[i].content = content
    cfb.FileIndex[i].size = content.length
    return XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' }) as Buffer
  }
  type ZEntry = { name?: string; data?: Buffer; method?: number; flags?: number; usz?: number; localUsz?: number; localCsz?: number; extra?: Buffer; localExtra?: Buffer; reuse?: number; at?: number }
  const NAME = 'xl/worksheets/sheet1.xml'
  const CT: ZEntry = { name: '[Content_Types].xml', method: 0, data: Buffer.from('<Types/>'), usz: 8 }
  const zip64 = Buffer.concat([Buffer.from([1, 0, 16, 0]), Buffer.alloc(16)])
  // Hand-built zip. Every field a bomb can lie in is a knob; `reuse` points an entry at an earlier entry's local header,
  // `at` at any offset. A stored [Content_Types].xml is appended unless `ct: false`.
  const buildZip = (list: ZEntry[], eocd: { disk?: number; total?: number; diskNo?: number; ct?: boolean } = {}) => {
    const entries = eocd.ct === false ? list : [...list, CT]
    const dataOf = (e: ZEntry) => e.data ?? deflateRawSync(Buffer.alloc(10))
    const parts: Buffer[] = []; const offsets: number[] = []; let pos = 0
    entries.forEach((e, k) => {
      if (e.reuse != null) { offsets[k] = offsets[e.reuse]; return }
      if (e.at != null) { offsets[k] = e.at; return }
      const data = dataOf(e); const name = Buffer.from(e.name ?? NAME); const extra = e.localExtra ?? Buffer.alloc(0)
      const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(e.flags ?? 0, 6); local.writeUInt16LE(e.method ?? 8, 8)
      local.writeUInt32LE(e.localCsz ?? data.length, 18); local.writeUInt32LE(e.localUsz ?? e.usz ?? 10, 22)
      local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28)
      const chunk = Buffer.concat([local, name, extra, data])
      offsets[k] = pos; parts.push(chunk); pos += chunk.length
    })
    const cdStart = pos; const cd: Buffer[] = []
    entries.forEach((e, k) => {
      const name = Buffer.from(e.name ?? NAME); const extra = e.extra ?? Buffer.alloc(0)
      const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(e.flags ?? 0, 8); c.writeUInt16LE(e.method ?? 8, 10)
      c.writeUInt32LE(dataOf(e).length, 20); c.writeUInt32LE(e.usz ?? 10, 24)
      c.writeUInt16LE(name.length, 28); c.writeUInt16LE(extra.length, 30); c.writeUInt32LE(offsets[k], 42)
      cd.push(Buffer.concat([c, name, extra]))
    })
    const cdBuf = Buffer.concat(cd)
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(eocd.diskNo ?? 0, 4)
    end.writeUInt16LE(eocd.disk ?? entries.length, 8); end.writeUInt16LE(eocd.total ?? entries.length, 10)
    end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(cdStart, 16)
    return Buffer.concat([...parts, cdBuf, end])
  }
  const MB = 1024 * 1024
  const bombData = () => deflateRawSync(Buffer.alloc(60 * MB))
  const lyingZip = (real: number, declared = 10) => buildZip([{ data: deflateRawSync(Buffer.alloc(real)), usz: declared }])
  const TOO_BIG = 'This file is too large once unpacked.'
  const UNREADABLE = 'Could not read this file.'
  const ZIP_REFUSED = 'This workbook has an unusual internal structure.'
  const NOT_CSV = 'This file is a workbook, not a CSV.'
  const OLD_WORKBOOK = 'This workbook is in the old .xls (or a password-protected) Excel format.'
  const BUDGET = 20 * MB
  const withinBudget = () => inflates.every((c) => c.max <= BUDGET && c.out <= BUDGET)

  it('Excel error cells (#N/A, #REF!) are flagged, never read as the numbers 42 / 23', () => {
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', null], ['Alveo', null]])
    ws['B2'] = { t: 'e', v: 42, w: '#N/A' }
    ws['B3'] = { t: 'e', v: 23, w: '#REF!' }
    const g = readGrid(toBuf(ws), 'x.xlsx')
    expect(g.rows.map((r) => r[1])).toEqual([{ formulaWithoutValue: true }, { formulaWithoutValue: true }])
  })
  it('headerRowIndex is the sheet row, not the index among parsed rows (!ref C3:D5)', () => {
    const ws = XLSX.utils.sheet_add_aoa({} as XLSX.WorkSheet, [['Name', 'Client ID'], ['Omega', 53], ['Alveo', 7]], { origin: 'C3' })
    ws['!ref'] = 'C3:D5'   // pin the used range: a real file's range starts at C3, not A1
    const g = readGrid(toBuf(ws), 'x.xlsx')
    expect(g.headerRowIndex).toBe(2)
    expect(g.headers).toEqual(['Name', 'Client ID'])
    expect(g.rowNumbers).toEqual([4, 5])
  })
  it('XLSX title row above the header is skipped', () => {
    const g = readGrid(toBuf(XLSX.utils.aoa_to_sheet([['Master List'], [], ['Name', 'Client ID'], ['Omega', 53]])), 'x.xlsx')
    expect(g.headerRowIndex).toBe(2)
    expect(g.rowNumbers).toEqual([4])
  })
  it('formula with a non-zero cached value stays numeric', () => {
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', null]])
    ws['B2'] = { t: 'n', f: 'A1+1', v: 5 }
    expect(readGrid(toBuf(ws), 'x.xlsx').rows[0][1]).toBe(5)
  })
  it('text cells "053" and "53.0" pass through as strings', () => {
    const g = readGrid(toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', '053'], ['Alveo', '53.0']])), 'x.xlsx')
    expect(g.rows).toEqual([['Omega', '053'], ['Alveo', '53.0']])
  })
  it('an unknown sheet name is refused, not replaced by the first sheet', () => {
    expect(() => readGrid(toBuf(XLSX.utils.aoa_to_sheet([['a', 'b']])), 'x.xlsx', 'Nope'))
      .toThrow('That worksheet was not found in the file. Choose one from the list.')
  })
  it('cells outside a stale dimension tag are read (inside the window) or refused (too wide), never dropped', () => {
    const base = () => toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]))
    const extra = withSheetXml(base(), (xml) => xml.replace('</row></sheetData>', '</row><row r="3"><c r="A3" t="inlineStr"><is><t>Late Co</t></is></c><c r="B3"><v>7</v></c></row></sheetData>'))
    expect(readGrid(extra, 'x.xlsx').rows).toEqual([['Omega', 53], ['Late Co', 7]])
    const wide = withSheetXml(base(), (xml) => xml.replace('</row></sheetData>', '</row><row r="3"><c r="BZ3"><v>9</v></c></row></sheetData>'))
    expect(() => readGrid(wide, 'x.xlsx')).toThrow('This sheet has more than 50 columns.')
  })
  it('an oversize buffer is refused before parsing', () => {
    expect(() => readGrid(Buffer.alloc(IMPORT_MAX_BYTES + 1), 'x.csv')).toThrow('The file is larger than 5 MB. Split it and import each part.')
  })
  it('a zip declaring a huge uncompressed size is refused (1 GiB, and the zip64 0xFFFFFFFF sentinel)', () => {
    expect(() => readGrid(lyingZip(10, 1024 * 1024 * 1024), 'x.xlsx')).toThrow(TOO_BIG)
    expect(() => readGrid(lyingZip(10, 0xffffffff), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('a deflate bomb (declares 10 bytes, inflates to 60 MB) is refused without any inflate passing the 20 MB budget', () => {
    inflates.length = 0
    expect(() => readGrid(lyingZip(60 * MB), 'x.xlsx')).toThrow(TOO_BIG)
    expect(inflates.length).toBe(1)
    expect(inflates[0].code).toBe('ERR_BUFFER_TOO_LARGE')
    expect(withinBudget()).toBe(true)
  })
  it('the 20 MB budget is shared: the part that no longer fits is refused before it is inflated', () => {
    const part = (n: number) => ({ name: `xl/p${n}.xml`, data: deflateRawSync(Buffer.alloc(8 * MB)), usz: 8 * MB })
    inflates.length = 0
    expect(() => readGrid(buildZip([part(1), part(2), part(3)]), 'x.xlsx')).toThrow(TOO_BIG)
    expect(inflates.map((c) => [c.max, c.out])).toEqual([[20 * MB, 8 * MB], [12 * MB, 8 * MB]])
  })
  it('a part whose real size differs from its declared size (within budget) is refused', () => {
    expect(() => readGrid(buildZip([{ data: deflateRawSync(Buffer.alloc(1000)), usz: 10 }]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('two end-of-central-directory records that could each end the file are refused', () => {
    const z = buildZip([{}])
    const at = z.length - 22; const cdSize = z.readUInt32LE(at + 12); const cdStart = z.readUInt32LE(at + 16)
    const cdCopy = z.subarray(cdStart, cdStart + cdSize)
    const fake = Buffer.from(z.subarray(at)); fake.writeUInt32LE(z.length, 16)        // its directory: the copy after the real EOCD
    const real = Buffer.from(z.subarray(at)); real.writeUInt16LE(cdSize + 22, 20)     // comment = copy + fake record
    expect(() => readGrid(Buffer.concat([z.subarray(0, at), real, cdCopy, fake]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it.each([['size', 12, 1], ['entry count (both fields)', 8, -1]])('a central directory whose declared %s disagrees with its entries is refused', (_what, field, delta) => {
    const z = buildZip([{ name: 'xl/a.xml' }, {}])
    const at = z.length - 22
    z.writeUInt16LE(z.readUInt16LE(at + field) + delta, at + field)
    if (field === 8) z.writeUInt16LE(z.readUInt16LE(at + 10) + delta, at + 10)
    expect(() => readGrid(z, 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('S1 entry-count mismatch (EOCD+8 = 2, EOCD+10 = 3, the real count) is refused', () => {
    const buf = buildZip([{ name: 'xl/a.xml' }, { data: bombData(), usz: 10 }], { disk: 2 })
    expect(() => readGrid(buf, 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('a nonzero disk number is refused', () => {
    expect(() => readGrid(buildZip([{}], { diskNo: 1 }), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  // Was TOO_BIG while the old walker charged max(central, local) sizes; a local header that disagrees with its central
  // entry is now refused outright as ambiguous.
  it('S2 a size lie in the LOCAL header only (central 10 bytes, local 1 GiB) is refused', () => {
    expect(() => readGrid(buildZip([{ usz: 10, localUsz: 1024 * 1024 * 1024 }]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it.each([['central', { extra: zip64 }], ['local', { localExtra: zip64 }]])('S2 a zip64 (0x0001) extra field in the %s header is refused', (_where, entry) => {
    expect(() => readGrid(buildZip([entry]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('S2 a local header with the 0xFFFFFFFF size sentinel is refused', () => {
    expect(() => readGrid(buildZip([{ localUsz: 0xffffffff }]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('zero local sizes are accepted only with a data descriptor (flag bit 3)', () => {
    expect(() => unzipParts(buildZip([{ flags: 8, localCsz: 0, localUsz: 0 }]))).not.toThrow()
    expect(() => unzipParts(buildZip([{ localCsz: 0, localUsz: 0 }]))).toThrow(ZIP_REFUSED)
  })
  it.each([['encrypted (flag bit 0)', { flags: 1 }], ['bzip2 (method 12)', { method: 12, data: Buffer.alloc(10), usz: 10 }]])('an entry that is %s is refused', (_kind, entry) => {
    expect(() => readGrid(buildZip([entry]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('S3 more than 2,000 entries is refused', () => {
    const many = Array.from({ length: 2001 }, (_, i) => ({ name: `xl/e${i}.xml`, method: 0, data: Buffer.alloc(0), usz: 0 }))
    expect(() => readGrid(buildZip(many), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('S3 entries sharing one local header (replayed compressed stream) are refused', () => {
    expect(() => readGrid(buildZip([{}, { reuse: 0 }, { reuse: 0 }]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('an entry whose local record sits inside another entry\'s bytes is refused', () => {
    const inner = buildZip([{ name: 'xl/b.xml', method: 0, data: Buffer.from('bbbb'), usz: 4 }], { ct: false }).subarray(0, 30 + 8 + 4)
    const buf = buildZip([{ name: 'xl/a.xml', method: 0, data: inner, usz: inner.length }, { name: 'xl/b.xml', method: 0, data: Buffer.from('bbbb'), usz: 4, at: 30 + 8 }])
    expect(() => readGrid(buf, 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('two entries with the same name (at different offsets) are refused', () => {
    expect(() => readGrid(buildZip([{}, {}]), 'x.xlsx')).toThrow(ZIP_REFUSED)
  })
  it('S4 a bomb is never inflated under a name not read as a workbook (.csv, .pdf), and stays capped under .xls', () => {
    const bomb = lyingZip(60 * MB)
    inflates.length = 0
    expect(() => readGrid(bomb, 'x.csv')).toThrow(NOT_CSV)
    expect(() => readGrid(bomb, 'x.pdf')).toThrow('Upload a .csv or .xlsx file.')
    expect(inflates).toEqual([])
    expect(() => readGrid(bomb, 'x.xls')).toThrow(TOO_BIG)
    expect(withinBudget()).toBe(true)
  })
  it('S4 a UTF-16 CSV whose DECODED text starts with a zip signature is refused (SheetJS sniffs the decoded string)', () => {
    expect(() => readGrid(csv('PK\u0003\u0004,x\n1,2\n', 'utf16le'), 'x.csv')).toThrow(NOT_CSV)
  })
  it.each([['raw BIFF', '\t\u0001,x\n1,2\n'], ['Lotus', '\u0000\u0000\u0002\u0000,x\n'], ['dBASE', '\u0003,x\n1,2\n'], ['dBASE version byte', '1\n\n\n']])(
    'a CSV whose text SheetJS would hand to a binary reader (%s) is refused', (_kind, text) => {
      expect(() => readGrid(csv(text, 'utf16le'), 'x.csv')).toThrow(NOT_CSV)
    })
  it('S4 a well-formed workbook uploaded under a .csv name is refused, not parsed as text', () => {
    expect(() => readGrid(toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])), 'x.csv')).toThrow(NOT_CSV)
  })
  it('a zip that cannot be walked is refused, a normal workbook still reads', () => {
    expect(() => readGrid(Buffer.from('PK\u0003\u0004 not really a zip'), 'x.xlsx')).toThrow(ZIP_REFUSED)
    expect(readGrid(toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])), 'x.xlsx').rows).toEqual([['Omega', 53]])
  })
  it('a zip without [Content_Types].xml is refused before SheetJS can open a nested Index.zip', () => {
    const inner = toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]))
    const buf = buildZip([{ name: 'xl/Index.zip', method: 0, data: inner, usz: inner.length }], { ct: false })
    expect(XLSX.read(buf, { type: 'buffer' }).SheetNames).toEqual(['S'])   // SheetJS alone would read the nested zip
    expect(() => readGrid(buf, 'x.xlsx')).toThrow(UNREADABLE)
  })
  it('parts outside the OOXML package are dropped: an ODS manifest cannot switch SheetJS to another reader', () => {
    const cfb = XLSX.CFB.read(toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])), { type: 'buffer' })
    XLSX.CFB.utils.cfb_add(cfb, 'META-INF/manifest.xml', Buffer.from('<manifest/>'))
    const withManifest = XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' }) as Buffer
    expect(() => XLSX.read(withManifest, { type: 'buffer' })).toThrow()   // SheetJS alone takes the ODS path
    expect(readGrid(withManifest, 'x.xlsx').rows).toEqual([['Omega', 53]])
  })
  it('a legacy .xls (CFB) is refused whatever its name, before SheetJS sees it', () => {
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]), 'S')
    const xls = XLSX.write(wb, { type: 'buffer', bookType: 'xls' }) as Buffer
    expect(XLSX.read(xls, { type: 'buffer' }).SheetNames).toEqual(['S'])   // a real CFB workbook
    for (const name of ['x.xls', 'x.xlsx', 'x.csv']) expect(() => readGrid(xls, name)).toThrow(OLD_WORKBOOK)
  })
  it('a non-zip under a workbook name is refused (HTML under .xls / .xlsx); an .xlsx saved as .xls still reads', () => {
    const html = Buffer.from('<table><tr><td>Name</td><td>Client ID</td></tr><tr><td>Omega</td><td>53</td></tr></table>')
    expect(() => readGrid(html, 'x.xls')).toThrow(OLD_WORKBOOK)
    expect(() => readGrid(html, 'x.xlsx')).toThrow(UNREADABLE)
    expect(readGrid(toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])), 'x.xls').rows).toEqual([['Omega', 53]])
  })
  // The parts of a real workbook as hand-built entries, so junk entries can be appended to the same zip.
  const workbookEntries = (buf = toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]))): ZEntry[] => {
    const cfb = XLSX.CFB.read(buf, { type: 'buffer' })
    // FileIndex also holds SheetJS's own '\u0001Sh33tJ5' marker, which is not a zip part.
    return cfb.FileIndex.flatMap((f: { type: number; name: string; content?: unknown }, i: number) => (f.type === 2 && f.content && f.name[0] !== '\u0001' ? [{ name: cfb.FullPaths[i].replace(/^Root Entry\//, ''), method: 0, data: Buffer.from(f.content as Uint8Array), usz: (f.content as Uint8Array).length }] : []))
  }
  const timed = <T,>(fn: () => T): { ms: number; result: T | Error } => {
    const t0 = performance.now()
    let result: T | Error
    try { result = fn() } catch (e) { result = e as Error }
    return { ms: performance.now() - t0, result }
  }
  // Wall-clock budget for every "refused/read quickly" test below. GitHub runners run these ~1.5-3.5x slower than a Mac (the slowest
  // legit case takes ~0.2-0.3 s locally), while the regressions they guard against measured 4 s-90 s, so 3 s fails on those
  // blowups but not on a slow runner.
  const FAST_MS = 3000
  const stored = (name: string, text: string | Buffer): ZEntry => {
    const data = typeof text === 'string' ? Buffer.from(text) : text
    return { name, method: 0, data, usz: data.length }
  }
  const deflated = (name: string, text: string | Buffer): ZEntry => {
    const raw = typeof text === 'string' ? Buffer.from(text) : text
    return { name, method: 8, data: deflateRawSync(raw), usz: raw.length }
  }
  // Final review A1: SheetJS's zip writer (CFB.write) rebuilt a directory tree from attacker-chosen part names in
  // cubic time. No upload is re-zipped any more: the parts are read straight from the walked zip, and only the parts the
  // cell reader uses are kept.
  describe('A1 part names cannot make the rebuild slow', () => {
    it('one part 2,000 folders deep is refused quickly', { timeout: 5000 }, () => {
      const deep = buildZip([{ name: `xl/${'a/'.repeat(2000)}b.xml`, method: 0, data: Buffer.from('x'), usz: 1 }])
      sheetjsGuard.on = true
      try {
        const { ms, result } = timed(() => unzipParts(deep))
        expect(result).toBeInstanceOf(ImportReadError)
        expect((result as Error).message).toContain(ZIP_REFUSED)
        expect(ms).toBeLessThan(FAST_MS)
      } finally { sheetjsGuard.on = false }
    })
    it('1,990 parts each 10 distinct folders deep are dropped and the workbook still reads, quickly', { timeout: 5000 }, () => {
      const junk = Array.from({ length: 1990 }, (_, i) => ({ name: `xl/${`d${i}/`.repeat(10)}f.xml`, method: 0, data: Buffer.from('x'), usz: 1 }))
      const buf = buildZip([...workbookEntries(), ...junk], { ct: false })
      sheetjsGuard.on = true
      try {
        const { ms, result } = timed(() => readGrid(buf, 'x.xlsx'))
        expect(result).not.toBeInstanceOf(Error)
        expect((result as ReturnType<typeof readGrid>).rows).toEqual([['Omega', 53]])
        expect(ms).toBeLessThan(FAST_MS)
      } finally { sheetjsGuard.on = false }
    })
    it('a part name longer than 255 bytes is refused', () => {
      expect(() => unzipParts(buildZip([{ name: `xl/${'n'.repeat(260)}.xml`, method: 0, data: Buffer.from('x'), usz: 1 }]))).toThrow(ZIP_REFUSED)
    })
    it('only the parts the cell reader uses are kept (content types, docProps, theme, media, comments, customXml are dropped)', () => {
      const extra = ['xl/theme/theme2.xml', 'xl/media/image1.png', 'xl/threadedComments/threadedComment1.xml', 'customXml/item1.xml', 'xl/drawings/drawing1.xml', 'docProps/sub/thumbnail.jpeg']
      const buf = buildZip([...workbookEntries(), ...extra.map((name) => ({ name, method: 0, data: Buffer.from('x'), usz: 1 }))], { ct: false })
      const kept = [...unzipParts(buf).keys()]
      for (const name of [...extra, '[content_types].xml', 'docprops/app.xml', 'xl/theme/theme1.xml']) expect(kept).not.toContain(name)
      expect(kept).toEqual(expect.arrayContaining(['_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml']))
    })
  })

  // Final re-review residual R1: SheetJS looks each sheet's part up with a linear scan of the kept part list, so its
  // cost is (sheets listed in the workbook) x (kept parts): a 249 KB upload with 20,000 sheets over 2,000 parts took
  // 6.7 s, and the 20 MB budget admits ~1M sheets (minutes of CPU). Both factors are now capped before XLSX.read:
  // at most 300 kept parts, at most 255 sheet elements. While `noRead` is on, XLSX.read throws at once, so a
  // regression fails fast (as a different message) instead of pinning the worker.
  describe('R1 sheets x parts cannot make SheetJS slow', () => {
    const TOO_MANY = 'This workbook has too many sheets.'
    const sheetsXml = (count: number, tag = 'sheet') =>
      `<workbook><sheets>${Array.from({ length: count }, (_, i) => `<${tag} name="s${i}" sheetId="${i + 1}"/>`).join('')}</sheets></workbook>`
    const filler = (n: number) => Array.from({ length: n }, (_, i) => stored(`xl/worksheets/f${i}.xml`, 'x'))
    const refusedFast = (buf: Buffer) => {
      sheetjsGuard.noRead = true
      try {
        const { ms, result } = timed(() => readGrid(buf, 'x.xlsx'))
        expect(result).toBeInstanceOf(ImportReadError)
        expect((result as Error).message).toContain(TOO_MANY)
        expect(ms).toBeLessThan(FAST_MS)
      } finally { sheetjsGuard.noRead = false }
    }
    it('20,000 sheets over 2,000 parts (the reviewer\'s probe) is refused quickly', { timeout: 5000 }, () => {
      refusedFast(buildZip([stored('xl/workbook.xml', sheetsXml(20_000)), ...filler(1_998)]))
    })
    it('20,000 sheets over 300 parts is refused quickly', { timeout: 5000 }, () => {
      refusedFast(buildZip([stored('xl/workbook.xml', sheetsXml(20_000)), ...filler(298)]))
    })
    it('20,000 sheets in a deflated workbook part are refused quickly', { timeout: 5000 }, () => {
      const xml = Buffer.from(sheetsXml(20_000))
      refusedFast(buildZip([{ name: 'xl/workbook.xml', method: 8, data: deflateRawSync(xml), usz: xml.length }]))
    })
    it.each([
      ['plain', 'sheet'], ['namespace-prefixed', 'x:sheet'],
    ])('256 %s sheet elements are refused, 255 are read', (_kind, tag) => {
      const entries = (count: number) => workbookEntries().map((e) => (e.name === 'xl/workbook.xml'
        ? stored(e.name, e.data!.toString('utf8').replace('</sheets>', `${Array.from({ length: count - 1 }, (_, i) => `<${tag} name="x${i}" sheetId="${i + 2}" r:id="rIdX${i}"/>`).join('')}</sheets>`))
        : e))
      refusedFast(buildZip(entries(256), { ct: false }))
      expect(readGrid(buildZip(entries(255), { ct: false }), 'x.xlsx').rows).toEqual([['Omega', 53]])
    })
    it('a real 255-sheet workbook still reads', () => {
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]), 'Clients')
      for (let i = 1; i < 255; i++) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['x']]), `S${i}`)
      const g = readGrid(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, 'x.xlsx')
      expect(g.sheets).toHaveLength(255)
      expect(g.rows).toEqual([['Omega', 53]])
    })
    it('301 kept parts are refused before any is inflated; 300 still read', () => {
      // Some of the generated workbook's parts are dropped, so count the parts it keeps. One filler is deflated, to show the
      // refusal comes before any inflate.
      const base = workbookEntries()
      const keptBase = unzipParts(buildZip(base, { ct: false })).size
      const deflated: ZEntry = { name: 'xl/worksheets/deflated.xml', data: deflateRawSync(Buffer.from('<x/>')), usz: 4 }
      inflates.length = 0
      refusedFast(buildZip([...base, deflated, ...filler(300 - keptBase)], { ct: false }))
      expect(inflates).toHaveLength(0)
      expect(readGrid(buildZip([...base, ...filler(300 - keptBase)], { ct: false }), 'x.xlsx').rows).toEqual([['Omega', 53]])
    })
    it('dropped parts do not count: 1,990 junk parts outside the package still read', () => {
      const junk = Array.from({ length: 1990 }, (_, i) => stored(`xl/media/image${i}.png`, 'x'))
      expect(readGrid(buildZip([...workbookEntries(), ...junk], { ct: false }), 'x.xlsx').rows).toEqual([['Omega', 53]])
    })
    // A binary (.xlsb) workbook lists its sheets in BIFF12 records the count above cannot see, so binary parts are
    // dropped: an .xlsb renamed to .xlsx is unreadable, and a macro workbook's xl/vbaProject.bin is simply not kept.
    it('binary parts are dropped: an .xlsb under an .xlsx name is unreadable', () => {
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]), 'Clients')
      expect(() => readGrid(XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' }) as Buffer, 'x.xlsx')).toThrow(UNREADABLE)
      expect(unzipParts(buildZip([...workbookEntries(), stored('xl/vbaProject.bin', 'x')], { ct: false })).has('xl/vbaproject.bin')).toBe(false)
    })
  })
  // Final re-review minor: chart sheets are dropped by the part allow-list, so a workbook whose FIRST sheet is a chart
  // sheet failed as unreadable. It now opens on the first sheet that was read, and the chart sheet is not offered.
  it('a workbook whose first sheet is a chart sheet opens on the first sheet that was read', () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['chart']]), 'Chart1')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]]), 'Clients')
    const retext = (e: ZEntry, edit: (s: string) => string): ZEntry => {
      const data = Buffer.from(edit(e.data!.toString('utf8')))
      return { ...e, data, usz: data.length }
    }
    const entries = workbookEntries(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer).map((e) => {
      if (e.name === 'xl/worksheets/sheet1.xml') return { ...e, name: 'xl/chartsheets/sheet1.xml' }
      if (e.name === 'xl/_rels/workbook.xml.rels') return retext(e, (s) => s.replace('relationships/worksheet" Target="worksheets/sheet1.xml"', 'relationships/chartsheet" Target="chartsheets/sheet1.xml"'))
      if (e.name === '[Content_Types].xml') return retext(e, (s) => s.replace('"/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"', '"/xl/chartsheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"'))
      return e
    })
    expect(entries.some((e) => e.name === 'xl/chartsheets/sheet1.xml')).toBe(true)
    const buf = buildZip(entries, { ct: false })
    const g = readGrid(buf, 'x.xlsx')
    expect(g.sheet).toBe('Clients')
    expect(g.sheets).toEqual(['Clients'])
    expect(g.rows).toEqual([['Omega', 53]])
    expect(() => readGrid(buf, 'x.xlsx', 'Chart1')).toThrow('That worksheet was not found in the file.')
  })
  // Security probe on 40a95c516: four more SheetJS amplifiers (UTF-16 parts hiding <sheet> from the count, sheet aliasing,
  // quadratic comment insertion, a hyperlink range allocating every cell). SheetJS no longer parses uploaded workbooks:
  // readGrid reads cell values itself, linearly, from ONE sheet. While `noRead` is on, any XLSX.read throws, so every
  // test here also proves the upload never reaches SheetJS's workbook parser.
  describe('own cell reader: workbook structure never reaches SheetJS', () => {
    const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
    const pkgRels = (target = 'xl/workbook.xml') => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="${target}"/></Relationships>`
    const sheetEl = (name: string, i: number) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
    const wbXml = (sheets: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets>${sheets}</sheets></workbook>`
    const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`
    const relsXml = (rels: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${PKG}">${rels}</Relationships>`
    const sheetXml = (rows: string, { dim, tail = '' }: { dim?: string; tail?: string } = {}) =>
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${NS}" xmlns:r="${REL}">${dim ? `<dimension ref="${dim}"/>` : ''}<sheetData>${rows}</sheetData>${tail}</worksheet>`
    const inl = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
    const num = (ref: string, v: number) => `<c r="${ref}"><v>${v}</v></c>`
    const HEADER = `<row r="1">${inl('A1', 'Name')}${inl('B1', 'Client ID')}</row>`
    const OMEGA = `<row r="2">${inl('A2', 'Omega')}${num('B2', 53)}</row>`
    // One worksheet named 'Clients' at xl/worksheets/sheet1.xml unless overridden.
    const craft = (o: { sheet?: string | ZEntry; workbook?: string | ZEntry; rels?: string; extra?: ZEntry[]; pkg?: string | null } = {}) => buildZip([
      ...(o.pkg === null ? [] : [stored('_rels/.rels', o.pkg ?? pkgRels())]),
      typeof o.workbook === 'object' ? o.workbook : stored('xl/workbook.xml', o.workbook ?? wbXml(sheetEl('Clients', 0))),
      stored('xl/_rels/workbook.xml.rels', o.rels ?? relsXml(rel('rId1', 'worksheet', 'worksheets/sheet1.xml'))),
      typeof o.sheet === 'object' ? o.sheet : stored('xl/worksheets/sheet1.xml', o.sheet ?? sheetXml(HEADER + OMEGA, { dim: 'A1:B2' })),
      ...(o.extra ?? []),
    ])
    const read = (buf: Buffer, sheet?: string) => readGrid(buf, 'x.xlsx', sheet)
    const heapMb = () => process.memoryUsage().heapUsed / MB
    beforeEach(() => { sheetjsGuard.noRead = true })
    afterEach(() => { sheetjsGuard.noRead = false })

    describe('probe shapes (each bounded: under FAST_MS, hard test timeout)', () => {
      it('A: a UTF-16LE workbook.xml (BOM) listing 20,000 sheets is refused, not counted past', { timeout: 5000 }, () => {
        const xml = wbXml(Array.from({ length: 20_000 }, (_, i) => sheetEl(`s${i}`, i)).join(''))
        const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')])
        const { ms, result } = timed(() => read(craft({ workbook: deflated('xl/workbook.xml', utf16) })))
        expect(result).toBeInstanceOf(ImportReadError)
        expect((result as Error).message).toContain(ZIP_REFUSED)
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('A: UTF-16BE (BOM FE FF) and 300 sheets in UTF-16LE are refused too; a part that is not valid UTF-8 is refused', () => {
        const xml = wbXml(Array.from({ length: 300 }, (_, i) => sheetEl(`s${i}`, i)).join(''))
        const le = Buffer.from(xml, 'utf16le'), be = Buffer.alloc(le.length)
        for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i] }
        expect(() => read(craft({ workbook: stored('xl/workbook.xml', Buffer.concat([Buffer.from([0xff, 0xfe]), le])) }))).toThrow(ZIP_REFUSED)
        expect(() => read(craft({ workbook: stored('xl/workbook.xml', Buffer.concat([Buffer.from([0xfe, 0xff]), be])) }))).toThrow(ZIP_REFUSED)
        const latin1Sheet = Buffer.from(sheetXml(`<row r="1">${inl('A1', 'Peña')}${inl('B1', 'x')}</row>`), 'latin1')
        expect(() => read(craft({ sheet: stored('xl/worksheets/sheet1.xml', latin1Sheet) }))).toThrow(ZIP_REFUSED)
      })
      it('B: 30 sheet entries aliasing one 19 MB worksheet part read quickly (the part is parsed once)', { timeout: 10000 }, () => {
        const merges = `<mergeCells>${'<mergeCell ref="A1:B2"/>'.repeat(820_000)}</mergeCells>`
        const sheet = deflated('xl/worksheets/sheet1.xml', sheetXml(HEADER + OMEGA, { dim: 'A1:B2', tail: merges }))
        expect(sheet.usz).toBeGreaterThan(18 * MB)
        const buf = craft({
          workbook: wbXml(Array.from({ length: 30 }, (_, i) => sheetEl(`S${i}`, i)).join('')),
          rels: relsXml(Array.from({ length: 30 }, (_, i) => rel(`rId${i + 1}`, 'worksheet', 'worksheets/sheet1.xml')).join('')),
          sheet,
        })
        const { ms, result } = timed(() => read(buf, 'S29'))
        expect(result).not.toBeInstanceOf(Error)
        const g = result as ReturnType<typeof readGrid>
        expect(g.sheets).toHaveLength(30)
        expect(g.rows).toEqual([['Omega', 53]])
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('C: 4 MB of comments on one cell (plus 20 case-variant relationships to them) are never read', { timeout: 10000 }, () => {
        const comments = `<comments xmlns="${NS}"><authors><author>a</author></authors><commentList>${'<comment ref="B2" authorId="0"><text><t>x</t></text></comment>'.repeat(70_000)}</commentList></comments>`
        expect(comments.length).toBeGreaterThan(4 * MB)
        const sheetRels = relsXml(Array.from({ length: 20 }, (_, i) => rel(`rId${i + 1}`, 'comments', `../${i % 2 ? 'cOmments1' : 'comments1'}.xml`)).join(''))
        const { ms, result } = timed(() => read(craft({ extra: [deflated('xl/comments1.xml', comments), stored('xl/worksheets/_rels/sheet1.xml.rels', sheetRels)] })))
        expect(result).not.toBeInstanceOf(Error)
        expect((result as ReturnType<typeof readGrid>).rows).toEqual([['Omega', 53]])
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('D: <hyperlink ref="A1:XFD1048576"> (a sub-1 KB upload) is ignored: fast, small heap', { timeout: 5000 }, () => {
        const buf = craft({ sheet: deflated('xl/worksheets/sheet1.xml', sheetXml(HEADER + OMEGA, { dim: 'A1:B2', tail: '<hyperlinks><hyperlink ref="A1:XFD1048576" location="x"/></hyperlinks>' })) })
        expect(buf.length).toBeLessThan(1024 * 2)
        const before = heapMb()
        const { ms, result } = timed(() => read(buf))
        expect(heapMb() - before).toBeLessThan(64)
        expect(result).not.toBeInstanceOf(Error)
        expect((result as ReturnType<typeof readGrid>).rows).toEqual([['Omega', 53]])
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('D: hyperlinks and merges INSIDE sheetData are ignored too', () => {
        const rows = HEADER + '<hyperlink ref="A1:XFD1048576"/><mergeCell ref="A1:XFD1048576"/>' + OMEGA
        expect(read(craft({ sheet: sheetXml(rows) })).rows).toEqual([['Omega', 53]])
      })
      it('shared-strings flood: 1,000,000 entries cost one linear scan, and only the strings the sheet uses are kept', { timeout: 10000 }, () => {
        const sst = `<sst xmlns="${NS}" count="1000000" uniqueCount="1000000">${'<si><t>x</t></si>'.repeat(999_998)}<si><t>Name</t></si><si><t>Omega</t></si></sst>`
        expect(sst.length).toBeLessThan(20 * MB)
        const s = (ref: string, i: number) => `<c r="${ref}" t="s"><v>${i}</v></c>`
        const sheet = sheetXml(`<row r="1">${s('A1', 999_998)}${s('B1', 0)}</row><row r="2">${s('A2', 999_999)}${num('B2', 53)}</row>`)
        const rels = relsXml(rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + rel('rId2', 'sharedStrings', 'sharedStrings.xml'))
        const before = heapMb()
        const { ms, result } = timed(() => read(craft({ sheet, rels, extra: [deflated('xl/sharedStrings.xml', sst)] })))
        expect(heapMb() - before).toBeLessThan(128)
        expect(result).not.toBeInstanceOf(Error)
        const g = result as ReturnType<typeof readGrid>
        expect(g.headers).toEqual(['Name', 'x'])
        expect(g.rows).toEqual([['Omega', 53]])
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('a shared-string index past the end of the table (or not a whole number) is unreadable', () => {
        const rels = relsXml(rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + rel('rId2', 'sharedStrings', 'sharedStrings.xml'))
        const sst = stored('xl/sharedStrings.xml', `<sst xmlns="${NS}"><si><t>Name</t></si></sst>`)
        for (const v of ['1', '-1', '0.5', 'x']) {
          const sheet = sheetXml(`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>${v}</v></c></row>`)
          expect(() => read(craft({ sheet, rels, extra: [sst] }))).toThrow(UNREADABLE)
        }
        expect(() => read(craft({ sheet: sheetXml('<row r="1"><c r="A1" t="s"><v>0</v></c></row>') }))).toThrow(UNREADABLE)   // no table at all
      })
    })

    describe('parsing', () => {
      it('a workbook written by Microsoft Excel reads as Excel shows it (shared strings, cached formula, text "053", #N/A, TRUE)', () => {
        const buf = buildZip(Object.entries(EXCEL_MAC_PARTS).map(([name, xml]) => deflated(name, xml)), { ct: false })
        const g = read(buf)
        expect(g.sheets).toEqual(['Clients', 'Other'])
        expect(g.sheet).toBe('Clients')
        expect(g.headerRowIndex).toBe(2)
        expect(g.headers).toEqual(['Client Name', 'Client ID', 'Group'])
        expect(g.rows).toEqual([
          ['Omega Synthetic Corp', 53, 'Test Group A'],
          ['Peña Sample Holdings', 54, 'Test Group A'],
          ['Alveo & Sons <Demo>', '053', null],
          ['Uncached Formula Co', { formulaWithoutValue: true }, null],
          ['Bool Co', 'true', null],
        ])
        expect(g.rowNumbers).toEqual([4, 5, 6, 7, 8])
        expect(read(buf, 'Other').headers).toEqual(['a', 'b'])
      })
      it('namespace-prefixed elements, any r:id prefix, and entity-encoded sheet names', () => {
        const workbook = `<x:workbook xmlns:x="${NS}" xmlns:rel="${REL}"><x:sheets><x:sheet name="A &amp; B &lt;&gt;&quot;&apos; &#233;&#x4E2D;" sheetId="1" rel:id="rId1"/></x:sheets></x:workbook>`
        const sheet = `<x:worksheet xmlns:x="${NS}"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>Name</x:t></x:is></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>Client ID</x:t></x:is></x:c></x:row><x:row r="2"><x:c r="A2" t="inlineStr"><x:is><x:t>Omega &amp; Co</x:t></x:is></x:c><x:c r="B2"><x:v>53</x:v></x:c></x:row></x:sheetData></x:worksheet>`
        const g = read(craft({ workbook, sheet }))
        expect(g.sheets).toEqual(['A & B <>"\' é中'])
        expect(g.rows).toEqual([['Omega & Co', 53]])
        expect(read(craft({ workbook, sheet }), 'A & B <>"\' é中').sheet).toBe('A & B <>"\' é中')
      })
      it('cell types: inlineStr, str (formula text result), b, e, number, formula without a cached value, shared formula follower', () => {
        const rows = HEADER
          + `<row r="2">${inl('A2', 'Inline')}<c r="B2" t="str"><f>"5"&amp;"3"</f><v>53</v></c></row>`
          + `<row r="3">${inl('A3', 'Bool')}<c r="B3" t="b"><v>1</v></c></row>`
          + `<row r="4">${inl('A4', 'Error')}<c r="B4" t="e"><f>NA()</f><v>#N/A</v></c></row>`
          + `<row r="5">${inl('A5', 'Number')}<c r="B5" s="3"><v>1.5</v></c></row>`
          + `<row r="6">${inl('A6', 'No value')}<c r="B6"><f>B5*2</f></c></row>`
          + `<row r="7">${inl('A7', 'Shared')}<c r="B7"><f t="shared" si="0"/></c></row>`
          + `<row r="8">${inl('A8', 'Cached 0')}<c r="B8"><f>B5-B5</f><v>0</v></c></row>`
          + `<row r="9">${inl('A9', 'Empty str')}<c r="B9" t="str"><f>""</f><v></v></c></row>`
          + `<row r="10">${inl('A10', 'Styled only')}<c r="B10" s="2"/></row>`
        const g = read(craft({ sheet: sheetXml(rows) }))
        const F = { formulaWithoutValue: true }
        expect(g.rows).toEqual([['Inline', '53'], ['Bool', 'true'], ['Error', F], ['Number', 1.5], ['No value', F], ['Shared', F], ['Cached 0', F], ['Empty str', ''], ['Styled only', null]])
        expect(g.rowNumbers).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10])
      })
      it('inline strings decode _xHHHH_ escapes exactly once (an escaped literal stays literal)', () => {
        const rows = HEADER + `<row r="2">${inl('A2', 'Team_x005F_x0041_')}${inl('B2', 'a_x000D_b')}</row>`
        expect(read(craft({ sheet: sheetXml(rows) })).rows).toEqual([['Team_x0041_', 'a\rb']])
      })
      it('rich-text shared strings join their runs, skip phonetic runs, and decode _xHHHH_ escapes', () => {
        const sst = `<sst xmlns="${NS}"><si><t>Name</t></si><si><r><rPr><b/></rPr><t>Ome</t></r><r><t xml:space="preserve">ga </t></r><rPh sb="0" eb="1"><t>オメガ</t></rPh><phoneticPr fontId="1"/></si><si><t>a_x000D_b_x005F_x0041_</t></si><si/></sst>`
        const s = (ref: string, i: number) => `<c r="${ref}" t="s"><v>${i}</v></c>`
        const sheet = sheetXml(`<row r="1">${s('A1', 0)}${inl('B1', 'Client ID')}${inl('C1', 'Note')}</row><row r="2">${s('A2', 1)}${num('B2', 53)}${s('C2', 2)}</row><row r="3">${s('A3', 3)}${num('B3', 7)}</row>`)
        const rels = relsXml(rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + rel('rId2', 'sharedStrings', 'sharedStrings.xml'))
        expect(read(craft({ sheet, rels, extra: [stored('xl/sharedStrings.xml', sst)] })).rows).toEqual([['Omega ', 53, 'a\rb_x0041_'], ['', 7, null]])
      })
      it('cells and rows without an r attribute take the next position, like Excel', () => {
        const rows = `<row>${inl('', 'Name').replace(' r=""', '')}<c t="inlineStr"><is><t>Client ID</t></is></c></row><row><c t="inlineStr"><is><t>Omega</t></is></c><c><v>53</v></c></row><row r="5"><c r="B5"><v>7</v></c><c><v>8</v></c></row>`
        const g = read(craft({ sheet: sheetXml(rows) }))
        expect(g.headers).toEqual(['Name', 'Client ID', ''])
        expect(g.rows).toEqual([['Omega', 53, null], [null, 7, 8]])
        expect(g.rowNumbers).toEqual([2, 5])
      })
      it('the workbook is found through _rels/.rels (absolute targets too), else at xl/workbook.xml', () => {
        const entries = (pkg: string | null, wbName: string, target: string): ZEntry[] => [
          ...(pkg === null ? [] : [stored('_rels/.rels', pkg)]),
          stored(wbName, wbXml(sheetEl('Clients', 0))),
          stored(wbName.replace(/([^/]+)$/, '_rels/$1.rels'), relsXml(rel('rId1', 'worksheet', target))),
          stored('xl/worksheets/sheet1.xml', sheetXml(HEADER + OMEGA)),
        ]
        expect(read(buildZip(entries(pkgRels('/xl/book.xml'), 'xl/book.xml', '/xl/worksheets/sheet1.xml'))).rows).toEqual([['Omega', 53]])
        expect(read(buildZip(entries(pkgRels('xl/book.xml'), 'xl/book.xml', './worksheets/../worksheets/sheet1.xml'))).rows).toEqual([['Omega', 53]])
        expect(read(buildZip(entries(null, 'xl/workbook.xml', 'worksheets/sheet1.xml'))).rows).toEqual([['Omega', 53]])
        expect(() => read(buildZip(entries(pkgRels('xl/missing.xml'), 'xl/workbook.xml', 'worksheets/sheet1.xml')))).toThrow(UNREADABLE)
      })
      it('only worksheet relationships with a part are offered (chart / dialog sheets, external and missing targets are skipped)', () => {
        const workbook = wbXml(['Chart', 'Dialog', 'Gone', 'Outside', 'Clients', 'External'].map(sheetEl).join(''))
        const rels = relsXml(rel('rId1', 'chartsheet', 'worksheets/sheet1.xml') + rel('rId2', 'dialogsheet', 'worksheets/sheet1.xml')
          + rel('rId3', 'worksheet', 'worksheets/sheet9.xml') + rel('rId4', 'worksheet', '../../../etc/sheet1.xml') + rel('rId5', 'worksheet', 'worksheets/sheet1.xml')
          + `<Relationship Id="rId6" Type="${REL}/worksheet" Target="https://example.invalid/sheet1.xml" TargetMode="External"/>`)
        const g = read(craft({ workbook, rels }))
        expect(g.sheets).toEqual(['Clients'])
        expect(g.sheet).toBe('Clients')
        expect(() => read(craft({ workbook, rels }), 'Chart')).toThrow('That worksheet was not found in the file.')
        expect(() => read(craft({ workbook: wbXml('') }))).toThrow('This file has no worksheet.')
        expect(() => read(craft({ workbook, rels: relsXml(rel('rId1', 'chartsheet', 'worksheets/sheet1.xml')) }))).toThrow(UNREADABLE)
      })
      it('malformed XML and DOCTYPE declarations are unreadable', () => {
        expect(() => read(craft({ sheet: sheetXml(HEADER + OMEGA).replace('<v>53</v>', '<v>53</v') }))).toThrow(UNREADABLE)   // '<' inside a tag
        expect(() => read(craft({ sheet: sheetXml(HEADER + OMEGA).split('</sheetData>')[0] + '<c r="Z9"' }))).toThrow(UNREADABLE)   // unterminated tag
        expect(() => read(craft({ sheet: `<!DOCTYPE x [<!ENTITY a "aaaa">]>${sheetXml(HEADER + OMEGA)}` }))).toThrow(UNREADABLE)
        expect(() => read(craft({ sheet: sheetXml(HEADER + '<row r="2"><c r="A0"><v>1</v></c></row>') }))).toThrow(UNREADABLE)
        expect(() => read(craft({ sheet: sheetXml(HEADER + '<row r="2"><c r="XFE2"><v>1</v></c></row>') }))).toThrow(UNREADABLE)
      })
      it('comments, processing instructions and CDATA are handled inside cell text', () => {
        const rows = HEADER + `<row r="2"><c r="A2" t="inlineStr"><is><t>Om<!-- note -->e<![CDATA[ga <&>]]></t></is></c><c r="B2"><?pi x?><v>53</v></c></row>`
        expect(read(craft({ sheet: sheetXml(rows) })).rows).toEqual([['Omega <&>', 53]])
      })
    })

    describe('bounds of the selected sheet', () => {
      const dataRows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `<row r="${from + i}">${inl(`A${from + i}`, `S${from + i}`)}${num(`B${from + i}`, from + i)}</row>`).join('')
      it('a sheet with no dimension tag whose cells run past the 1,062-row window is refused (data from row 5 to row 1,070)', () => {
        const rows = `<row r="5">${inl('A5', 'Name')}${inl('B5', 'Client ID')}</row>` + dataRows(6, 1070)
        expect(() => read(craft({ sheet: sheetXml(rows) }))).toThrow('This sheet runs past row 1,062.')
        expect(read(craft({ sheet: sheetXml(`<row r="5">${inl('A5', 'Name')}${inl('B5', 'Client ID')}</row>` + dataRows(6, 1000)) })).rowNumbers).toHaveLength(995)
      })
      it('a dimension tag larger than the window is refused even when the cells fit', () => {
        expect(() => read(craft({ sheet: sheetXml(HEADER + OMEGA, { dim: 'A1:B1100' }) }))).toThrow('This sheet runs past row 1,062.')
        expect(() => read(craft({ sheet: sheetXml(HEADER + OMEGA, { dim: 'A1:XFD1048576' }) }))).toThrow('This sheet runs past row 1,062.')
        expect(() => read(craft({ sheet: sheetXml(HEADER + OMEGA, { dim: 'A1:BZ2' }) }))).toThrow('This sheet has more than 50 columns.')
      })
      it('5 MB of value cells in one row past the column cap is refused quickly', { timeout: 10000 }, () => {
        const sheet = sheetXml(`<row r="1">${inl('A1', 'Name')}${inl('B1', 'Client ID')}${'<c><v>1</v></c>'.repeat(1_000_000)}</row>`)
        const { ms, result } = timed(() => read(craft({ sheet: deflated('xl/worksheets/sheet1.xml', sheet) })))
        expect((result as Error).message).toContain('This sheet has more than 50 columns.')
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('a 19 MB sheet of rows past the window stops at the window and is refused quickly', { timeout: 10000 }, () => {
        const sheet = sheetXml(HEADER + '<row><c><v>1</v></c><c><v>2</v></c></row>'.repeat(470_000))
        expect(sheet.length).toBeGreaterThan(18 * MB)
        const { ms, result } = timed(() => read(craft({ sheet: deflated('xl/worksheets/sheet1.xml', sheet) })))
        expect((result as Error).message).toContain('This sheet runs past row 1,062.')
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('one shared-string cell written 200,000 times is kept once and read quickly', { timeout: 10000 }, () => {
        const rels = relsXml(rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + rel('rId2', 'sharedStrings', 'sharedStrings.xml'))
        const sheet = sheetXml(HEADER + `<row r="2">${inl('A2', 'Omega')}${'<c r="B2" t="s"><v>0</v></c>'.repeat(200_000)}</row>`)
        const sst = stored('xl/sharedStrings.xml', `<sst xmlns="${NS}"><si><t>53</t></si></sst>`)
        const { ms, result } = timed(() => read(craft({ sheet: deflated('xl/worksheets/sheet1.xml', sheet), rels, extra: [sst] })))
        expect((result as ReturnType<typeof readGrid>).rows).toEqual([['Omega', '53']])
        expect(ms).toBeLessThan(FAST_MS)
      })
      it('both caps at once: the rows message wins, as before', () => {
        expect(() => read(craft({ sheet: sheetXml(HEADER + `<row r="2"><c r="BZ2"><v>1</v></c></row>` + dataRows(3, 1100)) }))).toThrow('This sheet runs past row 1,062.')
      })

    // Security finding R1-B1: no cell may carry more than 500 characters. A shared string is stored ONCE but every cell that
    // references it is filled with it, so a ~2 MB string referenced by 1,000 name cells used to fan out into gigabytes downstream.
    describe('R1-B1 per-cell text cap (500 characters)', () => {
      const CAP = 500
      const TOO_LONG = 'longer than 500 characters'
      const sst = (...texts: string[]) => stored('xl/sharedStrings.xml', `<sst xmlns="${NS}">${texts.map((t) => `<si><t>${t}</t></si>`).join('')}</sst>`)
      const sstRels = relsXml(rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + rel('rId2', 'sharedStrings', 'sharedStrings.xml'))
      const refusal = (fn: () => unknown) => {
        const { ms, result } = timed(fn)
        expect(result).toBeInstanceOf(ImportReadError)
        expect(ms).toBeLessThan(FAST_MS)
        return result as ImportReadError
      }
      it('a 2 MB shared string referenced by 1,000 name cells is refused quickly, naming the cell and keeping the sheet list', { timeout: 10000 }, () => {
        const rows = Array.from({ length: 1000 }, (_, i) => `<row r="${i + 2}"><c r="A${i + 2}" t="s"><v>0</v></c>${num(`B${i + 2}`, i + 1)}</row>`).join('')
        const huge = 'A'.repeat(2 * MB)
        const buf = craft({
          sheet: deflated('xl/worksheets/sheet1.xml', sheetXml(HEADER + rows)), rels: sstRels,
          extra: [deflated('xl/sharedStrings.xml', `<sst xmlns="${NS}"><si><t>${huge}</t></si></sst>`)],
        })
        expect(buf.length).toBeLessThan(IMPORT_MAX_BYTES)
        const err = refusal(() => read(buf))
        expect(err.message).toContain(TOO_LONG)
        expect(err.message).toContain('Row 2')
        expect(err.message).toContain('A2')
        expect(err.message).not.toContain('AAAA')
        expect(err.sheets).toEqual(['Clients'])
      })
      it('a shared string made of many runs that together pass the cap is refused', () => {
        const runs = Array.from({ length: 51 }, () => `<r><t>${'x'.repeat(10)}</t></r>`).join('')   // 510 characters
        const sheet = sheetXml(HEADER + `<row r="2"><c r="A2" t="s"><v>0</v></c>${num('B2', 5)}</row>`)
        const wide = stored('xl/sharedStrings.xml', `<sst xmlns="${NS}"><si>${runs}</si></sst>`)
        expect(refusal(() => read(craft({ sheet, rels: sstRels, extra: [wide] }))).message).toContain(TOO_LONG)
      })
      it('an inline string over the cap is refused; exactly at the cap it reads', () => {
        const over = sheetXml(HEADER + `<row r="2">${inl('A2', 'n'.repeat(CAP + 1))}${num('B2', 5)}</row>`)
        const err = refusal(() => read(craft({ sheet: over })))
        expect(err.message).toContain(TOO_LONG)
        expect(err.message).toContain('Row 2')
        const at = sheetXml(HEADER + `<row r="2">${inl('A2', 'n'.repeat(CAP))}${num('B2', 5)}</row>`)
        expect(read(craft({ sheet: at })).rows).toEqual([['n'.repeat(CAP), 5]])
      })
      it('inline text split across rich-text runs is capped as a whole', () => {
        const runs = Array.from({ length: 51 }, () => `<r><t>${'x'.repeat(10)}</t></r>`).join('')
        const sheet = sheetXml(HEADER + `<row r="2"><c r="A2" t="inlineStr"><is>${runs}</is></c>${num('B2', 5)}</row>`)
        expect(refusal(() => read(craft({ sheet }))).message).toContain(TOO_LONG)
      })
      it('a formula text result (t="str") over the cap is refused; a 3 MB one is refused quickly', { timeout: 10000 }, () => {
        const str = (len: number) => sheetXml(HEADER + `<row r="2"><c r="A2" t="str"><f>"x"</f><v>${'s'.repeat(len)}</v></c>${num('B2', 5)}</row>`)
        expect(refusal(() => read(craft({ sheet: str(CAP + 1) }))).message).toContain(TOO_LONG)
        expect(read(craft({ sheet: str(CAP) })).rows).toEqual([['s'.repeat(CAP), 5]])
        expect(refusal(() => read(craft({ sheet: deflated('xl/worksheets/sheet1.xml', str(3 * MB)) }))).message).toContain(TOO_LONG)
      })
      // R2-B1: the cap is on the DECODED text, on every path. 100 escapes (7 raw characters each) are 100 characters.
      it('a t="str" cell of 100 _x0041_ escapes (700 raw, 100 decoded characters) reads, like inline and shared strings', () => {
        const esc = '_x0041_'.repeat(100)
        const str = sheetXml(HEADER + `<row r="2"><c r="A2" t="str"><f>"x"</f><v>${esc}</v></c>${num('B2', 5)}</row>`)
        expect(read(craft({ sheet: str })).rows).toEqual([['A'.repeat(100), 5]])
        const inline = sheetXml(HEADER + `<row r="2">${inl('A2', esc)}${num('B2', 5)}</row>`)
        expect(read(craft({ sheet: inline })).rows).toEqual([['A'.repeat(100), 5]])
        const shared = sheetXml(HEADER + `<row r="2"><c r="A2" t="s"><v>0</v></c>${num('B2', 5)}</row>`)
        expect(read(craft({ sheet: shared, rels: sstRels, extra: [sst(esc)] })).rows).toEqual([['A'.repeat(100), 5]])
      })
      it('a t="str" cell is still refused once its decoded text passes the cap', () => {
        const str = sheetXml(HEADER + `<row r="2"><c r="A2" t="str"><f>"x"</f><v>${'_x0041_'.repeat(CAP + 1)}</v></c>${num('B2', 5)}</row>`)
        expect(refusal(() => read(craft({ sheet: str }))).message).toContain(TOO_LONG)
      })
      it('a shared string exactly at the cap reads, referenced by many cells', () => {
        const rows = Array.from({ length: 200 }, (_, i) => `<row r="${i + 2}"><c r="A${i + 2}" t="s"><v>0</v></c>${num(`B${i + 2}`, i + 1)}</row>`).join('')
        const g = read(craft({ sheet: sheetXml(HEADER + rows), rels: sstRels, extra: [sst('g'.repeat(CAP))] }))
        expect(g.rows).toHaveLength(200)
        expect(g.rows[199][0]).toBe('g'.repeat(CAP))
      })
      it('a CSV cell over the cap is refused naming the cell; exactly at the cap (plain or quoted) it reads', () => {
        const err = refusal(() => readGrid(csv(`Name,Client ID\n${'n'.repeat(CAP + 1)},5\n`), 'x.csv'))
        expect(err.message).toContain(TOO_LONG)
        expect(err.message).toContain('Row 2')
        expect(err.message).toContain('A2')
        expect(readGrid(csv(`Name,Client ID\n${'n'.repeat(CAP)},5\n`), 'x.csv').rows).toEqual([['n'.repeat(CAP), '5']])
        expect(readGrid(csv(`Name,Client ID\n"${'n'.repeat(CAP - 1)}""",5\n`), 'x.csv').rows[0][0]).toBe(`${'n'.repeat(CAP - 1)}"`)
      })
      it('a 4 MB CSV cell is refused quickly', { timeout: 10000 }, () => {
        const text = `Name,Client ID\n"${'q'.repeat(4 * MB)}",5\n`
        expect(text.length).toBeLessThan(IMPORT_MAX_BYTES)
        expect(refusal(() => readGrid(csv(text), 'x.csv')).message).toContain(TOO_LONG)
        expect(() => csvToSheet(text, 1063)).toThrow(TOO_LONG)
      })
    })
    })
  })

  // Final review A2: SheetJS sniffs CSV TEXT too ('<' -> HTML/SpreadsheetML, 'ID;' -> SYLK, 'TABLE' -> DIF, '{\rtf' -> RTF,
  // 'socialcalc:version:' -> SocialCalc, leading blanks then '<' -> HTML). A .csv is now split by our own parser, so
  // these leads are ordinary cell text.
  describe('A2 CSV text never reaches a SheetJS format sniffer', () => {
    it.each([
      ['<', '<Name>,Client ID\nOmega,53\n', ['<Name>', 'Client ID']],
      ['{\\rtf', '{\\rtf Name},Client ID\nOmega,53\n', ['{\\rtf Name}', 'Client ID']],
      ['ID;', 'ID;Name,Client ID\nOmega,53\n', ['ID;Name', 'Client ID']],
      ['TABLE', 'TABLE,Client ID\nOmega,53\n', ['TABLE', 'Client ID']],
      ['socialcalc:version:', 'socialcalc:version:1.5,Client ID\nOmega,53\n', ['socialcalc:version:1.5', 'Client ID']],
      ['blank line then <', '\n<b>Name</b>,Client ID\nOmega,53\n', ['<b>Name</b>', 'Client ID']],
    ])('a CSV starting with %s is read as CSV text', (_lead, text, headers) => {
      for (const bom of ['none', 'utf8', 'utf16le'] as const) {
        sheetjsGuard.on = true
        try {
          const g = readGrid(csv(text, bom), 'x.csv')
          expect(g.headers).toEqual(headers)
          expect(g.rows).toEqual([['Omega', '53']])
        } finally { sheetjsGuard.on = false }
      }
    })
    it('an HTML table under a .csv name is one text cell, not a parsed table', () => {
      const html = '<table><tr><td>Name</td><td>Client ID</td></tr><tr><td>Omega</td><td>53</td></tr></table>'
      expect(() => readGrid(csv(html), 'x.csv')).toThrow('No header row found.')
    })
    it('a 1 MB colspan payload under a .csv name finishes quickly', { timeout: 5000 }, () => {
      const payload = csv(`<table><tr>${'<td colspan=2></td>'.repeat(55_000)}</tr></table>`)
      expect(payload.length).toBeGreaterThan(1_000_000)
      sheetjsGuard.on = true
      try {
        const t0 = performance.now()
        expect(() => readGrid(payload, 'x.csv')).toThrow(ImportReadError)
        expect(performance.now() - t0).toBeLessThan(FAST_MS)
      } finally { sheetjsGuard.on = false }
    })
    // Parity with the SheetJS CSV reader it replaces (raw strings, separator guess, quotes, CRLF, sep= line, sheetRows).
    it.each([
      ['plain', 'Name,Client ID\nOmega,53\nAlveo,131\n'],
      ['CRLF and blank cells', 'Name,Client ID,Group\r\nOmega,,Ayala\r\n,7,\r\n'],
      ['quoted comma, newline and doubled quote', 'Name,Client ID\n"Omega, Inc.",53\n"Line\nBreak","say ""hi"""\n'],
      ['quote inside an unquoted cell', 'Name,Client ID\nab"c,5\n'],
      ['semicolon separated', 'Name;Client ID\nOmega;53\n'],
      ['tab separated', 'Name\tClient ID\nOmega\t53\n'],
      ['pipe separated', 'Name|Client ID\nOmega|53\n'],
      ['sep= line', 'sep=;\nName;Client ID\nOmega,Inc;53\n'],
      ['sep= line CRLF', 'sep=|\r\nName|Client ID\r\nOmega|53\r\n'],
      ['no trailing newline, lone CR rows', 'Name,Client ID\rOmega,53\rAlveo,7'],
      ['blank lines between rows', 'Name,Client ID\n\n\nOmega,53\n\n'],
      ['quoted empty cell', 'Name,Client ID\n"",53\n'],
    ])('matches SheetJS on a normal CSV (%s)', (_kind, text) => {
      const ref = XLSX.read(text, { type: 'string', raw: true, sheetRows: 1063 })
      const theirs = ref.Sheets[ref.SheetNames[0]]
      const ours = csvToSheet(text, 1063)
      const cells = (ws: XLSX.WorkSheet) => Object.fromEntries(Object.keys(ws).filter((k) => k[0] !== '!').map((k) => [k, { t: ws[k].t, v: ws[k].v }]))
      expect(cells(ours)).toEqual(cells(theirs))
      expect(ours['!ref']).toBe(theirs['!ref'])
    })
    it('stops at the row window like sheetRows', () => {
      const text = Array.from({ length: 30 }, (_, i) => `r${i},${i}`).join('\n')
      const ref = XLSX.read(text, { type: 'string', raw: true, sheetRows: 10 })
      expect(csvToSheet(text, 10)['!ref']).toBe(ref.Sheets[ref.SheetNames[0]]['!ref'])
    })
    // Final re-review minor: every cell of one 5 MB row used to be stored (2.6M cells, ~300 MB heap) before readGrid's
    // 50-column cap refused it. Cells past the cap are no longer stored; the range still widens, so the verdict is the same.
    it('stores no cell past the 50-column cap: a 5 MB single row stays small and is refused quickly', { timeout: 10000 }, () => {
      const text = 'a,'.repeat(2_600_000)
      expect(text.length).toBeLessThan(IMPORT_MAX_BYTES)
      const ws = csvToSheet(text, 1063)
      const stored = Object.keys(ws).filter((k) => k[0] !== '!')
      expect(stored).toHaveLength(50)
      expect(stored).toContain('AX1')   // column 50 (index 49) is the last one kept
      expect(XLSX.utils.decode_range(ws['!ref'] as string).e.c).toBe(2_599_999)
      const t0 = performance.now()
      expect(() => readGrid(csv(text), 'x.csv')).toThrow('This sheet has more than 50 columns.')
      expect(performance.now() - t0).toBeLessThan(FAST_MS)
    })
  })

  it('A4 the unpacked budget is 20 MB: a 21 MB part is refused as too large', () => {
    inflates.length = 0
    expect(() => readGrid(buildZip([{ name: 'xl/sharedStrings.xml', data: deflateRawSync(Buffer.alloc(21 * MB)), usz: 21 * MB }]), 'x.xlsx')).toThrow(TOO_BIG)
    expect(withinBudget()).toBe(true)
  })
  it('A6 a workbook under a .csv name is told to use its .xlsx name (never .xls)', () => {
    expect(() => readGrid(toBuf(XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])), 'x.csv'))
      .toThrow('This file is a workbook, not a CSV. Upload it with its .xlsx name.')
  })

  describe('a normal workbook reads the same stored or deflated', () => {
    const fixture = () => {
      const ws = XLSX.utils.aoa_to_sheet([['Client Master List'], [], ['Name', 'Client ID', 'Rate'], ['Omega', 53, 1.5], ['Alveo', '053', null], ['Peña', null, null], ['Ayala', null, 7]])
      ws['B6'] = { t: 'n', f: 'B4+1', v: 54 }   // formula with a cached value
      ws['C5'] = { t: 'n', f: 'C4*2' }          // formula with no cached value
      ws['C6'] = { t: 'e', v: 42, w: '#N/A' }   // error cell
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Clients'); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['a', 'b']]), 'Other')
      return wb
    }
    it.each([false, true])('compression %s', (compression) => {
      const orig = XLSX.write(fixture(), { type: 'buffer', bookType: 'xlsx', compression }) as Buffer
      expect(orig.readUInt16LE(8)).toBe(compression ? 8 : 0)   // first entry deflated / stored
      const g = readGrid(orig, 'x.xlsx')
      expect(g.sheets).toEqual(['Clients', 'Other'])
      expect(g.headerRowIndex).toBe(2)
      expect(g.headers).toEqual(['Name', 'Client ID', 'Rate'])
      expect(g.rows).toEqual([['Omega', 53, 1.5], ['Alveo', '053', { formulaWithoutValue: true }], ['Peña', 54, { formulaWithoutValue: true }], ['Ayala', null, 7]])
      expect(g.rowNumbers).toEqual([4, 5, 6, 7])
    })
  })
})

// R3-B1: with no sheet chosen, the first sheet that qualifies (header row + row/column caps) is picked; when none does, or
// a chosen sheet fails, the error still carries the sheet list so the UI can show the picker.
describe('readGrid XLSX auto-picks a sheet', () => {
  const VALID = [['Name', 'Client ID'], ['Omega', 53]]
  const workbook = (sheets: [string, XLSX.WorkSheet][]) => {
    const wb = XLSX.utils.book_new()
    for (const [name, ws] of sheets) XLSX.utils.book_append_sheet(wb, ws, name)
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  }
  const blank = () => XLSX.utils.aoa_to_sheet([])
  const sheetsOf = (read: () => unknown): { message: string; sheets?: string[]; sheet?: string } => {
    try { read() } catch (e) { return e as ImportReadError & { sheets?: string[]; sheet?: string } }
    throw new Error('expected readGrid to throw')
  }
  const tooWide = () => {
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID']])
    ws['BZ1'] = { t: 's', v: 'Group' }
    ws['!ref'] = 'A1:BZ1'
    return ws
  }
  const tooLong = () => {
    const ws = XLSX.utils.aoa_to_sheet([['Name', 'Client ID'], ['Omega', 53]])
    ws['A1100'] = { t: 's', v: 'Late Co' }
    ws['!ref'] = 'A1:B1100'
    return ws
  }

  it('a blank first sheet is skipped: the valid "Clients" sheet is read and reported as picked', () => {
    const g = readGrid(workbook([['Sheet1', blank()], ['Clients', XLSX.utils.aoa_to_sheet(VALID)]]), 'x.xlsx')
    expect(g.sheets).toEqual(['Sheet1', 'Clients'])
    expect(g.sheet).toBe('Clients')
    expect(g.headers).toEqual(['Name', 'Client ID'])
    expect(g.rows).toEqual([['Omega', 53]])
  })
  it('a cover page with no header row is skipped too', () => {
    const g = readGrid(workbook([['Cover', XLSX.utils.aoa_to_sheet([['Client master list']])], ['Clients', XLSX.utils.aoa_to_sheet(VALID)]]), 'x.xlsx')
    expect(g.sheet).toBe('Clients')
  })
  it('a first sheet over the column cap is skipped', () => {
    const g = readGrid(workbook([['Wide', tooWide()], ['Clients', XLSX.utils.aoa_to_sheet(VALID)]]), 'x.xlsx')
    expect(g.sheet).toBe('Clients')
    expect(g.rows).toEqual([['Omega', 53]])
  })
  it('a first sheet over the row cap is skipped', () => {
    const g = readGrid(workbook([['Long', tooLong()], ['Clients', XLSX.utils.aoa_to_sheet(VALID)]]), 'x.xlsx')
    expect(g.sheet).toBe('Clients')
    expect(g.rows).toEqual([['Omega', 53]])
  })
  it('a first sheet that qualifies is kept; later sheets are never read', () => {
    const g = readGrid(workbook([['First', XLSX.utils.aoa_to_sheet(VALID)], ['Wide', tooWide()]]), 'x.xlsx')
    expect(g.sheet).toBe('First')
  })
  it('shared-string sheets work through the auto-pick (the Excel-style table is read for the picked sheet)', () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, blank(), 'Sheet1')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(VALID), 'Clients')
    const g = readGrid(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true }) as Buffer, 'x.xlsx')
    expect(g.sheet).toBe('Clients')
    expect(g.rows).toEqual([['Omega', 53]])
  })
  it('no sheet qualifies: the error still carries the sheet list (first sheet selected)', () => {
    const e = sheetsOf(() => readGrid(workbook([['Sheet1', blank()], ['Notes', XLSX.utils.aoa_to_sheet([['only one cell']])]]), 'x.xlsx'))
    expect(e).toBeInstanceOf(ImportReadError)
    expect(e.message).toBe('No header row found. The file needs a row of column names.')
    expect(e.sheets).toEqual(['Sheet1', 'Notes'])
    expect(e.sheet).toBe('Sheet1')
  })
  it('an explicitly chosen invalid sheet shows its own error with the sheet list, and does not fall through to another sheet', () => {
    const buf = workbook([['Sheet1', blank()], ['Clients', XLSX.utils.aoa_to_sheet(VALID)], ['Wide', tooWide()]])
    const e = sheetsOf(() => readGrid(buf, 'x.xlsx', 'Wide'))
    expect(e.message).toBe('This sheet has more than 50 columns. Keep only the client columns and retry.')
    expect(e.sheets).toEqual(['Sheet1', 'Clients', 'Wide'])
    expect(e.sheet).toBe('Wide')
    expect(readGrid(buf, 'x.xlsx', 'Clients').sheet).toBe('Clients')
  })
  it('an unknown sheet name still carries the list', () => {
    const e = sheetsOf(() => readGrid(workbook([['Clients', XLSX.utils.aoa_to_sheet(VALID)]]), 'x.xlsx', 'Nope'))
    expect(e.message).toBe('That worksheet was not found in the file. Choose one from the list.')
    expect(e.sheets).toEqual(['Clients'])
  })
  it('a CSV is one sheet: its errors carry no sheet list', () => {
    const e = sheetsOf(() => readGrid(csv('just one cell\n'), 'x.csv'))
    expect(e.message).toBe('No header row found. The file needs a row of column names.')
    expect(e.sheets).toBeUndefined()
  })
  // The auto-pick rescans the shared-string table per attempt, so it stops once it has scanned a whole unzip budget (20 MB)
  // of XML: five header-less sheets over a 6 MB table spend 24 MB by the fifth, so the valid sixth sheet is NOT reached
  // and the error (with the sheet list) hands over to the picker. Choosing that sheet still reads it.
  it('the auto-pick scan stops at the work budget: the error carries the list instead of reaching a late valid sheet', () => {
    const wb = XLSX.utils.book_new()
    for (let i = 0; i < 5; i++) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['cover']]), `Cover${i}`)
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(VALID), 'Clients')
    const cfb = XLSX.CFB.read(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', bookSST: true }) as Buffer, { type: 'buffer' })
    const i = cfb.FullPaths.findIndex((p: string) => p.endsWith('sharedStrings.xml'))
    const xml = Buffer.from(cfb.FileIndex[i].content as Uint8Array).toString('utf8')
    const padded = Buffer.from(xml.replace('</sst>', `<si><t>${'p'.repeat(6 * 1024 * 1024)}</t></si></sst>`))
    cfb.FileIndex[i].content = padded
    cfb.FileIndex[i].size = padded.length
    const buf = XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }) as Buffer
    const e = sheetsOf(() => readGrid(buf, 'x.xlsx'))
    expect(e.message).toBe('No header row found. The file needs a row of column names.')
    expect(e.sheets).toEqual(['Cover0', 'Cover1', 'Cover2', 'Cover3', 'Cover4', 'Clients'])
    expect(e.sheet).toBe('Cover0')
    expect(readGrid(buf, 'x.xlsx', 'Clients').sheet).toBe('Clients')
  })
  it('many unusable sheets are all listed, and the first sheet\'s error is the one returned', () => {
    const e = sheetsOf(() => readGrid(workbook(Array.from({ length: 40 }, (_, i) => [`S${i}`, blank()] as [string, XLSX.WorkSheet])), 'x.xlsx'))
    expect(e.sheets).toHaveLength(40)
    expect(e.sheet).toBe('S0')
  })
})
