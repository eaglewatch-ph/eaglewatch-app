// The queue page must hand every visible row to annotateQueueRows (service role
// only when one exists) and merge the result onto the row it renders, so the pill
// the reviewer sees is the one the shared helper computed.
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
let adminAvailable = true
const adminClient = { marker: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: vi.fn(() => adminClient) }))

const raw = (id: string, over: Record<string, unknown>) => ({
  id, sa_id: 'sa-1', sa_name: 'Claro', sa_guard_code: null, payroll_period_id: 'p1', period_code: '0926',
  period_start: '2026-05-01', period_end: '2026-05-15', period_deadline: null, queue_status: 'pending',
  total_mcdo_hours: 40, total_operation_hours: 40, total_admin_hours: 6.5, total_hours: 86.5,
  submitted_at: '2026-05-16T00:00:00Z', reviewed_at: null, reviewer_id: null, reviewer_notes: null, ...over,
})
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', async (orig) => ({
  ...(await orig<typeof import('@/app/dashboard/reports/admin/sa-payroll/queue-loader')>()),
  loadSectionPage: vi.fn(async ({ section }: { section: string }) => ({
    rows: section === 'pending' ? [raw('p1', {})] : section === 'draft' ? [raw('d1', { queue_status: 'draft', submitted_at: null })] : [],
    totalRows: 1,
  })),
}))
vi.mock('@/lib/sa-payroll/ledger-batch', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/ledger-batch')>()),
  loadSaPayrollLedgersForPairs: vi.fn(async () => ({ ledgers: new Map(), truncated: 0 })),
}))

const annotateQueueRows = vi.fn()
vi.mock('@/lib/sa-payroll/queue-annotations', () => ({ annotateQueueRows: (...a: unknown[]) => annotateQueueRows(...a) }))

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
  adminAvailable = true
  annotateQueueRows.mockReset()
  annotateQueueRows.mockResolvedValue(new Map<string, unknown>([
    ['p1', { verification: { kind: 'changed', storedHours: 86.5, currentHours: 91 }, refusedSubmit: null }],
    ['d1', { verification: null, refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: '/x' } }],
  ]))
})

describe('queue page annotations', () => {
  it('merges the helper\'s verdict and refusal onto the rendered rows', async () => {
    const rows = await rowsById()
    expect(rows.p1.verification).toEqual({ kind: 'changed', storedHours: 86.5, currentHours: 91 })
    expect(rows.d1.refusedSubmit).toEqual({ at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: '/x' })
  })
  it('passes the service-role client plus every visible row to the helper', async () => {
    await rowsById()
    const [admin, , passed] = annotateQueueRows.mock.calls[0]
    expect(admin).toBe(adminClient)
    expect((passed as Array<{ id: string }>).map((r) => r.id).sort()).toEqual(['d1', 'p1'])
  })
  it('without a service role the helper gets null (rows come back "unavailable", not clean)', async () => {
    adminAvailable = false
    await rowsById()
    expect(annotateQueueRows.mock.calls[0][0]).toBeNull()
  })
  it('a row the helper has no entry for renders as unknown (never clean / never-refused) rather than crashing', async () => {
    annotateQueueRows.mockResolvedValue(new Map())
    const rows = await rowsById()
    expect(rows.p1.verification).toEqual({ kind: 'unavailable' })
    expect(rows.d1.refusedSubmit).toBeNull()
    expect(rows.d1.refusalsUnavailable).toBe(true)
  })
})
