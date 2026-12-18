import { describe, expect, it } from 'vitest'
import { selectAllInChunks } from '../chunked-in'

// A fake builder whose `.range()` is the in-flight read: counts how many are open at once.
function makeBuilder(state: { inFlight: number; peak: number }, opts: { failChunk?: string } = {}) {
  return (chunk: string[]) => {
    const q = {
      order: () => q,
      range: async () => {
        state.inFlight++
        state.peak = Math.max(state.peak, state.inFlight)
        await new Promise((r) => setTimeout(r, 5))
        state.inFlight--
        if (chunk[0] === opts.failChunk) return { data: null, error: { message: 'boom' }, status: 500 }
        return { data: chunk.map((id) => ({ id })), error: null, status: 200 }
      },
    }
    return q
  }
}

describe('selectAllInChunks', () => {
  // Catches: 5,000 ids firing ~100 concurrent service-role reads from one call (issue #284).
  it('never has more than the window of chunk reads in flight, and keeps result order', async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `id-${String(i).padStart(4, '0')}`)
    const state = { inFlight: 0, peak: 0 }
    const rows = await selectAllInChunks<{ id: string }>(ids, makeBuilder(state))
    expect(state.peak).toBeLessThanOrEqual(6)
    expect(state.peak).toBeGreaterThan(1)
    expect(rows.map((r) => r.id)).toEqual(ids)
  })

  // Catches: a failed chunk degrading to a short result instead of throwing.
  it('throws when any chunk read fails', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `id-${String(i).padStart(4, '0')}`)
    const state = { inFlight: 0, peak: 0 }
    await expect(selectAllInChunks(ids, makeBuilder(state, { failChunk: 'id-0250' }))).rejects.toThrow('boom')
  })

  // Catches: a NaN window starting zero workers and returning [] for a non-empty id list, with no error.
  it('falls back to the default window when concurrency is not a usable number', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `id-${String(i).padStart(4, '0')}`)
    const state = { inFlight: 0, peak: 0 }
    const rows = await selectAllInChunks<{ id: string }>(ids, makeBuilder(state), { concurrency: Number.NaN })
    expect(rows.map((r) => r.id)).toEqual(ids)
  })
})
