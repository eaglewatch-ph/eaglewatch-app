// The approval queue page: a FAILED count / list read reaches the client as "unknown" (null / flagged), never as a zero
// or an empty list. Successful reads are unchanged.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))

const access = {
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(),
}
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set<string>() })),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-05-20', getRequestNow: () => Date.parse('2026-05-20T04:00:00Z') }))

type Call = [string, unknown[]]
type Res = { data: unknown; count?: number | null; error: unknown; status?: number }
// Decides a query's result from the view it reads and the chain of calls made on it.
let decide: (view: string, calls: Call[]) => Res | null
const OK_COUNT: Res = { data: null, count: 7, error: null, status: 200 }

function query(view: string): any {
  const calls: Call[] = []
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') {
        return (res: (v: unknown) => void) => res(decide(view, calls) ?? (calls.some(([m]) => m === 'select' && JSON.stringify(calls[0][1]).includes('count'))
          ? OK_COUNT : { data: [], error: null, status: 200 }))
      }
      if (p === 'maybeSingle') return async () => decide(view, calls) ?? { data: null, error: null, status: 200 }
      return (...args: unknown[]) => { calls.push([p, args]); return proxy }
    },
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: (v: string) => query(v) })) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => false), createAdminClient: vi.fn() }))
const loadSectionPage = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', async (orig) => ({
  ...(await orig<typeof import('@/app/dashboard/reports/admin/sa-payroll/queue-loader')>()),
  loadSectionPage: (...a: unknown[]) => loadSectionPage(...a),
}))
vi.mock('@/lib/sa-payroll/ledger-batch', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/ledger-batch')>()),
  loadSaPayrollLedgersForPairs: vi.fn(async () => ({ ledgers: new Map(), truncated: 0 })),
}))
vi.mock('@/lib/sa-payroll/queue-annotations', () => ({ annotateQueueRows: vi.fn(async () => new Map()) }))

import QueuePage from '@/app/dashboard/reports/admin/sa-payroll/page'

