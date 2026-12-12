import { beforeEach, describe, expect, it, vi } from 'vitest'

const UNAVAILABLE = "Couldn't check your account — try again."

type Call = { client: 'user' | 'admin'; table?: string; op: string; args: unknown[] }
const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  rate: vi.fn(),
  audit: vi.fn(async () => undefined),
  revalidatePath: vi.fn(),
  detachments: [] as Record<string, unknown>[],
  detachmentsError: null as { message: string } | null,
  rpcResult: { data: [] as unknown[], error: null as { message: string } | null },
  activeResult: { data: true as unknown, error: null as { message: string } | null },
  activeThrows: false,
  deleteResult: { data: [] as unknown[], error: null as { message: string } | null },
  calls: [] as Call[],
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: mocks.rate, rateLimitError: vi.fn(() => new Error('Too many requests')) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-12' }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { grouping_dismiss: 'detachment.grouping_dismiss', grouping_undismiss: 'detachment.grouping_undismiss' } },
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
        resolve(isDelete ? mocks.deleteResult : table === 'detachments' ? { data: mocks.detachments, error: mocks.detachmentsError } : { data: [], error: null })
      return q
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient('user') }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient('admin') }))

import { dismissGroupingPair, undismissGroupingPair } from '../grouping-actions'

const MAIN = '00000000-0000-4000-8000-00000000000a'
const SUB = '00000000-0000-4000-8000-00000000000b'
const det = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, client_id: 'acc', area: 'NCR', status: 'operational', end_date: null, parent_detachment_id: null, is_main_office: false, ...over,
})
const STALE = 'A detachment was renamed or changed since this page loaded. Refresh and try again.'
const NAMES: [string, string] = ['Accenture Cyber Park', 'Accenture Cyber Park ADHOC']
const SEEN_AT = '2026-10-12T01:00:00.123456+00:00'
const writes = () => mocks.calls.filter((c) => c.client === 'admin')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.detachments = [det(MAIN, NAMES[0]), det(SUB, NAMES[1])]
  mocks.detachmentsError = null
  mocks.rpcResult = { data: [{ main_id: MAIN }], error: null }
  mocks.activeResult = { data: true, error: null }
  mocks.activeThrows = false
  mocks.deleteResult = { data: [], error: null }
  mocks.calls = []
  mocks.gate.mockResolvedValue({ ok: true, access: { userId: 'admin-1' } })
  mocks.rate.mockResolvedValue({ allowed: true })
})

