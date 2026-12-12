// lib/experience/snapshot.test.ts
import { describe, expect, it } from 'vitest'
import { monthEndDate, sixMonthsBack, snapshotBandCounts, type SnapshotFact } from './snapshot'

describe('sixMonthsBack', () => {
  it('subtracts 6 calendar months', () => {
    expect(sixMonthsBack('2026-07-24')).toBe('2026-01-24')
  })
  it('crosses the year boundary', () => {
    expect(sixMonthsBack('2026-03-15')).toBe('2025-09-15')
  })
  it('clamps the day to the target month length', () => {
    expect(sixMonthsBack('2026-08-31')).toBe('2026-02-28') // 2026 not a leap year
    expect(sixMonthsBack('2024-08-31')).toBe('2024-02-29') // 2024 is
  })
})

describe('monthEndDate', () => {
  it('returns the calendar last day of a completed month', () => {
    expect(monthEndDate('2026-02', '2026-08-24')).toBe('2026-02-28') // 2026 not a leap year
    expect(monthEndDate('2024-02', '2024-08-24')).toBe('2024-02-29') // 2024 is
    expect(monthEndDate('2025-12', '2026-08-24')).toBe('2025-12-31')
    expect(monthEndDate('2026-04', '2026-08-24')).toBe('2026-04-30')
  })
  it('returns today itself for the in-progress current month', () => {
    expect(monthEndDate('2026-08', '2026-08-24')).toBe('2026-08-24')
  })
})

describe('snapshotBandCounts', () => {
  const f = (days: number, unk = false, det: string | null = null): SnapshotFact =>
    ({ id: `g${days}`, det, days, unk })
  it('bands by days with unknown flag, in fixed BANDS order', () => {
    const rows = [f(100), f(400), f(1200), f(2000), f(4000), f(0, true)]
    expect(snapshotBandCounts(rows)).toEqual([
      { band: '<1y', count: 1 },   // 100 < 365.25
      { band: '1-3y', count: 1 },  // 400
      { band: '3-5y', count: 1 },  // 1200 (365.25*3=1095.75 .. 1826.25)
      { band: '5-10y', count: 1 }, // 2000
      { band: '10y+', count: 1 },  // 4000 >= 3652.5
      { band: 'unknown', count: 1 },
    ])
  })
  it('empty input yields zero counts for every band', () => {
    expect(snapshotBandCounts([]).every(b => b.count === 0)).toBe(true)
  })
})
