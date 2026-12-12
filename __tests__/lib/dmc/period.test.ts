import { describe, it, expect } from 'vitest'
import { documentCode, datesInRange } from '@/lib/dmc/period'

describe('documentCode', () => {
  it('appends the variant suffix to the period code', () => {
    expect(documentCode('0127', 'payroll')).toBe('0127-P')
    expect(documentCode('0127', 'billing')).toBe('0127-B')
    expect(documentCode('0127', 'beyond_12h')).toBe('0127-12')
  })
})

describe('datesInRange', () => {
  it('is inclusive on both ends', () => {
    expect(datesInRange('2026-01-01', '2026-01-03')).toEqual(['2026-01-01','2026-01-02','2026-01-03'])
  })
})
