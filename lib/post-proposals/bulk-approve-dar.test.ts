import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bulk approval has no SQL of its own: it calls approveProposal per proposal, which calls apply_post_proposal. The stored enable_dar
// is a column default (true) that nobody chose, so what this pins is that bulk approval never turns DAR on. The admin-client mock
// records every table/select/eq it is asked for and answers by filter, so a renamed column or a wrong filter fails the test.

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  calls: [] as { table: string; select?: string; eq: [string, unknown][] }[],
  proposals: {} as Record<string, Record<string, unknown>>,
  darOnSites: new Set<string>(),
  live: {} as Record<string, unknown[]>,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn() }))
vi.mock('@/lib/dar-scope', () => ({ hasSupervisorCoverage: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { dar: { pool_change: 'x' }, post_proposal: { approved: 'y' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'reviewer-1', isAdmin: true } })),
}))
vi.mock('./read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read')>()),
  emitProposalReviewed: vi.fn(async () => undefined),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: (table: string) => {
      const call: (typeof mocks.calls)[number] = { table, eq: [] }
      mocks.calls.push(call)
      const filter = (column: string) => call.eq.find(([c]) => c === column)?.[1]
      const q = {
        select: (columns: string) => {
          call.select = columns
          return q
        },
        eq: (column: string, value: unknown) => {
          call.eq.push([column, value])
          return q
        },
        // the proposal read is by id; an unknown id (or a wrong column) finds nothing
        maybeSingle: async () => ({
          data: table === 'detachment_post_proposals' ? (mocks.proposals[filter('id') as string] ?? null)
            : table === 'detachments' ? { is_dar_enabled: mocks.darOnSites.has(filter('id') as string) }
            : null,
          error: null,
        }),
        // the live posts / IDOF reads are by detachment_id; only the right filter finds rows
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve(resolve({ data: table === 'detachment_posts' ? (mocks.live[filter('detachment_id') as string] ?? []) : [], error: null })),
      }
      return q
    },
  }),
}))

import { bulkApproveProposals } from './actions'
import { LIVE_POST_COLUMNS } from './read'

// A realistic submitted proposal: one new temporary post with explicit hours, IDOF linked (so the gate lets it through).
function proposal(id: string, detachmentId: string, enableDar: boolean) {
  return {
    id, detachment_id: detachmentId, status: 'submitted', enable_dar: enableDar, idof_entry_id: 'idof-1', updated_at: 'v1',
    items: [{
      id: `item-${id}`, proposal_id: id, op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
      post_code: 'T-01', post_name: 'Tenant extra', shift_filter: 'DS', command_role: null,
      days_active: ['monday', 'tuesday'], post_type: 'temporary', area_id: null, area_name: null,
      ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null, note: null,
    }],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.calls.length = 0
  mocks.darOnSites.clear()
  mocks.live = {}
  mocks.rpc.mockResolvedValue({ data: ['post-1'], error: null })
  mocks.proposals = {
    'p-on': proposal('p-on', 'site-on', true),
    'p-off': proposal('p-off', 'site-off', false),
  }
})

// What the queue sends: each request at the version it showed.
const shown = (...ids: string[]) => ids.map(id => ({ id, expectedUpdatedAt: 'v1' }))

describe('bulkApproveProposals', () => {
  // Catches: bulk approval switching DAR on (payroll hours change) because the stored flag defaults to true.
  it('sends p_enable_dar false whatever the request stores', async () => {
    const res = await bulkApproveProposals(shown('p-on', 'p-off'))
    expect(res).toEqual({ ok: true, data: { results: [{ id: 'p-on', ok: true }, { id: 'p-off', ok: true }] } })
    expect(mocks.rpc).toHaveBeenCalledTimes(2)
    expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'apply_post_proposal_checked', { p_proposal_id: 'p-on', p_reviewer: 'reviewer-1', p_enable_dar: false, p_expected_updated_at: 'v1' })
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'apply_post_proposal_checked', { p_proposal_id: 'p-off', p_reviewer: 'reviewer-1', p_enable_dar: false, p_expected_updated_at: 'v1' })
  })

  // Catches: bulk approval publishing a revision the queue never showed (withdrawn, changed and sent again since the page loaded).
  it('refuses a request changed since the queue showed it, and approves the rest', async () => {
    mocks.proposals['p-on'] = { ...mocks.proposals['p-on'], updated_at: 'v2' }
    const res = await bulkApproveProposals(shown('p-on', 'p-off'))
    expect(res).toEqual({ ok: true, data: { results: [
      { id: 'p-on', ok: false, error: expect.stringContaining('changed after you opened it') },
      { id: 'p-off', ok: true },
    ] } })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  it('reads the request (and its items) by proposal id, and the live posts and IDOF by detachment', async () => {
    await bulkApproveProposals(shown('p-on'))
    const proposalRead = mocks.calls.find(c => c.table === 'detachment_post_proposals')
    expect(proposalRead?.select).toBe('id, detachment_id, status, idof_entry_id, items:detachment_post_proposal_items(*)')
    expect(proposalRead?.eq).toEqual([['id', 'p-on']])
    const live = mocks.calls.filter(c => c.table === 'detachment_posts')
    expect(live.length).toBeGreaterThan(0)
    for (const c of live) {
      expect(c.select).toBe(LIVE_POST_COLUMNS)
      expect(c.eq).toEqual([['detachment_id', 'site-on']])
    }
    const idof = mocks.calls.find(c => c.table === 'idof_entries')
    expect(idof?.select).toBe('*')
    expect(idof?.eq).toEqual([['detachment_id', 'site-on']])
  })

  // Catches: bulk approval closing an empty request (the gate calls "no change" approvable).
  it('skips a request with no items, saying why, and approves the rest', async () => {
    mocks.proposals['p-empty'] = { ...proposal('p-empty', 'site-on', false), items: [] }
    const res = await bulkApproveProposals(shown('p-empty', 'p-on'))
    expect(res).toEqual({ ok: true, data: { results: [
      { id: 'p-empty', ok: false, error: expect.stringContaining('no post changes') },
      { id: 'p-on', ok: true },
    ] } })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  // Catches: bulk approval sending a request that empties a DAR site, so the admin gets a failure instead of a named skip.
  it('skips a request that removes the last post where DAR is on, saying why, and approves the rest', async () => {
    mocks.darOnSites.add('site-dar')
    mocks.live = { 'site-dar': [{ id: 'old-post', is_active: true, post_type: 'permanent', shift_filter: 'DS', days_active: ['monday'], updated_at: 't0', post_code: 'P1', post_name: 'Gate', command_role: null }] }
    const base = proposal('p-empties', 'site-dar', false)
    mocks.proposals['p-empties'] = { ...base, items: [{ ...base.items[0], op: 'deactivate', post_id: 'old-post', expected_updated_at: 't0', note: 'closing' }] }
    const res = await bulkApproveProposals(shown('p-empties', 'p-on'))
    expect(res).toEqual({ ok: true, data: { results: [
      { id: 'p-empties', ok: false, error: expect.stringMatching(/^Skipped — DAR is on at this site/) },
      { id: 'p-on', ok: true },
    ] } })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  it('an unknown proposal id never reaches the RPC', async () => {
    const res = await bulkApproveProposals(shown('p-missing'))
    expect(res).toEqual({ ok: true, data: { results: [{ id: 'p-missing', ok: false, error: 'Proposal not found.' }] } })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})
