// Portal layout: which tab paths are hidden. The inspections rule (hiddenPortalTabs) keeps its fail-visible
// exits; the Guard Guide rule is separate and must hold in every one of them.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const INSPECTIONS = '/dashboard/supervisors-portal/inspections'
const GUIDE = '/dashboard/reports/guard/guide'

type PortalAccess = { userId: string; roles: string[]; isAdmin: boolean; isSupervisor: boolean; detachmentIds: string[]; detachments: []; supervisors: []; clients: [] }
let portal: PortalAccess
let adminAccess: AdminAccess | null
let inspectionResult: { data: { detachment_id: string }[] | null; error: unknown }

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: vi.fn(async () => portal) }))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => adminAccess),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => ({ select: () => ({ eq: () => ({ in: () => ({ limit: async () => inspectionResult }) }) }) }),
  })),
}))
vi.mock('@/components/nav/SupervisorsPortalHeader', () => ({ default: () => null }))
vi.mock('@/components/nav/SupervisorsPortalTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/SupervisorsPortalBottomBar', () => ({ default: () => null }))
vi.mock('@/components/nav/PortalBadgeProvider', () => ({ PortalBadgeProvider: ({ children }: { children: ReactNode }) => children }))
vi.mock('@/components/dashboard/launchpad/RecentsTracker', () => ({ default: () => null }))
vi.mock('@/components/monitoring/LayoutOverflowWatch', () => ({ default: () => null }))

import SupervisorsPortalLayout from '../layout'
import SupervisorsPortalBottomBar from '@/components/nav/SupervisorsPortalBottomBar'
import SupervisorsPortalTabBar from '@/components/nav/SupervisorsPortalTabBar'

const base: AdminAccess = {
  isActive: true, userId: 'u1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(),
}

/** Find every element of `type` in a React tree (no rendering: the layout is an async server component). */
function findAll(node: ReactNode, type: unknown, out: ReactElement<{ hiddenTabPaths?: string[] }>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, type, out))
  else if (isValidElement(node)) {
    const el = node as ReactElement<{ hiddenTabPaths?: string[]; children?: ReactNode }>
    if (el.type === type) out.push(el)
    findAll(el.props.children, type, out)
  }
  return out
}

async function hiddenPaths(): Promise<{ bottom: string[]; strip: string[] }> {
  const tree = await SupervisorsPortalLayout({ children: null })
  return {
    bottom: findAll(tree, SupervisorsPortalBottomBar)[0].props.hiddenTabPaths!,
    strip: findAll(tree, SupervisorsPortalTabBar)[0].props.hiddenTabPaths!,
  }
}

const supervisor = (detachmentIds: string[]): PortalAccess => ({
  userId: 'u1', roles: ['supervisor', 'guard'], isAdmin: false, isSupervisor: true,
  detachmentIds, detachments: [], supervisors: [], clients: [],
})
const adminPortal = (roles: string[]): PortalAccess => ({ ...supervisor([]), roles, isAdmin: true, isSupervisor: false })

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('GUARD_GUIDE_ENABLED', 'true')
  inspectionResult = { data: [{ detachment_id: 'd1' }], error: null }
  portal = supervisor(['d1'])
  adminAccess = { ...base, roles: portal.roles }
})

describe('layout hidden tab paths', () => {
  it('switch on: a supervisor with inspections enabled hides nothing', async () => {
    expect((await hiddenPaths()).bottom).toEqual([])
  })

  it('switch off: a supervisor hides only the Guard Guide row', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    expect((await hiddenPaths()).bottom).toEqual([GUIDE])
  })

  it('feeds the same list to the top strip and the bottom bar', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    inspectionResult = { data: [], error: null }
    const { bottom, strip } = await hiddenPaths()
    expect(bottom).toEqual([INSPECTIONS, GUIDE])
    expect(strip).toEqual(bottom)
  })

  describe('the guide rule survives every fail-visible exit of the inspections rule', () => {
    beforeEach(() => vi.stubEnv('GUARD_GUIDE_ENABLED', ''))

    it('zero detachments (inspections stays visible, guide still hidden)', async () => {
      portal = supervisor([])
      expect((await hiddenPaths()).bottom).toEqual([GUIDE])
    })

    it('inspection query error (fail visible, guide still hidden)', async () => {
      inspectionResult = { data: null, error: { code: 'x' } }
      expect((await hiddenPaths()).bottom).toEqual([GUIDE])
    })

    it('inspections off and switch off: both hidden', async () => {
      inspectionResult = { data: [], error: null }
      expect((await hiddenPaths()).bottom).toEqual([INSPECTIONS, GUIDE])
    })
  })

  describe('admins', () => {
    it('unrestricted admin, switch off: guide shown, inspections shown', async () => {
      vi.stubEnv('GUARD_GUIDE_ENABLED', '')
      portal = adminPortal(['admin'])
      adminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'] }
      expect((await hiddenPaths()).bottom).toEqual([])
    })

    it('restricted admin, switch ON: guide hidden (the early admin exit does not skip it)', async () => {
      portal = adminPortal(['admin'])
      adminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'], restrictions: new Set(['hr:reports-guard:all']) }
      expect((await hiddenPaths()).bottom).toEqual([GUIDE])
    })

    it('restricted admin who also holds sa and supervisor, switch ON: still hidden', async () => {
      portal = adminPortal(['admin', 'supervisor', 'sa', 'guard'])
      adminAccess = { ...base, roles: portal.roles, isAdmin: true, classifications: ['hr'], restrictions: new Set(['hr:reports-guard:all']) }
      expect((await hiddenPaths()).bottom).toEqual([GUIDE])
    })
  })
})
