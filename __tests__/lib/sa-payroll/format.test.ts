import { describe, it, expect } from 'vitest'
import { formatMins, minsToHoursDecimal } from '@/lib/sa-payroll/format'

describe('formatMins', () => {
  it('formats hours + minutes', () => expect(formatMins(740)).toBe('12h 20m'))
  it('formats whole hours without minutes', () => expect(formatMins(720)).toBe('12h'))
  it('formats sub-hour values', () => expect(formatMins(45)).toBe('45m'))
  it('formats zero', () => expect(formatMins(0)).toBe('0h'))
  it('clamps negatives to zero', () => expect(formatMins(-5)).toBe('0h'))
})

describe('minsToHoursDecimal', () => {
  it('converts with 2dp default', () => expect(minsToHoursDecimal(740)).toBe(12.33))
  it('exact hours stay exact', () => expect(minsToHoursDecimal(720)).toBe(12))
  it('zero', () => expect(minsToHoursDecimal(0)).toBe(0))
})
