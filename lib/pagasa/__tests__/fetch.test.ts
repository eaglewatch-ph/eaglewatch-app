// lib/pagasa/__tests__/fetch.test.ts
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { fetchPagasaStatus } from '../fetch'

describe('fetchPagasaStatus', () => {
  it('returns quiet on a non-ok upstream', async () => {
    const s = await fetchPagasaStatus({ fetchImpl: async () => new Response('x', { status: 500 }), now: () => 1000 })
    expect(s.active).toBe(false)
  })
  it('returns quiet when the upstream throws (e.g. timeout)', async () => {
    // Use a now value past the 15-min TTL so the memo from the previous test is
    // expired and the throwing fetchImpl is genuinely invoked (not memo-bypassed).
    const throwingFetch = vi.fn(async () => { throw new Error('timeout') })
    const s = await fetchPagasaStatus({ fetchImpl: throwingFetch, now: () => 1000 + 15 * 60 * 1000 + 1 })
    expect(throwingFetch).toHaveBeenCalledTimes(1)
    expect(s.active).toBe(false)
    expect(s.signals).toEqual([])
  })
})
