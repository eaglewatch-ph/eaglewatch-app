import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// A failed read must never read as a cleared backlog: the ranking RPC and the per-detachment drill both return an explicit "unavailable".
const h = vi.hoisted(() => ({
  rpc: { data: null as unknown, error: null as unknown },
  rpcRequests: 0,
  rpcFailRequest: null as number | null,
  rpcThrowRequest: null as number | null,
  afterFirstPage: null as (() => void) | null,
  empRead: { data: null as unknown, error: null as unknown },
  access: { userId: 'u1' } as unknown,
  docRows: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // Mirrors PostgREST over a LIVE dataset: filters (is / not / gt), order, then limit or range; one response is capped at 1,000 rows (max_rows).
    rpc: () => {
      const f = { isNull: false, notNull: false, gt: null as string | null, limit: null as number | null, orders: [] as { col: string; asc: boolean }[] }
      const run = (range?: [number, number]) => {
        h.rpcRequests += 1
        if (h.rpcThrowRequest === h.rpcRequests) throw new Error('network down')
        if (h.rpcFailRequest === h.rpcRequests) return { data: null, error: { message: 'boom' }, status: 500 }
        if (!Array.isArray(h.rpc.data)) return { ...h.rpc, status: 200 }
        let rows = (h.rpc.data as any[]).filter((r) => (!f.isNull || r.detachment_id === null) && (!f.notNull || r.detachment_id !== null)
          && (f.gt === null || (r.detachment_id !== null && r.detachment_id > f.gt)))
        rows = [...rows].sort((x, y) => {
          for (const { col, asc } of f.orders) {
            const xv = x[col], yv = y[col]
            if (xv === yv) continue
            const c = xv === null ? 1 : yv === null ? -1 : xv < yv ? -1 : 1 // NULLs last, like Postgres ASC
            return asc ? c : -c
          }
          return 0
        })
        const page = range ? rows.slice(range[0], range[1] + 1) : rows.slice(0, Math.min(f.limit ?? 1000, 1000))
        const isFirstPage = !f.isNull && (range ? range[0] === 0 : f.gt === null)
        if (isFirstPage && h.afterFirstPage) { const hook = h.afterFirstPage; h.afterFirstPage = null; hook() }
        return { ...h.rpc, data: page, status: 200 }
      }
      const q: any = {
        is: () => { f.isNull = true; return q },
        not: () => { f.notNull = true; return q },
        gt: (_col: string, v: string) => { f.gt = v; return q },
        limit: (n: number) => { f.limit = n; return q },
        order: (col: string, o?: { ascending?: boolean }) => { f.orders.push({ col, asc: o?.ascending !== false }); return q },
        range: async (from: number, to: number) => run([from, to]),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(run()).then(resolve),
      }
      return q
    },
    from: () => {
      const q: any = { select: () => q, eq: () => q, not: () => q, in: () => q, order: () => q, limit: async () => h.empRead }
      return q
    },
  }),
}))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: async () => new Map(),
  getDoc201EventTypeMap: async () => new Map(),
  getDoc201Records: async () => [],
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

import { loadDetachmentDocRows, loadRankedByDetachment } from '../queries'
import RankedSection from '../RankedSection'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.rpc = { data: [], error: null }
  h.rpcRequests = 0
  h.rpcFailRequest = null
  h.rpcThrowRequest = null
  h.afterFirstPage = null
  h.empRead = { data: [], error: null }
})

