import { beforeEach, describe, expect, it, vi } from 'vitest'

// approveProposal re-validates at the WRITE boundary. A proposal submitted
// before the temporary-post rule existed must not reach apply_post_proposal —
// bulk approval checks only evaluateGate, and the RPC writes whatever the
// items say.

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  items: [] as Record<string, unknown>[],
  live: [] as Record<string, unknown>[],
  darOn: false,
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
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin', isAdmin: true } })),
}))
vi.mock('./read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read')>()),
  emitProposalReviewed: vi.fn(async () => undefined),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: (table: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: table === 'detachments' ? { is_dar_enabled: mocks.darOn } : { detachment_id: 'site', items: mocks.items }, error: null }),
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve(resolve({ data: table === 'detachment_posts' ? mocks.live : null, error: null })),
      }
      return q
    },
  }),
}))

import { approveProposal } from './actions'

function createItem(overrides: Record<string, unknown>) {
  return {
    id: 'item-1', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
    post_code: 'T-01', post_name: 'Tenant extra', shift_filter: 'DS', command_role: null,
    days_active: ['monday', 'tuesday'], post_type: 'temporary', area_id: null, area_name: null,
    ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null, note: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.live = []
  mocks.darOn = false
  mocks.rpc.mockResolvedValue({ data: ['post-1'], error: null })
})

describe('approveProposal — structural re-validation before the write', () => {
  it('REFUSES an already-submitted temporary post with no hours, without calling the RPC', async () => {
    mocks.items = [createItem({ ds_start: null, ds_end: null })]
    const res = await approveProposal('p1', { enableDar: false })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('day-shift start and end time') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: a request with no changes being "approved", which closes it and changes nothing.
  it('REFUSES a request with no items, without calling the RPC', async () => {
    mocks.items = []
    const res = await approveProposal('p1', { enableDar: false })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('no post changes') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: DAR switched on by an approval that leaves the site with no active post.
  it('REFUSES "Enable DAR" when every post is deactivated, and allows the same request without it', async () => {
    mocks.live = [{ id: 'old-post', is_active: true, post_type: 'permanent', shift_filter: 'DS', days_active: ['monday'], updated_at: 't0', post_code: 'P1', post_name: 'Gate', command_role: null }]
    mocks.items = [createItem({ op: 'deactivate', post_id: 'old-post', expected_updated_at: 't0', post_code: 'P1', post_name: 'Gate', post_type: 'permanent', note: 'site closed' })]
    expect(await approveProposal('p1', { enableDar: true })).toEqual({ ok: false, error: expect.stringContaining('no active posts') })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect((await approveProposal('p1', { enableDar: false })).ok).toBe(true)
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  // Catches: an approval with the tick off emptying a site where DAR is already on, which the database then refuses.
  it('REFUSES deactivating every post where DAR is already on, with the tick off, without calling the RPC', async () => {
    mocks.darOn = true
    mocks.live = [{ id: 'old-post', is_active: true, post_type: 'permanent', shift_filter: 'DS', days_active: ['monday'], updated_at: 't0', post_code: 'P1', post_name: 'Gate', command_role: null }]
    mocks.items = [createItem({ op: 'deactivate', post_id: 'old-post', expected_updated_at: 't0', post_code: 'P1', post_name: 'Gate', post_type: 'permanent', note: 'site closed' })]
    expect(await approveProposal('p1', { enableDar: false })).toEqual({ ok: false, error: expect.stringContaining('turn DAR off at the site first') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('approves a complete temporary post', async () => {
    mocks.items = [createItem({})]
    const res = await approveProposal('p1', { enableDar: false })
    expect(res).toEqual({ ok: true, data: { postIds: ['post-1'] } })
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  // Catches: a posted call without enableDar dropping p_enable_dar, so the RPC's default of TRUE switches DAR on.
  it('sends enableDar as false to the RPC when the caller leaves it out', async () => {
    mocks.items = [createItem({})]
    await approveProposal('p1', {} as { enableDar: boolean })
    expect(mocks.rpc).toHaveBeenCalledWith('apply_post_proposal', expect.objectContaining({ p_enable_dar: false }))
  })
})
