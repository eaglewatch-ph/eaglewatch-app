import { describe, it, expect } from 'vitest'
import { isFutureDated } from './incident-flags'

const NOW = Date.parse('2026-08-24T00:00:00Z')

describe('isFutureDated', () => {
  it('flags an incident dated after now', () => {
    // The real case: INC-2026-078, filed 7 Aug, dated 5 Sep.
    expect(isFutureDated('2026-09-04T16:25:00Z', NOW)).toBe(true)
  })

  it('does not flag a past incident', () => {
    expect(isFutureDated('2026-08-23T23:59:59Z', NOW)).toBe(false)
  })

  it('does not flag an incident dated exactly now', () => {
    expect(isFutureDated('2026-08-24T00:00:00Z', NOW)).toBe(false)
  })

  it('does not flag a missing date', () => {
    expect(isFutureDated(null, NOW)).toBe(false)
    expect(isFutureDated(undefined, NOW)).toBe(false)
    expect(isFutureDated('', NOW)).toBe(false)
  })

  it('does not flag an unparseable date — that is a different problem', () => {
    expect(isFutureDated('not-a-date', NOW)).toBe(false)
  })

  it('uses the passed `now`, never an ambient clock — the same iso flips with a different now', () => {
    const iso = '2026-09-04T16:25:00Z'
    expect(isFutureDated(iso, NOW)).toBe(true)
    expect(isFutureDated(iso, Date.parse('2026-10-01T00:00:00Z'))).toBe(false)
  })
})

describe('isFutureDated — no hidden clock default', () => {
  it('requires an explicit now (type-level: restoring a Date.now() default fails tsc here)', () => {
    // @ts-expect-error — `now` is required
    void (() => isFutureDated('2026-01-01T00:00:00Z'))
    expect(true).toBe(true)
  })
})
