import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeSupabase, type FakeOp, type FakeResult } from './fake-supabase'

// getBulkCiRecipientPreview: the server-side cap, the chunked submitter-email read, and the
// bounce lookup's failed flag reaching the payload the bulk dialog renders.
const h = vi.hoisted(() => ({ client: null as unknown, admin: null as unknown, lookup: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin, hasAdminClient: () => true }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/lib/notifications/delivery-status', () => ({
  getDeliveryForMessages: vi.fn(async () => new Map()),
  getKnownBouncedLookup: h.lookup,
}))

import { getBulkCiRecipientPreview } from '../actions'

const incident = (id: string) => ({
  id, submitted_by: `sa-${id}`, detachment_id: 'd1',
  detachments: { name: 'Store', email: null, client_email_recipients: [], client_id: 'c1', clients: { client_email_recipients: [], client_email_cc: [], client_email_bcc: [] } },
})
let ids: string[] = []
let fake: ReturnType<typeof createFakeSupabase>
let adminFake: ReturnType<typeof createFakeSupabase>
function use(adminRespond: (op: FakeOp) => FakeResult | undefined = () => undefined) {
  fake = createFakeSupabase((op) => {
    if (op.table === 'profiles') return { data: { status: 'active', roles: ['admin'] } }
    if (op.table === 'app_settings') return { data: { value: '' } }
    if (op.table === 'notification_settings') return { data: null }
    if (op.table === 'sa_critical_incidents') {
      const inF = op.filters.find((f) => f[0] === 'in')
      const want = (inF?.[2] as string[]) ?? []
      return { data: ids.filter((i) => want.includes(i)).map(incident) }
    }
    return { data: null }
  })
  adminFake = createFakeSupabase((op) => {
    const o = adminRespond(op); if (o) return o
    const inF = op.filters.find((f) => f[0] === 'in')
    return { data: ((inF?.[2] as string[]) ?? []).map((id) => ({ id, email: `${id}@eaglewatch.ph` })) }
  })
  h.client = fake.client
  h.admin = adminFake.client
}

beforeEach(() => {
  vi.clearAllMocks()
  ids = []
  h.lookup.mockResolvedValue({ addresses: [], failed: false })
  use()
})

describe('getBulkCiRecipientPreview', () => {
  it('D1: more than the email cap (50) → refused server-side, nothing read', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `i${i}`)
    const r = await getBulkCiRecipientPreview(many)
    expect(r).toEqual({ error: 'You selected 51 incidents. Email at most 50 in one batch — narrow the selection.' })
    expect(fake.ops.filter((o) => o.table === 'sa_critical_incidents')).toEqual([])
    expect(adminFake.ops).toEqual([])
    expect(h.lookup).not.toHaveBeenCalled()
  })

  it('D1: duplicates do not count toward the cap, and exactly the cap passes', async () => {
    ids = Array.from({ length: 50 }, (_, i) => `i${i}`)
    const r = await getBulkCiRecipientPreview([...ids, ...ids])
    expect(r).toMatchObject({ ok: true, data: { totalChecked: 50 } })
  })

  it('D1: the submitter-email read goes through the chunked + paged helper (.range() is its fingerprint; <= 50 ids per .in())', async () => {
    ids = Array.from({ length: 50 }, (_, i) => `i${i}`)
    await getBulkCiRecipientPreview(ids)
    const reads = adminFake.ops.filter((o) => o.table === 'profiles')
    expect(reads.length).toBeGreaterThan(0)
    for (const op of reads) {
      const inF = op.filters.find((f) => f[0] === 'in')
      expect((inF?.[2] as string[]).length).toBeLessThanOrEqual(50)
      expect(op.filters.some((f) => f[0] === 'range')).toBe(true)
    }
  })

  it('C15: a failed bounce lookup sets bounceCheckFailed on the payload (and warnings stay as the lookup returned them)', async () => {
    ids = ['a']
    const w = [{ email: 'sa-a@eaglewatch.ph', occurredAt: '2026-09-01T00:00:00.000Z', reason: null }]
    h.lookup.mockResolvedValue({ addresses: w, failed: true })
    const r = await getBulkCiRecipientPreview(['a'])
    expect(r).toMatchObject({ ok: true, data: { bounceCheckFailed: true, bounced: w } })
    expect(h.lookup).toHaveBeenCalledWith(expect.arrayContaining(['sa-a@eaglewatch.ph']))
  })

  it('C15: a successful lookup carries no flag', async () => {
    ids = ['a']
    const r = await getBulkCiRecipientPreview(['a'])
    expect(r.data).not.toHaveProperty('bounceCheckFailed')
  })
})
