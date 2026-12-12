import { beforeEach, describe, expect, it, vi } from 'vitest'

const UNAVAILABLE = "Couldn't check your account — try again."
type Call = { client: 'user' | 'admin'; table?: string; op: string; args: unknown[] }
const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  rate: vi.fn(),
  audit: vi.fn(async () => undefined),
  auditRows: [] as { id: string }[],
  auditReadError: null as { message: string } | null,
  upsertResult: { data: [] as { audit_id: string }[], error: null as { message: string } | null },
  deleteResult: { data: [] as { audit_id: string }[], error: null as { message: string } | null },
  activeResult: { data: true as unknown, error: null as { message: string } | null },
  calls: [] as Call[],
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.gate }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: mocks.rate, rateLimitError: vi.fn(() => new Error('Too many requests')) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { shift_changes_review: 'detachment.shift_changes_review', shift_change_unreview: 'detachment.shift_change_unreview' } },
}))

function fakeClient(client: 'user' | 'admin') {
  return {
    rpc: async (fn: string) => { mocks.calls.push({ client, op: 'rpc', args: [fn] }); return mocks.activeResult },
    from(table: string) {
      let mode: 'read' | 'upsert' | 'delete' = 'read'
      const q: Record<string, unknown> = {}
      const rec = (op: string) => (...args: unknown[]) => {
        mocks.calls.push({ client, table, op, args })
        if (op === 'upsert') mode = 'upsert'
        if (op === 'delete') mode = 'delete'
        return q
      }
      for (const m of ['select', 'eq', 'in', 'order', 'delete', 'upsert']) q[m] = rec(m)
      // fetchAllRows (used by selectAllInChunks) ends the chain with .range()
      q.range = () => Promise.resolve({ data: mocks.auditRows, error: mocks.auditReadError, status: 200 })
      q.then = (resolve: (v: unknown) => unknown) =>
        resolve(mode === 'upsert' ? mocks.upsertResult : mode === 'delete' ? mocks.deleteResult : { data: [], error: null })
      return q
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient('user') }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient('admin') }))

import { markShiftChangesReviewed, undoShiftChangeReview } from './review-actions'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const writes = () => mocks.calls.filter((c) => c.client === 'admin' && (c.op === 'upsert' || c.op === 'delete'))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.calls = []
  mocks.auditRows = [{ id: A }, { id: B }]
  mocks.auditReadError = null
  mocks.upsertResult = { data: [{ audit_id: A }, { audit_id: B }], error: null }
  mocks.deleteResult = { data: [{ audit_id: A }], error: null }
  mocks.activeResult = { data: true, error: null }
  mocks.gate.mockResolvedValue({ ok: true, access: { userId: 'admin-1' } })
  mocks.rate.mockResolvedValue({ allowed: true })
})

