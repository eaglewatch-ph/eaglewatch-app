import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every "your view is stale" answer from the bulk reviews and the audit-approve
// actions carries `stale: true` (the caller repaints instead of asking the user
// to refresh by hand) and no text asks for a manual refresh. A refusal before the
// write writes no audit event; a concurrent-change answer AFTER the write audits the rows it did decide. Single reviews are covered in
// duty-gaps-actions-single-review-pending.test.ts.

const state = vi.hoisted(() => ({
  selectRows: [] as Array<{ id: string; review_status: string }>,
  updated: [] as Array<{ id: string }>,
  single: null as { id: string } | null,
  audit: vi.fn(async () => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: state.audit,
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionView: vi.fn(async () => ({ ok: true })),
}))

function makeClient() {
  let updating = false
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in']) q[m] = () => q
  q.update = () => { updating = true; return q }
  q.single = async () => ({ data: { roles: ['admin'], status: 'active' }, error: null })
  q.maybeSingle = async () => ({ data: state.single, error: null })
  q.then = (resolve: (v: unknown) => unknown) =>
    resolve({ data: updating ? state.updated : state.selectRows, error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: () => { updating = false; return q },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import {
  bulkReviewExtensions, bulkReviewUndertime, bulkReviewUnmanned,
  auditApproveExtension, auditApproveUndertime, auditApproveUnmanned,
} from '../duty-gaps-actions'

type R = { error?: string; stale?: true; staleIds?: string[] }
const bulk: Array<[string, () => Promise<R>]> = [
  ['bulkReviewExtensions', () => bulkReviewExtensions(['a', 'b'], 'approved', 'note')],
  ['bulkReviewUndertime', () => bulkReviewUndertime(['a', 'b'], 'denied', 'note')],
  ['bulkReviewUnmanned', () => bulkReviewUnmanned(['a', 'b'], 'approved', 'note')],
]
const audit: Array<[string, () => Promise<R>]> = [
  ['auditApproveExtension', () => auditApproveExtension('a', 'reason')],
  ['auditApproveUndertime', () => auditApproveUndertime('a', 'reason')],
  ['auditApproveUnmanned', () => auditApproveUnmanned('a', 'reason')],
]

beforeEach(() => {
  state.selectRows = [{ id: 'a', review_status: 'pending' }, { id: 'b', review_status: 'pending' }]
  state.updated = [{ id: 'a' }, { id: 'b' }]
  state.single = { id: 'a' }
  state.audit.mockClear()
})

describe.each(bulk)('%s', (_n, run) => {
  it('a row decided by someone else: stale error, no manual-refresh text, no audit', async () => {
    state.selectRows = [{ id: 'a', review_status: 'approved' }, { id: 'b', review_status: 'pending' }]
    const r = await run()
    expect(r.stale).toBe(true)
    expect(r.error).toBe('1 row(s) are no longer pending — the list has been updated; check the selection and try again.')
    expect(r.error).not.toMatch(/refresh/i)
    expect(r.staleIds).toEqual(['a'])
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('a row gone from the read: counted as drift, stale', async () => {
    state.selectRows = [{ id: 'a', review_status: 'pending' }]
    const r = await run()
    expect(r.stale).toBe(true)
    expect(r.error).toMatch(/^1 row\(s\) are no longer pending/)
    expect(r.staleIds).toEqual(['b'])
  })

  it('post-update count mismatch: stale error that says some rows were decided, no manual-refresh text, audits the rows it did update', async () => {
    state.updated = [{ id: 'a' }]
    const r = await run()
    expect(r.stale).toBe(true)
    expect(r.error).toBe('Some rows changed while saving: 1 were decided, the rest were already reviewed by someone else. The list has been updated.')
    expect(r.error).not.toMatch(/refresh/i)
    expect(r.staleIds).toEqual(['a', 'b'])
    expect(state.audit).toHaveBeenCalledTimes(1)
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'a',
      metadata: expect.objectContaining({ partial: true, batchSize: 1 }),
    }))
  })

  it('post-update mismatch where nothing was updated: no audit, and no "0 were decided" claim', async () => {
    state.updated = []
    const r = await run()
    expect(r.stale).toBe(true)
    expect(r.error).toBe('Rows changed while saving: all were already reviewed by someone else. The list has been updated.')
    expect(r.staleIds).toEqual(['a', 'b'])
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('all rows updated: audited once per row, not marked partial', async () => {
    await run()
    expect(state.audit).toHaveBeenCalledTimes(2)
    for (const call of state.audit.mock.calls as unknown as Array<[{ metadata: Record<string, unknown> }]>) {
      expect(call[0].metadata.partial).toBeUndefined()
    }
  })

  it('all rows pending and updated: ok, not stale', async () => {
    expect(await run()).toEqual({})
  })
})

describe.each(audit)('%s', (_n, run) => {
  it('row no longer denied: stale error, no manual-refresh text, no audit', async () => {
    state.single = null
    const r = await run()
    expect(r).toEqual({
      error: 'Row is no longer denied (status changed concurrently) — showing its current status.',
      stale: true,
    })
    expect(r.error).not.toMatch(/refresh/i)
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('row still denied: ok, not stale, audited once', async () => {
    expect(await run()).toEqual({})
    expect(state.audit).toHaveBeenCalledTimes(1)
  })
})