describe('loadRankedByDetachment', () => {
  it('a real zero-row answer is ok with no rows', async () => {
    h.rpc = { data: [], error: null }
    expect(await loadRankedByDetachment('2026-11-13')).toEqual({ ok: true, rows: [] })
  })

  it('maps rows on success', async () => {
    h.rpc = {
      data: [{ detachment_id: 'd1', detachment_name: 'Alpha', expired_docs: 3, guards_affected: 2, worst_days_overdue: 10, per_type: { lesc: 3 } }],
      error: null,
    }
    const out = await loadRankedByDetachment('2026-11-13')
    expect(out.ok && out.rows.map((r) => [r.detachmentId, r.expiredDocs])).toEqual([['d1', 3]])
  })

  it('an RPC error is unavailable, never an empty table', async () => {
    h.rpc = { data: null, error: { message: 'boom' } }
    expect(await loadRankedByDetachment('2026-11-13')).toEqual({ ok: false })
  })

  // PostgREST caps one response at 1,000 rows; the RPC's expiring-only detachments sort last, so an un-paged read dropped them silently.
  // Row i ranks i-th (expired_docs falls with i); ids are zero-padded so their text order is the numeric order. The NULL row ranks last.
  const id = (i: number) => `d${String(i).padStart(4, '0')}`
  const manyRows = (n: number) => [
    ...Array.from({ length: n }, (_, i) => ({
      detachment_id: id(i), detachment_name: `Det ${i}`, expired_docs: 5000 - i, guards_affected: 1, worst_days_overdue: 0, per_type: {},
    })),
    { detachment_id: null, detachment_name: 'Unassigned', expired_docs: 0, guards_affected: 0, worst_days_overdue: 0, per_type: {} },
  ]

  it('reads past the 1,000-row response cap and returns every row, Unassigned included, in display order', async () => {
    h.rpc = { data: manyRows(1001), error: null }
    const out = await loadRankedByDetachment('2026-11-13')
    expect(out.ok && out.rows.map((r) => r.detachmentId)).toEqual([...Array.from({ length: 1001 }, (_, i) => id(i)), null])
  })

  it('a failed later page is unavailable, never a table missing its tail', async () => {
    h.rpc = { data: manyRows(1001), error: null }
    h.rpcFailRequest = 3 // keyset: 1 = Unassigned row, 2 = first page, 3 = second page
    expect(await loadRankedByDetachment('2026-11-13')).toEqual({ ok: false })
  })

  // R3-B1: fetchAllRows' throw used to be caught and become "unavailable"; a rejected request must not escape the loader.
  it('a rejected page request is unavailable, never an escaped throw', async () => {
    h.rpc = { data: manyRows(1001), error: null }
    h.rpcThrowRequest = 2
    expect(await loadRankedByDetachment('2026-11-13')).toEqual({ ok: false })
  })

  // R3-S1: ids ascend a..e but the ranking is e, c, b, a, d: dropping the expired_docs, guards_affected or name comparison reorders it.
  it('orders by expired docs, then guards affected, then name, not by id', async () => {
    const row = (detachment_id: string, detachment_name: string, expired_docs: number, guards_affected: number) =>
      ({ detachment_id, detachment_name, expired_docs, guards_affected, worst_days_overdue: 0, per_type: {} })
    h.rpc = {
      data: [row('dA', 'Zulu', 5, 1), row('dB', 'Alpha', 5, 1), row('dC', 'Mid', 5, 3), row('dD', 'Low', 2, 9), row('dE', 'Top', 9, 0)],
      error: null,
    }
    const out = await loadRankedByDetachment('2026-11-13')
    expect(out.ok && out.rows.map((r) => r.detachmentId)).toEqual(['dE', 'dC', 'dB', 'dA', 'dD'])
  })

  // R2-B1: a renewal between two page requests removes a row from the ranking; OFFSET paging then shifted every later row up by one and
  // silently skipped the one at the page boundary while the read reported success.
  it('a row leaving the ranking between two page requests never makes another row disappear', async () => {
    h.rpc = { data: manyRows(1001), error: null }
    h.afterFirstPage = () => { h.rpc = { data: (h.rpc.data as any[]).filter((r) => r.detachment_id !== id(5)), error: null } }
    const out = await loadRankedByDetachment('2026-11-13')
    // d0005 was already read on the first page (before it left), so it stays; the point is that no OTHER row is lost.
    // The old OFFSET read lost the last row here: the second page started one row too late.
    expect(out.ok && out.rows.map((r) => r.detachmentId)).toEqual([...Array.from({ length: 1001 }, (_, i) => id(i)), null])
  })
})

describe('loadDetachmentDocRows', () => {
  it('an employees read error is flagged unavailable', async () => {
    h.empRead = { data: null, error: { message: 'boom' } }
    const out = await loadDetachmentDocRows('d1', '2026-11-13')
    expect(out.unavailable).toBe(true)
    expect(out.expired).toEqual([])
  })

  it('a detachment with nobody to chase is empty but NOT unavailable', async () => {
    h.empRead = { data: [], error: null }
    const out = await loadDetachmentDocRows('d1', '2026-11-13')
    expect(out.unavailable).toBeUndefined()
    expect(out.expired).toEqual([])
  })
})

describe('RankedSection unavailable vs empty', () => {
  const props = { selectedId: null, onSelect: () => {}, typeIdByKey: {} }

  it('zero rows says every active guard is current', () => {
    render(<RankedSection rows={[]} {...props} />)
    expect(screen.getByText(/every active guard is current/i)).toBeTruthy()
  })

  it('unavailable says it could not load and never the all-current line', () => {
    render(<RankedSection rows={[]} unavailable {...props} />)
    expect(screen.getByRole('alert').textContent).toMatch(/couldn.t load .* try again/i)
    expect(screen.queryByText(/every active guard is current/i)).toBeNull()
  })
})

describe('loadDetachmentExpiredRows (drill action)', () => {
  it('returns a fixed retry error when the drill read is unavailable, never an empty list', async () => {
    vi.resetModules()
    vi.doMock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => h.access, canViewSection: () => true }))
    vi.doMock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'x' }) }))
    vi.doMock('../queries', () => ({ loadDetachmentDocRows: h.docRows }))
    const { loadDetachmentExpiredRows } = await import('../drill-actions')
    h.docRows.mockResolvedValueOnce({ rows: [], expired: [], expiring: [], missing: [], unavailable: true })
    const bad = await loadDetachmentExpiredRows('d1')
    expect(bad).toEqual({ error: expect.stringMatching(/couldn.t load .* try again/i) })
    h.docRows.mockResolvedValueOnce({ rows: [], expired: [], expiring: [], missing: [] })
    expect(await loadDetachmentExpiredRows('d1')).toEqual({ ok: true, expired: [] })
  })
})
