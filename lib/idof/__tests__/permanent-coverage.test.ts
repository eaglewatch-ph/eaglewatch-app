import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadPermanentCoverage } from '../permanent-coverage'

type Row = Record<string, unknown> & { detachment_id: string; post_type: string }

// Minimal chainable client: from().select().eq(post_type).in(detachment_id).order().range() over `rows`.
function mockClient(rows: Row[], error: { message: string } | null = null) {
  return {
    from: () => {
      const f: { postType?: string; ids?: string[] } = {}
      const q = {
        select: () => q,
        eq: (_c: string, v: string) => { f.postType = v; return q },
        in: (_c: string, v: string[]) => { f.ids = v; return q },
        order: () => q,
        range: async (from: number, to: number) => {
          if (error) return { data: null, error, status: 400 }
          const m = rows.filter((r) => r.post_type === f.postType && (f.ids ?? []).includes(r.detachment_id))
          return { data: m.slice(from, to + 1), error: null, status: 200 }
        },
      }
      return q
    },
  } as unknown as SupabaseClient
}

const perm = (detachment_id: string, over: Record<string, unknown> = {}): Row =>
  ({ id: `${detachment_id}-${Math.random()}`, detachment_id, post_type: 'permanent', mon_ds_count: 0, mon_ns_count: 0, ...over })

describe('loadPermanentCoverage', () => {
  // Catches: a date-filtered read forgetting an ENDED or not-yet-started permanent IDOF, so the saved count revives.
  it('counts an ended permanent row and a future one; ignores all-zero and temporary-only stores', async () => {
    const rows: Row[] = [
      perm('ended', { start_date: '2025-01-01', end_date: '2025-02-01', mon_ds_count: 1 }),
      perm('future', { start_date: '2030-01-01', mon_ns_count: 2 }),
      perm('zero'),
      { id: 't', detachment_id: 'temp', post_type: 'temporary', mon_ds_count: 3 },
    ]
    const got = await loadPermanentCoverage(mockClient(rows), ['ended', 'future', 'zero', 'temp', 'none'])
    expect([...got].sort()).toEqual(['ended', 'future'])
  })

  // Catches: swallowing a read error, which would make every store look uncovered (saved counts revive fleet-wide).
  it('throws on a query error', async () => {
    await expect(loadPermanentCoverage(mockClient([], { message: 'boom' }), ['a'])).rejects.toThrow()
  })

  it('returns an empty set for no ids without querying', async () => {
    expect((await loadPermanentCoverage(mockClient([]), [])).size).toBe(0)
  })
})
