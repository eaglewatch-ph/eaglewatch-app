import { describe, it, expect } from 'vitest'
import { pivotSeries, bucketLabel, typeMatrix } from './series'

describe('pivotSeries', () => {
  it('pivots long rows into one row per bucket with a column per key, zero-filled', () => {
    const rows = [
      { bucket: '2026-05-01', k: 'approved', n: 504 }, { bucket: '2026-05-01', k: 'rejected', n: 4 },
      { bucket: '2026-06-01', k: 'approved', n: 1231 },
    ]
    expect(pivotSeries(rows, 'k', ['approved', 'pending', 'rejected'])).toEqual([
      { bucket: '2026-05-01', approved: 504, pending: 0, rejected: 4 },
      { bucket: '2026-06-01', approved: 1231, pending: 0, rejected: 0 },
    ])
  })
})

describe('bucketLabel', () => {
  it('labels by grouping in PHT', () => {
    expect(bucketLabel('2026-05-01', 'month')).toBe('May 2026')
    expect(bucketLabel('2026-08-31', 'week')).toBe('31 Aug')
    expect(bucketLabel('2026-09-02', 'day')).toBe('2 Sep')
  })
})

describe('typeMatrix', () => {
  it('builds rows for the top types plus Other, with totals', () => {
    const series = [
      { bucket: '2026-05-01', type: 'CCTV', risk: 'orange' as const, n: 10 },
      { bucket: '2026-06-01', type: 'CCTV', risk: 'orange' as const, n: 20 },
      { bucket: '2026-06-01', type: '__other', risk: 'none' as const, n: 5 },
    ]
    const m = typeMatrix(series, ['2026-05-01', '2026-06-01'])
    expect(m.rows[0]).toEqual({ type: 'CCTV', risk: 'orange', cells: [10, 20], total: 30 })
    expect(m.rows[1]).toEqual({ type: 'Other', risk: 'none', cells: [0, 5], total: 5 })
    expect(m.max).toBe(20)
    expect(m.columnTotals).toEqual([10, 25])
  })
})
