import { describe, it, expect } from 'vitest'
import { resolveTargets, isRealCalendarDate, TARGET_KEYS } from './targets'
import { DEFAULT_TARGETS } from './types'

describe('resolveTargets', () => {
  it('defaults every target when no rows are present', () => {
    expect(resolveTargets([])).toEqual(DEFAULT_TARGETS)
  })
  it('a stored numeric value wins over the default', () => {
    const t = resolveTargets([{ key: TARGET_KEYS.resolve_days, value: '21' }])
    expect(t.resolve_days).toBe(21)
    expect(t.email_days).toBe(DEFAULT_TARGETS.email_days)
  })
  it('a malformed delivery_lag_from falls back to the default date', () => {
    const t = resolveTargets([{ key: TARGET_KEYS.delivery_lag_from, value: '2026/08/21' }])
    expect(t.delivery_lag_from).toBe(DEFAULT_TARGETS.delivery_lag_from)
  })
  // A calendar-INVALID delivery_lag_from that still matches \d{4}-\d{2}-\d{2}
  // (e.g. written by hand in the SQL console, or by any future write path that
  // isn't saveCiStatsTargets) must ALSO fall back — the read side cannot trust
  // the write side forever. ci_stats()/ci_stats_now() cast this straight to
  // ::date on every page load and export; a value that fails the cast takes
  // the RPC down for every viewer, not just whoever wrote the row.
  it('a calendar-invalid delivery_lag_from (right shape, impossible date) falls back to the default', () => {
    for (const bad of ['2026-13-01', '2026-02-30', '0000-01-01']) {
      const t = resolveTargets([{ key: TARGET_KEYS.delivery_lag_from, value: bad }])
      expect(t.delivery_lag_from, `${bad} should have fallen back`).toBe(DEFAULT_TARGETS.delivery_lag_from)
    }
  })
})

describe('isRealCalendarDate', () => {
  it('rejects an out-of-range month', () => { expect(isRealCalendarDate('2026-13-01')).toBe(false) })
  it('rejects an out-of-range day (JS Date silently rolls Feb 30 into March)', () => { expect(isRealCalendarDate('2026-02-30')).toBe(false) })
  it('rejects year 0000', () => { expect(isRealCalendarDate('0000-01-01')).toBe(false) })
  it('rejects a non-zero-padded date even though Date would parse it', () => { expect(isRealCalendarDate('2026-2-3')).toBe(false) })
  it('rejects Feb 29 in a non-leap year', () => { expect(isRealCalendarDate('2023-02-29')).toBe(false) })
  it('accepts Feb 29 in a leap year', () => { expect(isRealCalendarDate('2024-02-29')).toBe(true) })
  it('accepts a real date', () => { expect(isRealCalendarDate('2026-08-21')).toBe(true) })
})
