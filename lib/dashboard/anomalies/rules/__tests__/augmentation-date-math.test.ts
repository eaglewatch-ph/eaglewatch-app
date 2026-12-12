import { describe, it, expect } from 'vitest'
import { midpointDatePHT } from '../augmentation-zero-dtr'

// midpointDatePHT(start, end) = start + floor(span/2) days, where span is the
// whole-day difference end − start. Floor-rounds toward the start date, so a
// short (1-2 day) report is "past midpoint" on its very first day by design —
// the zero-DTR rule intentionally gives such reports no grace period.
describe('midpointDatePHT', () => {
  it('even span → exact middle', () => {
    // 4-day span (Jul 1..Jul 5): floor(4/2)=2 → Jul 3.
    expect(midpointDatePHT('2026-07-01', '2026-07-05')).toBe('2026-07-03')
  })

  it('odd span → floor toward start', () => {
    // 5-day span (Jul 1..Jul 6): floor(5/2)=2 → Jul 3.
    expect(midpointDatePHT('2026-07-01', '2026-07-06')).toBe('2026-07-03')
    // 3-day span (Jul 1..Jul 4): floor(3/2)=1 → Jul 2.
    expect(midpointDatePHT('2026-07-01', '2026-07-04')).toBe('2026-07-02')
  })

  it('1-day range (start == end) → midpoint is the start date (day-one flag)', () => {
    expect(midpointDatePHT('2026-07-10', '2026-07-10')).toBe('2026-07-10')
  })

  it('2-day range → floor(1/2)=0 → midpoint is still the start date', () => {
    expect(midpointDatePHT('2026-07-10', '2026-07-11')).toBe('2026-07-10')
  })

  it('is stable across a month boundary', () => {
    // 10-day span (Jun 25..Jul 5): floor(10/2)=5 → Jun 30.
    expect(midpointDatePHT('2026-06-25', '2026-07-05')).toBe('2026-06-30')
  })
})
