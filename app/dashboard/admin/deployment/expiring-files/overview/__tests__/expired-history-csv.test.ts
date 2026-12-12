import { describe, it, expect } from 'vitest'
import {
  buildExpiredHistoryCsvRows, buildExpiredHistoryCsvColumns,
} from '@/lib/doc201/expired-history-csv'
import type { ExpiredHistoryData } from '@/lib/doc201/expired-history'
import { DOC201_GRID_KEYS } from '@/lib/doc201/expiry'

const data: ExpiredHistoryData = {
  months: ['2026-01', '2026-02', '2026-03'],
  rows: DOC201_GRID_KEYS.map((docKey, i) => ({
    docKey,
    // Only the first two types carry non-zero counts, to keep totals simple.
    counts: i === 0 ? [10, 12, 9] : i === 1 ? [5, 5, 6] : [0, 0, 0],
  })),
  totals: [15, 17, 15],
  frozenMonths: {}, detailMonths: {},
}

describe('buildExpiredHistoryCsvRows', () => {
  it('emits one row per doc type, in DOC201_GRID_KEYS order, keyed by raw month', () => {
    const rows = buildExpiredHistoryCsvRows(data)
    expect(rows).toHaveLength(DOC201_GRID_KEYS.length + 2) // + Total + Change
    expect(rows[0]['2026-01']).toBe(10)
    expect(rows[0]['2026-02']).toBe(12)
    expect(rows[0]['2026-03']).toBe(9)
  })

  it('appends a Total row matching data.totals', () => {
    const rows = buildExpiredHistoryCsvRows(data)
    const total = rows.find((r) => r.document === 'Total')!
    expect(total['2026-01']).toBe(15)
    expect(total['2026-02']).toBe(17)
    expect(total['2026-03']).toBe(15)
  })

  // Deltas are RAW NUMBERS, not the screen's `+2` display string: the shared
  // escaper prefixes any `+`/`-`-leading cell with a text-marker quote to
  // neutralize formula injection, so a signed string exports as `'+2` and
  // Excel shows the quote. Numbers stay summable. See the module comment.
  it('appends a Change row of numeric deltas, empty for the first month', () => {
    const rows = buildExpiredHistoryCsvRows(data)
    const change = rows.find((r) => r.document === 'Change')!
    expect(change['2026-01']).toBe('')
    expect(change['2026-02']).toBe(2) // 17 - 15
    expect(change['2026-03']).toBe(-2) // 15 - 17
  })

  it('renders a zero delta as the number 0', () => {
    const flat: ExpiredHistoryData = { ...data, totals: [10, 10] , months: ['2026-01', '2026-02'], rows: data.rows.map((r) => ({ ...r, counts: [10, 10] })) }
    const rows = buildExpiredHistoryCsvRows(flat)
    const change = rows.find((r) => r.document === 'Change')!
    expect(change['2026-02']).toBe(0)
  })
})

// PR 2's two optional rows. The default (no opts) shape is asserted above and
// must stay byte-identical, so these only check the additive cases.
describe('buildExpiredHistoryCsvRows — scope + target rows', () => {
  it('omits both extra rows by default', () => {
    const rows = buildExpiredHistoryCsvRows(data)
    expect(rows.some((r) => r.document === 'Company-wide total')).toBe(false)
    expect(rows.some((r) => String(r.document).startsWith('Backlog target'))).toBe(false)
  })

  it('appends a Company-wide total row when the series lines up', () => {
    const rows = buildExpiredHistoryCsvRows(data, { companyTotals: [100, 110, 105] })
    const company = rows.find((r) => r.document === 'Company-wide total')!
    expect(company['2026-01']).toBe(100)
    expect(company['2026-03']).toBe(105)
  })

  // A length mismatch would offset every cell by a column rather than fail —
  // the same guard the on-screen table applies.
  it('drops the Company-wide row when the series length disagrees', () => {
    const rows = buildExpiredHistoryCsvRows(data, { companyTotals: [100, 110] })
    expect(rows.some((r) => r.document === 'Company-wide total')).toBe(false)
  })

  it('appends a flat Target row carrying the due month in its label', () => {
    const rows = buildExpiredHistoryCsvRows(data, { target: { kind: 'backlog' as const, value: 4000, month: '2026-12' } })
    const target = rows.find((r) => String(r.document).startsWith('Backlog target'))!
    expect(target.document).toBe('Backlog target (by 2026-12)')
    // Flat, not an interpolated glide path — the owner set one number.
    expect(target['2026-01']).toBe(4000)
    expect(target['2026-02']).toBe(4000)
    expect(target['2026-03']).toBe(4000)
  })
})

describe('buildExpiredHistoryCsvColumns', () => {
  it('leads with a Document column, then one per month using the supplied labels', () => {
    const cols = buildExpiredHistoryCsvColumns(data.months, ['Jan 2026 *', 'Feb 2026 *', 'Mar 2026'])
    expect(cols[0]).toEqual({ label: 'Document', field: 'document' })
    expect(cols[1]).toEqual({ label: 'Jan 2026 *', field: '2026-01' })
    expect(cols[3]).toEqual({ label: 'Mar 2026', field: '2026-03' })
  })

  it('falls back to the raw month key when a label is missing', () => {
    const cols = buildExpiredHistoryCsvColumns(['2026-01'], [])
    expect(cols[1]).toEqual({ label: '2026-01', field: '2026-01' })
  })
})
