import { describe, it, expect } from 'vitest'
import {
  FLAG_ALREADY_CLEARED, FLAG_ALREADY_OPEN, FLAG_BAD_INPUT, FLAG_NOT_PENDING, FLAG_OUT_OF_PERIOD, isDayFlagStaleRefusal,
} from '@/lib/sa-payroll/day-flag-copy'

describe('isDayFlagStaleRefusal', () => {
  it('is true for exactly the three "your panel is behind the data" refusals', () => {
    for (const m of [FLAG_NOT_PENDING, FLAG_ALREADY_OPEN, FLAG_ALREADY_CLEARED]) expect(isDayFlagStaleRefusal(m)).toBe(true)
  })
  it('is false for input errors, rate limits and failures (they must not refresh)', () => {
    for (const m of [FLAG_BAD_INPUT, FLAG_OUT_OF_PERIOD, 'Could not flag this day — try again.', 'Could not clear this flag — try again.', 'Flag not found.', 'Write a note of 1 to 500 characters.', 'slow down', '']) {
      expect(isDayFlagStaleRefusal(m)).toBe(false)
    }
  })
})
