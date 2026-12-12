import { describe, it, expect } from 'vitest'
import { formatBlotterCase, parseBlotterCase } from '@/lib/ias/blotter'

describe('formatBlotterCase', () => {
  it('formats as IAS-YYYY-NNNN with 4-digit zero-padded sequence', () => {
    expect(formatBlotterCase(2026, 1)).toBe('IAS-2026-0001')
    expect(formatBlotterCase(2026, 142)).toBe('IAS-2026-0142')
    expect(formatBlotterCase(2026, 9999)).toBe('IAS-2026-9999')
  })
  it('allows >4-digit sequences without truncation', () => {
    expect(formatBlotterCase(2026, 10000)).toBe('IAS-2026-10000')
    expect(formatBlotterCase(2030, 123456)).toBe('IAS-2030-123456')
  })
})

describe('parseBlotterCase', () => {
  it('returns { year, seq } for valid input', () => {
    expect(parseBlotterCase('IAS-2026-0142')).toEqual({ year: 2026, seq: 142 })
    expect(parseBlotterCase('IAS-2030-9999')).toEqual({ year: 2030, seq: 9999 })
    expect(parseBlotterCase('IAS-2026-0001')).toEqual({ year: 2026, seq: 1 })
    expect(parseBlotterCase('IAS-2030-123456')).toEqual({ year: 2030, seq: 123456 })
  })
  it('returns null for malformed input', () => {
    expect(parseBlotterCase('IAS-2026')).toBeNull()
    expect(parseBlotterCase('XYZ-2026-0001')).toBeNull()
    expect(parseBlotterCase('')).toBeNull()
    expect(parseBlotterCase('IAS-26-0001')).toBeNull() // year must be 4 digits
    expect(parseBlotterCase('ias-2026-0001')).toBeNull() // case-sensitive
  })
})
