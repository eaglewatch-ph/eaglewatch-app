import { beforeEach, describe, expect, it, vi } from 'vitest'

const UNAVAILABLE = "Couldn't check your account — try again."

type Call = { client: 'user' | 'admin'; table?: string; op: string; args: unknown[] }
const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  rate: vi.fn(),
  audit: vi.fn(async () => undefined),
  revalidatePath: vi.fn(),
  detachments: [] as Record<string, unknown>[],
  rpcResult: { data: [] as unknown[], error: null as { message: string } | null },
  activeResult: { data: true as unknown, error: null as { message: string } | null },
  activeThrows: false,
  deleteResult: { data: [] as unknown[], error: null as { message: string } | null },
  calls: [] as Call[],
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: mocks.rate, rateLimitError: vi.fn(() => new Error('Too many requests')) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { duplicate_dismiss: 'detachment.duplicate_dismiss', duplicate_undismiss: 'detachment.duplicate_undismiss' } },
}))

function fakeClient(client: 'user' | 'admin') {
  return {
    rpc: async (fn: string, args?: unknown) => {
      mocks.calls.push({ client, op: 'rpc', args: args === undefined ? [fn] : [fn, args] })
      if (fn === 'is_active_user' && mocks.activeThrows) throw new Error('rpc rejected')
      return fn === 'is_active_user' ? mocks.activeResult : mocks.rpcResult
    },
    from(table: string) {
      let isDelete = false
      const q: Record<string, unknown> = {}
      const rec = (op: string) => (...args: unknown[]) => { mocks.calls.push({ client, table, op, args }); if (op === 'delete') isDelete = true; return q }
      for (const m of ['select', 'eq', 'in', 'delete', 'insert', 'update', 'upsert']) q[m] = rec(m)
      q.then = (resolve: (v: unknown) => unknown) =>
        resolve(isDelete ? mocks.deleteResult : { data: table === 'detachments' ? mocks.detachments : [], error: null })
      return q
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient('user') }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient('admin') }))

import { dismissDuplicatePair, undismissDuplicatePair } from '../actions'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const det = (id: string, name: string) => ({ id, name, status: 'single_post', city: null, client_id: 'eton', latitude: null, longitude: null })
const STALE = 'A store was renamed or changed since this page loaded. Refresh and try again.'
const NAMES = { a: 'Store 126', b: 'Store 126 Complex' } // as displayed for A, B
const DISMISSED_AT = '2026-10-08T16:30:00.123456+00:00' // as PostgREST returns it; passed through unchanged
const SWAPPED = { a: 'Store 126 Complex', b: 'Store 126' } // as displayed for B, A
const writes = () => mocks.calls.filter((c) => c.client === 'admin')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.detachments = [det(A, 'Store 126'), det(B, 'Store 126 Complex')]
  mocks.rpcResult = { data: [{ detachment_a_id: A }], error: null }
  mocks.activeResult = { data: true, error: null }
  mocks.activeThrows = false
  mocks.deleteResult = { data: [], error: null }
  mocks.calls = []
  mocks.gate.mockResolvedValue({ ok: true, access: { userId: 'admin-1' } })
  mocks.rate.mockResolvedValue({ allowed: true })
})

