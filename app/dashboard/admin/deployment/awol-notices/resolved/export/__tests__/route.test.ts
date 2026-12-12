import { beforeEach, describe, expect, it } from 'vitest'
import { vi } from 'vitest'
import { NextRequest } from 'next/server'

// The Resolved CSV export read closed cases with one .limit(5000), but the API answers at most max_rows (1,000) rows per
// request, so past 1,000 closed cases the file silently dropped the oldest. It now pages by keyset on (closed_at desc, id desc).
const caseRead = vi.hoisted(() => ({
  total: 0,
  failAfterRows: null as number | null,
  delivered: 0,
  injectAfterFirstFullPage: null as Record<string, unknown> | null,
  rows: [] as Array<Record<string, unknown>>,
  // The .order() calls of every page query, in call order.
  pageOrders: [] as Array<Array<{ column: string; ascending: unknown }>>,
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canViewSection: () => true }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // A fresh chain per .from(), like the real client: filters belong to one query only. The mock always answers in the
    // route's total order (closed_at desc, id desc) and honours the filters the route sends: .lte, .range and the keyset .or.
    from: () => {
      let bound: string | null = null
      let cursor: { closedAt: string; id: string } | null = null
      const orders: Array<{ column: string; ascending: unknown }> = []
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'not']) q[m] = () => q
      q.order = (column: string, opts?: { ascending?: boolean }) => {
        orders.push({ column, ascending: opts?.ascending })
        return q
      }
      q.lte = (_col: string, v: string) => {
        bound = v
        return q
      }
      q.or = (expr: string) => {
        const m = /closed_at\.lt\."([^"]+)".*id\.lt\."([^"]+)"/.exec(expr)
        if (!m) throw new Error(`unexpected .or(${expr})`)
        cursor = { closedAt: m[1], id: m[2] }
        return q
      }
      // Like the real API: any one request answers at most max_rows (1,000) rows, whatever .limit / .range asks for.
      const answer = (from: number, to: number) => {
        caseRead.pageOrders.push(orders)
        if (caseRead.failAfterRows !== null && caseRead.delivered >= caseRead.failAfterRows) {
          return Promise.resolve({ data: null, error: { message: 'boom' }, status: 500 })
        }
        const visible = caseRead.rows
          .filter((r) => bound === null || (r.closed_at as string) <= bound)
          .filter((r) => cursor === null || (r.closed_at as string) < cursor.closedAt || (r.closed_at === cursor.closedAt && (r.id as string) < cursor.id))
          .sort((a, b) => (a.closed_at === b.closed_at ? (a.id as string) < (b.id as string) ? 1 : -1 : (a.closed_at as string) < (b.closed_at as string) ? 1 : -1))
        const data = visible.slice(from, Math.min(to + 1, from + 1000))
        caseRead.delivered += data.length
        // A case committed right after the first full page was read.
        if (data.length === 1000 && caseRead.injectAfterFirstFullPage) {
          caseRead.rows.push(caseRead.injectAfterFirstFullPage)
          caseRead.injectAfterFirstFullPage = null
        }
        return Promise.resolve({ data, error: null, status: 200 })
      }
      q.limit = (n: number) => answer(0, n - 1)
      q.range = (from: number, to: number) => answer(from, to)
      return q
    },
  }),
}))

import { GET } from '../route'

const closedCase = (n: number) => ({
  id: `c${n}`, employee_id: `e${n}`, closed_at: '2026-09-30T04:00:00Z', outcome: 'permanent', confirmed_at: null, last_duty_date: '2026-08-30',
  current_notice_sequence: 1, employees: { full_name: `Guard ${n}`, guard_code: `G${n}` },
  detachments: { name: 'Alpha' }, guard_movement_reports: null, awol_notices: [],
})
const run = async () => {
  caseRead.rows = Array.from({ length: caseRead.total }, (_, i) => closedCase(i))
  const res = await GET(new NextRequest('http://localhost/dashboard/admin/deployment/awol-notices/resolved/export'))
  return { res, text: await res.text() }
}
const dataLines = (text: string) => text.split('\r\n').filter((l) => l.includes('Alpha'))

describe('AWOL Resolved CSV export reads', () => {
  beforeEach(() => {
    caseRead.total = 0
    caseRead.failAfterRows = null
    caseRead.delivered = 0
    caseRead.injectAfterFirstFullPage = null
    caseRead.pageOrders = []
  })

  it('every page query orders closed_at descending, then id descending (the keyset cursor is only correct in that order)', async () => {
    caseRead.total = 2500
    await run()
    expect(caseRead.pageOrders.length).toBeGreaterThan(1)
    for (const orders of caseRead.pageOrders) {
      expect(orders).toEqual([
        { column: 'closed_at', ascending: false },
        { column: 'id', ascending: false },
      ])
    }
  })

  it('with more than 1,000 closed cases the CSV carries every one of them, not the first 1,000', async () => {
    caseRead.total = 2500
    const { text } = await run()
    expect(dataLines(text)).toHaveLength(2500)
    expect(text).not.toContain('# Export limited')
  })

  it('exactly at the 5,000 cap nothing is cut, so no truncation note', async () => {
    caseRead.total = 5000
    const { text } = await run()
    expect(dataLines(text)).toHaveLength(5000)
    expect(text).not.toContain('# Export limited')
  })

  it('one case past the cap exports 5,000 rows and says the export was limited', async () => {
    caseRead.total = 5001
    const { text } = await run()
    expect(dataLines(text)).toHaveLength(5000)
    expect(text.startsWith('# Export limited to first 5000 rows')).toBe(true)
  })

  it('a LATER page that fails answers 500, never a 200 with only the first 1,000 rows', async () => {
    caseRead.total = 2500
    caseRead.failAfterRows = 1000
    const { res, text } = await run()
    expect(res.status).toBe(500)
    expect(text).toContain('Export failed')
  })

  it('a case closed between page reads does not shift later pages: no row twice, no new row mid-file', async () => {
    caseRead.total = 1500
    caseRead.injectAfterFirstFullPage = { ...closedCase(9999), closed_at: '2026-10-01T00:00:00Z' }
    const { text } = await run()
    const lines = dataLines(text)
    expect(lines).toHaveLength(1500)
    expect(new Set(lines).size).toBe(1500)
    expect(text).not.toContain('G9999')
  })

  it('a case committed between pages with a closed_at EQUAL to rows already read (one batch stamp) produces no duplicate', async () => {
    caseRead.total = 1500
    // Same closed_at as every row, id sorts above them: it belongs ahead of the rows already read, which an OFFSET page 2 shifts by one.
    caseRead.injectAfterFirstFullPage = closedCase(9999)
    const { text } = await run()
    const lines = dataLines(text)
    expect(lines).toHaveLength(1500)
    expect(new Set(lines).size).toBe(1500)
  })
})
