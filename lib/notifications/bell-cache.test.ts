import { describe, it, expect, vi, afterEach } from 'vitest'
import { getCachedBellData, primeBellCache, invalidateBellCache } from './bell-cache'
import type { BellData } from './bell-data'

const data = (unreadCount: number): BellData => ({ unreadCount, recent: [] })

// Each test uses its own user id — the cache is module-level state, so sharing
// an id across cases would leak one test's entry into the next.
let seq = 0
const nextUser = () => `user-${++seq}`

afterEach(() => {
  vi.useRealTimers()
})

describe('bell cache', () => {
  it('serves a second read from cache instead of re-querying', async () => {
    const u = nextUser()
    const load = vi.fn().mockResolvedValue(data(3))

    expect(await getCachedBellData(u, load)).toEqual(data(3))
    expect(await getCachedBellData(u, load)).toEqual(data(3))

    expect(load).toHaveBeenCalledTimes(1)
  })

  it('re-queries once the TTL has passed', async () => {
    vi.useFakeTimers()
    const u = nextUser()
    const load = vi.fn().mockResolvedValueOnce(data(3)).mockResolvedValueOnce(data(9))

    expect(await getCachedBellData(u, load)).toEqual(data(3))
    vi.advanceTimersByTime(15_001)
    expect(await getCachedBellData(u, load)).toEqual(data(9))

    expect(load).toHaveBeenCalledTimes(2)
  })

  it('collapses concurrent misses into a single query', async () => {
    const u = nextUser()
    let release: (d: BellData) => void = () => {}
    const load = vi.fn().mockReturnValue(new Promise<BellData>((r) => { release = r }))

    // Three renders race for the same user before any of them has resolved —
    // the burst every open tab produces on a revalidate.
    const all = Promise.all([
      getCachedBellData(u, load),
      getCachedBellData(u, load),
      getCachedBellData(u, load),
    ])
    release(data(5))

    expect(await all).toEqual([data(5), data(5), data(5)])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('does not cache a failed load', async () => {
    const u = nextUser()
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(data(1))

    await expect(getCachedBellData(u, load)).rejects.toThrow('boom')
    // The next render must try again rather than inherit the failure.
    expect(await getCachedBellData(u, load)).toEqual(data(1))
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('invalidate forces the next read to re-query', async () => {
    const u = nextUser()
    const load = vi.fn().mockResolvedValueOnce(data(4)).mockResolvedValueOnce(data(0))

    expect(await getCachedBellData(u, load)).toEqual(data(4))
    // This is what a user's own "mark read" does — so their cleared badge
    // cannot come back on the next page render.
    invalidateBellCache(u)
    expect(await getCachedBellData(u, load)).toEqual(data(0))

    expect(load).toHaveBeenCalledTimes(2)
  })

  it('prime seeds the cache so the next read issues no query', async () => {
    const u = nextUser()
    const load = vi.fn().mockResolvedValue(data(99))

    // The realtime refresh path reads live, then primes with what it got.
    primeBellCache(u, data(7))

    expect(await getCachedBellData(u, load)).toEqual(data(7))
    expect(load).not.toHaveBeenCalled()
  })

  it('keeps users separate', async () => {
    const a = nextUser()
    const b = nextUser()
    const loadA = vi.fn().mockResolvedValue(data(2))
    const loadB = vi.fn().mockResolvedValue(data(8))

    expect(await getCachedBellData(a, loadA)).toEqual(data(2))
    expect(await getCachedBellData(b, loadB)).toEqual(data(8))
    // One user's entry must never satisfy another's read.
    expect(await getCachedBellData(a, loadA)).toEqual(data(2))

    expect(loadA).toHaveBeenCalledTimes(1)
    expect(loadB).toHaveBeenCalledTimes(1)
  })
})
