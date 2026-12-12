import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  sectionGate: vi.fn(),
  audit: vi.fn(),
  rateGate: vi.fn(),
  roleGate: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: () => h.roleGate() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (k: string) => h.sectionGate(k) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (e: unknown) => h.audit(e),
  AUDIT_ACTIONS: { storeGroup: { move: 'store_group.move', reassign: 'store_group.reassign', rename: 'store_group.rename', reliever: 'store_group.reliever' } },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => h.rateGate(...a),
  rateLimitError: () => ({ error: 'rate_limit_exceeded', message: 'Slow down.' }),
}))

import { moveStoreGroupBranch, reassignStoreGroupBranch, setStoreGroupName, setStoreGroupReliever } from '../actions'

beforeEach(() => {
  h.rpc.mockReset(); h.audit.mockReset()
  h.roleGate.mockReset().mockResolvedValue({ userId: 'u1', isAdmin: true, isSa: false })
  h.sectionGate.mockReset().mockResolvedValue({ ok: true })
  h.rateGate.mockReset().mockResolvedValue({ allowed: true })
})

describe('store-group actions', () => {
  const ACTIONS: Array<[string, () => Promise<unknown>]> = [
    ['moveStoreGroupBranch', () => moveStoreGroupBranch({ detachmentId: 'd', mode: 'new' })],
    ['reassignStoreGroupBranch', () => reassignStoreGroupBranch({ oldId: 'o', newId: 'n' })],
    ['setStoreGroupName', () => setStoreGroupName({ anchorId: 'a', seenMembers: ['a'], name: 'X' })],
    ['setStoreGroupReliever', () => setStoreGroupReliever({ anchorId: 'a', seenMembers: ['a'], detachmentId: null })],
  ]
  it.each(ACTIONS)('%s gates on the master-lists section key (D3) and stops before the RPC when refused', async (_n, run) => {
    h.sectionGate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const r = await run()
    expect(h.sectionGate).toHaveBeenCalledWith('master-lists')
    expect(r).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })
  it.each(ACTIONS)('%s: rate-limited → friendly error, no RPC', async (_n, run) => {
    h.rateGate.mockResolvedValue({ allowed: false, retryAfter: 5 })
    const r = await run()
    expect(r).toEqual({ error: 'Slow down.' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })
  it.each(ACTIONS)('%s: a requireSaOrAdmin refusal (it throws) stops everything before the RPC', async (_n, run) => {
    h.roleGate.mockRejectedValue(new Error('Forbidden'))
    await expect(run()).rejects.toThrow('Forbidden')
    expect(h.sectionGate).not.toHaveBeenCalled()
    expect(h.rateGate).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('sends anchor + the full seen membership; returns the final label; audits', async () => {
    h.rpc.mockResolvedValue({ data: { store_group: 1, name: 'Iloilo' }, error: null })
    const r = await moveStoreGroupBranch({ detachmentId: 'd', mode: 'join', anchorId: 'a', seenMembers: ['a', 'h'] })
    expect(h.rpc).toHaveBeenCalledWith('move_store_group_branch',
      { p_detachment_id: 'd', p_mode: 'join', p_anchor_id: 'a', p_seen_members: ['a', 'h'] })
    expect(r).toEqual({ ok: true, data: { storeGroup: 1, name: 'Iloilo', prevStoreGroup: null, prevName: null } })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_group.move', resourceId: 'd' }))
  })
  it('retries ONCE on a deadlock, then succeeds', async () => {
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
         .mockResolvedValueOnce({ data: { store_group: 2, name: null }, error: null })
    const r = await reassignStoreGroupBranch({ oldId: 'o', newId: 'n' })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(r).toEqual({ ok: true, data: { storeGroup: 2, name: null, prevStoreGroup: null, prevName: null } })
  })
  it('a second deadlock is surfaced, not retried again; nothing audited', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
    const r = await reassignStoreGroupBranch({ oldId: 'o', newId: 'n' })
    expect(h.rpc).toHaveBeenCalledTimes(2)
    expect(r).toEqual({ error: 'Another change was saving at the same moment — try again.' })
    expect(h.audit).not.toHaveBeenCalled()
  })
  it('maps a stale-page refusal', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'SG409', message: 'This group changed — refresh the page and try again.' } })
    const r = await setStoreGroupName({ anchorId: 'a', seenMembers: ['a'], name: 'X' })
    expect(r).toEqual({ error: 'This group changed — refresh the page and try again.' })
  })
  it('audit metadata carries the before → after labels (extra E3)', async () => {
    h.rpc.mockResolvedValue({ data: { store_group: 1, name: 'Iloilo', prev_store_group: 3, prev_name: 'Cebu' }, error: null })
    await moveStoreGroupBranch({ detachmentId: 'd', mode: 'join', anchorId: 'a', seenMembers: ['a'] })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ before: 'Group 3 · Cebu', after: 'Group 1 · Iloilo' }) }))
    h.rpc.mockResolvedValue({ data: { store_group: null, name: null, prev_store_group: 2, prev_name: null }, error: null })
    await moveStoreGroupBranch({ detachmentId: 'd', mode: 'remove' })
    expect(h.audit).toHaveBeenLastCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ before: 'Group 2', after: 'Ungrouped' }) }))
  })
  it('reliever: sends the chosen branch (or null) and audits before/after', async () => {
    h.rpc.mockResolvedValue({ data: { store_group: 4, reliever_id: 'b', prev_reliever_id: 'a' }, error: null })
    const r = await setStoreGroupReliever({ anchorId: 'a', seenMembers: ['a', 'b'], detachmentId: 'b' })
    expect(h.rpc).toHaveBeenCalledWith('set_store_group_reliever', { p_anchor_id: 'a', p_seen_members: ['a', 'b'], p_detachment_id: 'b' })
    expect(r).toEqual({ ok: true, data: { storeGroup: 4, relieverId: 'b', prevRelieverId: 'a' } })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_group.reliever',
      metadata: expect.objectContaining({ before_reliever_id: 'a', after_reliever_id: 'b' }) }))
  })
  it('rename passes the raw text (the RPC trims) and audits store_group.rename', async () => {
    h.rpc.mockResolvedValue({ data: { store_group: 3, name: 'Iloilo' }, error: null })
    await setStoreGroupName({ anchorId: 'a', seenMembers: ['a', 'b'], name: '  Iloilo ' })
    expect(h.rpc).toHaveBeenCalledWith('set_store_group_name', { p_anchor_id: 'a', p_seen_members: ['a', 'b'], p_name: '  Iloilo ' })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_group.rename' }))
  })

  // Controller ruling (Task 7 review): a null RPC payload with no error is a refusal, never a success.
  describe('null RPC payload (controller ruling)', () => {
    const STALE = 'This group changed — refresh the page and try again.'
    it('group writes: null data → user-facing error, no audit, for every group action', async () => {
      for (const data of [null, undefined]) {
        h.rpc.mockResolvedValue({ data, error: null })
        h.audit.mockReset()
        expect(await moveStoreGroupBranch({ detachmentId: 'd', mode: 'remove' })).toEqual({ error: STALE })
        expect(await reassignStoreGroupBranch({ oldId: 'o', newId: 'n' })).toEqual({ error: STALE })
        expect(await setStoreGroupName({ anchorId: 'a', seenMembers: ['a'], name: 'X' })).toEqual({ error: STALE })
        expect(h.audit).not.toHaveBeenCalled()
      }
    })
    it('reliever write: null data → user-facing error, no audit', async () => {
      for (const data of [null, undefined]) {
        h.rpc.mockResolvedValue({ data, error: null })
        const r = await setStoreGroupReliever({ anchorId: 'a', seenMembers: ['a'], detachmentId: null })
        expect(r).toEqual({ error: STALE })
        expect(h.audit).not.toHaveBeenCalled()
      }
    })
  })
})
