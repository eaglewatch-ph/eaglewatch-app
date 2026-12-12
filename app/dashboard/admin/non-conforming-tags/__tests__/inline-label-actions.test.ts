import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The picker's inline label actions (add / rename-or-merge / delete) and the undo + history reads behind it.
// Everything outside the action file is mocked; the session client is a small table-aware fake so the tests can
// see which writes happened (and which did not).
const requireAdmin = vi.fn()
const requireSectionEdit = vi.fn()
const isActive = vi.fn()
const authUser = vi.fn()
const rate = vi.fn()
const audit = vi.fn()
const rpc = vi.fn()                 // admin client rpc(): nct_label_merge, option_list_undo, option_list_recent_changes
const head = vi.fn()                // admin client option_list_changes.select(...).eq(...).maybeSingle()
const loadOptions = vi.fn()         // ../load-label-options
const ops: Array<[string, ...unknown[]]> = []
const candidates = vi.fn()          // session client: every label, for matching
const preRead = vi.fn()             // session client: the label's current text (readLabel)
const writeResult = vi.fn()         // session client: insert / update / delete result
const updatedRows = vi.fn()         // session client: the rows a plain rename's update(...).select('id') returned
const tagCount = vi.fn()            // session client: non_conforming_tags count
const clientMade = vi.fn()          // session client: createClient() calls (a gated-out action must not even open one)

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => requireAdmin(), getAuthUser: () => authUser() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: () => isActive() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 5 }),
}))
vi.mock('@/lib/awol/rehire-flag', () => ({ REHIRE_CLEARANCE_LABEL: 'x', resolveRehireLabelId: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => audit(...a),
  AUDIT_ACTIONS: { nct_label: { create: 'nct_label.create', rename: 'nct_label.rename', merge: 'nct_label.merge', delete: 'nct_label.delete', undo: 'nct_label.undo' } },
}))
vi.mock('../load-label-options', () => ({ loadNctLabelOptions: () => loadOptions() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (...a: unknown[]) => Promise.resolve(rpc(...a)),
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve(head()) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    clientMade()
    return {
    from: (table: string) => ({
      select: (_cols: string, _opts?: unknown) => {
        if (table === 'non_conforming_tags') return { eq: (_c: string, id: string) => { ops.push(['count', id]); return Promise.resolve(tagCount()) } }
        return Object.assign(Promise.resolve(candidates()), { eq: () => ({ maybeSingle: () => Promise.resolve(preRead()) }) })
      },
      insert: (v: unknown) => { ops.push(['insert', v]); return { select: () => ({ single: () => Promise.resolve(writeResult()) }) } },
      update: (v: unknown) => ({ eq: (_c: string, id: string) => {
        ops.push(['update', v, id])
        const r = writeResult()
        return { select: () => Promise.resolve(r.error ? r : { error: null, data: updatedRows() }) }
      } }),
      delete: () => ({ eq: (_c: string, id: string) => { ops.push(['delete', id]); return Promise.resolve(writeResult()) } }),
    }),
    }
  },
}))

import {
  createLabelInline, renameLabelInline, deleteLabelInline, undoNctLabelChange, fetchNctLabelChanges, fetchNctLabelOptions,
} from '../actions'
import { NCT_LABEL_LOCKED_MESSAGE } from '../label-errors'
import { LOCK_TIMEOUT_MESSAGE, UNDO_CHECK_FAILED } from '@/lib/option-lists/undo-core'

const row = (o: Partial<{ id: string; label: string; active: boolean; system_key: string | null; sort_order: number }> = {}) =>
  ({ id: 'a', label: 'Late', active: true, system_key: null, sort_order: 0, ...o })
