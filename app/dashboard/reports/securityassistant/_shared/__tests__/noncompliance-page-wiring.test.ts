import { describe, it, expect, vi, beforeEach } from 'vitest'

// Pins the PAGE wiring of `viewerCanOpenInspection` (owner decision 2026-10-06):
// the loader tests prove the flag is honoured, these prove each Non-Compliance
// page derives it from the viewer's roles via canOpenSoundoffInspection — not a
// constant, and not the page's own `isAdmin` (which is supervisor || the admin tier).
// The real canOpenSoundoffInspection runs; only the roles source is mocked.

let viewerRoles: string[] = []
// Restriction keys ('classification:section:action') of the admin matrix the page's approver check reads; the one classification is 'deployment'.
let restrictions: string[] = []

const rpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ rpc })) }))
// The SA pages now call requireSectionViewPage; this file is about the page wiring, not the gate.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/admin-rbac/access', async (orig) => {
  const actual = await orig<typeof import('@/lib/admin-rbac/access')>()
  return {
    ...actual,
    getAdminAccess: async () => ({
      userId: 'u-viewer',
      roles: viewerRoles,
      isActive: true,
      isSuperAdmin: viewerRoles.includes('super_admin'),
      isDepartmentManager: viewerRoles.includes('department_manager'),
      isAdmin: viewerRoles.some((r) => ['admin', 'super_admin', 'department_manager'].includes(r)),
      classifications: ['deployment'],
      managerClassifications: [],
      restrictions: new Set(restrictions),
    }),
  }
})
vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({
  getCurrentUserRoles: vi.fn(async () => viewerRoles),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))
const getHeadClientIds = vi.hoisted(() => vi.fn(async (): Promise<string[]> => ['c-head']))
vi.mock('@/lib/sa-scope/head', () => ({ getHeadClientIds }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/PlanetSportsTabBar', () => ({ default: () => null }))
vi.mock('@/components/reports/NonComplianceDashboard', () => ({ default: () => null }))

const loadNonComplianceData = vi.fn()
vi.mock('../noncompliance-loader', () => ({
  defaultPeriod: () => ({ start: '2026-09-06', end: '2026-10-06' }),
  loadNonComplianceData: (...a: unknown[]) => loadNonComplianceData(...a),
}))

import Dashboard from '@/components/reports/NonComplianceDashboard'
import McdoPage from '../../mcdonalds/noncompliance/page'
import PsPage from '../../planet-sports/noncompliance/page'

const PAGES = [
  ["McDonald's", McdoPage, 'mcdonalds'],
  ['Planet Sports', PsPage, 'planet-sports'],
] as const

const DEFAULT_RESULT = {
  summary: { totals: { attendance: 0, uir: 0, inspection: 0 }, kindCounts: { attendance: {}, uir: {}, inspection: {} }, leaders: { attendance: {}, uir: {}, inspection: {} } },
  pages: { attendance: { total: 0, rows: [] }, uir: { total: 0, rows: [] }, inspection: { total: 0, rows: [] } },
  allStart: '2025-03-01', search: 'cruz',
  saOptions: [], detachments: [],
  canFilterBySa: false, currentSaFilter: '', periodStart: '2026-09-06', periodEnd: '2026-10-06', loadError: null,
}

beforeEach(() => {
  viewerRoles = []
  restrictions = []
  getHeadClientIds.mockClear()
  rpc.mockReset()
  rpc.mockResolvedValue({ data: ['d-own'], error: null })
  loadNonComplianceData.mockReset()
  loadNonComplianceData.mockResolvedValue(DEFAULT_RESULT)
})

// The page returns a React element tree; find the dashboard element in it (nothing is rendered).
type El = { type?: unknown; props?: { children?: unknown } }
function findElement(node: unknown, type: unknown): El | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const c of node) { const f = findElement(c, type); if (f) return f } return null }
  const el = node as El
  if (el.type === type) return el
  return findElement(el.props?.children, type)
}

