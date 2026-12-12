import { beforeEach, describe, expect, it, vi } from 'vitest'

// Records every builder call so the three source filters can be asserted on the query itself.
const h = vi.hoisted(() => ({
  calls: [] as { method: string; args: unknown[] }[],
  access: { userId: 'u-1' } as { userId: string } | null,
  loaded: [] as unknown[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'is', 'order']) {
        q[m] = (...args: unknown[]) => { if (table !== 'document_types') h.calls.push({ method: m, args }); return q }
      }
      if (table === 'document_types') {
        q.then = (resolve: (v: unknown) => void) => resolve({ data: [{ id: 't-nbi', key: 'nbi_clearance' }], error: null })
      } else {
        q.range = async () => ({ data: [], count: 0, error: null })
      }
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => unknown) => { build(); return [] },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, handler: (u: { id: string }, ...a: unknown[]) => unknown) =>
    (...a: unknown[]) => handler({ id: 'u-1' }, ...a),
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate' }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => h.access, canViewSection: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))

import { loadRenewedPage } from '../queries'
import { exportRenewedRows } from '../renewed-export-actions'

const has = (method: string, ...args: unknown[]) =>
  h.calls.some((c) => c.method === method && JSON.stringify(c.args) === JSON.stringify(args))
const kindFilters = () => h.calls.filter((c) => c.method === 'eq' && c.args[0] === 'kind')

beforeEach(() => { h.calls.length = 0; h.access = { userId: 'u-1' } })

describe('loadRenewedPage source filter', () => {
  it('absent source is today\'s query: no kind / submission narrowing', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1 })
    expect(kindFilters()).toEqual([])
    expect(h.calls.some((c) => c.args[0] === 'submission_id')).toBe(false)
    expect(has('eq', 'doc201_is_renewal', true)).toBe(true)
  })

  it('hand => kind = manual_edit', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, source: 'hand' })
    expect(has('eq', 'kind', 'manual_edit')).toBe(true)
    expect(h.calls.some((c) => c.args[0] === 'submission_id')).toBe(false)
  })

  it('renewal => kind = renewed AND submission_id is not null', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, source: 'renewal' })
    expect(has('eq', 'kind', 'renewed')).toBe(true)
    expect(has('not', 'submission_id', 'is', null)).toBe(true)
  })

  it('import => kind = renewed AND submission_id is null', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, source: 'import' })
    expect(has('eq', 'kind', 'renewed')).toBe(true)
    expect(has('is', 'submission_id', null)).toBe(true)
  })

  it('keeps the exact count and the unique ordering with a filter on', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1, source: 'hand' })
    const select = h.calls.find((c) => c.method === 'select')
    expect(select?.args[1]).toEqual({ count: 'exact' })
    const orders = h.calls.filter((c) => c.method === 'order').map((c) => c.args[0])
    expect(orders).toEqual(['created_at', 'id'])
  })
})

describe('exportRenewedRows source filter', () => {
  it('applies the same filter as the view', async () => {
    await exportRenewedRows(14, 'renewal')
    expect(has('eq', 'kind', 'renewed')).toBe(true)
    expect(has('not', 'submission_id', 'is', null)).toBe(true)
  })

  it('an unknown source exports everything', async () => {
    await exportRenewedRows(14, 'bogus')
    expect(kindFilters()).toEqual([])
  })
})

describe('loadRenewedPageAction clamps source', () => {
  it('passes an allowlisted source, turns anything else into "all"', async () => {
    vi.resetModules()
    const loader = vi.fn(async () => ({ rows: [], total: 0, page: 1 }))
    vi.doMock('../queries', () => ({ loadRenewedPage: loader }))
    const { loadRenewedPageAction } = await import('../renewed-actions')

    await loadRenewedPageAction(14, 1, 'hand')
    expect(loader).toHaveBeenLastCalledWith({ windowDays: 14, page: 1, perPage: 10, sort: { key: 'renewed', dir: 'desc' }, source: 'hand' })
    await loadRenewedPageAction(14, 1, 'drop table')
    expect(loader).toHaveBeenLastCalledWith({ windowDays: 14, page: 1, perPage: 10, sort: { key: 'renewed', dir: 'desc' }, source: null })
    await loadRenewedPageAction(14, 1)
    expect(loader).toHaveBeenLastCalledWith({ windowDays: 14, page: 1, perPage: 10, sort: { key: 'renewed', dir: 'desc' }, source: null })
    vi.doUnmock('../queries')
  })
})
