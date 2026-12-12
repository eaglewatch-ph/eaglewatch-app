import { describe, it, expect } from 'vitest'
import { bucketByGranularity, monthStart, pivotByDay, seriesFor, sumRange, weekStart } from './shape'
import type { StatRow } from './types'

function row(day: string, metric_key: string, dim: string, value: number, source: StatRow['source'] = 'app'): StatRow {
  return { day, metric_key, dim, value, source }
}

/** A week/month bucket row: the aggregate plus how much of the bucket it covers. */
function bucket(r: StatRow, observedDays: number, totalDays: number): StatRow & { observedDays: number; totalDays: number } {
  return { ...r, observedDays, totalDays }
}

describe('pivotByDay', () => {
  it('produces one object per distinct day, ascending, with metric.dim keys', () => {
    const rows: StatRow[] = [
      row('2026-04-02', 'resigned', 'total', 3),
      row('2026-04-01', 'resigned', 'total', 5),
      row('2026-04-01', 'dismissed', 'total', 1),
    ]
    const out = pivotByDay(rows)
    expect(out.map((d) => d.day)).toEqual(['2026-04-01', '2026-04-02'])
    expect(out[0]).toEqual({ day: '2026-04-01', 'resigned.total': 5, 'dismissed.total': 1 })
    expect(out[1]).toEqual({ day: '2026-04-02', 'resigned.total': 3 })
  })

  it('mixes sources into the same day when no source filter is given (distinct metrics avoid collision)', () => {
    const rows: StatRow[] = [
      row('2026-04-01', 'resigned', 'total', 5, 'sheet'),
      row('2026-04-01', 'guard_balance', 'active_workforce', 900, 'app'),
    ]
    const out = pivotByDay(rows)
    expect(out).toEqual([
      { day: '2026-04-01', 'resigned.total': 5, 'guard_balance.active_workforce': 900 },
    ])
  })

  it('filters to a single source and drops days with no rows left', () => {
    const rows: StatRow[] = [
      row('2026-04-01', 'resigned', 'total', 5, 'sheet'),
      row('2026-04-02', 'resigned', 'total', 2, 'app'),
    ]
    expect(pivotByDay(rows, { source: 'app' })).toEqual([{ day: '2026-04-02', 'resigned.total': 2 }])
    expect(pivotByDay(rows, { source: 'sheet' })).toEqual([{ day: '2026-04-01', 'resigned.total': 5 }])
  })
})

describe('sumRange', () => {
  const rows: StatRow[] = [
    row('2026-04-01', 'resigned', 'total', 1),
    row('2026-04-02', 'resigned', 'total', 2),
    row('2026-04-03', 'resigned', 'total', 4),
    row('2026-04-03', 'resigned', 'desirable', 999), // different dim, must not count
    row('2026-04-04', 'resigned', 'total', 8),
  ]

  it('sums inclusive of both bounds', () => {
    expect(sumRange(rows, 'resigned', 'total', '2026-04-01', '2026-04-04')).toBe(15)
  })

  it('excludes rows strictly outside the range on either edge', () => {
    expect(sumRange(rows, 'resigned', 'total', '2026-04-02', '2026-04-03')).toBe(6)
  })

  it('returns 0 when nothing matches', () => {
    expect(sumRange(rows, 'resigned', 'total', '2026-05-01', '2026-05-31')).toBe(0)
  })
})

describe('weekStart', () => {
  it('rolls a mid-week day back to Monday, across a month boundary', () => {
    // 2026-05-01 is a Friday; the Monday of that week is 2026-04-27.
    expect(weekStart('2026-05-01')).toBe('2026-04-27')
  })

  it('is a no-op on a Monday itself', () => {
    expect(weekStart('2026-04-27')).toBe('2026-04-27')
  })

  it('rolls a Sunday back to the Monday that started its week', () => {
    expect(weekStart('2026-05-03')).toBe('2026-04-27')
  })
})

describe('monthStart', () => {
  it('returns the 1st of the containing month', () => {
    expect(monthStart('2026-04-17')).toBe('2026-04-01')
  })

  it('is a no-op on the 1st itself', () => {
    expect(monthStart('2026-04-01')).toBe('2026-04-01')
  })
})

