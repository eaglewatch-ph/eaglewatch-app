import { beforeEach, describe, expect, it, vi } from 'vitest'

// The deviation review / audit-approve / bulk / recalc actions must NOT
// revalidatePath: every caller router.refresh()es, and any revalidatePath in an
// action makes its response carry a second full render of the route. Each test
// drives the SUCCESS path and asserts the ok result, so a never-reached success
// can't pass vacuously.

const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionView: vi.fn(async () => ({ ok: true })),
}))

const IDS = ['a', 'b']

// Chainable, thenable query builder: every method returns the builder; awaiting
// it (or .single()/.maybeSingle()) resolves to rows that satisfy every action's
// pre-checks (all ids present + pending, update touched every id).
function makeClient() {
  const rows = IDS.map((id) => ({ id, review_status: 'pending' }))
  let table = ''
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'update', 'upsert', 'eq', 'in', 'is', 'order', 'limit']) {
    q[m] = () => q
  }
  q.single = async () => ({ data: table === 'profiles' ? { status: 'active', roles: ['admin'] } : { id: 'a' }, error: null })
  q.maybeSingle = async () => ({ data: { id: 'a' }, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (t: string) => { table = t; return q },
    rpc: async () => ({ data: [{ dtr_updated: 1, ext_updated: 2, und_updated: 3 }], error: null }),
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import {
  reviewExtension, reviewUndertime, reviewUnmanned,
  auditApproveExtension, auditApproveUndertime, auditApproveUnmanned,
  bulkReviewExtensions, bulkReviewUndertime, bulkReviewUnmanned,
  recalcDeviations,
} from '../duty-gaps-actions'

const UUID = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  mocks.revalidatePath.mockClear()
})

describe('duty-gaps actions — no revalidatePath (callers router.refresh)', () => {
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [
    ['reviewExtension', () => reviewExtension('a', 'approved', 'n'), {}],
    ['reviewUndertime', () => reviewUndertime('a', 'approved', 'n'), {}],
    ['reviewUnmanned', () => reviewUnmanned('a', 'approved', 'n'), {}],
    ['auditApproveExtension', () => auditApproveExtension('a', 'why'), {}],
    ['auditApproveUndertime', () => auditApproveUndertime('a', 'why'), {}],
    ['auditApproveUnmanned', () => auditApproveUnmanned('a', 'why'), {}],
    ['bulkReviewExtensions', () => bulkReviewExtensions(IDS, 'approved', 'note'), {}],
    ['bulkReviewUndertime', () => bulkReviewUndertime(IDS, 'approved', 'note'), {}],
    ['bulkReviewUnmanned', () => bulkReviewUnmanned(IDS, 'approved', 'note'), {}],
    ['recalcDeviations', () => recalcDeviations(UUID, '2026-01-01', '2026-01-02'), { counts: { dtr: 1, ext: 2, und: 3 } }],
  ]
  it.each(cases)('%s', async (_name, run, expected) => {
    expect(await run()).toEqual(expected)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
