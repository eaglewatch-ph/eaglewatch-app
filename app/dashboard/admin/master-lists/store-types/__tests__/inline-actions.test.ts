import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The store form picker's inline actions (add / rename-or-merge / delete) and the undo + history reads behind it.
// Everything outside the action file is mocked; the session client is a small table-aware fake so the tests can
// see which writes happened (and which did not).
const requireAdmin = vi.fn()
const requireSectionEdit = vi.fn()
const isActive = vi.fn()
const authUser = vi.fn()
const rate = vi.fn()
const audit = vi.fn()
const rpc = vi.fn()                 // admin client rpc(): store_type_merge, option_list_undo, option_list_recent_changes
const head = vi.fn()                // admin client option_list_changes.select(...).eq(...).maybeSingle()
const loadOptions = vi.fn()         // ./load-store-type-options
const clientMade = vi.fn()          // session client: createClient() calls
const ops: Array<[string, ...unknown[]]> = []
const candidates = vi.fn()          // session client: every store type, for matching
const preRead = vi.fn()             // session client: the type's current name (readName)
const writeResult = vi.fn()         // session client: insert / update / delete result
const updatedRows = vi.fn()         // session client: the rows a plain rename's update(...).select('id') returned
const storeCount = vi.fn()          // session client: stores count

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => requireAdmin(), getAuthUser: () => authUser() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: () => isActive() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 5 }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => audit(...a),
  AUDIT_ACTIONS: { store_type: { create: 'store_type.create', rename: 'store_type.rename', merge: 'store_type.merge', delete: 'store_type.delete', undo: 'store_type.undo' } },
}))
vi.mock('../load-store-type-options', () => ({ loadStoreTypeOptions: () => loadOptions() }))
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
        select: (_cols: string, opts?: { head?: boolean }) => {
          if (table === 'stores') return { eq: (_c: string, id: string) => { ops.push(['count', id]); return Promise.resolve(storeCount()) } }
          // store_types: awaited directly (all candidates) or .eq(...).maybeSingle() (the name pre-read)
          void opts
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
  createStoreTypeInline, renameStoreTypeInline, deleteStoreTypeInline, undoStoreTypeChange, fetchStoreTypeChanges, fetchStoreTypeOptions,
} from '../actions'
import { LOCK_TIMEOUT_MESSAGE, UNDO_CHECK_FAILED } from '@/lib/option-lists/undo-core'

const row = (o: Partial<{ id: string; name: string }> = {}) => ({ id: 'a', name: 'Mall', ...o })
const RELOAD = 'That store type was already changed or removed — reload the page.'
const GENERIC = 'Couldn’t save the store type — try again.'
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
  candidates.mockReset().mockReturnValue({ data: [row({ id: 'a', name: 'Mall' }), row({ id: 'b', name: 'Mall Branch' })], error: null })
  preRead.mockReset().mockReturnValue({ data: { name: 'Mall' }, error: null })
  writeResult.mockReset().mockReturnValue({ error: null, data: { id: 'new-1' } })
  updatedRows.mockReset().mockReturnValue([{ id: 'a' }])
  storeCount.mockReset().mockReturnValue({ count: 2, error: null })
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errSpy.mockRestore())

