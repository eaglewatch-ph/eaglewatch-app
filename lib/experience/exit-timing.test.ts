import { describe, it, expect } from 'vitest'
import { exitTimingSeries, exitTimingSummary } from './exit-timing'
import type { LostRow } from './types'

function lost(exitDate: string, tenureAtExitYears: number | null): LostRow {
  return {
    id: 'g' + exitDate + tenureAtExitYears, name: 'X', code: null,
    exitDate, reason: 'resigned', detachmentId: null, detachment: 'Unassigned',
    tenureAtExitYears, totalYearsLost: tenureAtExitYears ?? 0,
  }
}

describe('exitTimingSeries', () => {
  it('returns 12 months oldest-first ending in today’s month', () => {
    const s = exitTimingSeries([], '2026-07-21')
    expect(s).toHaveLength(12)
    expect(s[0].month).toBe('2025-08')
    expect(s[11].month).toBe('2026-07')
  })

  it('null median + zero count for months with no exits', () => {
    const s = exitTimingSeries([], '2026-07-21')
    expect(s.every(p => p.medianTenureYears === null && p.count === 0)).toBe(true)
  })

  it('takes the median of tenure-at-exit within each month', () => {
    const rows = [lost('2026-07-03', 1), lost('2026-07-10', 3), lost('2026-07-20', 5)]
    const jul = exitTimingSeries(rows, '2026-07-21').find(p => p.month === '2026-07')!
    expect(jul.count).toBe(3)
    expect(jul.medianTenureYears).toBe(3)
  })

  it('averages the two middle values for an even count', () => {
    const rows = [lost('2026-06-03', 2), lost('2026-06-10', 4)]
    const jun = exitTimingSeries(rows, '2026-07-21').find(p => p.month === '2026-06')!
    expect(jun.medianTenureYears).toBe(3)
  })

  it('ignores exits outside the trailing 12-month window', () => {
    const rows = [lost('2024-01-01', 9)]
    const s = exitTimingSeries(rows, '2026-07-21')
    expect(s.every(p => p.count === 0)).toBe(true)
  })

  it('excludes unknown-tenure exits from the median but keeps them in the counts', () => {
    // The Jul-2026 regression shape: undated xls_import exits carried tenure 0
    // and dragged the median to 0. As null they must not touch the median.
    const rows = [lost('2026-07-03', 1), lost('2026-07-10', 3), lost('2026-07-15', null), lost('2026-07-20', null)]
    const jul = exitTimingSeries(rows, '2026-07-21').find(p => p.month === '2026-07')!
    expect(jul.count).toBe(4)
    expect(jul.unknownCount).toBe(2)
    expect(jul.medianTenureYears).toBe(2)   // median of [1, 3] only
  })

  it('buckets back-outs separately from undated exits, both out of the median', () => {
    // Even a DATED back-out arrives with null tenure (lostRows nulls it — a
    // back-out never started), so the reason, not the null, is what routes it
    // to backoutCount instead of unknownCount.
    const rows = [
      lost('2026-07-03', 1),
      { ...lost('2026-07-10', null), reason: 'backout' },
      lost('2026-07-15', null), // genuinely undated (reseed/xls-import)
    ]
    const jul = exitTimingSeries(rows, '2026-07-21').find(p => p.month === '2026-07')!
    expect(jul.count).toBe(3)
    expect(jul.backoutCount).toBe(1)
    expect(jul.unknownCount).toBe(1)
    expect(jul.medianTenureYears).toBe(1)
  })

  it('null median when a month has only unknown-tenure exits', () => {
    const rows = [lost('2026-06-05', null)]
    const jun = exitTimingSeries(rows, '2026-07-21').find(p => p.month === '2026-06')!
    expect(jun.count).toBe(1)
    expect(jun.unknownCount).toBe(1)
    expect(jun.medianTenureYears).toBeNull()
  })
})

describe('exitTimingSummary', () => {
  it('all-zero / null on an empty set', () => {
    expect(exitTimingSummary([])).toEqual({ exits: 0, undated: 0, backouts: 0, medianYears: null })
  })

  it('medians across the whole set, not per month', () => {
    // Split across two months so a per-month median would differ.
    const rows = [lost('2026-06-05', 1), lost('2026-07-03', 3), lost('2026-07-10', 5)]
    expect(exitTimingSummary(rows)).toEqual({ exits: 3, undated: 0, backouts: 0, medianYears: 3 })
  })

  it('excludes unknown-tenure exits from the median but keeps them in the count', () => {
    const rows = [lost('2026-07-03', 2), lost('2026-07-10', 4), lost('2026-07-15', null)]
    expect(exitTimingSummary(rows)).toEqual({ exits: 3, undated: 1, backouts: 0, medianYears: 3 })
  })

  it('null median (never 0) when every exit is undated', () => {
    const rows = [lost('2026-07-03', null), lost('2026-07-10', null)]
    expect(exitTimingSummary(rows)).toEqual({ exits: 2, undated: 2, backouts: 0, medianYears: null })
  })

  it('counts back-outs in their own bucket, never as fixable undated rows', () => {
    // A back-out is null-tenure too (lostRows nulls it), but it must not land
    // in `undated` — that count feeds the "date them from the 201 file" CTA,
    // and a back-out has no date to find.
    const rows = [
      lost('2026-07-03', 2),
      { ...lost('2026-07-10', null), reason: 'backout' },
    ]
    expect(exitTimingSummary(rows)).toEqual({ exits: 2, undated: 0, backouts: 1, medianYears: 2 })
  })
})
