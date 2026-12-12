// @vitest-environment node
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { buildMonthEndListWorkbook, monthEndListFilename, MONTH_END_XLSX_SHEET_NAME } from '../month-end-list-xlsx'
import { DOC201_MEDICAL_KEYS } from '../expiry'
import type { MonthEndMarker, MonthEndRow } from '../month-end-list'

const MARKER: MonthEndMarker = { method: 'month-end', frozenAt: '2026-12-01T00:20:00Z', rebuiltAt: null, rebuiltByName: null }

const row = (over: Partial<MonthEndRow> = {}): MonthEndRow => ({
  employeeId: 'e1', guardName: 'Ana Cruz', employeeNo: 'G-1', detachmentId: 'd1', detachmentName: 'Alpha', docKey: 'nbi_clearance', recordId: 'r1',
  outstandingExpiry: '2026-10-01', proof: 'expired_record', pendingRenewal: false, today: { kind: 'outstanding' }, movedTo: null, nowAt: 'Alpha', ...over,
})

async function read(wbIn: ExcelJS.Workbook) {
  const buf = await wbIn.xlsx.writeBuffer()
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as never)
  return wb.getWorksheet(MONTH_END_XLSX_SHEET_NAME)!
}

describe('buildMonthEndListWorkbook', () => {
  it('the saved columns come first, then a labelled Today group; one row per document', async () => {
    const ws = await read(buildMonthEndListWorkbook({
      month: '2026-11', marker: MARKER, generatedAt: 'Dec 5, 2026, 9:00 AM',
      rows: [row(), row({ employeeId: 'e2', guardName: '', pendingRenewal: true, today: { kind: 'renewed', validTo: '2027-03-01' }, movedTo: 'Bravo', nowAt: 'Bravo' }),
        row({ employeeId: 'e3', today: { kind: 'deleted' }, nowAt: null })],
    }))
    expect(ws.getCell('A1').value).toBe('Outstanding 201 documents — as of end of November 2026')
    expect(ws.getCell('G4').value).toBe('Today (as of Dec 5, 2026, 9:00 AM)')
    const header = (ws.getRow(5).values as unknown[]).slice(1)
    expect(header).toEqual(['Guard', 'Employee no.', 'Detachment (end of month)', 'Document', 'Expired on', 'Renewal awaiting check (then)', 'Status', 'Valid to', 'Now at'])
    const data: ExcelJS.Row[] = []
    ws.eachRow((r, n) => { if (n > 5) data.push(r) })
    expect(data).toHaveLength(3)
    expect((data[1].values as unknown[]).slice(1)).toEqual(['(no name)', 'G-1', 'Alpha', 'NBI', new Date('2026-10-01T00:00:00Z'), 'Yes', 'Renewed', new Date('2027-03-01T00:00:00Z'), 'Bravo'])
    expect(data[2].getCell(7).value).toBe('Record deleted')
    expect(data[2].getCell(9).value).toBe('')
  })

  it('a guard named like a formula opens as text', async () => {
    const ws = await read(buildMonthEndListWorkbook({ month: '2026-11', marker: MARKER, generatedAt: 'x', rows: [row({ guardName: '=HYPERLINK("http://x")' })] }))
    expect(String(ws.getRow(6).getCell(1).value).startsWith("'")).toBe(true)
  })
})

describe('buildMonthEndListWorkbook provenance', () => {
  const note = async (marker: MonthEndMarker) => String((await read(buildMonthEndListWorkbook({ month: '2026-11', marker, generatedAt: 'x', rows: [row()] }))).getCell('A2').value)

  it('a month-end save carries no rebuild caveat', async () => {
    expect(await note(MARKER)).not.toMatch(/rebuilt/i)
  })

  it('a repaired or catch-up list says when it was rebuilt and that names and detachments are as of then [catches: a file that labels December data as end-of-November fact]', async () => {
    expect(await note({ ...MARKER, rebuiltAt: '2026-12-09T03:00:00Z', rebuiltByName: 'Ada Admin' })).toMatch(/rebuilt on Dec 9, 2026.* by Ada Admin: names, detachments and "Renewal awaiting check" are as they were on that date, not at month-end/)
    expect(await note({ ...MARKER, method: 'catch-up' })).toMatch(/Rebuilt on Dec 1, 2026.* \(the month-end run was missed\): detachments are as they were on that date/)
  })
})

describe('monthEndListFilename', () => {
  it('carries the month, the document selection and today', () => {
    expect(monthEndListFilename('2026-11', null, '2026-12-05')).toBe('201-outstanding-2026-11-2026-12-05.xlsx')
    expect(monthEndListFilename('2026-11', DOC201_MEDICAL_KEYS, '2026-12-05')).toBe('201-outstanding-2026-11-medical-2026-12-05.xlsx')
    expect(monthEndListFilename('2026-11', ['lesc'], '2026-12-05')).toBe('201-outstanding-2026-11-filtered-2026-12-05.xlsx')
  })
})
