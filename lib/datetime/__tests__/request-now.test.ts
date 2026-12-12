import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A REQUEST-SCOPED fake of React's `cache()`, mirroring its server contract:
// memoized per request, fresh for the next one. A memoize-forever fake could
// not tell "memoization removed" from "memoized across requests" (Codex plan
// review F13a) — this one fails on both. The real RSC behaviour is checked
// once on a dev server (see the PR body); this pins the contract.
const fake = vi.hoisted(() => {
  let currentRequest: object | null = null
  return {
    withRequest<T>(cb: () => T): T {
      const prev = currentRequest
      currentRequest = {}
      try {
        return cb()
      } finally {
        currentRequest = prev
      }
    },
    cache<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
      const perRequest = new WeakMap<object, R>()
      return (...args: A) => {
        // Outside a render React's cache() does not memoize.
        if (!currentRequest) return fn(...args)
        if (!perRequest.has(currentRequest)) perRequest.set(currentRequest, fn(...args))
        return perRequest.get(currentRequest) as R
      }
    },
  }
})

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: fake.cache,
}))

import { getRequestNow, getRequestTodayPHT } from '../request-now'

const { withRequest } = fake

describe('getRequestNow / getRequestTodayPHT — one clock instant per server render', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is stable within one request while real time advances', () => {
    vi.setSystemTime(new Date('2026-10-01T02:00:00Z'))
    withRequest(() => {
      const first = getRequestNow()
      expect(first).toBe(Date.parse('2026-10-01T02:00:00Z'))
      vi.advanceTimersByTime(5 * 60_000)
      expect(Date.now()).toBe(first + 5 * 60_000) // the clock really moved
      expect(getRequestNow()).toBe(first)
      expect(getRequestTodayPHT()).toBe('2026-10-01')
    })
  })

  it('is fresh for the next request', () => {
    vi.setSystemTime(new Date('2026-10-01T02:00:00Z'))
    const a = withRequest(() => getRequestNow())
    vi.advanceTimersByTime(60_000)
    const b = withRequest(() => getRequestNow())
    expect(b - a).toBe(60_000)
  })

  it('reports the PHT calendar date, not the UTC one (00:30 PHT is still the UTC previous day)', () => {
    vi.setSystemTime(new Date('2026-09-30T16:30:00Z'))
    withRequest(() => {
      expect(getRequestTodayPHT()).toBe('2026-10-01')
    })
  })

  it('does not change day mid-render when the render straddles PHT midnight', () => {
    vi.setSystemTime(new Date('2026-09-30T15:59:59Z')) // 23:59:59 PHT
    withRequest(() => {
      expect(getRequestTodayPHT()).toBe('2026-09-30')
      vi.advanceTimersByTime(2_000) // now 00:00:01 PHT on 1 October
      expect(getRequestTodayPHT()).toBe('2026-09-30')
      expect(getRequestNow()).toBe(Date.parse('2026-09-30T15:59:59Z'))
    })
  })

  it('derives today from the same instant as getRequestNow, even when today is read first', () => {
    vi.setSystemTime(new Date('2026-09-30T15:59:59Z'))
    withRequest(() => {
      const today = getRequestTodayPHT()
      vi.advanceTimersByTime(2_000)
      const now = getRequestNow()
      expect(now).toBe(Date.parse('2026-09-30T15:59:59Z'))
      expect(today).toBe('2026-09-30')
    })
  })
})
