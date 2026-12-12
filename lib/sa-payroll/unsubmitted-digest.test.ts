// lib/sa-payroll/unsubmitted-digest.test.ts
//
// The lookback window decides who gets chased. Six periods let May 2026 fall out
// of the reminder while its DMCs were still unsubmitted drafts; twelve keeps
// them in, bounded so year-old history does not nag forever.

import { describe, it, expect } from 'vitest'
import { DIGEST_LOOKBACK_PERIODS, selectLookbackPeriods } from './unsubmitted-digest'

/** Newest-first bi-monthly periods; index 0 is the most recent ELAPSED one. */
const periods = Array.from({ length: 20 }, (_, i) => ({
  id: `p${i + 1}`,
  end_date: `2026-${String(12 - Math.floor(i / 2)).padStart(2, '0')}-${i % 2 === 0 ? '31' : '15'}`,
}))
const today = '2027-01-05'

describe('selectLookbackPeriods', () => {
  it('looks back twelve periods', () => {
    expect(DIGEST_LOOKBACK_PERIODS).toBe(12)
  })

  it('still chases a period 7 to 12 back', () => {
    const ids = selectLookbackPeriods(periods, today).map((p) => p.id)
    expect(ids).toContain('p7')
    expect(ids).toContain('p12')
  })

  it('drops a period 13 back', () => {
    const ids = selectLookbackPeriods(periods, today).map((p) => p.id)
    expect(ids).not.toContain('p13')
    expect(ids).toHaveLength(12)
  })

  it('skips periods that have not elapsed yet', () => {
    const withFuture = [{ id: 'future', end_date: '2027-01-15' }, ...periods]
    const ids = selectLookbackPeriods(withFuture, today).map((p) => p.id)
    expect(ids).not.toContain('future')
    expect(ids[0]).toBe('p1')
  })
})