const RELOAD = 'That label was already changed or removed — reload the page.'
const GENERIC = 'Couldn’t save the label — try again.'
const NOT_ACTIVE = { ok: false, error: 'Your account is not active.' }

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  ops.length = 0
  requireAdmin.mockReset().mockResolvedValue(undefined)
  requireSectionEdit.mockReset().mockResolvedValue({ ok: true })
  isActive.mockReset().mockResolvedValue(true)
  authUser.mockReset().mockResolvedValue({ id: 'u1' })
  rate.mockReset().mockResolvedValue({ allowed: true })
  rpc.mockReset(); head.mockReset(); loadOptions.mockReset()
  candidates.mockReset().mockReturnValue({ data: [row({ id: 'a', label: 'Late' }), row({ id: 'b', label: 'Tardy', sort_order: 4 })], error: null })
  preRead.mockReset().mockReturnValue({ data: { label: 'Late' }, error: null })
  writeResult.mockReset().mockReturnValue({ error: null, data: { id: 'new-1' } })
  updatedRows.mockReset().mockReturnValue([{ id: 'a' }])
  tagCount.mockReset().mockReturnValue({ count: 3, error: null })
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errSpy.mockRestore())

describe('createLabelInline', () => {
  it('inserts the normalised label with sort_order 0 and logs nct_label.create (case 1)', async () => {
    candidates.mockReturnValue({ data: [], error: null })
    expect(await createLabelInline('  Late ')).toEqual({ ok: true, option: { id: 'new-1', label: 'Late', count: 0, sortOrder: 0 }, created: true, viaAlias: false })
    expect(ops).toEqual([['insert', { label: 'Late', sort_order: 0 }]])
    expect(audit).toHaveBeenCalledWith({ action: 'nct_label.create', resourceType: 'nct_label', resourceId: 'new-1', metadata: { label: 'Late' } })
  })

  it('an ACTIVE case/space-insensitive match is returned, not inserted (case 2)', async () => {
    candidates.mockReturnValue({ data: [row({ id: 'a', label: 'Late', sort_order: 7 })], error: null })
    expect(await createLabelInline('  lATE ')).toEqual({ ok: true, option: { id: 'a', label: 'Late', count: 0, sortOrder: 7 }, created: false, viaAlias: false })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('an existing KEYED match comes back locked, so a stale list cannot offer Rename on it', async () => {
    candidates.mockReturnValue({ data: [row({ id: 'k', label: 'Incomplete', system_key: 'demand_incomplete' })], error: null })
    expect(await createLabelInline('incomplete')).toMatchObject({ ok: true, created: false, option: { id: 'k', locked: true } })
  })

  it('an INACTIVE match is refused with the turned-off copy and nothing is inserted (case 3)', async () => {
    candidates.mockReturnValue({ data: [row({ id: 'a', label: 'Late', active: false })], error: null })
    expect(await createLabelInline('late')).toEqual({ ok: false, error: '“Late” exists but is turned off — turn it back on under Labels.' })
    expect(ops).toEqual([])
  })

  it('loses a race (23505): re-selects the winner and returns it with created:false (case 4)', async () => {
    candidates.mockReturnValueOnce({ data: [], error: null }).mockReturnValueOnce({ data: [row({ id: 'w', label: 'Late', sort_order: 2 })], error: null })
    writeResult.mockReturnValue({ error: { code: '23505', message: 'duplicate key' } })
    expect(await createLabelInline('Late')).toEqual({ ok: true, option: { id: 'w', label: 'Late', count: 0, sortOrder: 2 }, created: false, viaAlias: false })
    expect(audit).not.toHaveBeenCalled()
  })

  it('a 23505 whose winner turns out to be INACTIVE is refused with the turned-off copy', async () => {
    candidates.mockReturnValueOnce({ data: [], error: null }).mockReturnValueOnce({ data: [row({ id: 'w', label: 'Late', active: false })], error: null })
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await createLabelInline('Late')).toEqual({ ok: false, error: '“Late” exists but is turned off — turn it back on under Labels.' })
  })

  it('a 23505 with no row to find afterwards falls back to the duplicate copy', async () => {
    candidates.mockReturnValue({ data: [], error: null })
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await createLabelInline('Late')).toEqual({ ok: false, error: 'A label with that name already exists.' })
  })

  it('validates: empty and 301-code-point labels are refused before any read', async () => {
    expect(await createLabelInline('   ')).toEqual({ ok: false, error: 'Enter a name.' })
    expect(await createLabelInline('😀'.repeat(301))).toEqual({ ok: false, error: 'Keep it to 300 characters or fewer.' })
    expect(candidates).not.toHaveBeenCalled()
    expect(ops).toEqual([])
  })

  it('an unmapped database error shows generic copy and logs the raw error (B)', async () => {
    const raw = { code: '57014', message: 'canceling statement due to statement timeout' }
    candidates.mockReturnValue({ data: [], error: null })
    writeResult.mockReturnValue({ error: raw })
    expect(await createLabelInline('Late')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })

  it('a failed candidate read is generic copy + logged, and nothing is inserted', async () => {
    const raw = { code: '08006', message: 'connection reset' }
    candidates.mockReturnValue({ data: null, error: raw })
    expect(await createLabelInline('Late')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '08006' })
    expect(ops).toEqual([])
  })
})

