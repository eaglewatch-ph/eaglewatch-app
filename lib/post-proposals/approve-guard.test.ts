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
  // The one request the session client holds, for applyProposalChanges and the IDOF link.
  request: { status: 'draft', updated_at: 'v0' },
  savedOver: false, // someone else saves the draft right after ours
  sentOver: false, // ... and sends it for approval before we do
  resentAfterSend: false, // someone withdraws, changes and sends it again after our send
  lost: null as 'send' | 'send throws' | 'link' | null, // the write lands but its answer never arrives
  filedBy: 'admin',
  idofSite: 'site',
  writes: [] as string[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: (name: string) => ({
      single: async () => {
        mocks.writes.push(name)
        mocks.request = { status: 'draft', updated_at: mocks.savedOver ? 'v2' : 'v1' }
        if (mocks.sentOver) mocks.request = { status: 'submitted', updated_at: 'v2+' }
        return { data: { proposal_id: 'p1', updated_at: 'v1' }, error: null }
      },
    }),
    from: (table: string) => {
      const eq: Record<string, unknown> = {}
      let patch: { status?: string } | null = null
      const row = () => ({ id: 'p1', detachment_id: 'site', items: mocks.items, ...mocks.request })
      const q = {
        select: () => q,
        eq: (column: string, value: unknown) => { eq[column] = value; return q },
        update: (values: { status?: string }) => { patch = values; mocks.writes.push(`update ${Object.keys(values)[0]}`); return q },
        maybeSingle: async () => ({ data: table === 'idof_entries' ? { id: eq.id, detachment_id: mocks.idofSite } : row(), error: null }),
        then: (resolve: (v: unknown) => unknown) => {
          if (!patch) return Promise.resolve(resolve({ data: mocks.live, error: null }))
          const hit = (!eq.status || eq.status === mocks.request.status) && (!eq.updated_at || eq.updated_at === mocks.request.updated_at)
          // the touch trigger moves updated_at on every write
          if (hit) mocks.request = { status: patch.status ?? mocks.request.status, updated_at: `${mocks.request.updated_at}+` }
          if (mocks.lost && (mocks.lost === 'link' ? 'idof_entry_id' in patch : patch.status === 'submitted')) {
            if (mocks.lost === 'send throws') throw new Error('socket closed')
            return Promise.resolve(resolve({ data: null, error: { code: '', message: 'fetch failed' } }))
          }
          return Promise.resolve(resolve({ data: hit ? [row()] : [], error: null }))
        },
      }
      return q
    },
  }),
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'admin', isAdmin: true })) }))
vi.mock('@/lib/dar-scope', () => ({ hasSupervisorCoverage: vi.fn(async () => true) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { dar: { pool_change: 'x' }, post_proposal: { approved: 'y', draft_saved: 's', submitted: 't', withdrawn: 'w', idof_linked: 'l' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin', isAdmin: true } })),
}))
vi.mock('./read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read')>()),
  emitProposalFiled: vi.fn(async () => undefined),
  emitProposalReviewed: vi.fn(async () => undefined),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: (table: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          if (table === 'detachments') return { data: { is_dar_enabled: mocks.darOn }, error: null }
          if (mocks.resentAfterSend) mocks.request = { status: 'submitted', updated_at: 'v9' }
          return { data: { detachment_id: 'site', proposed_by: mocks.filedBy, items: mocks.items, updated_at: mocks.request.updated_at }, error: null }
        },
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve(resolve({ data: table === 'detachment_posts' ? mocks.live : null, error: null })),
      }
      return q
    },
  }),
}))

import { applyProposalChanges, approveProposal } from './actions'
import { logAuditEvent } from '@/lib/audit-log'
import { emitProposalFiled, emitProposalReviewed } from './read'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'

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
  mocks.request = { status: 'draft', updated_at: 'v0' }
  mocks.savedOver = false
  mocks.sentOver = false
  mocks.resentAfterSend = false
  mocks.lost = null
  mocks.filedBy = 'admin'
  mocks.idofSite = 'site'
  mocks.writes = []
  mocks.rpc.mockResolvedValue({ data: ['post-1'], error: null })
})

// The revision on the admin's screen.
const SEEN = { expectedUpdatedAt: 'v0' }

