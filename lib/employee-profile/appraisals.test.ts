import { describe, it, expect } from 'vitest'
import { averageCriteriaScore, validatePeriod, APPRAISAL_CRITERIA } from './appraisals'

describe('averageCriteriaScore', () => {
  it('returns null for no scores', () => {
    expect(averageCriteriaScore({})).toBeNull()
  })
  it('averages provided scores, rounded to 2dp', () => {
    expect(averageCriteriaScore({ a: 4, b: 5 })).toBe(4.5)
    expect(averageCriteriaScore({ a: 4, b: 5, c: 4 })).toBe(4.33)
  })
})

describe('validatePeriod', () => {
  it('rejects missing dates', () => {
    expect(validatePeriod('', '2026-01-01').ok).toBe(false)
  })
  it('rejects end before start', () => {
    expect(validatePeriod('2026-02-01', '2026-01-01').ok).toBe(false)
  })
  it('accepts end on/after start', () => {
    expect(validatePeriod('2026-01-01', '2026-01-01')).toEqual({ ok: true })
    expect(validatePeriod('2026-01-01', '2026-06-30')).toEqual({ ok: true })
  })
})

describe('APPRAISAL_CRITERIA', () => {
  it('has the five default dimensions', () => {
    expect(APPRAISAL_CRITERIA).toEqual(['punctuality', 'appearance', 'conduct', 'reliability', 'teamwork'])
  })
})
