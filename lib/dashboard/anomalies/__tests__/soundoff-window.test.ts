import { describe, expect, it } from 'vitest'
import { readSoundoffWindow } from '../soundoff-window'

/** Fake PostgREST: honours .range() and caps every response at 1,000 rows. */
function fakeSupabase(total: number, fail = false) {
  const filters: Array<[string, ...unknown[]]> = []
  const rows = Array.from({ length: total }, (_, i) => ({ detachment_id: `d${i % 169}` }))
  const builder = () => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'gte', 'lte', 'is', 'order']) q[m] = (...a: unknown[]) => { filters.push([m, ...a]); return q }
    q.range = async (from: number, to: number) =>
      fail ? { data: null, error: { message: 'down' } } : { data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null }
    return q
  }
  return { supabase: { from: () => builder() } as never, filters }
}

describe('readSoundoffWindow', () => {
  it('reads every page, not just the first 1,000 rows', async () => {
    const { supabase } = fakeSupabase(2695)
    const { data, error } = await readSoundoffWindow<{ detachment_id: string }>(supabase, 'detachment_id', '2026-09-21T16:00:00.000Z')
    expect(error).toBeNull()
    expect(data).toHaveLength(2695)
    expect(new Set(data!.map((r) => r.detachment_id)).size).toBe(169)
  })

  it('applies the upper bound only when given', async () => {
    const a = fakeSupabase(10)
    await readSoundoffWindow(a.supabase, 'detachment_id', 'g')
    expect(a.filters.some((f) => f[0] === 'lte')).toBe(false)
    const b = fakeSupabase(10)
    await readSoundoffWindow(b.supabase, 'detachment_id', 'g', 'l')
    expect(b.filters).toContainEqual(['lte', 'submitted_at', 'l'])
    expect(b.filters).toContainEqual(['is', 'deleted_at', null])
  })

  it('returns the error instead of throwing, so rules can mark themselves unavailable', async () => {
    const { supabase } = fakeSupabase(10, true)
    const res = await readSoundoffWindow(supabase, 'detachment_id', 'g')
    expect(res.data).toBeNull()
    expect(res.error).toBeTruthy()
  })
})
