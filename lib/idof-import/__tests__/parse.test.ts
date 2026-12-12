import { describe, it, expect } from 'vitest'
import { parseHistoryCsv } from '../parse'

// Build one 70-col CSV line from sparse {colIndex: value} cells.
function csvLine(cells: Record<number, string> = {}): string {
  return Array.from({ length: 70 }, (_, i) => cells[i] ?? '')
    .map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v))
    .join(',')
}
// Parser skips the first 4 lines unconditionally.
const HEADERS = [csvLine({ 0: 'DETACHMENT' }), csvLine(), csvLine({ 1: 'Person' }), csvLine({ 13: 'Gd Head' })]
function csv(...dataRows: string[]): string {
  return [...HEADERS, ...dataRows].join('\n')
}

describe('parseHistoryCsv', () => {
  it('skips the 4 header rows and empty lines, numbers lines 1-based', () => {
    const { rows, warnings } = parseHistoryCsv(csv(
      csvLine({ 0: 'Site A', 8: '✔', 13: '1', 17: 'May 12, 2025' }),
      csvLine(), // fully blank — skipped silently
      csvLine({ 0: 'Site B', 9: '✔', 15: '2' }),
    ))
    expect(warnings).toEqual([])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ line: 5, site: 'Site A', increase: true, decrease: false, dsHead: 1, startDateRaw: 'May 12, 2025' })
    expect(rows[1]).toMatchObject({ line: 7, site: 'Site B', decrease: true, nsHead: 2 })
  })

  it('carries a blank DETACHMENT forward (continuation rows)', () => {
    const { rows } = parseHistoryCsv(csv(
      csvLine({ 0: 'Site A', 8: '✔' }),
      csvLine({ 8: '✔', 13: '1' }), // continuation of Site A
    ))
    expect(rows[1].site).toBe('Site A')
    expect(rows[1].siteCarriedForward).toBe(true)
  })

  it('warns and skips a blank-site row with nothing to carry from', () => {
    const { rows, warnings } = parseHistoryCsv(csv(csvLine({ 8: '✔', 13: '1' })))
    expect(rows).toHaveLength(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].line).toBe(5)
  })

  it('reads the per-DOW grid MON-first, null when whole grid empty', () => {
    const { rows } = parseHistoryCsv(csv(
      csvLine({ 0: 'Grid Site', 8: '✔', 28: '12', 30: '12', 41: '3' }),
      csvLine({ 0: 'Flat Site', 8: '✔', 13: '2' }),
    ))
    expect(rows[0].grid).toEqual({
      ds: [12, 12, null, null, null, null, null],
      ns: [null, null, null, null, null, null, 3],
    })
    expect(rows[1].grid).toBeNull()
  })

  it('normalizes "-" and blanks to null, non-numeric heads to null, ticks to booleans', () => {
    const { rows } = parseHistoryCsv(csv(
      csvLine({ 0: 'S', 5: '✔', 10: '✔', 13: 'x', 14: '10', 19: '-', 22: 'Email' }),
    ))
    expect(rows[0]).toMatchObject({
      informed: true, permanent: true, temporary: false,
      dsHead: null, dsHour: 10, endDateRaw: null, idofTypeRaw: 'Email',
    })
  })
})
