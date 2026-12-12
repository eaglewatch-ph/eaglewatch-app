import { describe, it, expect, vi, beforeEach } from 'vitest'

// The four SA inspection detail pages used to check only "is somebody signed
// in" and relied on RLS alone. These tests pin the page-level check: the
// submitter, the SA the inspection is filed under (primary or linked login) and
// admins / supervisors get the page; any other signed-in account gets 404.
//
// Owner decision 2026-10-06: on all FOUR SA inspection detail pages (McDonald's
// SP, Planet Sports SP, Planet Sports DET, generic Other Detachments) a
// supervisor who is not also an SA is refused as well. Every real SA profile
// carries `supervisor` (e.g. ['guard','supervisor','sa']), so the gate is
// canOpenSoundoffInspection, never "not supervisor". canViewSaInspection itself
// is unchanged (it still admits a bare supervisor; the pages narrow on top).

const ownEmployee = vi.fn<(...a: unknown[]) => Promise<string | null>>()
let authUser: { id: string } | null = { id: 'u-viewer' }
// The section gate has its own tests (require-section-view-page, sa-pages-section-gate);
// this file is about the page's own role / scope behaviour.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ userId: 'u-viewer', isAdmin: false, roles: [], isSuperAdmin: false, isDepartmentManager: false, classifications: [], managerClassifications: [], restrictions: new Set<string>() })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => authUser),
  findEmployeeIdForUser: (...a: unknown[]) => ownEmployee(...a),
}))

class NotFound extends Error {}
vi.mock('next/navigation', () => ({
  notFound: () => { throw new NotFound('NEXT_NOT_FOUND') },
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))

const INSPECTION_TABLES = new Set([
  'sa_inspections_sp', 'sa_inspections_det', 'sa_inspections_planet_sports_sp', 'sa_inspections_planet_sports_det',
])
let record: Record<string, unknown>
let viewerRoles: string[]
// Every builder method chains; awaiting resolves by table.
function client() {
  return {
    from: (table: string) => {
      const result = INSPECTION_TABLES.has(table) ? { data: record, error: null }
        : table === 'profiles' ? { data: { status: 'active', roles: viewerRoles }, error: null }
        : { data: null, error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : () => chain,
      })
      return chain
    },
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null }) }) },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-02T00:00:00Z'), getRequestTodayPHT: () => '2026-10-02' }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDetail', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDetail', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/det/[id]/InspectionDetDetail', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/[id]/PsDetInspectionDetail', () => ({ default: () => null }))

import { canViewSaInspection } from '../inspection-view-access'
import McdoSpPage from '@/app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/page'
import PsSpPage from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/page'
import DetPage from '@/app/dashboard/reports/securityassistant/inspection/det/[id]/page'
import PsDetPage from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/[id]/page'

const NARROWED_PAGES = [
  ["McDonald's SP", McdoSpPage],
  ['Planet Sports SP', PsSpPage],
  ['Planet Sports DET', PsDetPage],
  ['Detachment (DET)', DetPage],
] as const

const open = (Page: (p: { params: Promise<{ id: string }> }) => Promise<unknown>) =>
  Page({ params: Promise.resolve({ id: 'insp-1' }) })

beforeEach(() => {
  authUser = { id: 'u-viewer' }
  viewerRoles = ['guard']
  ownEmployee.mockReset().mockResolvedValue(null)
  record = { id: 'insp-1', submitted_by: 'u-author', sa_id: 'emp-sa', submitted_at: '2026-10-01T02:00:00Z', detachments: null, photo_url: null }
})

describe('canViewSaInspection', () => {
  it.each([['admin'], ['super_admin'], ['department_manager'], ['supervisor'], ['sa', 'supervisor']])('lets a %s in without an employee lookup', async (...roles) => {
    expect(await canViewSaInspection({}, 'u-viewer', roles, record)).toBe(true)
    expect(ownEmployee).not.toHaveBeenCalled()
  })

  it('lets the submitter in', async () => {
    expect(await canViewSaInspection({}, 'u-author', ['sa'], record)).toBe(true)
  })

  it("lets the SA it is filed under in from a linked login", async () => {
    ownEmployee.mockResolvedValue('emp-sa')
    expect(await canViewSaInspection({}, 'u-linked', ['sa'], record)).toBe(true)
  })

  it('refuses any other signed-in account', async () => {
    ownEmployee.mockResolvedValue('emp-someone-else')
    expect(await canViewSaInspection({}, 'u-viewer', ['guard'], record)).toBe(false)
  })

  it('refuses when the account has no employee record', async () => {
    expect(await canViewSaInspection({}, 'u-viewer', ['sa'], record)).toBe(false)
  })

  it('refuses a record with no SA and a different submitter, without a lookup', async () => {
    expect(await canViewSaInspection({}, 'u-viewer', ['sa'], { submitted_by: 'u-author', sa_id: null })).toBe(false)
    expect(ownEmployee).not.toHaveBeenCalled()
  })
})

describe.each(NARROWED_PAGES)('%s detail page', (_, Page) => {
  it('404s for a signed-in account that is not the submitter, its SA, or an admin/supervisor', async () => {
    await expect(open(Page)).rejects.toBeInstanceOf(NotFound)
  })

  it('renders for the submitter', async () => {
    authUser = { id: 'u-author' }
    viewerRoles = ['sa']
    await expect(open(Page)).resolves.toBeTruthy()
  })

  it('renders for the SA it is filed under, signed in with a linked login', async () => {
    authUser = { id: 'u-linked' }
    viewerRoles = ['sa']
    ownEmployee.mockResolvedValue('emp-sa')
    await expect(open(Page)).resolves.toBeTruthy()
  })

  // super_admin / department_manager reach these pages through isAdminRole, not
  // only through the 'admin' role injected at write time.
  it.each([['admin'], ['super_admin'], ['department_manager']])('renders for the admin tier (%s, no other role)', async (role) => {
    viewerRoles = [role]
    await expect(open(Page)).resolves.toBeTruthy()
  })
})

describe.each(NARROWED_PAGES)('%s detail page — supervisors who are not SAs', (_, Page) => {
  it('404s for a supervisor who is not also an SA', async () => {
    viewerRoles = ['supervisor']
    await expect(open(Page)).rejects.toBeInstanceOf(NotFound)
  })

  it('404s for a supervisor + guard without the sa role', async () => {
    viewerRoles = ['guard', 'supervisor']
    await expect(open(Page)).rejects.toBeInstanceOf(NotFound)
  })

  it('404s for a pure supervisor even on a report they filed themselves', async () => {
    authUser = { id: 'u-author' }
    viewerRoles = ['supervisor']
    await expect(open(Page)).rejects.toBeInstanceOf(NotFound)
  })

  it('renders any report for an SA-shaped profile (guard + supervisor + sa)', async () => {
    viewerRoles = ['guard', 'supervisor', 'sa']
    await expect(open(Page)).resolves.toBeTruthy()
    expect(ownEmployee).not.toHaveBeenCalled()
  })

  it('still refuses a bare sa who is neither the submitter nor the filed-under SA', async () => {
    viewerRoles = ['sa']
    ownEmployee.mockResolvedValue('emp-someone-else')
    await expect(open(Page)).rejects.toBeInstanceOf(NotFound)
  })
})
