/**
 * @vitest-environment jsdom
 */// lib/datetime/__tests__/clock-offset-storage.test.ts
//
// The stored server-minus-device offset has two lifetimes: 30 days for a small one, 7 days for one of 'warn' size
// (|offset| > SKEW_WARN_MS), since a phone clock corrected while offline cannot be told apart from one still wrong.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CLOCK_OFFSET_LARGE_MAX_AGE_MS,
  CLOCK_OFFSET_MAX_AGE_MS,
  clockOffsetRefreshDue,
  persistClockOffset,
  readPersistedClockOffset,
} from '../clock-offset-storage'
import { SKEW_WARN_MS } from '../skew'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-10-20T12:00:00Z')
const LARGE = SKEW_WARN_MS + 60_000 // 6 min: 'warn' size
const SMALL = SKEW_WARN_MS // exactly the threshold is still 'ok'

beforeEach(() => window.localStorage.clear())
afterEach(() => window.localStorage.clear())

describe('stored offset lifetime', () => {
  it('a large (warn-size) lifetime of 7 days is shorter than the 30 days of a small one', () => {
    expect(CLOCK_OFFSET_LARGE_MAX_AGE_MS).toBe(7 * DAY)
    expect(CLOCK_OFFSET_MAX_AGE_MS).toBe(30 * DAY)
  })

  it('a large offset is believed for a week, boundary included', () => {
    persistClockOffset(LARGE, NOW - 6 * DAY)
    expect(readPersistedClockOffset(NOW)).toBe(LARGE)
    persistClockOffset(-LARGE, NOW - CLOCK_OFFSET_LARGE_MAX_AGE_MS)
    expect(readPersistedClockOffset(NOW)).toBe(-LARGE)
  })

  it('a large offset is ignored once older than a week', () => {
    persistClockOffset(LARGE, NOW - CLOCK_OFFSET_LARGE_MAX_AGE_MS - 1)
    expect(readPersistedClockOffset(NOW)).toBeNull()
    persistClockOffset(-3 * DAY, NOW - 8 * DAY)
    expect(readPersistedClockOffset(NOW)).toBeNull()
    expect(clockOffsetRefreshDue(NOW)).toBe(true)
  })

  it('a small offset keeps the 30 day life, boundary included', () => {
    persistClockOffset(SMALL, NOW - 8 * DAY)
    expect(readPersistedClockOffset(NOW)).toBe(SMALL)
    persistClockOffset(SMALL, NOW - CLOCK_OFFSET_MAX_AGE_MS)
    expect(readPersistedClockOffset(NOW)).toBe(SMALL)
    persistClockOffset(SMALL, NOW - CLOCK_OFFSET_MAX_AGE_MS - 1)
    expect(readPersistedClockOffset(NOW)).toBeNull()
  })
})