describe('bucketByGranularity', () => {
  it('returns rows unchanged (sorted) for day granularity', () => {
    const rows: StatRow[] = [row('2026-04-02', 'resigned', 'total', 3), row('2026-04-01', 'resigned', 'total', 5)]
    expect(bucketByGranularity(rows, 'day')).toEqual([
      row('2026-04-01', 'resigned', 'total', 5),
      row('2026-04-02', 'resigned', 'total', 3),
    ])
  })

  it('sums a flow metric across a week bucket, keyed by the Monday', () => {
    const rows: StatRow[] = [
      row('2026-04-27', 'resigned', 'total', 1), // Monday
      row('2026-04-28', 'resigned', 'total', 2),
      row('2026-05-01', 'resigned', 'total', 3), // Friday, same week
      row('2026-05-04', 'resigned', 'total', 10), // next week's Monday
    ]
    const out = bucketByGranularity(rows, 'week', 'sum')
    expect(out).toEqual([
      bucket(row('2026-04-27', 'resigned', 'total', 6), 3, 7),
      bucket(row('2026-05-04', 'resigned', 'total', 10), 1, 7),
    ])
  })

  it('averages a stock metric across a week bucket and rounds to 2dp', () => {
    const rows: StatRow[] = [
      row('2026-04-27', 'guard_balance', 'active_workforce', 900),
      row('2026-04-28', 'guard_balance', 'active_workforce', 901),
      row('2026-04-29', 'guard_balance', 'active_workforce', 902),
    ]
    const out = bucketByGranularity(rows, 'week', 'avg')
    expect(out).toEqual([bucket(row('2026-04-27', 'guard_balance', 'active_workforce', 901), 3, 7)])
  })

  it('rounds a non-integer average to 2 decimal places', () => {
    const rows: StatRow[] = [
      row('2026-04-27', 'guard_balance', 'active_workforce', 1),
      row('2026-04-28', 'guard_balance', 'active_workforce', 2),
      row('2026-04-29', 'guard_balance', 'active_workforce', 2),
    ]
    // (1 + 2 + 2) / 3 = 1.6666... -> 1.67
    const out = bucketByGranularity(rows, 'week', 'avg')
    expect(out[0].value).toBe(1.67)
  })

  it('groups month buckets separately per (metric_key, dim, source)', () => {
    const rows: StatRow[] = [
      row('2026-04-15', 'resigned', 'total', 1, 'sheet'),
      row('2026-04-20', 'resigned', 'total', 2, 'sheet'),
      row('2026-04-20', 'resigned', 'total', 100, 'app'),
      row('2026-05-01', 'resigned', 'total', 5, 'sheet'),
    ]
    const out = bucketByGranularity(rows, 'month', 'sum')
    expect(out).toEqual([
      bucket(row('2026-04-01', 'resigned', 'total', 100, 'app'), 1, 30),
      bucket(row('2026-04-01', 'resigned', 'total', 3, 'sheet'), 2, 30),
      bucket(row('2026-05-01', 'resigned', 'total', 5, 'sheet'), 1, 31),
    ])
  })
})

describe('seriesFor', () => {
  it('splits sheet vs app into distinct series entries for the same day', () => {
    const rows: StatRow[] = [
      row('2026-04-30', 'resigned', 'total', 5, 'sheet'),
      row('2026-04-30', 'resigned', 'total', 7, 'app'),
    ]
    const out = seriesFor(rows, 'resigned', ['total'])
    expect(out).toEqual([
      { day: '2026-04-30', source: 'app', total: 7 },
      { day: '2026-04-30', source: 'sheet', total: 5 },
    ])
  })

  it('only includes requested dims and ignores other metrics', () => {
    const rows: StatRow[] = [
      row('2026-04-30', 'resigned', 'total', 5, 'app'),
      row('2026-04-30', 'resigned', 'desirable', 3, 'app'),
      row('2026-04-30', 'resigned', 'undesirable', 2, 'app'),
      row('2026-04-30', 'dismissed', 'total', 99, 'app'),
    ]
    const out = seriesFor(rows, 'resigned', ['total', 'desirable'])
    expect(out).toEqual([{ day: '2026-04-30', source: 'app', total: 5, desirable: 3 }])
  })
})
