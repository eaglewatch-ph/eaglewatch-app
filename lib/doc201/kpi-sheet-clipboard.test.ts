import { describe, expect, it } from 'vitest'
import { buildKpiSheetClipboardText, KPI_SHEET_ROW_KEYS, kpiSheetYear } from './kpi-sheet-clipboard'
import { shapeExpiredHistory, type ExpiredHistoryRpcRow } from './expired-history'

const rows: ExpiredHistoryRpcRow[] = [
  { month: '2026-01', doc_key: 'nbi_clearance', expired_count: 10 },
  { month: '2026-01', doc_key: 'barangay_clearance', expired_count: 20 },
  { month: '2026-01', doc_key: 'police_clearance', expired_count: 30 },
  { month: '2026-01', doc_key: 'neuro_psych', expired_count: 40 },
  { month: '2026-01', doc_key: 'drug_test', expired_count: 50 },
  // Not part of the sheet's Expired 201 block — must never reach TOTAL.
  { month: '2026-01', doc_key: 'medical_cert', expired_count: 1000 },
  { month: '2026-01', doc_key: 'chest_xray', expired_count: 2000 },
  { month: '2026-01', doc_key: 'lesc', expired_count: 4000 },
  { month: '2026-02', doc_key: 'nbi_clearance', expired_count: 11 },
  { month: '2026-03', doc_key: 'drug_test', expired_count: 7 },
]

function grid(text: string): string[][] {
  return text.split('\n').map((l) => l.split('\t'))
}

describe('buildKpiSheetClipboardText', () => {
  const data = shapeExpiredHistory(rows, '2026-01-01', '2026-03-15')

  it('emits NBI, Barangay, Police, Neuro, Drugtest, TOTAL in sheet order, 12 columns, no labels', () => {
    expect(KPI_SHEET_ROW_KEYS).toEqual([
      'nbi_clearance', 'barangay_clearance', 'police_clearance', 'neuro_psych', 'drug_test',
    ])
    const g = grid(buildKpiSheetClipboardText(data, 2026))
    expect(g).toHaveLength(6)
    for (const line of g) expect(line).toHaveLength(12)
    expect(g.map((l) => l[0])).toEqual(['10', '20', '30', '40', '50', '150'])
    expect(g[0].slice(0, 3)).toEqual(['10', '11', '0']) // NBI: Jan, Feb, Mar
    expect(g[4].slice(0, 3)).toEqual(['50', '0', '7']) // Drugtest
  })

  it('TOTAL is the sum of the five sheet rows only (no APE / Chest PA / LESC)', () => {
    const g = grid(buildKpiSheetClipboardText(data, 2026))
    expect(g[5].slice(0, 3)).toEqual(['150', '11', '7'])
  })

  it('leaves months outside the data blank, never 0', () => {
    const g = grid(buildKpiSheetClipboardText(data, 2026))
    for (const line of g) expect(line.slice(3)).toEqual(Array(9).fill(''))
  })

  it('slices to the requested year and blanks the months the data does not reach', () => {
    const multi = shapeExpiredHistory(
      [
        { month: '2025-12', doc_key: 'nbi_clearance', expired_count: 99 },
        { month: '2026-01', doc_key: 'nbi_clearance', expired_count: 5 },
      ],
      '2025-11-01',
      '2026-01-20',
    )
    const y2026 = grid(buildKpiSheetClipboardText(multi, 2026))
    expect(y2026[0]).toEqual(['5', ...Array(11).fill('')])
    const y2025 = grid(buildKpiSheetClipboardText(multi, '2025'))
    expect(y2025[0]).toEqual([...Array(10).fill(''), '0', '99'])
    expect(grid(buildKpiSheetClipboardText(multi, 2027))[5]).toEqual(Array(12).fill(''))
  })

  it('has no trailing newline and no header', () => {
    const text = buildKpiSheetClipboardText(data, 2026)
    expect(text.endsWith('\n')).toBe(false)
    expect(text).not.toMatch(/[A-Za-z]/)
  })
})

describe('kpiSheetYear', () => {
  it('is the current year from February to December', () => {
    expect(kpiSheetYear('2026-10-15')).toBe(2026)
    expect(kpiSheetYear('2026-02-01')).toBe(2026)
    expect(kpiSheetYear('2026-12-31')).toBe(2026)
  })
  it('is the previous year in January (the most recently closed month is December)', () => {
    expect(kpiSheetYear('2027-01-01')).toBe(2026)
    expect(kpiSheetYear('2027-01-31')).toBe(2026)
  })

  const decRows: ExpiredHistoryRpcRow[] = [
    { month: '2026-11', doc_key: 'nbi_clearance', expired_count: 5 },
    { month: '2026-12', doc_key: 'nbi_clearance', expired_count: 6 },
    { month: '2026-12', doc_key: 'drug_test', expired_count: 4 },
    { month: '2027-01', doc_key: 'nbi_clearance', expired_count: 99 },
  ]
  it('January 2027 copies 2026 including December, not the January in progress', () => {
    const data = shapeExpiredHistory(decRows, '2026-11-01', '2027-01-10')
    const g = grid(buildKpiSheetClipboardText(data, kpiSheetYear('2027-01-10')))
    expect(g[0][10]).toBe('5') // NBI Nov 2026
    expect(g[0][11]).toBe('6') // NBI Dec 2026
    expect(g[4][11]).toBe('4') // Drugtest Dec 2026
    expect(g[5][11]).toBe('10') // TOTAL Dec 2026
    expect(g.flat()).not.toContain('99') // 2027-01 stays out
  })
  it('October 2026 copies 2026 (Jan..current month filled, later months blank)', () => {
    const data = shapeExpiredHistory(rows, '2026-01-01', '2026-10-15')
    const g = grid(buildKpiSheetClipboardText(data, kpiSheetYear('2026-10-15')))
    expect(g[0].slice(0, 2)).toEqual(['10', '11'])
    expect(g[0].slice(10)).toEqual(['', ''])
  })
})
