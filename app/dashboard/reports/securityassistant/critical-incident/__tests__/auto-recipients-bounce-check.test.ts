import { describe, it, expect, vi, beforeEach } from 'vitest'

// A failed bounce lookup must not read as "nothing bounced": the action reports
// `bounceCheckFailed` so the compose form can say it could not check.
const h = vi.hoisted(() => ({ lookup: vi.fn(), serverFrom: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: h.serverFrom }), hasAdminClient: () => false }))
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
      for (const m of ['eq', 'is']) c[m] = () => c
      // The login has no grant on the contact columns, so asking for one is an error.
      let refused = false
      c.select = (columns: string) => { refused = table === 'sa_critical_incidents' && /client_email_|\bemail\b/.test(columns); return c }
      c.single = async () => ({ data: { status: 'active', roles: ['admin'] } })
      c.maybeSingle = async () => (refused
        ? { data: null, error: { message: 'permission denied' } }
        : { data: table === 'sa_critical_incidents' ? { submitted_by: 'sa1', detachments: { id: 'd1', client_id: 'c1' } } : null })
      return c
    },
  }),
}))

import { getIncidentAutoRecipients } from '../actions'
import { createFakeSupabase, hasFilter } from './fake-supabase'

// What only the server's read returns, for the site the login's read named.
const SITE = {
  id: 'd1', client_id: 'c1', email: 'site@x.co', client_email_recipients: null,
  clients: { client_email_recipients: ['to@client.invalid'], client_email_cc: ['cc@client.invalid'], client_email_bcc: ['bcc@client.invalid'] },
}

beforeEach(() => {
  h.lookup.mockReset()
  h.serverFrom.mockImplementation(createFakeSupabase((op) =>
    op.table === 'detachments' && hasFilter(op, 'in', 'id', ['d1']) ? { data: [SITE] } : undefined).client.from)
})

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

describe('getIncidentAutoRecipients — contact fields', () => {
  // Catches: the compose form offers an empty or failing recipient list because an address was asked of the login's client.
  it('takes the site address and the client recipients, cc and bcc from the server read', async () => {
    h.lookup.mockResolvedValue({ addresses: [], failed: false })
    expect(await getIncidentAutoRecipients('i1')).toMatchObject({
      detachmentEmail: 'site@x.co',
      clientRecipients: ['to@client.invalid'],
      clientCc: ['cc@client.invalid'],
      clientBcc: ['bcc@client.invalid'],
    })
  })
})