function find(node: any, pred: (p: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? find(node.props.children, pred) : null
}
const clientProps = async (sp: Record<string, string> = {}) => {
  const tree = await QueuePage({ searchParams: Promise.resolve(sp) })
  return find(tree, (p) => Array.isArray(p.sections))!.props as {
    stats: Record<string, unknown>; listsUnavailable: Record<string, boolean>; periods: unknown[]
    lensCounts: Record<string, number | undefined>; grandTotal: number | undefined; pendingMatching: number | null
    sections: Array<{ statusId: string; loadFailed?: boolean; totalRows: number }>
  }
}

const FAIL: Res = { data: null, count: null, error: { message: 'boom' }, status: 500 }
const NETWORK: Res = { data: null, count: null, error: null, status: 0 }
const eqIs = (calls: Call[], col: string, val: string | boolean) => calls.some(([m, a]) => m === 'eq' && a[0] === col && a[1] === val)
const isOverdue = (calls: Call[]) => calls.some(([m, a]) => m === 'lt' && a[0] === 'period_deadline')

beforeEach(() => {
  decide = () => null
  loadSectionPage.mockReset()
  loadSectionPage.mockResolvedValue({ rows: [], totalRows: 0, failed: false })
})

describe('approval queue page - stat cards', () => {
  it('healthy reads: real counts, nothing flagged', async () => {
    const p = await clientProps()
    expect(p.stats).toEqual({ pending: 7, drafts: 7, overdueDrafts: 7, oldestPendingSubmittedAt: null, oldestPendingUnavailable: false })
    expect(p.listsUnavailable).toEqual({ periods: false, sas: false, reviewers: false })
  })

  it.each([['errors', FAIL], ['never reached the server (status 0)', NETWORK]])('pending count %s: null, not 0', async (_n, res) => {
    decide = (_v, calls) => (eqIs(calls, 'queue_status', 'pending') ? res : null)
    const p = await clientProps()
    expect(p.stats.pending).toBeNull()
    expect(p.stats.drafts).toBe(7)
    expect(p.stats.overdueDrafts).toBe(7)
  })

  it('drafts count fails: null, the others untouched', async () => {
    decide = (_v, calls) => (eqIs(calls, 'queue_status', 'draft') ? FAIL : null)
    const p = await clientProps()
    expect(p.stats.drafts).toBeNull()
    expect(p.stats.pending).toBe(7)
  })

  it('overdue count fails: null, the others untouched', async () => {
    decide = (_v, calls) => (isOverdue(calls) ? FAIL : null)
    const p = await clientProps()
    expect(p.stats.overdueDrafts).toBeNull()
    expect(p.stats.drafts).toBe(7)
  })

  it('oldest-pending read fails: flagged unavailable (a null date alone would read as "none pending")', async () => {
    decide = (_v, calls) => (calls.some(([m]) => m === 'limit') ? FAIL : null)
    const p = await clientProps()
    expect(p.stats.oldestPendingUnavailable).toBe(true)
    expect(p.stats.oldestPendingSubmittedAt).toBeNull()
  })
})

describe('approval queue page - filter lists', () => {
  it.each([
    ['v_sa_payroll_dmc_periods', 'periods'],
    ['v_sa_payroll_dmc_sas', 'sas'],
    ['v_sa_payroll_dmc_reviewers', 'reviewers'],
  ])('%s read fails: only that list is flagged', async (view, key) => {
    decide = (v) => (v === view ? FAIL : null)
    const p = await clientProps()
    expect(p.listsUnavailable).toEqual({ periods: false, sas: false, reviewers: false, [key]: true })
  })
  it('a successful empty list is not flagged', async () => {
    const p = await clientProps()
    expect(p.periods).toEqual([])
    expect(p.listsUnavailable.periods).toBe(false)
  })
})

const SA_ID = '00000000-0000-4000-8000-000000000009'
const hasLens = (calls: Call[]) => calls.some(([m, a]) => m === 'gt' && a[0] === 'total_hours')
// The unfiltered denominator: a bare scoped head count (no eq / comparison beyond the future-period rule).
const isGrandTotal = (calls: Call[]) => !calls.some(([m]) => ['eq', 'gt', 'gte', 'lt', 'is'].includes(m))

describe('approval queue page - lens pills, "select all matching" and the denominator', () => {
  it('healthy reads: counts everywhere', async () => {
    const p = await clientProps({ sa: SA_ID })
    expect(p.lensCounts).toEqual({ current_period: 7, overdue: 7, has_hours: 7, submitted_early: 7 })
    expect(p.pendingMatching).toBe(7)
    expect(p.grandTotal).toBe(7)
  })
  it.each([['errors', FAIL], ['never reached the server (status 0)', NETWORK]])('a lens count that %s is omitted (undefined), not 0; the other pills keep theirs', async (_n, res) => {
    decide = (_v, calls) => (hasLens(calls) ? res : null)
    const p = await clientProps()
    expect(p.lensCounts.has_hours).toBeUndefined()
    expect(p.lensCounts.current_period).toBe(7)
  })
  it('the Submitted early pill counts through the view column; when that count fails only that pill loses its number', async () => {
    decide = (_v, calls) => (eqIs(calls, 'submitted_early', true) ? FAIL : null)
    const p = await clientProps()
    expect(p.lensCounts.submitted_early).toBeUndefined()
    expect(p.lensCounts.has_hours).toBe(7)
  })
  it.each([['errors', FAIL], ['never reached the server (status 0)', NETWORK]])('pendingMatching that %s is null, not 0 (select-all not offered)', async (_n, res) => {
    decide = (_v, calls) => (eqIs(calls, 'queue_status', 'pending') && eqIs(calls, 'sa_id', SA_ID) ? res : null)
    const p = await clientProps({ sa: SA_ID })
    expect(p.pendingMatching).toBeNull()
    expect(p.stats.pending).toBe(7)
  })
  it.each([['errors', FAIL], ['never reached the server (status 0)', NETWORK]])('a grand total that %s is undefined (no "of N"), not the section sum', async (_n, res) => {
    decide = (_v, calls) => (isGrandTotal(calls) ? res : null)
    const p = await clientProps({ sa: SA_ID })
    expect(p.grandTotal).toBeUndefined()
  })
  it('no active filter: no denominator query, falls back to the section sum', async () => {
    loadSectionPage.mockResolvedValue({ rows: [], totalRows: 2, failed: false })
    const p = await clientProps()
    expect(p.grandTotal).toBe(8)
  })
})

describe('approval queue page - section reads', () => {
  it('a failed section is flagged loadFailed on its payload; the others are not', async () => {
    loadSectionPage.mockImplementation(async ({ section }: { section: string }) =>
      section === 'draft' ? { rows: [], totalRows: 0, failed: true } : { rows: [], totalRows: 0, failed: false })
    const p = await clientProps()
    expect(p.sections.map((s) => [s.statusId, !!s.loadFailed])).toEqual(
      p.sections.map((s) => [s.statusId, s.statusId === 'draft']),
    )
    expect(p.sections.some((s) => s.loadFailed)).toBe(true)
  })
})
