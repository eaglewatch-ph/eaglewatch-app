import { beforeEach, describe, expect, it, vi } from 'vitest'

// mergeDetachment / previewDetachmentMerge: the REAL requireSuperAdminAction runs (only getAdminAccess is faked), so a Clients-edit section
// admin is judged by the production gate. Each case names the failure it catches.
const mocks = vi.hoisted(() => ({
  access: null as null | { isSuperAdmin: boolean; userId: string },
  names: { src: 'Old Plaza', dst: 'Kept Plaza' } as Record<string, string | null>,
  rpc: vi.fn(),
  audit: vi.fn(async () => undefined),
  fromCalls: 0,
  limited: false,
}))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => mocks.access,
  canViewSection: () => true, canEditSection: () => true, canEditSettings: () => true,
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => (mocks.limited ? { allowed: false, retryAfter: 30 } : { allowed: true }),
  rateLimitError: () => ({ error: 'rate_limit_exceeded', message: 'You’re submitting too quickly. Try again in 30 seconds.', retryAfter: 30 }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit, AUDIT_ACTIONS: { detachment: { merge: 'detachment.merge' } } }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      mocks.fromCalls++
      let id = ''
      const q = { select: () => q, eq: (_c: string, v: string) => { id = v; return q }, maybeSingle: async () => ({ data: id in mocks.names && mocks.names[id] !== undefined ? { name: mocks.names[id], client_id: 'c1' } : null, error: null }) }
      return q
    },
    rpc: mocks.rpc,
  }),
}))

import { mergeDetachment, previewDetachmentMerge } from '../merge-actions'

const SRC = '00000000-0000-4000-8000-000000000001'
const DST = '00000000-0000-4000-8000-000000000002'
const SUPER = { isSuperAdmin: true, userId: 'user-super' }
const SECTION_ADMIN = { isSuperAdmin: false, userId: 'user-section' } // an admin with Clients edit access (canEditSection is true above)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.fromCalls = 0
  mocks.limited = false
  mocks.access = SUPER
  mocks.names = { [SRC]: 'Old Plaza', [DST]: 'Kept Plaza' }
  mocks.rpc.mockResolvedValue({ data: null, error: null })
})

