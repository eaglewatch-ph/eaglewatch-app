// __tests__/lib/awol/detect-pure.test.ts
import { describe, it, expect } from 'vitest'
import { isNoShowCandidate, daysSince } from '@/lib/awol/detect-pure'

describe('detect-pure', () => {
  it('daysSince computes calendar-day gap', () => {
    expect(daysSince('2026-06-01', '2026-06-08')).toBe(7)
  })
  it('on_duty guard with >=7 days since last present duty is a no-show candidate', () => {
    expect(isNoShowCandidate({ status: 'on_duty', lastPresent: '2026-06-01', today: '2026-06-08', thresholdDays: 7 })).toBe(true)
  })
  it('under threshold is not a candidate', () => {
    expect(isNoShowCandidate({ status: 'on_duty', lastPresent: '2026-06-04', today: '2026-06-08', thresholdDays: 7 })).toBe(false)
  })
  it('non-on_duty statuses are not no-show candidates (covered by overdue-leave source)', () => {
    expect(isNoShowCandidate({ status: 'on_sick_leave', lastPresent: '2026-05-01', today: '2026-06-08', thresholdDays: 7 })).toBe(false)
  })
  it('null lastPresent is not a no-show candidate (handled as no_attendance later)', () => {
    expect(isNoShowCandidate({ status: 'on_duty', lastPresent: null, today: '2026-06-08', thresholdDays: 7 })).toBe(false)
  })
})
