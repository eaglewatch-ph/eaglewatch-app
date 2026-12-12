import { beforeEach, describe, expect, it, vi } from 'vitest'

// The single-row reviews (extension, undertime, unmanned) may only decide a row
// that is still `pending`: the update carries .eq('review_status','pending') and
// selects the updated id. When no row matched (a stale panel or a second
// reviewer got there first) the action returns a fixed "already reviewed" error
// marked `stale: true` (the caller repaints) and writes NO audit event, so a final decision can never be overwritten.

const state = vi.hoisted(() => ({
  updated: [{ id: 'a' }] as Array<{ id: string }>,
  calls: [] as Array<[string, ...unknown[]]>,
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
  let table = ''
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'update', 'eq', 'in']) {
    q[m] = (...args: unknown[]) => { state.calls.push([`${table}.${m}`, ...args]); return q }
  }
  q.single = async () => ({ data: { roles: ['admin'], status: 'active' }, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: state.updated, error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (t: string) => { table = t; return q },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import { reviewExtension, reviewUndertime, reviewUnmanned } from '../duty-gaps-actions'

const ALREADY = { error: 'Someone else already reviewed this item — showing its current status.', stale: true }

const cases: Array<[string, string, () => Promise<{ error?: string; stale?: true }>]> = [
  ['reviewExtension', 'duty_extensions', () => reviewExtension('a', 'approved', 'n')],
  ['reviewUndertime', 'undertime_reports', () => reviewUndertime('a', 'denied', 'n')],
  ['reviewUnmanned', 'unmanned_post_reviews', () => reviewUnmanned('a', 'approved', 'n')],
]

beforeEach(() => {
  state.updated = [{ id: 'a' }]
  state.calls = []
  state.audit.mockClear()
})

describe.each(cases)('%s', (_name, table, run) => {
  it('pending row: updates guarded by review_status = pending, returns ok, audits once', async () => {
    expect(await run()).toEqual({})
    expect(state.calls).toContainEqual([`${table}.eq`, 'review_status', 'pending'])
    expect(state.calls).toContainEqual([`${table}.select`, 'id'])
    expect(state.audit).toHaveBeenCalledTimes(1)
  })

  it('already reviewed (0 rows matched): fixed stale error (stale: true), no audit event', async () => {
    state.updated = []
    expect(await run()).toEqual(ALREADY)
    expect(state.audit).not.toHaveBeenCalled()
  })
})
