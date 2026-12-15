import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// A failed read must never read as a cleared backlog: the ranking RPC and the per-detachment drill both return an explicit "unavailable".
const h = vi.hoisted(() => ({
  rpc: { data: null as unknown, error: null as unknown },
  rpcOrders: [] as string[],
  rpcRanges: [] as string[],
  rpcFailRange: null as string | null,
  empRead: { data: null as unknown, error: null as unknown },
  access: { userId: 'u1' } as unknown,
  docRows: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // Mirrors PostgREST: an un-ranged call answers at most the first 1,000 rows (max_rows); .range() serves that slice.
    rpc: () => {
      const slice = (from: number, to: number) => ({ ...h.rpc, data: Array.isArray(h.rpc.data) ? h.rpc.data.slice(from, to + 1) : h.rpc.data })
      const q: any = {
        order: (col: string) => { h.rpcOrders.push(col); return q },
        range: async (from: number, to: number) => {
          h.rpcRanges.push(`${from}-${to}`)
          const failedPage = h.rpcFailRange === `${from}-${to}`
          return failedPage ? { data: null, error: { message: 'boom' }, status: 500 } : { ...slice(from, to), status: 200 }
        },
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(slice(0, 999)).then(resolve),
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
  h.rpcOrders = []
  h.rpcRanges = []
  h.rpcFailRange = null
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
  const manyRows = (n: number) => Array.from({ length: n }, (_, i) => ({
    detachment_id: `d${i}`, detachment_name: `Det ${i}`, expired_docs: 0, guards_affected: 0, worst_days_overdue: 0, per_type: {},
  }))

  it('reads past the 1,000-row response cap, in a total order ending on the unique detachment id', async () => {
    h.rpc = { data: manyRows(1001), error: null }
    const out = await loadRankedByDetachment('2026-11-13')
    expect(out.ok && out.rows).toHaveLength(1001)
    expect(out.ok && out.rows[1000].detachmentId).toBe('d1000')
    expect(h.rpcRanges).toEqual(['0-999', '1000-1999'])
    expect(h.rpcOrders.slice(0, 4)).toEqual(['expired_docs', 'guards_affected', 'detachment_name', 'detachment_id'])
  })

  it('a failed later page is unavailable, never a table missing its tail', async () => {
    h.rpc = { data: manyRows(1001), error: null }
    h.rpcFailRange = '1000-1999'
    expect(await loadRankedByDetachment('2026-11-13')).toEqual({ ok: false })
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
