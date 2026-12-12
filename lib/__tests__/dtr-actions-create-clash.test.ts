// createDtrEntry: a (guard_id, work_date) clash (23505) is explained by a pre-read that uses the ADMIN client, so it
// still sees rows RLS now hides from an SA / supervisor (row-scoped sound-offs / DTR). The message must name the other
// site only when that site is inside the caller's scope; otherwise it is a fixed, site-free sentence.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let fake: Fake
let isAdminFlag = false
const getSaActionableDetachmentIds = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { dtr: { entry: { confirm: 'c', unconfirm: 'u', edit: 'e', create: 'n', delete: 'd' }, bulk: {} } },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fake.client, hasAdminClient: () => true }))
vi.mock('@/lib/dmc/dar-site-guard', () => ({
  darOwnedRefusal: async () => null,
  darOwnedText: () => 'dar-owned',
  isDarOwnedError: () => false,
}))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/dtr-scope')>()),
  requireSAScope: async () => ({ error: null, supabase: fake.client, user: { id: 'sa-1' }, isAdmin: isAdminFlag }),
  getSaActionableDetachmentIds,
  periodLockState: async () => ({ kind: 'open' }),
  periodLockMessage: () => null,
}))

import { createDtrEntry } from '../dtr-actions'

const OWN = 'det-own'
const OUTSIDE = 'det-outside'
const SITE_FREE = 'This guard already has a time record for this date at a site outside your area. Ask an admin to check it.'

function setup(existing: { detachment_id: string; source: string | null; status?: string; detachments: { name: string } | null } | null) {
  fake = fakeSupabase({ tables: {
    dtr_entries: {
      insert: { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "dtr_entries_guard_id_work_date_key"' } },
      select: { data: existing },
    },
  } })
}
const run = (detachmentId = OWN) =>
  createDtrEntry({ guardId: 'abcdef01-0000-4000-8000-0000000000a1', detachmentId, workDate: '2026-11-10', hoursRendered: 8, shift: 'DS' }, '/p')

beforeEach(() => {
  isAdminFlag = false
  getSaActionableDetachmentIds.mockReset()
  getSaActionableDetachmentIds.mockResolvedValue([OWN])
})

describe('createDtrEntry 23505 pre-read', () => {
  it('a clash with a row at a site OUTSIDE the caller scope returns the fixed site-free message', async () => {
    setup({ detachment_id: OUTSIDE, source: 'soundoff', detachments: { name: 'Secret Store 42' } })
    const res = await run()
    expect(res).toEqual({ error: SITE_FREE })
    expect(JSON.stringify(res)).not.toMatch(/Secret Store 42|sound-off|DAR/i)
  })

  it('the outside-scope message does not depend on the row source (dar, manual, null)', async () => {
    for (const source of ['dar', 'manual', null]) {
      setup({ detachment_id: OUTSIDE, source, detachments: { name: 'Secret Store 42' } })
      expect(await run()).toEqual({ error: SITE_FREE })
    }
  })

  it('a clash at the SAME in-scope detachment keeps the refresh message', async () => {
    setup({ detachment_id: OWN, source: 'soundoff', detachments: { name: 'Own Store' } })
    expect(await run()).toEqual({ error: expect.stringContaining('already has an entry for this date at this detachment') })
  })

  it('a clash at ANOTHER in-scope detachment still names the site (sound-off / DAR / other source)', async () => {
    getSaActionableDetachmentIds.mockResolvedValue([OWN, 'det-peer'])
    setup({ detachment_id: 'det-peer', source: 'soundoff', detachments: { name: 'Peer Store' } })
    expect(await run()).toEqual({ error: expect.stringContaining('"Peer Store"') })
    setup({ detachment_id: 'det-peer', source: 'dar', detachments: { name: 'Peer Store' } })
    expect(await run()).toEqual({ error: expect.stringContaining("supervisor's DAR recorded it at \"Peer Store\"") })
    setup({ detachment_id: 'det-peer', source: 'manual', detachments: { name: 'Peer Store' } })
    expect(await run()).toEqual({ error: expect.stringContaining('recorded at "Peer Store"') })
  })

  it('the admin tier (allowed = null) still sees and names every site', async () => {
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    setup({ detachment_id: OUTSIDE, source: 'soundoff', detachments: { name: 'Secret Store 42' } })
    expect(await run()).toEqual({ error: expect.stringContaining('"Secret Store 42"') })
  })

  it('a 23505 whose row cannot be found falls back to the fixed save error, never the constraint text', async () => {
    setup(null)
    expect(await run()).toEqual({ error: 'Could not save. Please try again.' })
  })
})