describe('dismissGroupingPair', () => {
  it('refuses when the Clients-edit gate denies (with the manage-groupings label), writing nothing', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients' })
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'No edit access to Clients.' })
    expect(mocks.gate).toHaveBeenCalledWith('clients', 'manage main/sub groupings')
    expect(mocks.calls).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses an inactive account, and fails closed when the active check errors or throws', async () => {
    mocks.activeResult = { data: false, error: null }
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'Your account is not active.' })
    mocks.activeResult = { data: null, error: { message: 'network' } }
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: UNAVAILABLE })
    mocks.activeResult = { data: true, error: null }
    mocks.activeThrows = true
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: UNAVAILABLE })
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses when rate-limited, writing nothing', async () => {
    mocks.rate.mockResolvedValueOnce({ allowed: false })
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'Too many requests' })
    expect(mocks.rate).toHaveBeenCalledWith('default_server_action', 'user:admin-1', expect.objectContaining({ userId: 'admin-1' }))
    expect(writes()).toEqual([])
  })
  it('refuses non-uuid ids, equal ids and over-long notes before any DB call', async () => {
    expect(await dismissGroupingPair({ mainId: 'x', subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(await dismissGroupingPair({ mainId: MAIN, subId: MAIN, expectedNames: NAMES })).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES, note: 'x'.repeat(501) })).toEqual({ ok: false, error: 'Note is too long (500 characters max).' })
    expect(mocks.calls.filter((c) => c.op !== 'rpc')).toEqual([])
    expect(writes()).toEqual([])
  })
  it.each([
    ['missing', undefined],
    ['null', null],
    ['not a tuple', 'Accenture'],
    ['one name', ['Accenture Cyber Park']],
    ['non-string name', ['Accenture Cyber Park', 7]],
    ['empty name', ['', 'Accenture Cyber Park ADHOC']],
  ])('refuses malformed expectedNames (%s) before any DB call', async (_label, bad) => {
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: bad as never })).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(mocks.calls.filter((c) => c.op !== 'rpc')).toEqual([])
    expect(writes()).toEqual([])
  })
  it('a detachment renamed after the page loaded: stale message, no RPC, no audit (either side)', async () => {
    mocks.detachments = [det(MAIN, NAMES[0]), det(SUB, 'Accenture Cyber Park Augmentation')]
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    mocks.detachments = [det(MAIN, 'Accenture Cyber Park 2'), det(SUB, NAMES[1])]
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('names are tied to the ids as sent: names in the wrong order are stale', async () => {
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: [NAMES[1], NAMES[0]] })).toEqual({ ok: false, error: STALE })
    expect(writes()).toEqual([])
  })
  it('refuses a pair the matcher no longer suggests (already linked, reversed roles, different area), writing nothing', async () => {
    mocks.detachments = [det(MAIN, NAMES[0]), det(SUB, NAMES[1], { parent_detachment_id: MAIN })]
    expect((await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).ok).toBe(false)
    mocks.detachments = [det(MAIN, NAMES[0]), det(SUB, NAMES[1], { area: 'Luzon' })]
    expect((await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).ok).toBe(false)
    mocks.detachments = [det(MAIN, NAMES[0]), det(SUB, NAMES[1])]
    // swapped ids: the "main" is the ADHOC row, which is not a base
    expect((await dismissGroupingPair({ mainId: SUB, subId: MAIN, expectedNames: [NAMES[1], NAMES[0]] })).ok).toBe(false)
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('a missing row or a failed read is refused with a short message, writing nothing', async () => {
    mocks.detachments = [det(MAIN, NAMES[0])]
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'Detachment not found.' })
    mocks.detachmentsError = { message: 'boom' }
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'Could not load the detachments. Please try again.' })
    expect(writes()).toEqual([])
  })
  it('writes once through the service-role RPC with server-read names and the gated user, then audits', async () => {
    expect(await dismissGroupingPair({ mainId: MAIN.toUpperCase(), subId: SUB.toUpperCase(), expectedNames: NAMES, note: '  two real sites  ' })).toEqual({ ok: true })
    expect(mocks.calls.find((c) => c.client === 'user' && c.op === 'in')?.args).toEqual(['id', [MAIN, SUB]])
    expect(writes()).toEqual([{ client: 'admin', op: 'rpc', args: ['dismiss_grouping_pair', {
      p_main: MAIN, p_sub: SUB, p_main_name: NAMES[0], p_sub_name: NAMES[1], p_note: 'two real sites', p_by: 'admin-1',
    }] }])
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'detachment.grouping_dismiss', resourceType: 'detachment', resourceId: SUB,
      metadata: { mainId: MAIN, subId: SUB, mainName: NAMES[0], subName: NAMES[1], note: 'two real sites' },
    })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('maps the RPC stale_snapshot refusal to the refresh message, without auditing', async () => {
    mocks.rpcResult = { data: [], error: { message: 'stale_snapshot: a detachment was renamed or changed since the page loaded' } }
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: STALE })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('a pair already dismissed under the current names is a no-op success: nothing audited', async () => {
    mocks.rpcResult = { data: [], error: null }
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: true, alreadyDismissed: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('surfaces any other RPC error as a short message without auditing', async () => {
    mocks.rpcResult = { data: [], error: { message: 'boom' } }
    expect(await dismissGroupingPair({ mainId: MAIN, subId: SUB, expectedNames: NAMES })).toEqual({ ok: false, error: 'Could not save. Please try again.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})

describe('undismissGroupingPair', () => {
  it('refuses when the gate denies, deleting nothing', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients' })
    expect(await undismissGroupingPair({ mainId: MAIN, subId: SUB, expectedDismissedAt: SEEN_AT })).toEqual({ ok: false, error: 'No edit access to Clients.' })
    expect(writes()).toEqual([])
  })
  it('refuses an inactive account, deleting nothing', async () => {
    mocks.activeResult = { data: false, error: null }
    expect(await undismissGroupingPair({ mainId: MAIN, subId: SUB, expectedDismissedAt: SEEN_AT })).toEqual({ ok: false, error: 'Your account is not active.' })
    expect(writes()).toEqual([])
  })
  it('deletes exactly the revision seen (ids + dismissed_at) via the service role and audits the removed snapshot', async () => {
    mocks.deleteResult = { data: [{ main_name: NAMES[0], sub_name: NAMES[1], note: 'two real sites' }], error: null }
    expect(await undismissGroupingPair({ mainId: MAIN.toUpperCase(), subId: SUB.toUpperCase(), expectedDismissedAt: SEEN_AT })).toEqual({ ok: true })
    const ops = writes().filter((c) => c.table === 'detachment_grouping_dismissals').map((c) => [c.op, ...c.args])
    expect(ops).toEqual([
      ['delete'],
      ['eq', 'main_id', MAIN],
      ['eq', 'sub_id', SUB],
      ['eq', 'dismissed_at', SEEN_AT],
      ['select', 'main_name, sub_name, note'],
    ])
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'detachment.grouping_undismiss', resourceType: 'detachment', resourceId: SUB,
      metadata: { mainId: MAIN, subId: SUB, mainName: NAMES[0], subName: NAMES[1], note: 'two real sites' },
    })
  })
  it('undo of a newer revision (another admin re-dismissed it) deletes nothing and reports alreadyUndone, without auditing', async () => {
    mocks.deleteResult = { data: [], error: null }
    expect(await undismissGroupingPair({ mainId: MAIN, subId: SUB, expectedDismissedAt: '2026-10-12T00:00:00+00:00' })).toEqual({ ok: true, alreadyUndone: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a date', 'yesterday'],
    ['non-string', 12345],
  ])('refuses a malformed expectedDismissedAt (%s) before any DB call', async (_label, bad) => {
    expect(await undismissGroupingPair({ mainId: MAIN, subId: SUB, expectedDismissedAt: bad as never })).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(mocks.calls.filter((c) => c.op !== 'rpc')).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('refuses non-uuid ids without any DB call', async () => {
    expect(await undismissGroupingPair({ mainId: 'x', subId: SUB, expectedDismissedAt: SEEN_AT })).toEqual({ ok: false, error: 'Invalid detachment.' })
    expect(writes()).toEqual([])
  })
  it('maps a delete DB error to a short message, without auditing', async () => {
    mocks.deleteResult = { data: null as unknown as unknown[], error: { message: 'boom' } }
    expect(await undismissGroupingPair({ mainId: MAIN, subId: SUB, expectedDismissedAt: SEEN_AT })).toEqual({ ok: false, error: 'Could not undo. Please try again.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
