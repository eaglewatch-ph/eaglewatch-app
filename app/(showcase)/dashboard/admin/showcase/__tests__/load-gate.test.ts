import { describe, it, expect, vi } from 'vitest'

// Failure caught: a signed-in account without the admin role (a section classification alone passes the section gate)
// gets site phone numbers from the showcase loader's service-role read.
const h = vi.hoisted(() => {
  const query: Record<string, unknown> = {}
  for (const m of ['select', 'order', 'in', 'eq', 'is', 'not', 'limit']) query[m] = () => query
  query.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(res)
  const client = { from: () => query }
  return { client, createAdminClient: vi.fn(() => client) }
})

vi.mock('@/lib/auth', () => ({
  requireAdmin: async () => { throw new Error('Forbidden: admin role required') },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: h.createAdminClient }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/app/dashboard/admin/clients/detachments/map/map-actions', () => ({
  getDetachmentMapPins: async () => ({ rows: [], coverageComputedAt: null }),
}))
vi.mock('@/lib/trouble/data', () => ({ loadTroubleEvents: async () => [], getTroubleAccess: async () => ({}) }))
vi.mock('@/lib/pagasa/fetch', () => ({ fetchPagasaStatus: async () => ({ signals: [] }) }))

import { loadShowcaseData } from '../load'

describe('loadShowcaseData', () => {
  it('a non-admin is refused before any service-role read', async () => {
    await expect(loadShowcaseData()).rejects.toThrow('Forbidden')
    expect(h.createAdminClient).not.toHaveBeenCalled()
  })
})