describe('markShiftChangesReviewed', () => {
  it('refuses when the Clients-edit gate denies, writing nothing', async () => {
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients' })
    expect(await markShiftChangesReviewed([A])).toEqual({ ok: false, error: 'No edit access to Clients.' })
    expect(mocks.gate).toHaveBeenCalledWith('clients', 'review shift-time changes')
    expect(writes()).toEqual([])
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('fails closed on an inactive or unverifiable account, and refuses when rate-limited', async () => {
    mocks.activeResult = { data: false, error: null }
    expect(await markShiftChangesReviewed([A])).toEqual({ ok: false, error: 'Your account is not active.' })
    mocks.activeResult = { data: null, error: { message: 'network' } }
    expect(await markShiftChangesReviewed([A])).toEqual({ ok: false, error: UNAVAILABLE })
    mocks.activeResult = { data: true, error: null }
    mocks.rate.mockResolvedValueOnce({ allowed: false })
    expect(await markShiftChangesReviewed([A])).toEqual({ ok: false, error: 'Too many requests' })
    expect(writes()).toEqual([])
  })
  it('rejects an empty list, a non-uuid, and more than 200 ids before any DB call', async () => {
    const tooMany = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    for (const bad of [[], ['nope'], tooMany]) {
      expect(await markShiftChangesReviewed(bad)).toMatchObject({ ok: false })
    }
    expect(mocks.calls.filter((c) => c.table)).toEqual([])
  })
  it('inserts only audit rows that exist, ignoring duplicates, stamps the reviewer, audits once', async () => {
    mocks.auditRows = [{ id: A }] // B does not exist (deleted detachment history)
    mocks.upsertResult = { data: [{ audit_id: A }], error: null }
    const r = await markShiftChangesReviewed([A.toUpperCase(), A, B])
    expect(r).toEqual({ ok: true, reviewed: 1, alreadyReviewed: 0 })
    const up = writes()[0]
    expect(up.args[0]).toEqual([{ audit_id: A, reviewed_by: 'admin-1' }])
    expect(up.args[1]).toEqual({ onConflict: 'audit_id', ignoreDuplicates: true })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'detachment.shift_changes_review', metadata: expect.objectContaining({ count: 1 }),
    }))
  })
  it('a row another admin already marked is tolerated: counted as alreadyReviewed, not audited again', async () => {
    mocks.upsertResult = { data: [{ audit_id: A }], error: null } // B conflicted -> not returned
    expect(await markShiftChangesReviewed([A, B])).toEqual({ ok: true, reviewed: 1, alreadyReviewed: 1 })
    mocks.upsertResult = { data: [], error: null }
    mocks.audit.mockClear()
    expect(await markShiftChangesReviewed([A, B])).toEqual({ ok: true, reviewed: 0, alreadyReviewed: 2 })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('returns a fixed message (never the DB text) when the write fails, and logs a constant first argument', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mocks.upsertResult = { data: [], error: { message: 'secret detail' } }
      expect(await markShiftChangesReviewed([A])).toEqual({ ok: false, error: 'Could not save. Please try again.' })
      expect(spy).toHaveBeenCalledWith('[shift-review] mark failed', expect.any(Object))
    } finally {
      spy.mockRestore()
    }
  })
  it('returns the same fixed message and writes nothing when the existence read fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // The write would succeed, so only a surfaced read failure can produce the error below.
      mocks.upsertResult = { data: [{ audit_id: A }], error: null }
      mocks.auditReadError = { message: 'boom' }
      expect(await markShiftChangesReviewed([A])).toEqual({ ok: false, error: 'Could not save. Please try again.' })
      expect(spy).toHaveBeenCalledWith('[shift-review] existence read failed', expect.any(Object))
      expect(writes()).toEqual([])
      expect(mocks.audit).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('undoShiftChangeReview', () => {
  const SEEN = '2026-10-14T01:00:00.123456+00:00'
  it('deletes only the revision the admin saw (matched on reviewed_at) and audits', async () => {
    expect(await undoShiftChangeReview(A, SEEN)).toEqual({ ok: true })
    expect(writes().map((c) => [c.client, c.table, c.op])).toEqual([['admin', 'detachment_shift_audit_reviews', 'delete']])
    expect(mocks.calls.filter((c) => c.client === 'user' && c.table)).toEqual([])
    const del = mocks.calls.filter((c) => c.op === 'eq')
    expect(del.map((c) => c.args)).toEqual([['audit_id', A], ['reviewed_at', SEEN]])
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'detachment.shift_change_unreview' }))
  })
  it('a stale undo (nothing matched) is a success with alreadyUndone and writes no audit', async () => {
    mocks.deleteResult = { data: [], error: null }
    expect(await undoShiftChangeReview(A, SEEN)).toEqual({ ok: true, alreadyUndone: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
  it('rejects a bad id or timestamp, and gates like the mark action', async () => {
    expect(await undoShiftChangeReview('x', SEEN)).toMatchObject({ ok: false })
    expect(await undoShiftChangeReview(A, 'not a date')).toMatchObject({ ok: false })
    mocks.gate.mockResolvedValueOnce({ ok: false, error: 'No edit access to Clients' })
    expect(await undoShiftChangeReview(A, SEEN)).toEqual({ ok: false, error: 'No edit access to Clients.' })
    expect(writes()).toEqual([])
  })
})
