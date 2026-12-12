import { describe, it, expect, afterEach } from 'vitest'
import { computeSweepDateFrom } from '@/lib/deployment-soundoff/sweep'
import { arrivalSweepLookbackDays } from '@/lib/deployment-soundoff/enabled'

describe('computeSweepDateFrom', () => {
  it('subtracts the look-back from the PHT day of `now`', () => {
    // 03:00Z on Jun 10 → 11:00 PHT Jun 10 → floor to Jun 07 with a 3-day window.
    expect(computeSweepDateFrom('2026-06-10T03:00:00.000Z', 3)).toBe('2026-06-07')
  })

  it('uses the PHT calendar day, not the UTC day (evening UTC rolls to next PHT day)', () => {
    // 20:00Z Jun 10 → 04:00 PHT Jun 11. lookback 0 → that same PHT day.
    expect(computeSweepDateFrom('2026-06-10T20:00:00.000Z', 0)).toBe('2026-06-11')
  })

  it('crosses a month boundary correctly', () => {
    // 02:00Z Jun 01 → 10:00 PHT Jun 01 → minus 3 days = May 29.
    expect(computeSweepDateFrom('2026-06-01T02:00:00.000Z', 3)).toBe('2026-05-29')
  })

  it('treats a negative look-back as 0 (never looks into the future)', () => {
    expect(computeSweepDateFrom('2026-06-10T03:00:00.000Z', -5)).toBe('2026-06-10')
  })
})

describe('arrivalSweepLookbackDays', () => {
  const KEY = 'ARRIVAL_SWEEP_LOOKBACK_DAYS'
  const original = process.env[KEY]

  afterEach(() => {
    if (original === undefined) delete process.env[KEY]
    else process.env[KEY] = original
  })

  it('defaults to 3 when unset', () => {
    delete process.env[KEY]
    expect(arrivalSweepLookbackDays()).toBe(3)
  })

  it('reads a valid override', () => {
    process.env[KEY] = '5'
    expect(arrivalSweepLookbackDays()).toBe(5)
  })

  it('falls back to 3 for non-numeric, zero, or negative values', () => {
    process.env[KEY] = 'abc'
    expect(arrivalSweepLookbackDays()).toBe(3)
    process.env[KEY] = '0'
    expect(arrivalSweepLookbackDays()).toBe(3)
    process.env[KEY] = '-2'
    expect(arrivalSweepLookbackDays()).toBe(3)
  })
})
