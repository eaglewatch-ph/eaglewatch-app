// The queue page reads the viewer's ticked days ONCE for the eligible pending rows (viewer can tick, not their own DMC)
// and a failed read renders as unknown (null -> "—"), never as 0/N.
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
  canEditSection: vi.fn(() => canEdit),
}))
let canEdit = true
let ownRead: { ok: boolean; ids?: Set<string> } = { ok: true, ids: new Set<string>(['sa-own']) }
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ownRead),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-05-20', getRequestNow: () => Date.parse('2026-05-20T04:00:00Z') }))

function query(): any {
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') return (res: (v: unknown) => void) => res({ data: [], count: 0, error: null })
      if (p === 'maybeSingle') return async () => ({ data: null, error: null })
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: () => query() })) }))
const adminClient = { marker: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => adminClient) }))

const raw = (id: string, over: Record<string, unknown>) => ({
  id, sa_id: 'sa-1', sa_name: 'Claro', sa_guard_code: null, payroll_period_id: 'p1', period_code: '0926',
  period_start: '2026-05-01', period_end: '2026-05-16', period_deadline: null, queue_status: 'pending',
  total_mcdo_hours: 40, total_operation_hours: 40, total_admin_hours: 6.5, total_hours: 86.5,
  submitted_at: '2026-05-16T00:00:00Z', reviewed_at: null, reviewer_id: null, reviewer_notes: null, ...over,
})
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', async (orig) => ({
  ...(await orig<typeof import('@/app/dashboard/reports/admin/sa-payroll/queue-loader')>()),
  loadSectionPage: vi.fn(async ({ section }: { section: string }) => ({
    rows: section === 'pending'
      ? [raw('p1', {}), raw('p2', { sa_id: 'sa-own' })]
      : section === 'draft' ? [raw('d1', { queue_status: 'draft', submitted_at: null })] : [],
    totalRows: 1,
  })),
}))
vi.mock('@/lib/sa-payroll/ledger-batch', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/ledger-batch')>()),
  loadSaPayrollLedgersForPairs: vi.fn(async () => ({ ledgers: new Map(), truncated: 0 })),
}))
vi.mock('@/lib/sa-payroll/queue-annotations', () => ({ annotateQueueRows: vi.fn(async () => new Map()) }))
const listMyDayReviewDates = vi.fn()
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({ listMyDayReviewDates: (...a: unknown[]) => listMyDayReviewDates(...a) }))

import QueuePage from '@/app/dashboard/reports/admin/sa-payroll/page'

function find(node: any, pred: (p: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? find(node.props.children, pred) : null
}
const rowsById = async () => {
  const tree = await QueuePage({ searchParams: Promise.resolve({}) })
  const sections = find(tree, (p) => Array.isArray(p.sections))?.props.sections as Array<{ rows: Array<{ id: string }> }>
  return Object.fromEntries(sections.flatMap((s) => s.rows).map((r) => [r.id, r as Record<string, unknown>]))
}

beforeEach(() => {
  canEdit = true
  ownRead = { ok: true, ids: new Set(['sa-own']) }
  listMyDayReviewDates.mockReset()
  listMyDayReviewDates.mockResolvedValue(new Map([['p1', ['2026-05-01', '2026-05-02']]]))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('queue page day progress', () => {
  it('one read, only the eligible pending ids (no drafts, no own DMC), with the viewer\'s user id', async () => {
    const rows = await rowsById()
    expect(listMyDayReviewDates).toHaveBeenCalledTimes(1)
    expect(listMyDayReviewDates).toHaveBeenCalledWith(adminClient, ['p1'], 'user-1')
    expect(rows.p1.dayProgress).toEqual({ mine: 2, total: 16 })
    expect(rows.p2.dayProgress).toBeUndefined()
    expect(rows.d1.dayProgress).toBeUndefined()
  })
  it('a failed read is unknown (null), never 0/16', async () => {
    listMyDayReviewDates.mockRejectedValue(new Error('boom'))
    const rows = await rowsById()
    expect(rows.p1.dayProgress).toBeNull()
  })
  it('a view-only viewer gets no progress and no read', async () => {
    canEdit = false
    const rows = await rowsById()
    expect(listMyDayReviewDates).not.toHaveBeenCalled()
    expect(rows.p1.dayProgress).toBeUndefined()
  })
  it('an unreadable own-employee set (cannot tell own DMCs) shows no progress and makes no read', async () => {
    ownRead = { ok: false }
    const rows = await rowsById()
    expect(listMyDayReviewDates).not.toHaveBeenCalled()
    expect(rows.p1.dayProgress).toBeUndefined()
  })
})
