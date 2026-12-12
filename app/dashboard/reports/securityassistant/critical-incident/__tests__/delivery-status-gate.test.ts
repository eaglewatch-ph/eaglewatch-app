import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  view: { ok: true } as { ok: true } | { ok: false; error: string },
  incident: null as unknown,
  incidentError: null as null | { message: string },
  reads: [] as string[],
  admin: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => h.view,
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: h.admin, hasAdminClient: () => false }))
vi.mock('@/lib/notifications/delivery-status', () => ({ getDeliveryForMessages: vi.fn(async () => new Map()), getKnownBouncedAddresses: vi.fn(), getKnownBouncedLookup: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is']) c[m] = () => c
      c.single = async () => ({ data: { status: 'active', roles: ['admin'] } })
      c.maybeSingle = async () => { h.reads.push(table); return { data: h.incident, error: h.incidentError } }
      return c
    },
  }),
}))

import { getIncidentDeliveryStatus } from '../actions'

beforeEach(() => { h.view = { ok: true }; h.incident = null; h.incidentError = null; h.reads = []; h.admin.mockReset() })

describe('getIncidentDeliveryStatus gates', () => {
  it('C3: an incident read ERROR degrades to null with a tagged log, never the service-role send-log fallback', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.incidentError = { message: 'timeout' }
    expect(await getIncidentDeliveryStatus('i1')).toBeNull()
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-delivery]'))).toBe(true)
    expect(h.admin).not.toHaveBeenCalled()
    err.mockRestore()
  })
  it('admin without reports-sa view → null, no incident read', async () => {
    h.view = { ok: false, error: 'x' }
    expect(await getIncidentDeliveryStatus('i1')).toBeNull()
    expect(h.reads).toEqual([])
  })
  it('trashed / invisible incident → null, never the service-role send-log fallback', async () => {
    expect(await getIncidentDeliveryStatus('i1')).toBeNull()
    expect(h.admin).not.toHaveBeenCalled()
  })
})