describe('dismissDuplicatePair', () => {
  it('refuses when the Clients-edit gate denies, writing nothing', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients' })
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: 'No edit access to Clients.' })
    expect(mocks.gate).toHaveBeenCalledWith('clients', expect.any(String))
    expect(mocks.calls).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses an inactive account (live is_active_user false), writing nothing', async () => {
    mocks.activeResult = { data: false, error: null }
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: 'Your account is not active.' })
    expect(mocks.calls.find((c) => c.client === 'user' && c.op === 'rpc')?.args).toEqual(['is_active_user'])
    expect(writes()).toEqual([])
  })
  it('fails closed when the active check errors', async () => {
    mocks.activeResult = { data: null, error: { message: 'network' } }
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: UNAVAILABLE })
    expect(writes()).toEqual([])
  })
  it('maps a stale_snapshot refusal to a refresh message, without auditing', async () => {
    mocks.rpcResult = { data: [], error: { message: 'stale_snapshot: a store was renamed or changed since the page loaded' } }
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    expect(writes().map((c) => c.args[0])).toEqual(['dismiss_duplicate_pair'])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses when rate-limited, with the limiter message, writing nothing', async () => {
    mocks.rate.mockResolvedValueOnce({ allowed: false })
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: 'Too many requests' })
    expect(mocks.rate).toHaveBeenCalledWith('default_server_action', 'user:admin-1', expect.objectContaining({ userId: 'admin-1' }))
    expect(writes()).toEqual([])
  })
  it('fails closed when the active check THROWS, writing nothing', async () => {
    mocks.activeThrows = true
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: UNAVAILABLE })
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('treats upper-case ids exactly like lower-case ones', async () => {
    expect(await dismissDuplicatePair({ aId: B.toUpperCase(), bId: A.toUpperCase(), expectedNames: SWAPPED, note: 'n' })).toEqual({ ok: true })
    expect(writes()).toEqual([{ client: 'admin', op: 'rpc', args: ['dismiss_duplicate_pair', {
      p_a: A, p_b: B, p_name_a: 'Store 126', p_name_b: 'Store 126 Complex', p_note: 'n', p_by: 'admin-1',
    }] }])
    expect(mocks.calls.find((c) => c.client === 'user' && c.op === 'in')?.args).toEqual(['id', [A, B]])
  })
  it('a store renamed after the page loaded: stale message, no RPC call, no audit', async () => {
    mocks.detachments = [det(A, 'Store 126'), det(B, 'Store 126 Complex Annex')]
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
    mocks.detachments = [det(A, 'Store 126 Mall'), det(B, 'Store 126 Complex')]
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    expect(writes()).toEqual([])
  })
  it('swapped ids with swapped names pass; swapped ids with names in the WRONG order are stale', async () => {
    expect(await dismissDuplicatePair({ aId: B, bId: A, expectedNames: SWAPPED })).toEqual({ ok: true })
    expect(writes()).toHaveLength(1)
    mocks.calls = []
    mocks.audit.mockClear()
    expect(await dismissDuplicatePair({ aId: B, bId: A, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('upper-case swapped ids keep each expected name with its id', async () => {
    expect(await dismissDuplicatePair({ aId: B.toUpperCase(), bId: A.toUpperCase(), expectedNames: SWAPPED })).toEqual({ ok: true })
    expect(await dismissDuplicatePair({ aId: B.toUpperCase(), bId: A.toUpperCase(), expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
  })
  it.each([
    ['missing', undefined],
    ['null', null],
    ['non-object', 'Store 126'],
    ['non-string name', { a: 1, b: 'Store 126 Complex' }],
    ['empty name', { a: '', b: 'Store 126 Complex' }],
  ])('refuses malformed expectedNames (%s) before any DB call', async (_label, bad) => {
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: bad as never })).toEqual({ ok: false, error: 'Invalid store.' })
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: bad as never, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: 'Invalid store.' })
    expect(mocks.calls.filter((c) => c.op !== 'rpc')).toEqual([])
    expect(writes()).toEqual([])
  })
  it('accepts a long name (no length cap) when it matches the live store', async () => {
    const long = 'Store 126' + ' Complex'.repeat(40) // 332 chars, still "same name plus extra words"
    mocks.detachments = [det(A, long), det(B, 'Store 126')]
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: { a: long, b: 'Store 126' } })).toEqual({ ok: true })
  })
  it('refuses non-uuid ids and over-long notes', async () => {
    expect(await dismissDuplicatePair({ aId: 'x', bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: 'Invalid store.' })
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, note: 'x'.repeat(501) })).toEqual({ ok: false, error: 'Note is too long (500 characters max).' })
    expect(writes()).toEqual([])
  })
  it('refuses a pair that is no longer flagged, writing nothing', async () => {
    mocks.detachments = [det(A, 'Store 126'), det(B, 'Planet Sports Cebu')]
    expect((await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).ok).toBe(false)
    expect(writes()).toEqual([])
  })
  it('writes once through the service-role RPC with canonical ids, server-read names and the gated user — even when ids arrive reversed', async () => {
    expect(await dismissDuplicatePair({ aId: B, bId: A, expectedNames: SWAPPED, note: '  separate site  ' })).toEqual({ ok: true })
    expect(writes()).toEqual([{ client: 'admin', op: 'rpc', args: ['dismiss_duplicate_pair', {
      p_a: A, p_b: B, p_name_a: 'Store 126', p_name_b: 'Store 126 Complex', p_note: 'separate site', p_by: 'admin-1',
    }] }])
    expect(mocks.calls.find((c) => c.client === 'user' && c.op === 'in')?.args).toEqual(['id', [A, B]])
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'detachment.duplicate_dismiss', resourceType: 'detachment', resourceId: A,
      metadata: { a_id: A, b_id: B, name_a: 'Store 126', name_b: 'Store 126 Complex', note: 'separate site', reason: 'Very similar name' },
    })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('a pair already dismissed under the current names is a no-op success: nothing audited', async () => {
    mocks.rpcResult = { data: [], error: null }
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: true, alreadyDismissed: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('surfaces an RPC error without auditing', async () => {
    mocks.rpcResult = { data: [], error: { message: 'boom' } }
    expect(await dismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES })).toEqual({ ok: false, error: 'Could not save. Please try again.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})

describe('undismissDuplicatePair', () => {
  it('refuses when the gate denies, writing nothing', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients' })
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: 'No edit access to Clients.' })
    expect(writes()).toEqual([])
  })
  it('deletes exactly that pair (both predicates, canonical order) via the service role and audits the removed snapshot', async () => {
    mocks.deleteResult = { data: [{ name_a: 'Store 126', name_b: 'Store 126 Complex', note: 'separate site' }], error: null }
    expect(await undismissDuplicatePair({ aId: B, bId: A, expectedNames: SWAPPED, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: true })
    const ops = writes().filter((c) => c.table === 'detachment_duplicate_dismissals').map((c) => [c.op, ...c.args])
    expect(ops).toEqual([
      ['delete'],
      ['eq', 'detachment_a_id', A],
      ['eq', 'detachment_b_id', B],
      ['eq', 'name_a', 'Store 126'],
      ['eq', 'name_b', 'Store 126 Complex'],
      ['eq', 'dismissed_at', DISMISSED_AT],
      ['select', 'name_a, name_b, note'],
    ])
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'detachment.duplicate_undismiss', resourceType: 'detachment', resourceId: A,
      metadata: { a_id: A, b_id: B, name_a: 'Store 126', name_b: 'Store 126 Complex', note: 'separate site' },
    })
  })
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a date', 'yesterday'],
    ['non-string', 12345],
  ])('refuses a malformed expectedDismissedAt (%s) before any DB call', async (_label, bad) => {
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: bad as never })).toEqual({ ok: false, error: 'Invalid store.' })
    expect(mocks.calls.filter((c) => c.op !== 'rpc')).toEqual([])
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('a stale Undo (same names, newer dismissed_at) is pinned by the dismissed_at predicate and deletes nothing', async () => {
    // Admin A saw revision R1; admin B undid + re-dismissed (R2, same names). The DB row now has R2, so
    // the delete pinned to R1 matches 0 rows.
    mocks.deleteResult = { data: [], error: null }
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: '2026-10-08T01:00:00+00:00' })).toEqual({ ok: true, alreadyUndone: true })
    const ops = writes().filter((c) => c.table === 'detachment_duplicate_dismissals').map((c) => [c.op, ...c.args])
    expect(ops).toContainEqual(['eq', 'dismissed_at', '2026-10-08T01:00:00+00:00'])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses an inactive account, deleting nothing', async () => {
    mocks.activeResult = { data: false, error: null }
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: 'Your account is not active.' })
    expect(writes()).toEqual([])
  })
  it('refuses non-uuid ids without any DB call', async () => {
    expect(await undismissDuplicatePair({ aId: 'x', bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: 'Invalid store.' })
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses when rate-limited, deleting nothing', async () => {
    mocks.rate.mockResolvedValueOnce({ allowed: false })
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: 'Too many requests' })
    expect(mocks.rate).toHaveBeenCalledWith('default_server_action', 'user:admin-1', expect.objectContaining({ userId: 'admin-1' }))
    expect(writes()).toEqual([])
  })
  it('fails closed when the active check errors or throws, deleting nothing', async () => {
    mocks.activeResult = { data: null, error: { message: 'network' } }
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: UNAVAILABLE })
    expect(writes()).toEqual([])
    mocks.activeResult = { data: true, error: null }
    mocks.activeThrows = true
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: UNAVAILABLE })
    expect(writes()).toEqual([])
  })
  it('maps a delete DB error to a short message, without auditing', async () => {
    mocks.deleteResult = { data: null as unknown as unknown[], error: { message: 'boom' } }
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: false, error: 'Could not undo. Please try again.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('treats upper-case ids exactly like lower-case ones', async () => {
    mocks.deleteResult = { data: [{ name_a: 'Store 126', name_b: 'Store 126 Complex', note: null }], error: null }
    expect(await undismissDuplicatePair({ aId: B.toUpperCase(), bId: A.toUpperCase(), expectedNames: SWAPPED, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: true })
    const ops = writes().filter((c) => c.table === 'detachment_duplicate_dismissals').map((c) => [c.op, ...c.args])
    expect(ops).toEqual([['delete'], ['eq', 'detachment_a_id', A], ['eq', 'detachment_b_id', B], ['eq', 'name_a', 'Store 126'], ['eq', 'name_b', 'Store 126 Complex'], ['eq', 'dismissed_at', DISMISSED_AT], ['select', 'name_a, name_b, note']])
  })
  it('Undo with names that no longer match the row: both name predicates sent, nothing deleted, no audit', async () => {
    // The row was re-dismissed under newer names: the displayed ones match nothing.
    mocks.deleteResult = { data: [], error: null }
    const stale = { a: 'Store 126 OLD', b: 'Store 126 Complex OLD' }
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: stale, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: true, alreadyUndone: true })
    const ops = writes().filter((c) => c.table === 'detachment_duplicate_dismissals').map((c) => [c.op, ...c.args])
    expect(ops).toContainEqual(['eq', 'name_a', 'Store 126 OLD'])
    expect(ops).toContainEqual(['eq', 'name_b', 'Store 126 Complex OLD'])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('Undo maps swapped / upper-case ids to the right name predicates', async () => {
    mocks.deleteResult = { data: [{ name_a: 'Store 126', name_b: 'Store 126 Complex', note: null }], error: null }
    await undismissDuplicatePair({ aId: B.toUpperCase(), bId: A.toUpperCase(), expectedNames: SWAPPED, expectedDismissedAt: DISMISSED_AT })
    const ops = writes().filter((c) => c.table === 'detachment_duplicate_dismissals').map((c) => [c.op, ...c.args])
    expect(ops).toEqual([['delete'], ['eq', 'detachment_a_id', A], ['eq', 'detachment_b_id', B], ['eq', 'name_a', 'Store 126'], ['eq', 'name_b', 'Store 126 Complex'], ['eq', 'dismissed_at', DISMISSED_AT], ['select', 'name_a, name_b, note']])
  })
  it('an already-undone pair (nothing deleted) is a no-op success: nothing audited', async () => {
    expect(await undismissDuplicatePair({ aId: A, bId: B, expectedNames: NAMES, expectedDismissedAt: DISMISSED_AT })).toEqual({ ok: true, alreadyUndone: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
