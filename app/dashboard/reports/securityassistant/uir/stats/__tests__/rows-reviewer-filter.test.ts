// The reviewer filter at the UIR statistics ROWS boundary.
//
// The reviewer dimension is admin-only (spec §3) and the decision is routed
// through ONE server-resolved flag — `toRpcInput`'s `includeReviewers` — so that
// the page, getUirStatsAction, the export route and this action all inherit it.
// Three of those four passed it. `getUirStatsRowsAction` did not, and
// `toRpcInput` drops `reviewer` when nobody asks, so an admin drilling into a
// bar with `?reviewer=<uuid>` active got a rows page filtered by everything
// EXCEPT the reviewer — the panel listing rows the number above it excluded.
//
// lib/uir-stats/params.test.ts already proves `toRpcInput` obeys the flag. That
// is the half that was never in doubt; the defect was a CALL SITE that never set
// it, which a pure-function test cannot see. These assertions are therefore on
// the input the action actually hands the RPC, once per role.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { requireSaOrAdmin, getAdminAccess, createClient } = vi.hoisted(() => ({
  requireSaOrAdmin: vi.fn(),
  getAdminAccess: vi.fn(),
  createClient: vi.fn(),
}))
const { fetchUirStatsRowsPage, fetchUirStatsKeys } = vi.hoisted(() => ({
  fetchUirStatsRowsPage: vi.fn(),
  fetchUirStatsKeys: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess, canViewSection: () => true }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/uir-stats/query', () => ({ fetchUirStatsRowsPage, fetchUirStatsKeys }))

import { getUirStatsRowsAction } from '../actions'

const REVIEWER = '11111111-2222-3333-4444-555555555555'
const SEARCH = `from=2026-08-01&to=2026-08-31&reviewer=${REVIEWER}`

const asRole = (isAdmin: boolean) => {
  // An admin's scope resolves to null/null (unscoped); an SA carries id arrays.
  requireSaOrAdmin.mockResolvedValue(
    isAdmin
      ? { isAdmin: true, isSa: false, storeIds: [], detachmentIds: [] }
      : { isAdmin: false, isSa: true, storeIds: ['s1'], detachmentIds: ['d1'] },
  )
  getAdminAccess.mockResolvedValue(isAdmin ? { isAdmin: true } : null)
}

/** The `p` object the action handed fetchUirStatsRowsPage. */
const rpcInput = () => fetchUirStatsRowsPage.mock.calls[0][1] as Record<string, unknown>

beforeEach(() => {
  vi.clearAllMocks()
  createClient.mockResolvedValue({})
  fetchUirStatsRowsPage.mockResolvedValue({ rows: [{ id: 'u1' }], hasMore: false })
})

describe('getUirStatsRowsAction — the reviewer filter reaches the rows RPC', () => {
  it("an ADMIN's reviewer filter is forwarded — the rows match the number drilled into", async () => {
    // The regression: without `includeReviewers`, `reviewer` is absent here and
    // uir_stats_base (which gates on `p->>'reviewer'`) returns every reviewer's
    // rows under a count that excluded them.
    asRole(true)
    const res = await getUirStatsRowsAction(SEARCH, null)
    if (!('ok' in res)) throw new Error(res.error)
    expect(rpcInput().reviewer).toBe(REVIEWER)
  })

  it('a NON-admin cannot smuggle one in through the URL', async () => {
    // The mirror, and the reason the flag exists: an SA who types the param gets
    // it dropped on the rows path exactly as on the summary path, so the two
    // still agree — the fix must not widen the filter's audience to fix its reach.
    asRole(false)
    const res = await getUirStatsRowsAction(SEARCH, null)
    if (!('ok' in res)) throw new Error(res.error)
    expect('reviewer' in rpcInput()).toBe(false)
  })

  it("an SA's scope arrays still reach the RPC — the fix did not disturb scoping", async () => {
    asRole(false)
    await getUirStatsRowsAction(SEARCH, null)
    expect(rpcInput().store_ids).toEqual(['s1'])
    expect(rpcInput().detachment_ids).toEqual(['d1'])
  })
})
