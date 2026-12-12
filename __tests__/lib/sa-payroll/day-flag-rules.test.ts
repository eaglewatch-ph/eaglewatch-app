import { describe, it, expect } from 'vitest'
import { cleanFlagNote, dateInPeriod, isDateKey, isUuid, DAY_FLAG_NOTE_MAX } from '@/lib/sa-payroll/day-flag-rules'

describe('cleanFlagNote', () => {
  it('trims and accepts 1..500 characters', () => {
    expect(cleanFlagNote('  check the End  ')).toEqual({ ok: true, note: 'check the End' })
    expect(cleanFlagNote('x'.repeat(DAY_FLAG_NOTE_MAX))).toEqual({ ok: true, note: 'x'.repeat(500) })
  })
  it('refuses empty, blank, too long and non-strings with the fixed copy', () => {
    for (const bad of ['', '   ', '\n\t ', 'x'.repeat(501), null, undefined, 42]) {
      expect(cleanFlagNote(bad)).toEqual({ ok: false, error: 'Write a note of 1 to 500 characters.' })
    }
  })
})
describe('isDateKey / isUuid / dateInPeriod', () => {
  it('accepts real calendar dates only', () => {
    expect(isDateKey('2026-11-03')).toBe(true)
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', '', null, 20261103]) expect(isDateKey(bad)).toBe(false)
  })
  it('accepts uuid-shaped ids only', () => {
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true)
    for (const bad of ['', 'abc', '11111111-1111-4111-8111-11111111111', null]) expect(isUuid(bad)).toBe(false)
  })
  it('is inclusive at both ends of the period', () => {
    expect(dateInPeriod('2026-11-01', '2026-11-01', '2026-11-15')).toBe(true)
    expect(dateInPeriod('2026-11-15', '2026-11-01', '2026-11-15')).toBe(true)
    expect(dateInPeriod('2026-10-31', '2026-11-01', '2026-11-15')).toBe(false)
    expect(dateInPeriod('2026-11-16', '2026-11-01', '2026-11-15')).toBe(false)
  })
})
