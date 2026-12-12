import { describe, it, expect } from 'vitest'
import { parseHistoryMonth } from '@/lib/uir/shortfall-scope'

describe('parseHistoryMonth: the ?month= of the guard calendar is bounded before it is rendered (R1-B2)', () => {
  it('rejects 9999-12: the calendar loop never finishes on the truncated year-10000 key, so a crafted URL would hang the render', () => {
    expect(parseHistoryMonth('9999-12', '2026-11-28')).toBeNull()
  })

  it('rejects a month later than the last counted month, accepts that month and earlier ones', () => {
    expect(parseHistoryMonth('2026-12', '2026-11-28')).toBeNull()
    expect(parseHistoryMonth('2026-11', '2026-11-28')).toBe('2026-11')
    expect(parseHistoryMonth('2025-03', '2026-11-28')).toBe('2025-03')
  })

  it('rejects a year before the supported range and malformed values', () => {
    expect(parseHistoryMonth('0001-01', '2026-11-28')).toBeNull()
    expect(parseHistoryMonth('2026-13', '2026-11-28')).toBeNull()
    expect(parseHistoryMonth(undefined, '2026-11-28')).toBeNull()
  })
})
