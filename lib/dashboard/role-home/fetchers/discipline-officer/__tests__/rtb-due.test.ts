import { describe, it, expect } from 'vitest'
import { isRtbDue } from '../rtb-due'

describe('isRtbDue', () => {
  const TODAY = '2026-06-19'

  it('returns false for null rtbDate', () => {
    expect(isRtbDue(null, TODAY)).toBe(false)
  })

  it('returns true when rtbDate === today (within lookahead)', () => {
    expect(isRtbDue(TODAY, TODAY)).toBe(true)
  })

  it('returns true when rtbDate is +6 days from today (within default 7-day lookahead)', () => {
    expect(isRtbDue('2026-06-25', TODAY)).toBe(true)
  })

  it('returns false when rtbDate is +14 days from today (beyond lookahead)', () => {
    expect(isRtbDue('2026-07-03', TODAY)).toBe(false)
  })

  it('returns true when rtbDate is in the past (overdue)', () => {
    expect(isRtbDue('2026-06-01', TODAY)).toBe(true)
  })

  it('returns true for rtbDate exactly at the lookahead boundary (+7 days)', () => {
    expect(isRtbDue('2026-06-26', TODAY)).toBe(true)
  })

  it('returns false for rtbDate at lookahead+1 (+8 days)', () => {
    expect(isRtbDue('2026-06-27', TODAY)).toBe(false)
  })

  it('respects a custom lookaheadDays value', () => {
    // lookahead=3: +3 days is within, +4 days is beyond
    expect(isRtbDue('2026-06-22', TODAY, 3)).toBe(true)
    expect(isRtbDue('2026-06-23', TODAY, 3)).toBe(false)
  })
})