describe('renameLabelInline', () => {
  it('renaming onto another active label merges through nct_label_merge on the ADMIN client (case 5)', async () => {
    rpc.mockReturnValue({ data: { moved: 5, change_id: 41 }, error: null })
    expect(await renameLabelInline('a', 'tardy')).toEqual({
      ok: true, option: { id: 'b', label: 'Tardy', sortOrder: 4 }, merged: true, from: 'Late', affected: 5, changeId: 41,
    })
    expect(rpc).toHaveBeenCalledWith('nct_label_merge', { p_source: 'a', p_target: 'b', p_actor: 'u1' })
    expect(ops).toEqual([])    // no session-client write: the RPC does it all
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'nct_label.merge', resourceId: 'b', metadata: { from: 'Late', to: 'Tardy', source_id: 'a', target_id: 'b', moved: 5 },
    }))
  })

  it('a target turned off after the read: the RPC raises merge_target_inactive, shown as the turned-off copy, nothing audited', async () => {
    rpc.mockReturnValue({ data: null, error: { code: 'P0001', message: 'merge_target_inactive' } })
    expect(await renameLabelInline('a', 'tardy')).toEqual({ ok: false, error: '“Tardy” exists but is turned off — turn it back on under Labels.' })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(audit).not.toHaveBeenCalled()
  })

  it('a merge INTO a keyed label succeeds, and the result says it is locked', async () => {
    candidates.mockReturnValue({ data: [row({ id: 'a', label: 'Late' }), row({ id: 'k', label: 'Incomplete', system_key: 'demand_incomplete' })], error: null })
    rpc.mockReturnValue({ data: { moved: 1, change_id: 9 }, error: null })
    expect(await renameLabelInline('a', 'Incomplete')).toMatchObject({ ok: true, merged: true, option: { id: 'k', label: 'Incomplete', locked: true } })
  })

  it('a rename with no match updates ONLY the label on the session client, reports the tag count, logs rename (case 6, 12)', async () => {
    expect(await renameLabelInline('a', '  Very   late ')).toEqual({
      ok: true, option: { id: 'a', label: 'Very late', sortOrder: 0 }, merged: false, from: 'Late', affected: 3, changeId: null,
    })
    expect(ops).toEqual([['update', { label: 'Very late' }, 'a'], ['count', 'a']])
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'nct_label.rename', resourceId: 'a', metadata: { from: 'Late', to: 'Very late' } }))
  })

  it('a case-only rename of the label itself is a plain rename, not a merge into itself', async () => {
    expect(await renameLabelInline('a', 'LATE')).toMatchObject({ ok: true, merged: false, option: { label: 'LATE' } })
    expect(ops[0]).toEqual(['update', { label: 'LATE' }, 'a'])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('renaming a keyed label returns the locked message and writes nothing (case 7)', async () => {
    candidates.mockReturnValue({ data: [row({ id: 'k', label: 'Incomplete', system_key: 'demand_incomplete' })], error: null })
    expect(await renameLabelInline('k', 'Something else')).toEqual({ ok: false, error: NCT_LABEL_LOCKED_MESSAGE })
    expect(ops).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('the trigger backs the check up: a nct_label_locked error from the update maps to the same message (case 7)', async () => {
    writeResult.mockReturnValue({ error: { code: 'P0001', message: 'nct_label_locked' } })
    expect(await renameLabelInline('a', 'Very late')).toEqual({ ok: false, error: NCT_LABEL_LOCKED_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })

  it('merging a keyed label AWAY maps the RPC error nct_label_locked (case 8)', async () => {
    rpc.mockReturnValue({ data: null, error: { code: 'P0001', message: 'nct_label_locked' } })
    expect(await renameLabelInline('a', 'Tardy')).toEqual({ ok: false, error: NCT_LABEL_LOCKED_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })

  it('rename into an INACTIVE label is refused: no update, no RPC (rev2-A)', async () => {
    candidates.mockReturnValue({ data: [row({ id: 'a', label: 'Late' }), row({ id: 'b', label: 'Tardy', active: false })], error: null })
    expect(await renameLabelInline('a', 'tardy')).toEqual({ ok: false, error: '“Tardy” exists but is turned off — turn it back on under Labels.' })
    expect(ops).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('a source that no longer exists says to reload, with no write (rev2-B)', async () => {
    expect(await renameLabelInline('gone', 'Whatever')).toEqual({ ok: false, error: RELOAD })
    expect(ops).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a rename to its own current text is a no-op: no write, no audit', async () => {
    expect(await renameLabelInline('a', ' Late ')).toMatchObject({ ok: true, merged: false, affected: 0, changeId: null })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('a plain rename whose update matched no row (removed in between) says to reload: no audit, no count', async () => {
    updatedRows.mockReturnValue([])
    expect(await renameLabelInline('a', 'Very late')).toEqual({ ok: false, error: RELOAD })
    expect(ops).toEqual([['update', expect.anything(), 'a']])
    expect(tagCount).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('a duplicate on the plain update maps to the duplicate copy', async () => {
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await renameLabelInline('a', 'Very late')).toEqual({ ok: false, error: 'A label with that name already exists.' })
  })

  it('a failed tag count does not fail the rename: affected falls back to 0 and the error is logged', async () => {
    const raw = { code: '57014', message: 'boom' }
    tagCount.mockReturnValue({ count: null, error: raw })
    expect(await renameLabelInline('a', 'Very late')).toMatchObject({ ok: true, affected: 0 })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })

  // ── rev2-B / amendment A: every merge-RPC error is mapped, none writes an audit row ──
  it.each([
    ['55P03 lock timeout', { code: '55P03', message: 'canceling statement due to lock timeout' }, LOCK_TIMEOUT_MESSAGE],
    ['option_not_found (P0002)', { code: 'P0002', message: 'option_not_found' }, RELOAD],
  ])('merge RPC %s is mapped and writes no audit row', async (_n, error, copy) => {
    rpc.mockReturnValue({ data: null, error })
    expect(await renameLabelInline('a', 'Tardy')).toEqual({ ok: false, error: copy })
    expect(audit).not.toHaveBeenCalled()
  })

  it('merge RPC merge_same_row (22023) is treated as a plain no-op rename', async () => {
    rpc.mockReturnValue({ data: null, error: { code: '22023', message: 'merge_same_row' } })
    expect(await renameLabelInline('a', 'Tardy')).toEqual({ ok: true, option: { id: 'a', label: 'Late', sortOrder: 0 }, merged: false, from: 'Late', affected: 0, changeId: null })
    expect(audit).not.toHaveBeenCalled()
  })

  it('an unknown merge RPC error is generic copy and the raw error is logged', async () => {
    const raw = { code: 'XX000', message: 'internal: relation foo' }
    rpc.mockReturnValue({ data: null, error: raw })
    expect(await renameLabelInline('a', 'Tardy')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: 'XX000' })
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('deleteLabelInline', () => {
  it('a label with tags: the FK refuses, the tags are counted, and the result says deleted:false (case 9)', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    expect(await deleteLabelInline('a')).toEqual({ ok: true, deleted: false, usage: 3 })
    expect(ops).toEqual([['delete', 'a'], ['count', 'a']])   // attempted FIRST: no count-then-delete window
    expect(audit).not.toHaveBeenCalled()
  })

  it('an unused label is deleted, logged, and not journalled (case 10, 12)', async () => {
    expect(await deleteLabelInline('a')).toEqual({ ok: true, deleted: true, changeId: null })
    expect(ops).toEqual([['delete', 'a']])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'nct_label.delete', resourceId: 'a', metadata: { label: 'Late' } }))
  })

  it('a keyed label: the trigger error maps to the locked message', async () => {
    writeResult.mockReturnValue({ error: { code: 'P0001', message: 'nct_label_locked' } })
    expect(await deleteLabelInline('a')).toEqual({ ok: false, error: NCT_LABEL_LOCKED_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })

  it('an id that no longer exists says to reload and deletes nothing', async () => {
    preRead.mockReturnValue({ data: null, error: null })
    expect(await deleteLabelInline('gone')).toEqual({ ok: false, error: RELOAD })
    expect(ops).toEqual([])
  })

  it('FK error but a zero or unreadable count: the Disable-it copy, not a "0 tags" block', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    tagCount.mockReturnValue({ count: 0, error: null })
    expect(await deleteLabelInline('a')).toEqual({ ok: false, error: 'Cannot delete: tags reference this label. Disable it instead.' })
    tagCount.mockReturnValue({ count: null, error: { message: 'x' } })
    expect(await deleteLabelInline('a')).toEqual({ ok: false, error: 'Cannot delete: tags reference this label. Disable it instead.' })
  })

  it('an unmapped database error is generic copy + logged raw', async () => {
    const raw = { code: '57014', message: 'timeout' }
    writeResult.mockReturnValue({ error: raw })
    expect(await deleteLabelInline('a')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })

  it('an unreadable pre-read still deletes but logs NO audit row', async () => {
    preRead.mockReturnValue({ data: null, error: { message: 'reset' } })
    expect(await deleteLabelInline('a')).toEqual({ ok: true, deleted: true, changeId: null })
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('the gate (case 11, rev2-C)', () => {
  const writes: Array<[string, () => Promise<unknown>]> = [
    ['createLabelInline', () => createLabelInline('Late')],
    ['renameLabelInline', () => renameLabelInline('a', 'Very late')],
    ['deleteLabelInline', () => deleteLabelInline('a')],
    ['undoNctLabelChange', () => undoNctLabelChange(5)],
  ]
  const reads: Array<[string, () => Promise<unknown>]> = [
    ['fetchNctLabelChanges', () => fetchNctLabelChanges()],
    ['fetchNctLabelOptions', () => fetchNctLabelOptions()],
  ]
  const all = [...writes, ...reads]
  // Everything a gated-out action must not reach: session writes/counts, RPCs, the journal read, the candidate read,
  // the delete pre-read (readLabel), the options loader, and even opening a session client.
  const touched = () => ops.length + rpc.mock.calls.length + head.mock.calls.length + candidates.mock.calls.length + preRead.mock.calls.length + loadOptions.mock.calls.length + clientMade.mock.calls.length

  it.each(all)('%s: a read-only classification gets the denial copy and touches nothing', async (_n, call) => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await call()).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(touched()).toBe(0)
  })

  it.each(all)('%s: a pending account that still holds the roles is refused', async (_n, call) => {
    isActive.mockResolvedValue(false)
    expect(await call()).toEqual(NOT_ACTIVE)
    expect(touched()).toBe(0)
  })

  it.each(all)('%s: a non-admin is refused (requireAdmin throws) and nothing is touched', async (_n, call) => {
    requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await call()).toEqual({ ok: false, error: 'Forbidden: admin role required' })
    expect(touched()).toBe(0)
  })

  it.each(writes)('%s: a denied rate limit is a refusal with no write', async (_n, call) => {
    rate.mockResolvedValue({ allowed: false })
    expect(await call()).toEqual({ ok: false, error: 'slow down (default_server_action)' })
    expect(rate).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1' })
    expect(touched()).toBe(0)
  })

  it.each(reads)('%s: reads are not charged against the rate limit', async (_n, call) => {
    rpc.mockReturnValue({ data: [], error: null })
    loadOptions.mockResolvedValue({ options: [], degraded: false })
    await call()
    expect(rate).not.toHaveBeenCalled()
  })

  it('an unexpected throw is generic copy + logged raw, never the exception text', async () => {
    const boom = new Error('connect ECONNREFUSED 10.0.0.1:5432')
    candidates.mockImplementation(() => { throw boom })
    expect(await createLabelInline('Late')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith('[nct-labels] inline action failed', expect.objectContaining({ error: boom }))
  })

  it('a NEXT_REDIRECT is rethrown, not swallowed', async () => {
    requireAdmin.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login' }))
    await expect(createLabelInline('Late')).rejects.toThrow('NEXT_REDIRECT')
  })
})

describe('undoNctLabelChange (case 13)', () => {
  const undone = { restored: { non_conforming_tags: 2 }, restored_ids: { non_conforming_tags: ['t1', 't2'] }, skipped: [], action: 'merge', option_id: 'b', source_id: 'a', from_label: 'Late', to_label: 'Tardy' }

  it('undoes an nct_label change with the actor, maps the outcome and logs nct_label.undo', async () => {
    head.mockReturnValue({ data: { list_key: 'nct_label', action: 'merge' }, error: null })
    rpc.mockReturnValue({ data: undone, error: null })
    expect(await undoNctLabelChange(41)).toEqual({
      ok: true, action: 'merge', fromLabel: 'Late', toLabel: 'Tardy', optionId: 'b', sourceId: 'a', restored: 2, skipped: 0, restoredIds: { non_conforming_tags: ['t1', 't2'] },
    })
    expect(rpc).toHaveBeenCalledWith('option_list_undo', { p_change_id: 41, p_actor: 'u1' })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'nct_label.undo', resourceType: 'option_list_change', resourceId: '41' }))
  })

  it.each(['store_type', 'city'])('a change whose journal row is %s is refused as not found, with NO undo RPC', async (listKey) => {
    head.mockReturnValue({ data: { list_key: listKey, action: 'merge' }, error: null })
    expect(await undoNctLabelChange(41)).toEqual({ ok: false, error: 'That change no longer exists — reload the page.' })
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('no such change is the same not-found refusal', async () => {
    head.mockReturnValue({ data: null, error: null })
    expect(await undoNctLabelChange(41)).toEqual({ ok: false, error: 'That change no longer exists — reload the page.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a failed journal read is retryable and distinct from not-found', async () => {
    head.mockReturnValue({ data: null, error: { message: 'reset' } })
    expect(await undoNctLabelChange(41)).toEqual({ ok: false, error: UNDO_CHECK_FAILED })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an undo that hits the list lock timeout says so and writes no audit row (A)', async () => {
    head.mockReturnValue({ data: { list_key: 'nct_label', action: 'merge' }, error: null })
    rpc.mockReturnValue({ data: null, error: { code: '55P03', message: 'lock timeout' } })
    expect(await undoNctLabelChange(41)).toEqual({ ok: false, error: LOCK_TIMEOUT_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('fetchNctLabelChanges / fetchNctLabelOptions (case 14)', () => {
  it('reads the history of the nct_label list', async () => {
    rpc.mockReturnValue({ data: [{ id: 41, action: 'merge', from_label: 'Late', to_label: 'Tardy', actor_name: 'A', total_affected: 5, created_at: '2026-10-08T01:00:00Z', undone_at: null, undone_by_name: null, undo_of: null, blocked_by: null }], error: null })
    const r = await fetchNctLabelChanges()
    expect(rpc).toHaveBeenCalledWith('option_list_recent_changes', { p_list_key: 'nct_label', p_limit: 20 })
    expect(r).toMatchObject({ ok: true, changes: [{ id: 41, action: 'merge', fromLabel: 'Late', toLabel: 'Tardy', totalAffected: 5 }] })
  })

  it('a failed history read is a retryable message, not the database text', async () => {
    rpc.mockReturnValue({ data: null, error: { code: '42501', message: 'relation x' } })
    expect(await fetchNctLabelChanges()).toEqual({ ok: false, error: 'Couldn’t load the recent changes — try again.' })
    // the RPC's code survives the wrapping error; its message does not reach the log
    expect(errSpy).toHaveBeenCalledWith('[nct-labels] fetchNctLabelChanges failed', { code: '42501' })
  })

  it('fetchNctLabelOptions returns the loader\'s options (the reload after an undo)', async () => {
    const options = [{ id: 'a', label: 'Late', count: 1, sortOrder: 0 }]
    loadOptions.mockResolvedValue({ options, degraded: false })
    expect(await fetchNctLabelOptions()).toEqual({ ok: true, options })
  })

  it('a degraded loader is an error, never an empty list that looks real', async () => {
    loadOptions.mockResolvedValue({ options: [], degraded: true })
    expect(await fetchNctLabelOptions()).toEqual({ ok: false, error: 'Couldn’t load the labels — try again.' })
  })
})
