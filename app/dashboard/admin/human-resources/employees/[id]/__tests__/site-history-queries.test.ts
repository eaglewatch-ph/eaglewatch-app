import { describe, it, expect, vi } from 'vitest'

// R1-B3: a site change committed between two page reads must not repeat a row. The pages continue by keyset from the last
// (changed_at, id), never by OFFSET, so an inserted row cannot shift the next page's start.
const state = vi.hoisted(() => ({ pages: [] as unknown[][], orCalls: [] as string[], rangeCalls: 0 }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit', 'in']) chain[m] = () => chain
      chain.or = (f: string) => { state.orCalls.push(f); return chain }
      chain.range = () => { state.rangeCalls++; return chain }
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: state.pages.shift() ?? [], error: null, status: 200 }).then(ok)
      return chain
    },
  })),
}))

import { listSiteHistory } from '../site-history/queries'

const row = (id: number, changedAt: string) => ({
  id, old_detachment_id: null, new_detachment_id: null, changed_at: changedAt, changed_by: null, import_run_id: null, merge_id: null,
})

describe('listSiteHistory keyset paging', () => {
  it('continues the next page strictly after the last (changed_at, id) and returns every row once', async () => {
    const first = Array.from({ length: 1000 }, (_, i) => row(2000 - i, '2027-01-02T00:00:00+00:00'))
    const second = [row(1000, '2027-01-02T00:00:00+00:00'), row(999, '2027-01-01T00:00:00+00:00')]
    state.pages = [first, second]
    const out = await listSiteHistory('guard-1')
    expect(state.orCalls).toEqual(['changed_at.lt.2027-01-02T00:00:00+00:00,and(changed_at.eq.2027-01-02T00:00:00+00:00,id.lt.1001)'])
    expect(state.rangeCalls).toBe(0)
    expect(out).toHaveLength(1002)
    expect(new Set(out.map((r) => r.id)).size).toBe(1002)
  })
})
