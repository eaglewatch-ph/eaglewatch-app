import { describe, it, expect } from 'vitest'
import { ddoNumberFromControlNo, ddoInclusiveDates, ddoShiftLabel } from '@/lib/ddo/format'

describe('ddoNumberFromControlNo', () => {
  it('reformats a YY-MM-DD-SEQ control number to YYYY-MM-DD-NN', () => {
    expect(ddoNumberFromControlNo('24-04-15-1', '2024-04-15')).toBe('2024-04-15-01')
  })
  it('zero-pads only the sequence, keeps multi-digit sequences', () => {
    expect(ddoNumberFromControlNo('24-12-09-12', '2024-12-09')).toBe('2024-12-09-12')
  })
  it('falls back to effectiveDate-01 when control number is missing', () => {
    expect(ddoNumberFromControlNo('', '2024-04-15')).toBe('2024-04-15-01')
  })
  it('falls back when control number is malformed', () => {
    expect(ddoNumberFromControlNo('weird', '2024-04-15')).toBe('2024-04-15-01')
  })
})

describe('ddoInclusiveDates', () => {
  it('returns the calendar month containing the effective date', () => {
    const r = ddoInclusiveDates('2024-04-15')
    expect(r.start).toBe('2024-04-01')
    expect(r.end).toBe('2024-04-30')
    expect(r.label).toBe('April 01, 2024 to April 30, 2024')
  })
  it('handles February in a leap year', () => {
    expect(ddoInclusiveDates('2024-02-10').end).toBe('2024-02-29')
  })
  it('handles December (year boundary)', () => {
    const r = ddoInclusiveDates('2024-12-31')
    expect(r.start).toBe('2024-12-01')
    expect(r.end).toBe('2024-12-31')
    expect(r.label).toBe('December 01, 2024 to December 31, 2024')
  })
})

describe('ddoShiftLabel', () => {
  it('renders hours', () => {
    expect(ddoShiftLabel(12)).toBe('12 hours')
    expect(ddoShiftLabel(24)).toBe('24 hours')
  })
})