describe('mergeDetachment', () => {
  it('refuses a Clients-edit section admin before any lookup or RPC (merging is Super Admin only)', async () => {
    mocks.access = SECTION_ADMIN
    const r = await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })
    expect(r).toMatchObject({ ok: false })
    expect(mocks.fromCalls).toBe(0)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it('stops a rate-limited Super Admin before any lookup or RPC and says why', async () => {
    mocks.limited = true
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toEqual({ ok: false, error: 'You’re submitting too quickly. Try again in 30 seconds.' })
    expect(await previewDetachmentMerge(SRC)).toMatchObject({ ok: false })
    expect(mocks.fromCalls).toBe(0)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it('refuses a signed-out caller before any RPC', async () => {
    mocks.access = null
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toMatchObject({ ok: false })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it('refuses a typed name that is not the DB name of the old store, before the merge RPC', async () => {
    const r = await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Kept Plaza' })
    expect(r).toMatchObject({ ok: false })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it('refuses merging a store into itself before any lookup', async () => {
    expect(await mergeDetachment({ srcId: SRC, dstId: SRC, confirmName: 'Old Plaza' })).toMatchObject({ ok: false })
    expect(mocks.fromCalls).toBe(0)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it('merges as the pressing Super Admin (p_actor) and audits it, returning the kept store', async () => {
    const r = await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: '  Old Plaza ' })
    expect(r).toEqual({ ok: true, data: { keptId: DST, keptName: 'Kept Plaza' } })
    expect(mocks.rpc).toHaveBeenCalledWith('merge_detachment_as', { p_src: SRC, p_dst: DST, p_actor: 'user-super', p_expected_name: 'Old Plaza' })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'detachment.merge', resourceId: DST }))
  })
  it('shows a P0001 refusal verbatim (user-facing by design) and audits nothing', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'These sites belong to different clients — pick a store of the same company.' } })
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' }))
      .toEqual({ ok: false, error: 'These sites belong to different clients — pick a store of the same company.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('hides any other database error behind fixed text (never the raw message)', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '23503', message: 'insert or update on table "x" violates foreign key constraint "secret_fk"' } })
    const r = await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).not.toMatch(/secret_fk|violates/)
    expect((r as { error: string }).error).toMatch(/Merge failed/)
  })
  // catches: a merge stopped by the API statement timeout (57014, rolled back) shown as the generic "check your connection" text on every retry
  it('says a timed-out merge was stopped and changed nothing (57014), without may-be-done', async () => {
    mocks.rpc.mockResolvedValue({ data: null, status: 500, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const r = await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })
    expect(r).toEqual({ ok: false, error: 'The merge took too long and was stopped — nothing was changed. Try again in a quiet moment; if it keeps happening, ask for help.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('says merging is not available yet when the function is not applied (code deployed before the migration)', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.merge_detachment_as' } })
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' }))
      .toEqual({ ok: false, error: 'Merging isn’t available yet — try again in a few minutes.' })
  })
  // catches: a lost reply (status 0, no code) after a committed merge shown as a plain "Merge failed", leaving the dialog open on a store that is gone
  it('flags a lost reply as may-be-done (dialog closes and refreshes) instead of a definite failure', async () => {
    mocks.rpc.mockResolvedValue({ data: null, status: 0, error: { code: '', message: 'TypeError: fetch failed' } })
    const r = await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })
    expect(r).toMatchObject({ ok: false, mayBeDone: true })
    expect((r as { error: string }).error).toMatch(/may already be done/)
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('flags a connection-class error code as may-be-done, but a definite refusal is not', async () => {
    mocks.rpc.mockResolvedValue({ data: null, status: 503, error: { code: 'PGRST000', message: 'could not connect' } })
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toMatchObject({ ok: false, mayBeDone: true })
    mocks.rpc.mockResolvedValue({ data: null, status: 400, error: { code: 'P0001', message: 'refused' } })
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toEqual({ ok: false, error: 'refused' })
  })
  it('flags a rejected RPC call as may-be-done', async () => {
    mocks.rpc.mockRejectedValue(new Error('socket hang up'))
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toMatchObject({ ok: false, mayBeDone: true })
  })
  // catches: a store saved with a double inner space whose name the admin can never type (HTML shows one space)
  it('accepts the typed name with whitespace runs collapsed', async () => {
    mocks.names = { [SRC]: 'Old  Plaza', [DST]: 'Kept Plaza' }
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toMatchObject({ ok: true })
    // the database compares exactly, so it is sent the stored name, not the typed one (a false "renamed" refusal otherwise)
    expect(mocks.rpc).toHaveBeenCalledWith('merge_detachment_as', expect.objectContaining({ p_expected_name: 'Old  Plaza' }))
  })
  it('still reports success when only the audit write fails (the merge has landed)', async () => {
    mocks.audit.mockRejectedValueOnce(new Error('audit down'))
    expect(await mergeDetachment({ srcId: SRC, dstId: DST, confirmName: 'Old Plaza' })).toMatchObject({ ok: true })
  })
})

describe('previewDetachmentMerge', () => {
  it('refuses a Clients-edit section admin before reading the dependents', async () => {
    mocks.access = SECTION_ADMIN
    expect(await previewDetachmentMerge(SRC)).toMatchObject({ ok: false })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it('returns the name, company and the records that will move (cascade-only ledgers left out)', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ referencing_table: 'employees', row_count: 3 }, { referencing_table: 'detachment_grouping_dismissals', row_count: 1 }], error: null })
    expect(await previewDetachmentMerge(SRC)).toEqual({ ok: true, data: { name: 'Old Plaza', clientId: 'c1', blockers: [{ table: 'employees', count: 3 }] } })
    expect(mocks.rpc).toHaveBeenCalledWith('detachment_dependents', { p_id: SRC })
  })
})
