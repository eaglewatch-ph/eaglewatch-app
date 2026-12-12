// @vitest-environment node
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { buildLicenceWorkbook, LICENCE_XLSX_SHEET_NAME } from './licence-xlsx'
import { LICENCE_IN_REVIEW_NOTE, LICENCE_OFF_DUTY_MARKER } from './licence-export'
import { TODAY, licenceRow, noDateRow } from './__tests__/licence-rows-fixture'

async function read(buf: Buffer) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as never)
  const ws = wb.getWorksheet(LICENCE_XLSX_SHEET_NAME)!
  const header = (ws.getRow(5).values as unknown[]).slice(1) as string[]
  const data: ExcelJS.Row[] = []
  ws.eachRow((r, n) => { if (n > 5) data.push(r) })
  return { ws, header, data }
}
const meta = { title: 'Security licences', scopeLine: 'Expired licences', today: TODAY, generatedAt: 'Nov 14, 2026, 9:00 AM' }

describe('buildLicenceWorkbook', () => {
  it('2,350 rows = 2,350 data rows, one sheet, the detachment first, header filterable', async () => {
    const rows = Array.from({ length: 2350 }, (_, i) => licenceRow(i + 1))
    const { ws, header, data } = await read(await buildLicenceWorkbook(rows, meta))
    expect(data).toHaveLength(2350)
    expect(header.slice(0, 3)).toEqual(['Detachment', 'Guard', 'Guard code'])
    expect(header).not.toContain('Last notice')
    expect(ws.autoFilter).toBeTruthy()
  }, 60000)

  it('real date cell, "No detachment", the marker and in-review note, "No hard copy"', async () => {
    const rows = [
      licenceRow(1, { renewalInReview: true, hardCopyState: 'missing', commanderName: 'Cmdr, One' }),
      licenceRow(2, { detachmentId: null, detachmentName: null, status: 'reserve' }),
    ]
    const { data } = await read(await buildLicenceWorkbook(rows, meta))
    const [a, b] = data.map((r) => r.values as unknown[])
    expect(a[6]).toBeInstanceOf(Date)
    expect((a[6] as Date).toISOString().slice(0, 10)).toBe('2026-11-01')
    expect(a[2]).toBe('Guard, Test 1')
    expect(a[5]).toBe('Cmdr, One')
    expect(a[9]).toBe('No hard copy')
    expect(a[10]).toBe(`${LICENCE_OFF_DUTY_MARKER}; ${LICENCE_IN_REVIEW_NOTE}`)
    expect(b[1]).toBe('No detachment')
    expect(b[10]).toBe('')
  })

  it('a guard named like a formula opens as text', async () => {
    const { data } = await read(await buildLicenceWorkbook([licenceRow(1, { fullName: '=HYPERLINK("http://x","y")' })], meta))
    expect(String((data[0].values as unknown[])[2])).not.toMatch(/^=/)
  })

  it('a guard with no licence date: blank expiry cell, "No date" in Days, no Last notice column, no off-duty marker, no throw', async () => {
    const rows = [noDateRow(1), noDateRow(2, { submissionMarkerMissing: true })]
    const { header, data } = await read(await buildLicenceWorkbook(rows, { ...meta, scopeLine: 'Guards with no licence date' }))
    expect(header).not.toContain('Last notice')
    const [a, b] = data.map((r) => r.values as unknown[])
    expect(a[6] ?? null).toBeNull()
    expect(a[7]).toBe('No date')
    expect(a[10]).toBe('')
    expect(b[10]).toBe('Submission pending — marker missing')
  })

  it('an empty list is a valid workbook with no data rows', async () => {
    expect((await read(await buildLicenceWorkbook([], meta))).data).toHaveLength(0)
  })
})
