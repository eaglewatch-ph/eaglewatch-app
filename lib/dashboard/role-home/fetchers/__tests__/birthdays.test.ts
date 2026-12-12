import { describe, it, expect } from 'vitest'
import { birthdayWindow } from '../birthdays'

describe('birthdayWindow', () => {
  it('flags a birthday within the next 7 days', () => {
    expect(birthdayWindow('1990-06-20', '2026-06-17', 7)).toEqual({ daysUntil: 3, inWindow: true })
  })
  it('counts today as in-window (daysUntil 0)', () => {
    expect(birthdayWindow('1985-06-17', '2026-06-17', 7)).toEqual({ daysUntil: 0, inWindow: true })
  })
  it('rolls to next year when the date already passed this year', () => {
    const w = birthdayWindow('1990-01-05', '2026-06-17', 7)
    expect(w?.inWindow).toBe(false)
    expect(w?.daysUntil ?? 0).toBeGreaterThan(7)
  })
  it('excludes a birthday 8+ days away', () => {
    expect(birthdayWindow('1990-06-30', '2026-06-17', 7)?.inWindow).toBe(false)
  })
  it('returns null for null input', () => {
    expect(birthdayWindow(null, '2026-06-17', 7)).toBeNull()
  })
  it('returns null for a genuinely invalid MM-DD', () => {
    expect(birthdayWindow('1990-13-01', '2026-06-17', 7)).toBeNull()
    expect(birthdayWindow('1990-00-10', '2026-06-17', 7)).toBeNull()
    expect(birthdayWindow('1990-xx-yy', '2026-06-17', 7)).toBeNull()
  })
  it('a Feb 29 birthday in a non-leap year falls on Mar 1', () => {
    expect(birthdayWindow('1992-02-29', '2026-02-27', 7)).toEqual({ daysUntil: 2, inWindow: true })
    expect(birthdayWindow('1992-02-29', '2026-03-01', 7)).toEqual({ daysUntil: 0, inWindow: true })
  })
  it('a Feb 29 birthday after Mar 1 rolls to the next leap Feb 29', () => {
    // 2027-03-02 -> 2028-02-29 (2028 is a leap year) = 364 days
    expect(birthdayWindow('1992-02-29', '2027-03-02', 7)).toEqual({ daysUntil: 364, inWindow: false })
  })
  it('a Feb 29 birthday keeps V8-style answers on JavaScriptCore, where the impossible day parses to Invalid Date', () => {
    const RealDate = Date
    class JscLikeDate extends RealDate {
      constructor(...args: unknown[]) {
        const s = args[0]
        if (args.length === 1 && typeof s === 'string') {
          const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
          if (m) {
            const t = new RealDate(0)
            t.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
            if (t.getUTCMonth() !== Number(m[2]) - 1) { super(Number.NaN); return }
          }
        }
        super(...(args as []))
      }
    }
    globalThis.Date = JscLikeDate as DateConstructor
    try {
      expect(birthdayWindow('1992-02-29', '2026-02-27', 7)).toEqual({ daysUntil: 2, inWindow: true })
      expect(birthdayWindow('1992-02-29', '2027-03-02', 7)).toEqual({ daysUntil: 364, inWindow: false })
      expect(birthdayWindow('1990-13-01', '2026-06-17', 7)).toBeNull()
    } finally { globalThis.Date = RealDate }
  })
})
