import { describe, it, expect } from 'vitest'
import { isValidPromotionOrderDate } from '../format-pure'

describe('isValidPromotionOrderDate', () => {
  it('accepts a real date with a year in 2000-2100', () => {
    for (const d of ['2000-01-01', '2026-11-06', '2100-12-31', '2024-02-29']) expect(isValidPromotionOrderDate(d)).toBe(true)
  })
  it('rejects the partial years a date input emits while typing', () => {
    for (const d of ['0002-11-06', '0020-11-06', '0202-11-06', '1999-12-31', '2101-01-01']) expect(isValidPromotionOrderDate(d)).toBe(false)
  })
  it('rejects malformed, impossible and empty values', () => {
    for (const d of ['', null, undefined, '2026-1-6', '2026-13-01', '2026-02-30', '2025-02-29', 'abc', '2026-11-06T00:00']) {
      expect(isValidPromotionOrderDate(d as string | null | undefined)).toBe(false)
    }
  })
})