describe('approveProposal — structural re-validation before the write', () => {
  it('REFUSES an already-submitted temporary post with no hours, without calling the RPC', async () => {
    mocks.items = [createItem({ ds_start: null, ds_end: null })]
    const res = await approveProposal('p1', { enableDar: false, ...SEEN })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('day-shift start and end time') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: a request with no changes being "approved", which closes it and changes nothing.
  it('REFUSES a request with no items, without calling the RPC', async () => {
    mocks.items = []
    const res = await approveProposal('p1', { enableDar: false, ...SEEN })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('no post changes') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: DAR switched on by an approval that leaves the site with no active post.
  it('REFUSES "Enable DAR" when every post is deactivated, and allows the same request without it', async () => {
    mocks.live = [{ id: 'old-post', is_active: true, post_type: 'permanent', shift_filter: 'DS', days_active: ['monday'], updated_at: 't0', post_code: 'P1', post_name: 'Gate', command_role: null }]
    mocks.items = [createItem({ op: 'deactivate', post_id: 'old-post', expected_updated_at: 't0', post_code: 'P1', post_name: 'Gate', post_type: 'permanent', note: 'site closed' })]
    expect(await approveProposal('p1', { enableDar: true, ...SEEN })).toEqual({ ok: false, error: expect.stringContaining('no active posts') })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect((await approveProposal('p1', { enableDar: false, ...SEEN })).ok).toBe(true)
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  // Catches: an approval with the tick off emptying a site where DAR is already on, which the database then refuses.
  it('REFUSES deactivating every post where DAR is already on, with the tick off, without calling the RPC', async () => {
    mocks.darOn = true
    mocks.live = [{ id: 'old-post', is_active: true, post_type: 'permanent', shift_filter: 'DS', days_active: ['monday'], updated_at: 't0', post_code: 'P1', post_name: 'Gate', command_role: null }]
    mocks.items = [createItem({ op: 'deactivate', post_id: 'old-post', expected_updated_at: 't0', post_code: 'P1', post_name: 'Gate', post_type: 'permanent', note: 'site closed' })]
    expect(await approveProposal('p1', { enableDar: false, ...SEEN })).toEqual({ ok: false, error: expect.stringContaining('turn DAR off at the site first') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('approves a complete temporary post', async () => {
    mocks.items = [createItem({})]
    const res = await approveProposal('p1', { enableDar: false, ...SEEN })
    expect(res).toEqual({ ok: true, data: { postIds: ['post-1'] } })
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  // Catches: a posted call without enableDar dropping p_enable_dar, so the RPC's default of TRUE switches DAR on.
  it('sends enableDar as false to the RPC when the caller leaves it out', async () => {
    mocks.items = [createItem({})]
    await approveProposal('p1', { ...SEEN } as { enableDar: boolean; expectedUpdatedAt: string })
    expect(mocks.rpc).toHaveBeenCalledWith('apply_post_proposal_checked', expect.objectContaining({ p_enable_dar: false }))
  })

  // Catches: an IDOF of another site accepted through the approval, which skips the check the separate link step makes.
  it("REFUSES another site's idofEntryId, without linking it or calling the RPC", async () => {
    mocks.items = [createItem({})]
    mocks.request = { status: 'submitted', updated_at: 'v0' }
    mocks.idofSite = 'other-site'
    const res = await approveProposal('p1', { enableDar: false, idofEntryId: 'idof-9', ...SEEN })
    expect(res).toEqual({ ok: false, error: 'This IDOF belongs to a different detachment.' })
    expect(mocks.writes).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('approveProposal — only the revision on screen', () => {
  const changed = { ok: false, error: expect.stringContaining('changed after you opened it') }
  beforeEach(() => {
    mocks.items = [createItem({})]
    mocks.request = { status: 'submitted', updated_at: 'v0' }
  })

  // Catches: a request withdrawn, changed and sent again while the admin reads it being published unseen.
  it('REFUSES a request changed since it was shown, without linking an IDOF or calling the RPC', async () => {
    mocks.request.updated_at = 'v5'
    expect(await approveProposal('p1', { enableDar: false, idofEntryId: 'idof-1', ...SEEN })).toEqual(changed)
    expect(mocks.writes).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: a posted call that leaves the version out approving whatever is there.
  it.each([undefined, ''])('REFUSES a call without the version (%j)', async (expectedUpdatedAt) => {
    expect(await approveProposal('p1', { enableDar: false, expectedUpdatedAt: expectedUpdatedAt as string })).toEqual(changed)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: the database never being told which revision was checked, or being told the one from before our own IDOF link (every such approval refused).
  it('has the database check the version, as it is after the IDOF link', async () => {
    expect((await approveProposal('p1', { enableDar: false, idofEntryId: 'idof-1', ...SEEN })).ok).toBe(true)
    expect(mocks.rpc).toHaveBeenCalledWith('apply_post_proposal_checked', expect.objectContaining({ p_expected_updated_at: 'v0+' }))
  })

  // Catches: a retry after a refused approval being turned away as "changed" because of the IDOF link this admin's first try wrote.
  it('reports the version after the IDOF link when the approval is then refused', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'Refused: example reason.' } })
    expect(await approveProposal('p1', { enableDar: false, idofEntryId: 'idof-1', ...SEEN })).toEqual({ ok: false, error: 'Refused: example reason.', updatedAt: 'v0+' })
  })
})

describe('approveProposal — a post changed after the request was made', () => {
  // Catches: telling the filer to refresh and send again, which is refused again because the request still holds the post's old version.
  it('says how the filer can send a request that will be accepted', async () => {
    mocks.items = [createItem({})]
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'EWT01', message: 'raw' } })
    const res = await approveProposal('p1', { enableDar: false, ...SEEN })
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/withdraw.*Revert or Undo.*again/) })
    expect(res).not.toMatchObject({ error: expect.stringMatching(/refresh and resubmit/) })
  })
})

describe('applyProposalChanges', () => {
  const apply = (overrides: { enableDar?: boolean } = {}) => applyProposalChanges({
    detachmentId: 'site', proposalId: null, expectedUpdatedAt: null, items: [], idofEntryId: null, enableDar: false, ...overrides,
  })
  beforeEach(() => { mocks.items = [createItem({})] })

  // Catches: an admin without clients edit saving or applying posts through this endpoint.
  it('writes nothing when the caller may not edit clients', async () => {
    vi.mocked(requireAdminSectionEdit).mockResolvedValueOnce({ ok: false, error: 'No access.' })
    expect(await apply()).toEqual({ ok: false, error: 'No access.' })
    expect(mocks.writes).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: a refused approval leaving the request waiting (the grid locks), or the editor keeping a version that can no longer save.
  it('puts a refused request back to draft and returns its fresh version', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'Mon DS: 2 permanent posts vs 1 authorized by IDOF' } })
    expect(await apply()).toEqual({
      ok: false, error: 'Mon DS: 2 permanent posts vs 1 authorized by IDOF',
      current: { proposalId: 'p1', updatedAt: 'v1++' }, pending: false,
    })
    expect(mocks.request.status).toBe('draft')
  })

  // Catches: a supervisor's save of the same draft landing right after the admin's, so the admin applies changes they never saw.
  it('applies nothing when someone else saved the draft in between', async () => {
    mocks.savedOver = true
    expect(await apply()).toEqual({ ok: false, error: expect.stringContaining('Someone else changed this draft'), current: null, pending: false })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.request).toEqual({ status: 'draft', updated_at: 'v2' })
  })

  // Catches: the IDOF link moving the version, so the put-back no longer recognises our own submission and leaves it waiting.
  it('puts back a request refused after its IDOF was linked', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'Refused: example reason.' } })
    const res = await applyProposalChanges({ detachmentId: 'site', proposalId: null, expectedUpdatedAt: null, items: [], idofEntryId: 'idof-1', enableDar: false })
    expect(mocks.rpc).toHaveBeenCalledWith('apply_post_proposal_checked', expect.objectContaining({ p_expected_updated_at: 'v1++' }))
    expect(res).toEqual({ ok: false, error: 'Refused: example reason.', current: { proposalId: 'p1', updatedAt: 'v1+++' }, pending: false })
    expect(mocks.request.status).toBe('draft')
  })

  // Catches: a failed Apply withdrawing somebody else's submission and handing its version to the admin's older rows, which the next save then overwrites.
  it.each(['sentOver', 'resentAfterSend'] as const)("leaves somebody else's submission alone (%s)", async (when) => {
    mocks[when] = true
    expect(await apply()).toEqual({ ok: false, error: expect.stringContaining('Someone else changed this request'), current: null, pending: false })
    expect(mocks.request.status).toBe('submitted')
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'w' }))
  })

  // Catches: our own send or link, whose answer was lost, reported as somebody else's while it waits in the approval queue.
  it.each(['send', 'send throws', 'link'] as const)('says a waiting request may be our own when an answer is lost (%s)', async (lost) => {
    mocks.lost = lost
    const res = await applyProposalChanges({ detachmentId: 'site', proposalId: null, expectedUpdatedAt: null, items: [], idofEntryId: 'idof-1', enableDar: false })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('may be your own'), current: null, pending: true })
    expect(mocks.request.status).toBe('submitted')
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'w' }))
  })

  // Catches: an admin's own Apply notifying everybody, or a supervisor never hearing that their draft went live.
  it.each([
    { filedBy: 'admin', reviewed: 0 },
    { filedBy: 'supervisor', reviewed: 1 },
  ])('sends $reviewed "reviewed" notice(s) for a draft started by $filedBy, and never "filed"', async ({ filedBy, reviewed }) => {
    mocks.filedBy = filedBy
    expect(await apply()).toEqual({ ok: true, data: { postIds: ['post-1'] } })
    expect(emitProposalReviewed).toHaveBeenCalledTimes(reviewed)
    expect(emitProposalFiled).not.toHaveBeenCalled()
  })

  // Catches: DAR switched on by an Apply where the box was left unticked (the RPC's own default is TRUE).
  it.each([true, false, undefined])('sends p_enable_dar as given (%s), false unless ticked', async (ticked) => {
    await apply({ enableDar: ticked })
    expect(mocks.rpc).toHaveBeenCalledWith('apply_post_proposal_checked', expect.objectContaining({ p_enable_dar: ticked === true }))
  })
})
