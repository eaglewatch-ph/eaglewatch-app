import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { installClockOffset, parseClockOffsetDays, realWallClockNow } from '@/vitest.clock-offset'

// The clock-offset shim (vitest.clock-offset.ts) is what the nightly `time-bomb` workflow turns on to run
// the unit suite a week ahead. These tests drive `installClockOffset` directly against the real global,
// so they pass whether or not VITEST_CLOCK_OFFSET_DAYS is set for the run (the setup file's own install, if
// any, is restored to after each test).

const DAY_MS = 86_400_000
const RealDate = globalThis.Date

afterEach(() => {
  vi.useRealTimers()
  globalThis.Date = RealDate
})

describe('parseClockOffsetDays', () => {
  it('reads a non-zero integer', () => {
    expect(parseClockOffsetDays('7')).toBe(7)
    expect(parseClockOffsetDays('-3')).toBe(-3)
    expect(parseClockOffsetDays(' 14 ')).toBe(14)
  })

  it.each([undefined, '', '0', '-0', 'abc', '1.5', '7days', 'NaN', 'Infinity', '1e3'])(
    'treats %j as no offset',
    (raw) => {
      expect(parseClockOffsetDays(raw)).toBe(0)
    },
  )
})

describe('installClockOffset', () => {
  it('shifts new Date() and Date.now() by the offset', () => {
    const before = RealDate.now()
    installClockOffset(7)
    const viaNow = Date.now()
    const viaCtor = new Date().getTime()
    const after = RealDate.now()

    expect(viaNow).toBeGreaterThanOrEqual(before + 7 * DAY_MS)
    expect(viaNow).toBeLessThanOrEqual(after + 7 * DAY_MS)
    expect(viaCtor).toBeGreaterThanOrEqual(before + 7 * DAY_MS)
    expect(viaCtor).toBeLessThanOrEqual(after + 7 * DAY_MS)
  })

  it('also shifts the string form returned by calling Date() without new', () => {
    installClockOffset(7)
    const shifted = new RealDate(Date()).getTime()
    expect(shifted - RealDate.now()).toBeGreaterThan(7 * DAY_MS - 5_000)
    expect(shifted - RealDate.now()).toBeLessThan(7 * DAY_MS + 5_000)
  })

  it('leaves every explicit-argument constructor form unchanged', () => {
    installClockOffset(7)
    expect(new Date(0).getTime()).toBe(0)
    expect(new Date(1_700_000_000_000).toISOString()).toBe('2023-11-14T22:13:20.000Z')
    expect(new Date('2026-11-06T00:00:00Z').toISOString()).toBe('2026-11-06T00:00:00.000Z')
    expect(new Date(2026, 10, 6, 12, 30).getFullYear()).toBe(2026)
    expect(new Date(new RealDate(5_000)).getTime()).toBe(5_000)
    expect(new Date(undefined as unknown as number).getTime()).toBeNaN()
  })

  it('keeps Date.UTC, Date.parse, prototype methods and instanceof working', () => {
    installClockOffset(7)
    expect(Date.UTC(2026, 10, 6)).toBe(RealDate.UTC(2026, 10, 6))
    expect(Date.parse('2026-11-06T00:00:00Z')).toBe(RealDate.parse('2026-11-06T00:00:00Z'))
    const d = new Date('2026-11-06T12:00:00Z')
    expect(d.getUTCDate()).toBe(6)
    expect(d.toISOString()).toBe('2026-11-06T12:00:00.000Z')
    expect(d instanceof Date).toBe(true)
    expect(new RealDate() instanceof Date).toBe(true)
    expect(new Date() instanceof RealDate).toBe(true)
    expect(Object.getPrototypeOf(new Date())).toBe(RealDate.prototype)
  })

  it('subclassing the shifted Date still works', () => {
    installClockOffset(7)
    class Sub extends Date {}
    const s = new Sub(0)
    expect(s.getTime()).toBe(0)
    expect(s instanceof Date).toBe(true)
    expect(new Sub().getTime()).toBeGreaterThan(RealDate.now() + 6 * DAY_MS)
  })

  it('is an exact no-op for 0, leaving the very same Date global', () => {
    installClockOffset(0)
    expect(globalThis.Date).toBe(RealDate)
  })

  it('returns a restore function', () => {
    const restore = installClockOffset(7)
    expect(globalThis.Date).not.toBe(RealDate)
    restore()
    expect(globalThis.Date).toBe(RealDate)
  })

  it('a vi.setSystemTime pin wins over the offset', () => {
    installClockOffset(7)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new RealDate('2026-11-06T04:00:00Z'))
    expect(new Date().toISOString()).toBe('2026-11-06T04:00:00.000Z')
    expect(Date.now()).toBe(RealDate.parse('2026-11-06T04:00:00Z'))
  })

  it('vi.useFakeTimers() with no pin starts from the shifted clock', () => {
    const before = RealDate.now()
    installClockOffset(7)
    vi.useFakeTimers()
    expect(Date.now()).toBeGreaterThanOrEqual(before + 7 * DAY_MS)
    expect(Date.now()).toBeLessThanOrEqual(RealDate.now() + 7 * DAY_MS)
  })

  it('vi.useRealTimers() returns to the shifted clock, not the real one', () => {
    installClockOffset(7)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new RealDate('2026-11-06T04:00:00Z'))
    vi.useRealTimers()
    expect(Date.now()).toBeGreaterThan(RealDate.now() + 6 * DAY_MS)
    expect(new Date().getTime()).toBeGreaterThan(RealDate.now() + 6 * DAY_MS)
  })
})

describe('vi.spyOn(Date, "now")', () => {
  it('a mocked Date.now wins over the offset, and restoring it brings the shifted clock back', () => {
    installClockOffset(7)
    const spy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    expect(Date.now()).toBe(1_700_000_000_000)
    // natively a Date.now spy never moved `new Date()`; it must not feed the offset back in either
    expect(new Date().getTime()).toBeGreaterThan(RealDate.now() + 6 * DAY_MS)
    spy.mockRestore()
    expect(Date.now()).toBeGreaterThan(RealDate.now() + 6 * DAY_MS)
  })
})

describe('realWallClockNow', () => {
  it('is the clock with the offset taken back out', () => {
    const prev = process.env.VITEST_CLOCK_OFFSET_DAYS
    process.env.VITEST_CLOCK_OFFSET_DAYS = '7'
    try {
      const restore = installClockOffset(7)
      const shifted = Date.now()
      const real = realWallClockNow()
      restore()
      expect(shifted - real).toBeGreaterThan(7 * DAY_MS - 5_000)
      expect(shifted - real).toBeLessThan(7 * DAY_MS + 5_000)
    } finally {
      if (prev === undefined) delete process.env.VITEST_CLOCK_OFFSET_DAYS
      else process.env.VITEST_CLOCK_OFFSET_DAYS = prev
    }
  })
})

describe('wiring', () => {
  it('is a setup file of every Vitest project (node, dom, dom-forks)', () => {
    const config = readFileSync(path.resolve(__dirname, '../vitest.config.ts'), 'utf8')
    const setupLists = [...config.matchAll(/setupFiles:\s*\[([^\]]*)\]/g)].map((m) => m[1])
    expect(setupLists).toHaveLength(3)
    for (const list of setupLists) expect(list).toContain('./vitest.clock-offset.ts')
  })
})
