import { describe, it, expect, vi, beforeEach } from 'vitest'

// A failed bounce lookup must not read as "nothing bounced": the action reports
// `bounceCheckFailed` so the compose form can say it could not check.
const h = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/notifications/delivery-status', () => ({
  getDeliveryForMessages: vi.fn(async () => new Map()),
  getKnownBouncedAddresses: vi.fn(),
  getKnownBouncedLookup: h.lookup,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is']) c[m] = () => c
      c.single = async () => ({ data: { status: 'active', roles: ['admin'] } })
      c.maybeSingle = async () => ({
        data: table === 'sa_critical_incidents'
          ? { submitted_by: 'sa1', detachments: { email: 'site@x.co', client_email_recipients: null, clients: null } }
          : null,
      })
      return c
    },
  }),
}))

import { getIncidentAutoRecipients } from '../actions'

beforeEach(() => { h.lookup.mockReset() })

describe('getIncidentAutoRecipients — bounce check', () => {
  it('a failed lookup sets bounceCheckFailed (and no warnings)', async () => {
    h.lookup.mockResolvedValue({ addresses: [], failed: true })
    const r = await getIncidentAutoRecipients('i1')
    expect(r.bounceCheckFailed).toBe(true)
    expect(r.bounced).toEqual([])
  })

  it('a successful lookup carries the warnings and no flag', async () => {
    const w = [{ email: 'site@x.co', occurredAt: '2026-09-01T00:00:00.000Z', reason: null }]
    h.lookup.mockResolvedValue({ addresses: w, failed: false })
    const r = await getIncidentAutoRecipients('i1')
    expect(r.bounced).toEqual(w)
    expect(r.bounceCheckFailed).toBeFalsy()
    expect(h.lookup).toHaveBeenCalledWith(expect.arrayContaining(['site@x.co']))
  })
})
