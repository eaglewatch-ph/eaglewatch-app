import { describe, it, expect } from 'vitest'
import { parseDueDay } from '@/lib/ddo/settings'

describe('parseDueDay', () => {
  it('defaults to 7 for missing / blank / non-numeric', () => {
    expect(parseDueDay(undefined)).toBe(7)
    expect(parseDueDay(null)).toBe(7)
    expect(parseDueDay('')).toBe(7)
    expect(parseDueDay('abc')).toBe(7)
  })
  it('parses + rounds valid 1–31 values', () => {
    expect(parseDueDay('7')).toBe(7)
    expect(parseDueDay('15')).toBe(15)
    expect(parseDueDay('10.6')).toBe(11)
  })
  it('clamps out-of-range to the default', () => {
    expect(parseDueDay('0')).toBe(7)
    expect(parseDueDay('32')).toBe(7)
    expect(parseDueDay('-3')).toBe(7)
  })
})
