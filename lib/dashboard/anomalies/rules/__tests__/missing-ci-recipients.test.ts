import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ requireAdmin: vi.fn(), serverFrom: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: h.requireAdmin }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: h.serverFrom }) }))

import { filterMissingCiRecipients, missingCiRecipientsRule, type CiDetachmentRow } from '../missing-ci-recipients'

const mkRow = (overrides: Partial<CiDetachmentRow> & { id: string }): CiDetachmentRow => ({
  name: overrides.id,
  client_id: null,
  client_email_recipients: null,
  ...overrides,
})

describe('filterMissingCiRecipients', () => {
  it('includes a site with no own recipients and no client default', () => {
    const rows = [mkRow({ id: 'd1', client_id: 'c1', client_email_recipients: [] })]
    // c1 is NOT in the clientsWithRecipients set → truly missing
    expect(filterMissingCiRecipients(rows, new Set())).toHaveLength(1)
  })

  it('excludes a site that inherits a non-empty client default', () => {
    const rows = [mkRow({ id: 'd2', client_id: 'c1', client_email_recipients: [] })]
    // c1 has a client-level default → site inherits → NOT a gap
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(0)
  })

  it('excludes a site that has its own recipients configured', () => {
    const rows = [mkRow({ id: 'd3', client_id: 'c1', client_email_recipients: ['ops@corp.com'] })]
    // own recipients present → not missing regardless of client set
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(0)
    expect(filterMissingCiRecipients(rows, new Set())).toHaveLength(0)
  })

  it('handles a site with null client_id (no client) as still a gap', () => {
    const rows = [mkRow({ id: 'd4', client_id: null, client_email_recipients: [] })]
    // no client → cannot inherit → gap
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(1)
  })

  it('returns empty when all sites inherit or have own recipients', () => {
    const rows = [
      mkRow({ id: 'd5', client_id: 'c1', client_email_recipients: [] }),   // inherits
      mkRow({ id: 'd6', client_id: null,  client_email_recipients: ['x@y.com'] }), // own
    ]
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(0)
  })

  it('returns all when none inherit and none have own recipients', () => {
    const rows = [
      mkRow({ id: 'd7', client_id: 'c2', client_email_recipients: [] }),
      mkRow({ id: 'd8', client_id: null,  client_email_recipients: null }),
    ]
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(2)
  })
})

describe('missingCiRecipientsRule.compute', () => {
  // The server's client answers the sites and companies; the login's answers the incidents and refuses the recipient lists.
  const server: Record<string, unknown[]> = {
    detachments: [
      { id: 'gap', name: 'Gap Site', client_id: 'c1', client_email_recipients: [] },
      { id: 'covered', name: 'Covered Site', client_id: 'c2', client_email_recipients: [] },
    ],
    clients: [{ id: 'c1', client_email_recipients: null }, { id: 'c2', client_email_recipients: ['to@client.invalid'] }],
  }
  const login = {
    from: (table: string) => ({
      select: async () => table === 'sa_critical_incidents'
        ? { data: [{ detachment_id: 'gap' }, { detachment_id: 'covered' }], error: null }
        : { data: null, error: { message: 'permission denied' } },
    }),
  }
  const compute = () => missingCiRecipientsRule.compute({ supabase: login } as never)

  // Catches: the card reads "unavailable", or lists a site that inherits its company's recipients, because a list was asked of the login's client.
  it('takes the site and company recipient lists from the server read', async () => {
    h.serverFrom.mockImplementation((table: string) => ({
      select: () => {
        const answer = Promise.resolve({ data: server[table], error: null })
        return Object.assign(answer, { in: () => answer })
      },
    }))
    const r = await compute()
    expect(r.unavailable).toBeFalsy()
    expect(r.items.map((i) => i.id)).toEqual(['gap'])
  })

  // Catches: an account the admin check refuses still gets the card computed with the service role.
  it('reads nothing with the server client when the admin check refuses', async () => {
    h.serverFrom.mockReset()
    h.requireAdmin.mockRejectedValueOnce(new Error('NEXT_REDIRECT'))
    await expect(compute()).rejects.toThrow('NEXT_REDIRECT')
    expect(h.serverFrom).not.toHaveBeenCalled()
  })
})
