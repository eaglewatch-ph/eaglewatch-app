import { describe, it, expect } from 'vitest'
import { submitOpensOn, submitTooEarlyMessage } from '../submit-outcome'

describe('submitOpensOn', () => {
  const periodEnd = '2026-11-15'
  it('the SA themself before the last day: the day Submit opens (the period end)', () => {
    expect(submitOpensOn({ periodEnd, today: '2026-11-04', onBehalf: false })).toBe('2026-11-15')
    expect(submitOpensOn({ periodEnd, today: '2026-11-14', onBehalf: false })).toBe('2026-11-15')
  })
  it('on the last day and after it: open (null)', () => {
    expect(submitOpensOn({ periodEnd, today: '2026-11-15', onBehalf: false })).toBeNull()
    expect(submitOpensOn({ periodEnd, today: '2026-11-16', onBehalf: false })).toBeNull()
    expect(submitOpensOn({ periodEnd, today: '2027-01-01', onBehalf: false })).toBeNull()
  })
  it('an admin submitting on behalf is never gated', () => {
    expect(submitOpensOn({ periodEnd, today: '2026-11-04', onBehalf: true })).toBeNull()
  })
  it('compares calendar dates across a month and year boundary', () => {
    expect(submitOpensOn({ periodEnd: '2026-12-31', today: '2026-12-30', onBehalf: false })).toBe('2026-12-31')
    expect(submitOpensOn({ periodEnd: '2026-12-31', today: '2027-01-01', onBehalf: false })).toBeNull()
  })
})

describe('submitTooEarlyMessage', () => {
  it('names the last day and the once-per-cutoff rule', () => {
    expect(submitTooEarlyMessage('2026-11-15')).toBe(
      'This period runs through Nov 15. You can submit from that day, after your last duty. Submit once per cutoff, not after each duty.',
    )
  })
})
