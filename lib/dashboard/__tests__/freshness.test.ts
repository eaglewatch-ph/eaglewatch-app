// lib/dashboard/__tests__/freshness.test.ts
import { describe, it, expect } from 'vitest'
import { freshnessFor } from '../freshness'

describe('freshnessFor', () => {
  const now = 1_700_000_000_000  // arbitrary fixed point

  it('returns "fresh" when as-of is under 60 seconds old', () => {
    expect(freshnessFor(now - 30_000, now)).toBe('fresh')
    expect(freshnessFor(now - 59_999, now)).toBe('fresh')
  })

  it('returns "stale" when as-of is 1-5 minutes old', () => {
    expect(freshnessFor(now - 60_000, now)).toBe('stale')
    expect(freshnessFor(now - 4 * 60_000, now)).toBe('stale')
    expect(freshnessFor(now - 5 * 60_000 + 1, now)).toBe('stale')
  })

  it('returns "outdated" when as-of is over 5 minutes old', () => {
    expect(freshnessFor(now - 5 * 60_000, now)).toBe('outdated')
    expect(freshnessFor(now - 30 * 60_000, now)).toBe('outdated')
  })

  it('returns "outdated" if asOfMs is in the future (clock skew)', () => {
    expect(freshnessFor(now + 1000, now)).toBe('outdated')
  })
})
