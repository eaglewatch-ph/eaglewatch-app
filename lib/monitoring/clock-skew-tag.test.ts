// lib/monitoring/clock-skew-tag.test.ts
//
// lib/datetime/today-context.tsx calls this after every clock-skew
// measurement (the RSC anchor, then again when a confirmed /api/time read
// lands) so Sentry issues from a skewed device can be grouped/filtered by
// `clock_skew`. Like hydration-signal.ts, the Sentry dependency is injected
// so this is unit-testable without pulling in the real lazy-loaded SDK.
import { describe, it, expect, vi } from 'vitest'
import { tagClockSkew, clockSkewTagValues, type ClockSkewSentry } from './clock-skew-tag'

function fakeOnReady() {
  const sentry: ClockSkewSentry = { setTag: vi.fn() }
  const onReady = vi.fn((cb: (s: ClockSkewSentry) => void) => cb(sentry))
  return { sentry, onReady }
}

const MIN = 60000

describe('clockSkewTagValues (issue #2204)', () => {
  it('unconfirmed + warn: clock_skew is "unconfirmed", the anchor bucket goes to clock_skew_anchor', () => {
    expect(clockSkewTagValues(10 * MIN, false)).toEqual({
      clock_skew: 'unconfirmed', clock_skew_anchor: '5-60m', clock_skew_confirmed: 'no',
    })
    expect(clockSkewTagValues(-3 * 60 * MIN, false)).toEqual({
      clock_skew: 'unconfirmed', clock_skew_anchor: '>1h', clock_skew_confirmed: 'no',
    })
  })

  it('unconfirmed + ok keeps the bucket (and mirrors it in the anchor tag)', () => {
    expect(clockSkewTagValues(30_000, false)).toEqual({
      clock_skew: '<1m', clock_skew_anchor: '<1m', clock_skew_confirmed: 'no',
    })
    expect(clockSkewTagValues(2 * MIN, false)).toEqual({
      clock_skew: '1-5m', clock_skew_anchor: '1-5m', clock_skew_confirmed: 'no',
    })
  })

  it('exactly 5 minutes is severity ok (strict >), so it stays a bucket, not "unconfirmed"', () => {
    expect(clockSkewTagValues(5 * MIN, false).clock_skew).toBe('5-60m')
    expect(clockSkewTagValues(5 * MIN + 1, false).clock_skew).toBe('unconfirmed')
  })

  it('a confirmed reading is always a bucket and clears the anchor tag to "n/a"', () => {
    expect(clockSkewTagValues(90 * MIN, true)).toEqual({
      clock_skew: '>1h', clock_skew_anchor: 'n/a', clock_skew_confirmed: 'yes',
    })
  })
})

describe('tagClockSkew', () => {
  it('tags an unconfirmed warn reading as "unconfirmed" with the raw anchor bucket', () => {
    const { sentry, onReady } = fakeOnReady()
    tagClockSkew(10 * MIN, false, onReady)
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew', 'unconfirmed')
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew_anchor', '5-60m')
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew_confirmed', 'no')
  })

  it('tags an unconfirmed ok reading with its bucket and marks it unconfirmed', () => {
    const { sentry, onReady } = fakeOnReady()
    tagClockSkew(2 * MIN, false, onReady)
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew', '1-5m')
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew_confirmed', 'no')
  })

  it('marks it confirmed once a /api/time read landed', () => {
    const { sentry, onReady } = fakeOnReady()
    tagClockSkew(90 * MIN, true, onReady)
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew', '>1h')
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew_anchor', 'n/a')
    expect(sentry.setTag).toHaveBeenCalledWith('clock_skew_confirmed', 'yes')
  })

  it('a later confirmed call overwrites the earlier unconfirmed tags, anchor included (two calls, two setTag triples)', () => {
    const { sentry, onReady } = fakeOnReady()
    tagClockSkew(10 * MIN, false, onReady)
    tagClockSkew(10 * MIN, true, onReady)
    expect(sentry.setTag).toHaveBeenCalledTimes(6)
    const calls = (sentry.setTag as ReturnType<typeof vi.fn>).mock.calls
    expect(calls.slice(-3)).toEqual([
      ['clock_skew', '5-60m'],
      ['clock_skew_anchor', 'n/a'],
      ['clock_skew_confirmed', 'yes'],
    ])
  })

  it('never throws when onReady itself throws', () => {
    const onReady = vi.fn(() => {
      throw new Error('sdk not ready')
    })
    expect(() => tagClockSkew(0, false, onReady)).not.toThrow()
  })

  it('never throws when setTag throws', () => {
    const onReady = vi.fn((cb: (s: ClockSkewSentry) => void) =>
      cb({
        setTag: () => {
          throw new Error('boom')
        },
      }),
    )
    expect(() => tagClockSkew(0, false, onReady)).not.toThrow()
  })

  it('defaults to the real lazy Sentry loader when no onReady is injected', async () => {
    // Just proves the default param wires to sentry-lazy's onSentryReady
    // without crashing when nothing is initialized yet (queues silently).
    expect(() => tagClockSkew(0, false)).not.toThrow()
  })
})
