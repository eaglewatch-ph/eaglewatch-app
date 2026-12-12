import { beforeEach, describe, expect, it, vi } from 'vitest'

// The adoption-funnel loader reads guards' last sign-in from profiles in chunks. A failed chunk must fail the load (the panel then says "Couldn't
// load the adoption funnel"), never count those guards as "never signed in".
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-08' }))

const h = vi.hoisted(() => ({ profiles: { data: null, error: null } as { data: unknown[] | null; error: { message: string } | null } }))

// Every table answers from this map; the id lists are what the loader chunks.
const ROWS: Record<string, unknown[]> = {
  notifications: [],
  employees: [{ id: 'e1', user_id: 'u1', linked_user_ids: [] }],
  guard_page_views: [],
  doc201_renewal_submissions: [],
  employee_document_records: [{
    employee_id: 'e1', document_types: { key: 'nbi' }, employees: { status: 'active', user_id: 'u1', linked_user_ids: [] },
  }],
}

vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => { table: string }) => ROWS[build().table] ?? [],
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = { table }
      for (const n of ['select', 'eq', 'or', 'gte', 'lte', 'not', 'is']) q[n] = () => q
      q.in = () => Promise.resolve(h.profiles)
      return q
    },
  }),
}))

import { loadFunnelPanelData } from '../funnel-queries'

describe('loadFunnelPanelData profiles read', () => {
  beforeEach(() => { h.profiles = { data: [{ id: 'u1', last_seen_at: '2026-12-01T00:00:00Z' }], error: null } })

  it('counts a guard who signed in as active when the read succeeds', async () => {
    const data = await loadFunnelPanelData()
    expect(data.coverage.active).toBe(1)
    expect(data.coverage.neverSignedIn).toBe(0)
  })

  // Catches: a failed profiles chunk returning no rows, so every guard with an account counts as "never signed in".
  it('throws when a profiles chunk errors instead of returning coverage', async () => {
    h.profiles = { data: null, error: { message: 'profiles read failed' } }
    await expect(loadFunnelPanelData()).rejects.toThrow('profiles read failed')
  })
})
