// lib/sa-payroll/periods.test.ts
//
// The dedupe in filterSaPeriods decides which of the two `payroll_periods` rows
// for a given SA window is "the" period app-wide, and everything keyed on that id
// (a `?period=` deep link, the SA page's DMC lookup) depends on getting the same
// answer every time. Both failure modes are silent:
//   - no deterministic order → the chosen id changes between calls;
//   - the wrong twin chosen → every lookup misses, because the production DMC
//     rows all hang off the batch-2 twin.

import { describe, it, expect } from 'vitest'
import { SA_BATCH_NUMBER, filterSaPeriods, preferSaBatch, currentSaPeriod, saPeriodEndingWithin, type SaPeriod } from './periods'

const p = (id: string, start: string, end: string, batch: number | null): SaPeriod => ({
  id, period_code: '1526', start_date: start, end_date: end, batch_number: batch,
})

describe('preferSaBatch + filterSaPeriods', () => {
  it('keeps the SA-batch twin, not the alphabetically-first id', () => {
    // Mirrors production 1526: '2647…' (batch 1, no DMCs) sorts before '6dd3…'
    // (batch 2, where every DMC actually lives), so an id-only tiebreak picks the
    // empty one and the SA page shows submitted periods as blank drafts.
    const rows = [
      p('2647632b', '2026-08-01', '2026-08-15', 1),
      p('6dd31dab', '2026-08-01', '2026-08-15', SA_BATCH_NUMBER),
    ]
    expect(filterSaPeriods(preferSaBatch(rows)).map((r) => r.id)).toEqual(['6dd31dab'])
    // …and the input order must not matter.
    expect(filterSaPeriods(preferSaBatch([...rows].reverse())).map((r) => r.id)).toEqual(['6dd31dab'])
  })

  it('falls back to a stable id order when neither twin is the SA batch', () => {
    const rows = [
      p('bbb', '2026-08-01', '2026-08-15', 1),
      p('aaa', '2026-08-01', '2026-08-15', 3),
    ]
    expect(filterSaPeriods(preferSaBatch(rows)).map((r) => r.id)).toEqual(['aaa'])
  })

  it('orders windows newest first regardless of input order', () => {
    const rows = [
      p('old', '2026-07-16', '2026-07-31', SA_BATCH_NUMBER),
      p('new', '2026-08-01', '2026-08-15', SA_BATCH_NUMBER),
    ]
    expect(preferSaBatch(rows).map((r) => r.id)).toEqual(['new', 'old'])
  })

  it('drops non-bi-monthly windows (a start day other than the 1st or 16th)', () => {
    const rows = [
      p('mid', '2026-08-05', '2026-08-19', SA_BATCH_NUMBER),
      p('ok', '2026-08-16', '2026-08-31', SA_BATCH_NUMBER),
    ]
    expect(filterSaPeriods(preferSaBatch(rows)).map((r) => r.id)).toEqual(['ok'])
  })
})

describe('currentSaPeriod / saPeriodEndingWithin', () => {
  const periods = filterSaPeriods(preferSaBatch([
    p('aug2', '2026-08-16', '2026-08-31', SA_BATCH_NUMBER),
    p('aug1', '2026-08-01', '2026-08-15', SA_BATCH_NUMBER),
    p('jul2', '2026-07-16', '2026-07-31', SA_BATCH_NUMBER),
  ]))

  it('finds the window covering today', () => {
    expect(currentSaPeriod(periods, '2026-08-18')?.id).toBe('aug2')
    expect(currentSaPeriod(periods, '2026-09-20')).toBeNull()
  })

  it('finds the most recently ended window inside the lookback', () => {
    expect(saPeriodEndingWithin(periods, '2026-08-18', 3)?.id).toBe('aug1')
    // 08-15 is 6 days before 08-21 → outside a 3-day catch-up window.
    expect(saPeriodEndingWithin(periods, '2026-08-21', 3)).toBeNull()
  })
})