describe('createStoreTypeInline', () => {
  it('inserts { name, client_id: null } with the normalised name, returns the new id and logs store_type.create (case 1)', async () => {
    candidates.mockReturnValue({ data: [], error: null })
    expect(await createStoreTypeInline('  Drive   Thru ')).toEqual({ ok: true, option: { id: 'new-1', label: 'Drive Thru', count: 0 }, created: true, viaAlias: false })
    expect(ops).toEqual([['insert', { name: 'Drive Thru', client_id: null }]])
    expect(audit).toHaveBeenCalledWith({ action: 'store_type.create', resourceType: 'store_type', resourceId: 'new-1', metadata: { name: 'Drive Thru' } })
  })

  it('a case- and space-insensitive duplicate returns the existing type with created:false and inserts nothing (case 2)', async () => {
    expect(await createStoreTypeInline('  mALL  ')).toEqual({ ok: true, option: { id: 'a', label: 'Mall', count: 0 }, created: false, viaAlias: false })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('loses a race (23505): re-selects the winner and returns it with created:false (case 2)', async () => {
    candidates.mockReturnValueOnce({ data: [], error: null }).mockReturnValueOnce({ data: [row({ id: 'w', name: 'Kiosk' })], error: null })
    writeResult.mockReturnValue({ error: { code: '23505', message: 'duplicate key' } })
    expect(await createStoreTypeInline('Kiosk')).toEqual({ ok: true, option: { id: 'w', label: 'Kiosk', count: 0 }, created: false, viaAlias: false })
    expect(audit).not.toHaveBeenCalled()
  })

  it('a 23505 with no row to find afterwards falls back to the duplicate copy', async () => {
    candidates.mockReturnValue({ data: [], error: null })
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await createStoreTypeInline('Kiosk')).toEqual({ ok: false, error: 'A store type with that name already exists.' })
  })

  it('validates: empty and 301-code-point names are refused before any read', async () => {
    expect(await createStoreTypeInline('   ')).toEqual({ ok: false, error: 'Enter a name.' })
    expect(await createStoreTypeInline('😀'.repeat(301))).toEqual({ ok: false, error: 'Keep it to 300 characters or fewer.' })
    expect(candidates).not.toHaveBeenCalled()
    expect(ops).toEqual([])
  })

  it('an unmapped database error shows generic copy and logs the raw error (B)', async () => {
    const raw = { code: '57014', message: 'canceling statement due to statement timeout' }
    candidates.mockReturnValue({ data: [], error: null })
    writeResult.mockReturnValue({ error: raw })
    expect(await createStoreTypeInline('Kiosk')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith('[store-types] write failed', expect.objectContaining({ error: raw }))
  })

  it('a failed candidate read is generic copy + logged, and nothing is inserted', async () => {
    const raw = { message: 'connection reset' }
    candidates.mockReturnValue({ data: null, error: raw })
    expect(await createStoreTypeInline('Kiosk')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), raw)
    expect(ops).toEqual([])
  })
})

describe('renameStoreTypeInline', () => {
  it('a rename with no match updates ONLY name (never client_id), reports the store count, logs rename (case 3)', async () => {
    expect(await renameStoreTypeInline('a', '  Drive   Thru ')).toEqual({
      ok: true, option: { id: 'a', label: 'Drive Thru' }, merged: false, from: 'Mall', affected: 2, changeId: null,
    })
    expect(ops).toEqual([['update', { name: 'Drive Thru' }, 'a'], ['count', 'a']])
    expect(Object.keys((ops[0] as unknown[])[1] as object)).toEqual(['name'])   // exactly { name }: the client link stays
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_type.rename', resourceId: 'a', metadata: { from: 'Mall', to: 'Drive Thru' } }))
  })

  it('a case-only rename of the type itself is a plain rename, not a merge into itself', async () => {
    expect(await renameStoreTypeInline('a', 'MALL')).toMatchObject({ ok: true, merged: false, option: { label: 'MALL' } })
    expect(ops[0]).toEqual(['update', { name: 'MALL' }, 'a'])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('renaming into an existing name merges through store_type_merge on the ADMIN client with p_actor and logs store_type.merge (case 4, 8)', async () => {
    rpc.mockReturnValue({ data: { moved: 5, change_id: '41' }, error: null })
    // The stores the merge moved, read from its journal row: the store form needs to know whether its own is one.
    head.mockReturnValue({ data: { affected_rows: { stores: [{ id: 's1', before: 'a', after: 'b' }, { id: 's2', before: 'a', after: 'b' }] } }, error: null })
    expect(await renameStoreTypeInline('a', 'mall   branch')).toEqual({
      ok: true, option: { id: 'b', label: 'Mall Branch' }, merged: true, from: 'Mall', affected: 5, changeId: 41, movedStoreIds: ['s1', 's2'],
    })
    expect(rpc).toHaveBeenCalledWith('store_type_merge', { p_source: 'a', p_target: 'b', p_actor: 'u1' })
    expect(ops).toEqual([])    // no session-client write: the RPC does it all
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'store_type.merge', resourceId: 'b', metadata: { from: 'Mall', to: 'Mall Branch', source_id: 'a', target_id: 'b', moved: 5 },
    }))
  })

  // The merge is already written: reporting it as failed would be wrong, and guessing that a store moved would let the
  // form write over another person's change.
  it('a merge whose journal row cannot be read still succeeds, names no moved store and logs the error', async () => {
    const raw = { code: '57014', message: 'timeout' }
    rpc.mockReturnValue({ data: { moved: 5, change_id: '41' }, error: null })
    head.mockReturnValue({ data: null, error: raw })
    expect(await renameStoreTypeInline('a', 'Mall Branch')).toMatchObject({ ok: true, merged: true, changeId: 41, movedStoreIds: [] })
    expect(errSpy).toHaveBeenCalledWith('[store-types] could not read which stores the merge moved', { changeId: 41, code: '57014', error: raw })
  })

  it('a source that no longer exists says to reload, with no write', async () => {
    expect(await renameStoreTypeInline('gone', 'Whatever')).toEqual({ ok: false, error: RELOAD })
    expect(ops).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a rename to its own current text is a no-op: no write, no audit', async () => {
    expect(await renameStoreTypeInline('a', ' Mall ')).toMatchObject({ ok: true, merged: false, affected: 0, changeId: null })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('a plain rename whose update matched no row (removed in between) says to reload: no audit, no count', async () => {
    updatedRows.mockReturnValue([])
    expect(await renameStoreTypeInline('a', 'Drive Thru')).toEqual({ ok: false, error: RELOAD })
    expect(ops).toEqual([['update', expect.anything(), 'a']])
    expect(storeCount).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('a duplicate on the plain update maps to the duplicate copy', async () => {
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await renameStoreTypeInline('a', 'Drive Thru')).toEqual({ ok: false, error: 'A store type with that name already exists.' })
    expect(audit).not.toHaveBeenCalled()
  })

  it('a failed store count does not fail the rename: affected falls back to 0 and the error is logged', async () => {
    const raw = { message: 'boom' }
    storeCount.mockReturnValue({ count: null, error: raw })
    expect(await renameStoreTypeInline('a', 'Drive Thru')).toMatchObject({ ok: true, affected: 0 })
    expect(errSpy).toHaveBeenCalledWith(expect.any(String), raw)
  })

  // ── rev2-B / amendment A: every merge-RPC error is mapped, none writes an audit row ──
  it.each([
    ['55P03 lock timeout', { code: '55P03', message: 'canceling statement due to lock timeout' }, LOCK_TIMEOUT_MESSAGE],
    ['option_not_found (P0002)', { code: 'P0002', message: 'option_not_found' }, RELOAD],
  ])('merge RPC %s is mapped and writes no audit row', async (_n, error, copy) => {
    rpc.mockReturnValue({ data: null, error })
    expect(await renameStoreTypeInline('a', 'Mall Branch')).toEqual({ ok: false, error: copy })
    expect(audit).not.toHaveBeenCalled()
  })

  it('merge RPC merge_same_row (22023) is treated as a plain no-op rename', async () => {
    rpc.mockReturnValue({ data: null, error: { code: '22023', message: 'merge_same_row' } })
    expect(await renameStoreTypeInline('a', 'Mall Branch')).toEqual({ ok: true, option: { id: 'a', label: 'Mall' }, merged: false, from: 'Mall', affected: 0, changeId: null })
    expect(audit).not.toHaveBeenCalled()
  })

  it('an unknown merge RPC error is generic copy and the raw error is logged', async () => {
    const raw = { code: 'XX000', message: 'internal: relation foo' }
    rpc.mockReturnValue({ data: null, error: raw })
    expect(await renameStoreTypeInline('a', 'Mall Branch')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith('[store-types] write failed', expect.objectContaining({ error: raw }))
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('deleteStoreTypeInline', () => {
  it('a type used by 2 stores: the FK refuses, the stores are counted, deleted:false with the usage (case 5)', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    expect(await deleteStoreTypeInline('a')).toEqual({ ok: true, deleted: false, usage: 2 })
    expect(ops).toEqual([['delete', 'a'], ['count', 'a']])   // attempted FIRST: no count-then-delete window
    expect(audit).not.toHaveBeenCalled()
  })

  it('an unused type is deleted, logged as store_type.delete, and not journalled (case 6)', async () => {
    expect(await deleteStoreTypeInline('a')).toEqual({ ok: true, deleted: true, changeId: null })
    expect(ops).toEqual([['delete', 'a']])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'store_type.delete', resourceId: 'a', metadata: { name: 'Mall' } }))
  })

  it('an id that no longer exists says to reload and deletes nothing', async () => {
    preRead.mockReturnValue({ data: null, error: null })
    expect(await deleteStoreTypeInline('gone')).toEqual({ ok: false, error: RELOAD })
    expect(ops).toEqual([])
  })

  it('FK error but a zero or unreadable count: the "still used" copy, not a "0 stores" block', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    storeCount.mockReturnValue({ count: 0, error: null })
    expect(await deleteStoreTypeInline('a')).toEqual({ ok: false, error: '“Mall” is still used by stores. Pick another type on those stores first.' })
    storeCount.mockReturnValue({ count: null, error: { message: 'x' } })
    expect(await deleteStoreTypeInline('a')).toEqual({ ok: false, error: '“Mall” is still used by stores. Pick another type on those stores first.' })
  })

  it('an unmapped database error is generic copy + logged raw', async () => {
    const raw = { code: '57014', message: 'timeout' }
    writeResult.mockReturnValue({ error: raw })
    expect(await deleteStoreTypeInline('a')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith('[store-types] write failed', expect.objectContaining({ error: raw }))
  })

  it('an unreadable pre-read still deletes but logs NO audit row', async () => {
    preRead.mockReturnValue({ data: null, error: { message: 'reset' } })
    expect(await deleteStoreTypeInline('a')).toEqual({ ok: true, deleted: true, changeId: null })
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('the gate (case 7, rev2-C)', () => {
  const writes: Array<[string, () => Promise<unknown>]> = [
    ['createStoreTypeInline', () => createStoreTypeInline('Kiosk')],
    ['renameStoreTypeInline', () => renameStoreTypeInline('a', 'Drive Thru')],
    ['deleteStoreTypeInline', () => deleteStoreTypeInline('a')],
    ['undoStoreTypeChange', () => undoStoreTypeChange(5)],
  ]
  const reads: Array<[string, () => Promise<unknown>]> = [
    ['fetchStoreTypeChanges', () => fetchStoreTypeChanges()],
    ['fetchStoreTypeOptions', () => fetchStoreTypeOptions()],
  ]
  const all = [...writes, ...reads]
  // Everything a gated-out action must not reach: session writes/counts, RPCs, the journal read, the candidate read,
  // the delete pre-read (readName), the options loader, and even opening a session client.
  const touched = () => ops.length + rpc.mock.calls.length + head.mock.calls.length + candidates.mock.calls.length + preRead.mock.calls.length + loadOptions.mock.calls.length + clientMade.mock.calls.length

  it.each(all)('%s: a read-only master-lists classification gets the denial copy and touches nothing', async (_n, call) => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await call()).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(requireSectionEdit).toHaveBeenCalledWith('master-lists')
    expect(touched()).toBe(0)
  })

  it.each(all)('%s: a pending account that still holds the roles gets "Your account is not active." and writes nothing', async (_n, call) => {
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
    expect(await createStoreTypeInline('Kiosk')).toEqual({ ok: false, error: GENERIC })
    expect(errSpy).toHaveBeenCalledWith('[store-types] inline action failed', expect.objectContaining({ error: boom }))
  })

  it('a NEXT_REDIRECT is rethrown, not swallowed', async () => {
    requireAdmin.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login' }))
    await expect(createStoreTypeInline('Kiosk')).rejects.toThrow('NEXT_REDIRECT')
  })
})

describe('undoStoreTypeChange (case 9)', () => {
  const undone = { restored: { stores: 2 }, restored_ids: { stores: ['s1', 's2'] }, skipped: [], action: 'merge', option_id: 'b', source_id: 'a', from_label: 'Mall', to_label: 'Mall Branch' }

  it('undoes a store_type change with the actor, maps the outcome and logs store_type.undo', async () => {
    head.mockReturnValue({ data: { list_key: 'store_type', action: 'merge' }, error: null })
    rpc.mockReturnValue({ data: undone, error: null })
    expect(await undoStoreTypeChange(41)).toEqual({
      ok: true, action: 'merge', fromLabel: 'Mall', toLabel: 'Mall Branch', optionId: 'b', sourceId: 'a', restored: 2, skipped: 0, restoredIds: { stores: ['s1', 's2'] },
    })
    expect(rpc).toHaveBeenCalledWith('option_list_undo', { p_change_id: 41, p_actor: 'u1' })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'store_type.undo', resourceType: 'option_list_change', resourceId: '41', metadata: expect.objectContaining({ list: 'store_type' }),
    }))
  })

  it.each(['nct_label', 'city'])('a change whose journal row is %s is refused as not found, with NO undo RPC', async (listKey) => {
    head.mockReturnValue({ data: { list_key: listKey, action: 'merge' }, error: null })
    expect(await undoStoreTypeChange(41)).toEqual({ ok: false, error: 'That change no longer exists — reload the page.' })
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('no such change is the same not-found refusal', async () => {
    head.mockReturnValue({ data: null, error: null })
    expect(await undoStoreTypeChange(41)).toEqual({ ok: false, error: 'That change no longer exists — reload the page.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a failed journal read is retryable and distinct from not-found', async () => {
    head.mockReturnValue({ data: null, error: { message: 'reset' } })
    expect(await undoStoreTypeChange(41)).toEqual({ ok: false, error: UNDO_CHECK_FAILED })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an undo that hits the list lock timeout says so and writes no audit row (A)', async () => {
    head.mockReturnValue({ data: { list_key: 'store_type', action: 'merge' }, error: null })
    rpc.mockReturnValue({ data: null, error: { code: '55P03', message: 'lock timeout' } })
    expect(await undoStoreTypeChange(41)).toEqual({ ok: false, error: LOCK_TIMEOUT_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })
})

describe('fetchStoreTypeChanges / fetchStoreTypeOptions (case 10)', () => {
  it('reads the history of the store_type list', async () => {
    rpc.mockReturnValue({ data: [{ id: 41, action: 'merge', from_label: 'Mall', to_label: 'Mall Branch', actor_name: 'A', total_affected: 5, created_at: '2026-10-08T01:00:00Z', undone_at: null, undone_by_name: null, undo_of: null, blocked_by: null }], error: null })
    const r = await fetchStoreTypeChanges()
    expect(rpc).toHaveBeenCalledWith('option_list_recent_changes', { p_list_key: 'store_type', p_limit: 20 })
    expect(r).toMatchObject({ ok: true, changes: [{ id: 41, action: 'merge', fromLabel: 'Mall', toLabel: 'Mall Branch', totalAffected: 5 }] })
  })

  it('a failed history read is a retryable message, not the database text', async () => {
    rpc.mockReturnValue({ data: null, error: { message: 'relation x' } })
    expect(await fetchStoreTypeChanges()).toEqual({ ok: false, error: 'Couldn’t load the recent changes — try again.' })
  })

  it('fetchStoreTypeOptions returns the loader\'s options (the reload after an undo)', async () => {
    const options = [{ id: 'a', label: 'Mall', count: 1 }]
    loadOptions.mockResolvedValue({ options, degraded: false })
    expect(await fetchStoreTypeOptions()).toEqual({ ok: true, options })
  })

  it('a degraded loader is an error, never an empty list that looks real', async () => {
    loadOptions.mockResolvedValue({ options: [], degraded: true })
    expect(await fetchStoreTypeOptions()).toEqual({ ok: false, error: 'Couldn’t load the store types — try again.' })
  })
})
