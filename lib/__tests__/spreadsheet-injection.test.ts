import { describe, it, expect } from 'vitest'
import ExcelJS from 'exceljs'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'

// The `neutralizeFormulaInjection` predicate itself is unit-tested in
// lib/__tests__/formula-injection.test.ts (its shared home). These tests cover
// how the ExcelJS hardener applies that neutralization to a worksheet.

describe('hardenWorksheet', () => {
  it('leaves number/date/formula/benign cells untouched (in-memory)', () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('T')
    ws.addRow(['Hello', 42, new Date('2026-07-01T00:00:00Z')])
    ws.getCell('D1').value = { formula: 'A1', result: 0 }

    hardenWorksheet(ws)

    expect(ws.getCell('A1').value).toBe('Hello')            // benign string unchanged
    expect(ws.getCell('A1').numFmt).not.toBe('@')           // not forced to text
    expect(ws.getCell('B1').value).toBe(42)                 // number untouched
    expect(ws.getCell('C1').value).toBeInstanceOf(Date)     // date untouched
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((ws.getCell('D1').value as any).formula).toBe('A1') // formula untouched
  })

  it('neutralizes dangerous string cells to quote-prefixed text, surviving serialization (round-trip)', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('T')
    ws.addRow(['=SUM(A1)', '-1', '+1', '@x'])

    hardenWorksheet(ws)

    const buffer = await wb.xlsx.writeBuffer()
    const wb2 = new ExcelJS.Workbook()
    await wb2.xlsx.load(buffer as ArrayBuffer)
    const out = wb2.getWorksheet('T')!

    expect(out.getCell('A1').value).toBe("'=SUM(A1)")
    expect(out.getCell('A1').numFmt).toBe('@')
    expect(out.getCell('B1').value).toBe("'-1")
    expect(out.getCell('B1').numFmt).toBe('@')
    expect(out.getCell('C1').value).toBe("'+1")
    expect(out.getCell('C1').numFmt).toBe('@')
    expect(out.getCell('D1').value).toBe("'@x")
    expect(out.getCell('D1').numFmt).toBe('@')
  })

  it('neutralizes leading TAB and CR cells through serialization (round-trip)', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('T')
    ws.addRow(['\tTAB', '\rCR'])

    hardenWorksheet(ws)

    const buffer = await wb.xlsx.writeBuffer()
    const wb2 = new ExcelJS.Workbook()
    await wb2.xlsx.load(buffer as ArrayBuffer)
    const out = wb2.getWorksheet('T')!

    // Assert on the leading char, not the whole string: XML text content
    // normalizes a literal CR (0x0D) to LF on parse, so byte-for-byte equality
    // is fragile. The security guarantee is that the serialized cell no longer
    // STARTS with the trigger char — the quote prefix took the lead position.
    const a = out.getCell('A1')
    const b = out.getCell('B1')
    expect(typeof a.value === 'string' && a.value.startsWith("'")).toBe(true)
    expect(a.numFmt).toBe('@')
    expect(typeof b.value === 'string' && b.value.startsWith("'")).toBe(true)
    expect(b.numFmt).toBe('@')
  })
})