describe.each(PAGES)('%s non-compliance page', (_name, Page, clientKind) => {
  async function flagFor(roles: string[]) {
    viewerRoles = roles
    await Page({ searchParams: Promise.resolve({}) })
    expect(loadNonComplianceData).toHaveBeenCalledTimes(1)
    const arg = loadNonComplianceData.mock.calls[0][0]
    expect(arg.clientKind).toBe(clientKind)
    return arg.viewerCanOpenInspection
  }

  it('passes false for a pure supervisor (admitted to the page, not to inspection details)', async () => {
    expect(await flagFor(['supervisor'])).toBe(false)
  })

  it('passes true for an SA (guard + supervisor + sa)', async () => {
    expect(await flagFor(['guard', 'supervisor', 'sa'])).toBe(true)
  })

  // The page's own gate admits supervisor / the admin tier / sa, so admin is an
  // admin-tier role that reaches the loader here (super_admin and
  // department_manager are covered separately below).
  it('passes true for an admin', async () => {
    expect(await flagFor(['admin'])).toBe(true)
  })

  // Owner decision 2026-10-06 (E2): the admin tier is admitted explicitly, not
  // only through the write-time-injected 'admin' role. These viewers carry NO
  // 'admin', so only an explicit isAdminRole(roles) lets them in.
  it.each([['super_admin'], ['department_manager']])(
    'admits a %s (without the injected admin role) and passes the inspection flag',
    async (role) => {
      expect(await flagFor([role])).toBe(true)
    },
  )

  // Owner decision 2026-12-21: Approve… shows only for the admin tier holding view + edit on reports-sa. Catches an SA / supervisor
  // (or a write-restricted admin) being offered Approve… on the page.
  it.each([
    [['supervisor'], [], false],
    [['guard', 'supervisor', 'sa'], [], false],
    [['admin'], ['deployment:reports-sa:write'], false],
    [['admin'], [], true],
    [['department_manager'], [], true],
  ] as const)('canApprove for roles %j with restrictions %j is %s', async (roles, restricted, expected) => {
    viewerRoles = [...roles]
    restrictions = [...restricted]
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const el = findElement(tree, Dashboard) as { props?: { canApprove?: boolean } } | null
    expect(el?.props?.canApprove).toBe(expected)
  })

  it('reads q and passes it to the loader as the search; hands the dashboard the summary, pages, allStart, search and client kind', async () => {
    viewerRoles = ['admin']
    const tree = await Page({ searchParams: Promise.resolve({ q: 'cruz', sa: 's1', detachment: 'd1', guard: 'g1' }) })
    const arg = loadNonComplianceData.mock.calls[0][0]
    expect(arg).toMatchObject({ search: 'cruz', saFilter: 's1', detachmentFilter: 'd1', guardFilter: 'g1' })
    // the admin tier is unscoped already: no head lookup
    expect(arg.headClientIds).toEqual([])
    expect(getHeadClientIds).not.toHaveBeenCalled()
    const dashboard = findElement(tree, Dashboard)
    expect(dashboard?.props).toMatchObject({
      clientKind, allStart: '2025-03-01', search: 'cruz',
      summary: expect.objectContaining({ totals: { attendance: 0, uir: 0, inspection: 0 } }),
      pages: expect.objectContaining({ attendance: { total: 0, rows: [] } }),
      currentDetachment: 'd1', currentGuard: 'g1',
    })
  })

  // R1-F2: a head SA (who usually also holds supervisor) keeps the whole client, so the page passes the viewer's head clients
  // (the loader treats the admin tier OR head of the client as unscoped); only the admin tier is isAdmin.
  it('passes the head client ids for an SA, and the admin tier only as isAdmin', async () => {
    viewerRoles = ['guard', 'supervisor', 'sa']
    await Page({ searchParams: Promise.resolve({}) })
    expect(loadNonComplianceData.mock.calls[0][0]).toMatchObject({ isAdmin: false, isSA: true, headClientIds: ['c-head'] })
  })

  // R2-F1: the SA dropdown is gated on the loader's read-scope answer (admin tier or head of THIS client), never on the page's
  // looser supervisor-or-admin gate: a supervisor / own-stores SA would get a dropdown the server ignores.
  it.each([[false, ['supervisor']], [false, ['guard', 'supervisor', 'sa']], [true, ['guard', 'supervisor', 'sa']], [true, ['admin']]])(
    'hands the dashboard isAdmin=%s (the loader\'s canFilterBySa) for roles %j',
    async (canFilterBySa, roles) => {
      viewerRoles = roles
      loadNonComplianceData.mockResolvedValue({ ...DEFAULT_RESULT, canFilterBySa })
      const tree = await Page({ searchParams: Promise.resolve({}) })
      expect(findElement(tree, Dashboard)?.props).toMatchObject({ isAdmin: canFilterBySa })
    },
  )

  it('does not look up head clients for a pure supervisor', async () => {
    viewerRoles = ['supervisor']
    await Page({ searchParams: Promise.resolve({}) })
    expect(loadNonComplianceData.mock.calls[0][0]).toMatchObject({ isAdmin: false, isSA: false, headClientIds: [] })
    expect(getHeadClientIds).not.toHaveBeenCalled()
  })

  // Task 2 (A4): the Action menu follows the viewer's WRITE scope, computed once per page render and handed to the dashboard.
  describe('writableDetachmentIds', () => {
    it('is null for the admin tier (every row) and does not call the scope RPC', async () => {
      viewerRoles = ['department_manager']
      const tree = await Page({ searchParams: Promise.resolve({}) })
      expect(findElement(tree, Dashboard)?.props).toMatchObject({ writableDetachmentIds: null })
      expect(rpc).not.toHaveBeenCalled()
    })

    it('is the session viewer_scope_detachment_ids() for a supervisor / SA, fetched exactly once', async () => {
      viewerRoles = ['guard', 'supervisor', 'sa']
      rpc.mockResolvedValue({ data: ['d-own', 'd-head'], error: null })
      const tree = await Page({ searchParams: Promise.resolve({}) })
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(rpc).toHaveBeenCalledWith('viewer_scope_detachment_ids')
      expect(findElement(tree, Dashboard)?.props).toMatchObject({ writableDetachmentIds: ['d-own', 'd-head'] })
    })

    it('fails closed to [] when the RPC errors (no menus anywhere)', async () => {
      viewerRoles = ['supervisor']
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'boom' } })
      const tree = await Page({ searchParams: Promise.resolve({}) })
      expect(findElement(tree, Dashboard)?.props).toMatchObject({ writableDetachmentIds: [] })
      log.mockRestore()
    })
  })

  it('redirects a plain guard to /dashboard', async () => {
    viewerRoles = ['guard']
    await expect(Page({ searchParams: Promise.resolve({}) })).rejects.toThrow('redirect /dashboard')
    expect(loadNonComplianceData).not.toHaveBeenCalled()
  })
})
