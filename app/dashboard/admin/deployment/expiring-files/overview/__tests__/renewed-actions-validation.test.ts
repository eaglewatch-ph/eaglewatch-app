import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  access: { userId: 'u-1' } as { userId: string } | null,
  allowed: true,
  orders: [] as unknown[][],
  counts: { total: 12, hand: 5, import: 4, renewal: 3 } as { total: number; hand: number; import: number; renewal: number } | null,
}))

vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => h.access, canViewSection: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, handler: (u: { id: string }, ...a: unknown[]) => unknown) =>
    (...a: unknown[]) => handler({ id: 'u-1' }, ...a),
  gate: async () => ({ allowed: h.allowed }),
  rateLimitError: () => ({ message: 'rate' }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201EventTypeMap: async () => new Map([['t-nbi', 'nbi_clearance']]) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'is']) q[m] = () => q
      q.order = (...args: unknown[]) => { h.orders.push(args); return q }
      return q
    },
  }),
}))
const events = [
  { id: 'b', document_type_id: 't-nbi', kind: 'renewed', old_expiry: null, new_expiry: '2028-01-01', created_at: '2026-11-02T01:00:00Z', submission_id: null, employees: { full_name: 'Zed', guard_code: 'Z', detachments: { name: 'D' } } },
  { id: 'a', document_type_id: 't-nbi', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2027-01-01', created_at: '2026-11-03T01:00:00Z', submission_id: null, employees: { full_name: 'abe', guard_code: 'A', detachments: null } },
]
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => unknown) => { build(); return events },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))

beforeEach(() => { h.access = { userId: 'u-1' }; h.allowed = true; h.orders.length = 0 })

describe('loadRenewedPageAction validation', () => {
  async function actionWith(loader: ReturnType<typeof vi.fn>) {
    vi.resetModules()
    vi.doMock('../queries', () => ({ loadRenewedPage: loader, loadRenewedSourceCounts: async () => h.counts }))
    return (await import('../renewed-actions')).loadRenewedPageAction
  }

  it('passes allowlisted perPage + sort through and returns the served page', async () => {
    const loader = vi.fn(async () => ({ rows: [], total: 80, page: 2 }))
    const action = await actionWith(loader)
    const res = await action(30, 5, 'hand', 50, 'guard:desc')
    expect(loader).toHaveBeenLastCalledWith({ windowDays: 30, page: 5, perPage: 50, sort: { key: 'guard', dir: 'desc' }, source: 'hand' })
    expect(res).toEqual({ ok: true, rows: [], total: 80, page: 2, counts: { total: 12, hand: 5, import: 4, renewal: 3 } })
    vi.doUnmock('../queries')
  })

  it.each([
    [7, 'created_at:asc'], [13, 'guard:sideways'], [1000, 'drop;table:asc'], [-1, '(select 1):asc'], [Number.NaN, 'id:asc'],
  ])('bad perPage %s / sort %s fall back to 10 / renewed:desc', async (perPage, sort) => {
    const loader = vi.fn(async () => ({ rows: [], total: 0, page: 1 }))
    const action = await actionWith(loader)
    await action(14, 1, null, perPage as number, sort)
    expect(loader).toHaveBeenLastCalledWith({ windowDays: 14, page: 1, perPage: 10, sort: { key: 'renewed', dir: 'desc' }, source: null })
    vi.doUnmock('../queries')
  })

  // Catches: a chip / page change whose read failed painting an empty list (the action returned ok with no rows).
  it('a failed read from the loader comes back as the action error, never an ok empty page', async () => {
    const loader = vi.fn(async () => ({ rows: [], total: 0, page: 1, failed: true }))
    const action = await actionWith(loader)
    expect(await action(14, 1)).toEqual({ error: 'Could not load renewals. Please try again.' })
    vi.doUnmock('../queries')
  })

  it('keeps the auth and rate-limit gates', async () => {
    const loader = vi.fn(async () => ({ rows: [], total: 0, page: 1 }))
    const action = await actionWith(loader)
    h.access = null
    expect(await action(14, 1)).toEqual({ error: 'You do not have access to Deployment records.' })
    h.access = { userId: 'u-1' }; h.allowed = false
    expect(await action(14, 1)).toEqual({ error: 'rate' })
    expect(loader).not.toHaveBeenCalled()
    vi.doUnmock('../queries')
  })
})

describe('exportRenewedRows sort', () => {
  it('DB-sorted keys are ordered in the query; invalid sort means newest first', async () => {
    vi.resetModules()
    const { exportRenewedRows } = await import('../renewed-export-actions')
    await exportRenewedRows(14, null, 'old_expiry:asc')
    expect(h.orders).toEqual([['old_expiry', { ascending: true, nullsFirst: false }], ['id', { ascending: true }]])
    h.orders.length = 0
    await exportRenewedRows(14, null, 'bogus:asc')
    expect(h.orders[0]).toEqual(['created_at', { ascending: false, nullsFirst: false }])
  })

  it('embedded-column sorts come out in that order (case-insensitive, nulls last)', async () => {
    vi.resetModules()
    const { exportRenewedRows } = await import('../renewed-export-actions')
    const asc = (await exportRenewedRows(14, null, 'guard:asc')) as { guard: string }[]
    expect(asc.map((r) => r.guard)).toEqual(['abe', 'Zed'])
    const desc = (await exportRenewedRows(14, null, 'guard:desc')) as { guard: string }[]
    expect(desc.map((r) => r.guard)).toEqual(['Zed', 'abe'])
    const det = (await exportRenewedRows(14, null, 'detachment:asc')) as { guard: string }[]
    expect(det.map((r) => r.guard)).toEqual(['Zed', 'abe']) // abe has no detachment → last
  })
})
