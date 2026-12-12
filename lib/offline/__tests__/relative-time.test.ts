import { describe, it, expect } from 'vitest'
import { formatSavedAgo } from '../relative-time'

const NOW = 1_700_000_000_000 // fixed reference so tests are deterministic
const sec = 1000
const min = 60 * sec
const hr = 60 * min
const day = 24 * hr

describe('formatSavedAgo', () => {
  it('shows "just now" under a minute', () => {
    expect(formatSavedAgo(NOW - 5 * sec, NOW)).toBe('just now')
    expect(formatSavedAgo(NOW - 59 * sec, NOW)).toBe('just now')
  })

  it('shows whole minutes under an hour', () => {
    expect(formatSavedAgo(NOW - 1 * min, NOW)).toBe('1 min ago')
    expect(formatSavedAgo(NOW - 5 * min, NOW)).toBe('5 min ago')
    expect(formatSavedAgo(NOW - 59 * min, NOW)).toBe('59 min ago')
  })

  it('shows whole hours under a day', () => {
    expect(formatSavedAgo(NOW - 1 * hr, NOW)).toBe('1 hr ago')
    expect(formatSavedAgo(NOW - 23 * hr, NOW)).toBe('23 hr ago')
  })

  it('shows whole days beyond a day', () => {
    expect(formatSavedAgo(NOW - 1 * day, NOW)).toBe('1 day ago')
    expect(formatSavedAgo(NOW - 3 * day, NOW)).toBe('3 days ago')
  })

  it('clamps a future timestamp (clock skew) to "just now"', () => {
    expect(formatSavedAgo(NOW + 10 * sec, NOW)).toBe('just now')
  })

  it('uses the passed `now`, not the device clock', () => {
    // Two different `now`s for the same savedAt must produce different
    // answers — the test that fails if someone reintroduces Date.now().
    expect(formatSavedAgo(NOW, NOW)).toBe('just now')
    expect(formatSavedAgo(NOW, NOW + 2 * hr)).toBe('2 hr ago')
  })
})

describe('formatSavedAgo — no hidden clock default', () => {
  it('requires an explicit now (type-level: restoring a Date.now() default fails tsc here)', () => {
    // @ts-expect-error — `now` is required
    void (() => formatSavedAgo(0))
    expect(true).toBe(true)
  })
})
