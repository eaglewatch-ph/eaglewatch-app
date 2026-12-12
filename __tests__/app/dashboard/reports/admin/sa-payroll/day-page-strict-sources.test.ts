// A strict-ledger source returning an ERROR RESULT (not a mocked loader that throws): the page must disable ticking and show no pay number.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/sa-payroll/grid-builder', () => { throw new Error('the day page must not use the non-strict grid') })

const mkAccess = () => ({
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set<string>(),
})
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => mkAccess()),
}))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set(['emp-1']) })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const q: any = {
        select: () => q, eq: () => q,
        maybeSingle: async () => ({
          data: {
            id: 'dmc-1', sa_id: 'emp-2', review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z', employees: { full_name: 'SA' },
            payroll_periods: { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-03' },
          },
          error: null,
        }),
      }
      return q
    },
  })),
}))
const adminClient = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => adminClient.current) }))
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({ loadDayReviewsForDmc: vi.fn(async () => []) }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ loadReviewerNames: vi.fn(async () => ({})) }))
// ledger-loader and day-data are the REAL modules.

import SaPayrollDayPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/day/[date]/page'

const ok = (data: unknown[]) => ({ data, error: null })
const TABLES = [
  'sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_det', 'sa_inspections_planet_sports_det',
  'sa_other_activities', 'sa_critical_incidents', 'sa_soundoffs', 'dtr_entries', 'app_settings',
]
function world(failing?: string) {
  const tables: Record<string, { select: unknown }> = {}
  for (const t of TABLES) tables[t] = { select: t === failing ? { data: null, error: { message: 'boom' } } : ok([]) }
  adminClient.current = fakeSupabase({ tables: tables as never }).client
}
function find(node: any, pred: (p: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const r = find(n, pred); if (r) return r } return null }
  if (node.props && pred(node.props)) return node
  return node.props ? find(node.props.children, pred) : null
}
async function page() {
  const tree = await SaPayrollDayPage({ params: Promise.resolve({ id: 'dmc-1', date: '2026-05-02' }) })
  return {
    bar: find(tree, (p) => 'mode' in p && 'dmcId' in p)?.props,
    sections: find(tree, (p) => 'pay' in p && 'slice' in p && 'visits' in p)?.props,
  }
}

describe('day page with the real strict loaders', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('(a) every source ok: active, pay is a zero-filled object', async () => {
    world()
    const { bar, sections } = await page()
    expect(bar.mode).toBe('active')
    expect(sections.pay).toEqual({ workedMins: 0, mcdo: 0, operation: 0, admin: 0 })
  })
  it.each(['sa_inspections_sp', 'sa_other_activities', 'sa_soundoffs', 'dtr_entries'])(
    '(b) %s returning an error result: disabled, "the payroll", slice and pay null',
    async (failing) => {
      world(failing)
      const { bar, sections } = await page()
      expect(bar.mode).toBe('disabled')
      expect(bar.disabledReason).toContain('the payroll')
      expect(sections.slice).toBeNull()
      expect(sections.pay).toBeNull()
    },
  )
})
