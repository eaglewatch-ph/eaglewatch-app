import { beforeEach, describe, expect, it, vi } from 'vitest'

// Records every builder call; fetchAllRows is faked to hand back fixture events so the
// embedded-column (TS) sort path can be asserted on the slice it returns.
const h = vi.hoisted(() => ({
  calls: [] as { method: string; args: unknown[] }[],
  events: [] as unknown[],
  rangeCalls: [] as [number, number][],
  count: 0,
  fail: false,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'is', 'order']) {
        q[m] = (...args: unknown[]) => { h.calls.push({ method: m, args }); return q }
      }
      q.range = async (a: number, b: number) => {
        h.rangeCalls.push([a, b])
        if (h.fail) return { data: null, count: null, error: { code: '57014', message: 'boom' } }
        // PostgREST answers an offset past the exact count with 416 / PGRST103 (no rows, no count);
        // an offset equal to the count (e.g. 0 of 0) is a normal empty 200.
        if (a > h.count) return { data: null, count: null, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } }
        return { data: h.events.slice(a, b + 1), count: h.count, error: null }
      }
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => unknown) => { build(); if (h.fail) throw new Error('boom'); return h.events },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))

import { loadRenewedPage } from '../queries'

const typeMap = new Map([['t-nbi', 'nbi_clearance' as const]])
const ev = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, document_type_id: 't-nbi', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2028-01-01',
  created_at: '2026-11-02T01:00:00Z', submission_id: null,
  employees: { full_name: name, guard_code: `G-${id}`, status: 'active', detachments: { name: 'Det' } },
  ...over,
})
const orders = () => h.calls.filter((c) => c.method === 'order').map((c) => c.args)

beforeEach(() => {
  h.calls.length = 0; h.rangeCalls.length = 0; h.events = []; h.count = 0; h.fail = false
})

describe('loadRenewedPage sorting', () => {
  it('text-key sort reads the whole window, sorts in TS and returns the right page-2 slice with the exact total', async () => {
    h.events = ['Eve', 'bob', 'Dan', 'amy', 'Cat', 'Fay', 'gus'].map((n, i) => ev(`e${i}`, n))
    const r = await loadRenewedPage({ windowDays: 14, page: 2, perPage: 3, typeMapArg: typeMap, sort: { key: 'guard', dir: 'asc' } })
    expect(r.total).toBe(7)
    expect(r.page).toBe(2)
    expect(r.rows.map((x) => x.guardName)).toEqual(['Dan', 'Eve', 'Fay'])
    expect(h.rangeCalls).toEqual([]) // never paged through PostgREST .range()
    expect(r.rows[0]).not.toHaveProperty('createdAt')
  })

  it('detachment sort puts a missing detachment last and keeps an unmapped type as no document key', async () => {
    h.events = [
      ev('a', 'A', { employees: { full_name: 'A', guard_code: null, status: 'active', detachments: null } }),
      ev('b', 'B', { document_type_id: 'unknown-type', employees: { full_name: 'B', guard_code: null, status: 'active', detachments: { name: 'Alpha' } } }),
    ]
    const r = await loadRenewedPage({ windowDays: 14, page: 1, typeMapArg: typeMap, sort: { key: 'detachment', dir: 'desc' } })
    expect(r.rows.map((x) => x.id)).toEqual(['b', 'a'])
    expect(r.rows[0].docKey).toBeNull()
  })

  it('a page past the end of a text sort is clamped to the last page', async () => {
    h.events = ['a', 'b', 'c', 'd'].map((n, i) => ev(`e${i}`, n))
    const r = await loadRenewedPage({ windowDays: 14, page: 9, perPage: 3, typeMapArg: typeMap, sort: { key: 'guard', dir: 'asc' } })
    expect(r.page).toBe(2)
    expect(r.rows.map((x) => x.guardName)).toEqual(['d'])
  })

  it('date keys stay on the fast path: ordered in PostgREST (nulls last) + id tiebreak, then .range()', async () => {
    h.events = [ev('a', 'A')]; h.count = 1
    await loadRenewedPage({ windowDays: 14, page: 1, perPage: 10, typeMapArg: typeMap, sort: { key: 'new_expiry', dir: 'asc' } })
    expect(orders()).toEqual([['new_expiry', { ascending: true, nullsFirst: false }], ['id', { ascending: true }]])
    expect(h.rangeCalls).toEqual([[0, 9]])
    h.calls.length = 0
    await loadRenewedPage({ windowDays: 14, page: 1, typeMapArg: typeMap, sort: { key: 'renewed', dir: 'asc' } })
    expect(orders()[0]).toEqual(['created_at', { ascending: true, nullsFirst: false }])
  })

  it('default sort is renewed newest first', async () => {
    h.events = [ev('a', 'A')]; h.count = 1
    await loadRenewedPage({ windowDays: 14, page: 1, typeMapArg: typeMap })
    expect(orders()[0]).toEqual(['created_at', { ascending: false, nullsFirst: false }])
  })

  it('fast path re-reads the last page when asked for one past the end', async () => {
    h.events = Array.from({ length: 7 }, (_, i) => ev(`e${i}`, `G${i}`)); h.count = 7
    const r = await loadRenewedPage({ windowDays: 14, page: 9, perPage: 3, typeMapArg: typeMap })
    expect(r.page).toBe(3)
    expect(r.total).toBe(7)
    expect(r.rows.map((x) => x.id)).toEqual(['e6'])
    expect(h.rangeCalls).toEqual([[24, 26], [0, 2], [6, 8]]) // 416 -> page 1 for the exact count -> last page
  })

  it('fast path: a page far past the end (PGRST103) serves the clamped last page with the right total, not "no renewals"', async () => {
    h.events = Array.from({ length: 60 }, (_, i) => ev(`e${i}`, `G${i}`)); h.count = 60
    const r = await loadRenewedPage({ windowDays: 14, page: 9, perPage: 25, typeMapArg: typeMap })
    expect(r.page).toBe(3)
    expect(r.total).toBe(60)
    expect(r.rows).toHaveLength(10)
    expect(r.rows[0].id).toBe('e50')
  })

  it('fast path: an empty window with a deep-link page returns page 1 / total 0 without a second clamped read', async () => {
    h.events = []; h.count = 0
    const r = await loadRenewedPage({ windowDays: 14, page: 4, perPage: 25, typeMapArg: typeMap })
    expect(r).toEqual({ rows: [], total: 0, page: 1 })
    expect(h.rangeCalls).toEqual([[75, 99], [0, 24]])
  })

  // Catches: a failed read on page 3 answering page 1, so the section's Retry reads page 1 while the URL still says rpage=3.
  it('a failed read keeps the requested page on both paths (Retry re-reads the page that was asked for)', async () => {
    h.fail = true
    const fast = await loadRenewedPage({ windowDays: 14, page: 3, perPage: 10, typeMapArg: typeMap })
    expect(fast).toEqual({ rows: [], total: 0, page: 3, failed: true })
    const ts = await loadRenewedPage({ windowDays: 14, page: 3, perPage: 10, typeMapArg: typeMap, sort: { key: 'guard', dir: 'asc' } })
    expect(ts).toEqual({ rows: [], total: 0, page: 3, failed: true })
  })
})
