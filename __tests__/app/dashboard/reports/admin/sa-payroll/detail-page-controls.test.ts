// The DMC detail page must show Delete / cover-up pay-status controls only when
// the server would allow the write: admin + reports-admin EDIT + not the admin's
// own DMC (and own-record unreadable = no controls, fail closed).
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set(), ...o,
})
let access: Access
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

let dmcSaId: string
function query(overrides: Record<string, unknown> = {}): any {
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') return (res: (v: unknown) => void) => res({ data: [], error: null })
      if (p in overrides) return overrides[p]
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => query({
      single: async () => ({
        data: {
          id: 'dmc-1', sa_id: dmcSaId, payroll_period_id: 'p1', review_status: 'pending', reviewer_notes: null,
          reviewed_at: null, submitted_at: '2026-05-16T00:00:00Z', employees: { full_name: 'SA' },
          payroll_periods: { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' },
        },
      }),
    }),
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/sa-payroll/grid-builder', () => ({
  buildSAPayrollGrid: vi.fn(async () => ({ ledger: { totals: {}, coverUps: [], dayOffs: [] }, dailyLedger: {} })),
}))
vi.mock('@/lib/sa-payroll/coverup-reviews', () => ({ getCoverupReviews: vi.fn(async () => new Map()) }))

import DetailPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/page'

/** Depth-first search of a React element tree for an element whose props satisfy `pred`. */
function find(node: any, pred: (p: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? find(node.props.children, pred) : null
}
async function controls() {
  const tree = await DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })
  return {
    panel: find(tree, (p) => 'canDelete' in p)?.props,
    grid: find(tree, (p) => 'canReviewCoverups' in p)?.props,
  }
}

describe('detail page controls mirror the server rule', () => {
  beforeEach(() => { dmcSaId = 'emp-2'; own = { ok: true, ids: new Set(['emp-1']) }; access = mk({}) })

  it("admin with edit on another SA's DMC: decide, delete and cover-up controls all on", async () => {
    const { panel, grid } = await controls()
    expect(panel).toMatchObject({ canReview: true, canDelete: true })
    expect(grid.canReviewCoverups).toBe(true)
  })
  it('admin WITHOUT reports-admin edit (read-only): Delete and cover-up controls off', async () => {
    access = mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    const { panel, grid } = await controls()
    expect(panel).toMatchObject({ canReview: false, canDelete: false })
    expect(grid.canReviewCoverups).toBe(false)
  })
  it("admin's OWN DMC: all controls off", async () => {
    dmcSaId = 'emp-1'
    const { panel, grid } = await controls()
    expect(panel).toMatchObject({ canReview: false, canDelete: false })
    expect(grid.canReviewCoverups).toBe(false)
  })
  it('own-record lookup failed: all controls off (fail closed)', async () => {
    own = { ok: false }
    const { panel, grid } = await controls()
    expect(panel).toMatchObject({ canReview: false, canDelete: false })
    expect(grid.canReviewCoverups).toBe(false)
  })
})
