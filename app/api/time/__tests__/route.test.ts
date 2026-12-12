// app/api/time/__tests__/route.test.ts
//
// /api/time is the clock-skew banner's CONFIRM step (see
// lib/datetime/today-context.tsx): the client sends t0/t1 around this call
// and compares the server's instant to its own. It must never be cached — a
// stale cached nowMs would look like a huge skew (or mask a real one).
import { describe, it, expect, vi, afterEach } from 'vitest'
import { GET, dynamic } from '../route'

describe('GET /api/time', () => {
  afterEach(() => vi.useRealTimers())

  it('returns the server clock as { nowMs } with a no-store header', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-02T00:00:00Z'))
    const res = await GET()
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body).toEqual({ nowMs: Date.parse('2026-10-02T00:00:00Z') })
  })

  it('is opted out of static rendering/caching', () => {
    expect(dynamic).toBe('force-dynamic')
  })

  it('reflects the CURRENT clock on each call, not a frozen value', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-02T00:00:00.000Z'))
    const first = await (await GET()).json()
    vi.setSystemTime(new Date('2026-10-02T00:05:00.000Z'))
    const second = await (await GET()).json()
    expect(second.nowMs - first.nowMs).toBe(5 * 60_000)
  })
})
