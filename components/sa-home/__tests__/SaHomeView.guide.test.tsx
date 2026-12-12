// SaHomeView computes the Guide slot from the VIEWER (never an admin's ?as= subject), for the standalone home
// and for the McDonald's / Planet Sports dashboards (variant="dashboard").
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import type { AdminAccess } from '@/lib/admin-rbac/access'

let viewerRoles: string[]
let adminAccess: AdminAccess | null

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
  findEmployeeIdForUser: vi.fn(async () => 'emp-own'),
}))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => adminAccess),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { status: 'active', roles: viewerRoles } }),
          maybeSingle: async () => ({ data: table === 'employees' ? { full_name: 'Test SA' } : null }),
        }),
      }),
    }),
  })),
}))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/scope', () => ({
  getSaScopeForEmployee: vi.fn(async () => ({ detachmentIds: [], storeIds: [], stores: [], detachmentClients: {}, clients: [] })),
}))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/soundoff-state', () => ({
  getSaTodaySoundoffState: vi.fn(async () => ({ state: 'off' })),
  saDutyPill: vi.fn(() => ({ label: 'Off Duty', tone: 'warn' })),
}))
vi.mock('@/lib/sa-scope/head', () => ({
  getHeadClientIds: vi.fn(async () => []),
  loadHeadDetachmentIds: vi.fn(), loadHeadStores: vi.fn(),
}))
vi.mock('@/components/dashboard/role-home/RoleHomeHeader', () => ({ RoleHomeHeader: () => null }))
vi.mock('@/components/dashboard/role-home/RoleHomeGrid', () => ({ RoleHomeGrid: () => null }))
vi.mock('@/components/dashboard/role-home/SubjectHomePicker', () => ({ SubjectHomePicker: () => null }))
vi.mock('@/components/sa-home/SaClientTiles', () => ({ default: () => null }))
vi.mock('@/components/sa-home/HeadSaChip', () => ({ HeadSaChip: () => null }))
vi.mock('@/components/sa-home/SAHomeBottomBar', () => ({ default: () => null }))

import { SaHomeView } from '../SaHomeView'
import SAHomeBottomBar from '../SAHomeBottomBar'

const base: AdminAccess = {
  isActive: true, userId: 'u1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(),
}
const restrictedAdmin: AdminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'], restrictions: new Set(['hr:reports-guard:all']) }
const openAdmin: AdminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'] }

function findBar(node: ReactNode): ReactElement<{ showGuide?: boolean }> | null {
  if (Array.isArray(node)) { for (const n of node) { const r = findBar(n); if (r) return r } return null }
  if (!isValidElement(node)) return null
  const el = node as ReactElement<{ showGuide?: boolean; children?: ReactNode }>
  return el.type === SAHomeBottomBar ? el : findBar(el.props.children)
}
const showGuide = async (props: Parameters<typeof SaHomeView>[0]) => findBar(await SaHomeView(props))?.props.showGuide

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('GUARD_GUIDE_ENABLED', 'true')
  viewerRoles = ['sa', 'supervisor', 'guard']
  adminAccess = { ...base, roles: viewerRoles }
})

describe('SaHomeView Guide slot', () => {
  const standalone = { searchParams: Promise.resolve({}) }
  const mcdo = { searchParams: Promise.resolve({}), forcedClient: 'McDonalds' as const, variant: 'dashboard' as const }
  const planet = { searchParams: Promise.resolve({}), forcedClient: 'Planet Sports' as const, variant: 'dashboard' as const }

  it.each([['standalone', standalone], ["McDonald's dashboard", mcdo], ['Planet Sports dashboard', planet]])(
    'switch on: an SA gets the slot on the %s home', async (_n, props) => {
      expect(await showGuide(props)).toBe(true)
    })

  it.each([['standalone', standalone], ["McDonald's dashboard", mcdo], ['Planet Sports dashboard', planet]])(
    'switch off: an SA does not on the %s home', async (_n, props) => {
      vi.stubEnv('GUARD_GUIDE_ENABLED', '')
      expect(await showGuide(props)).toBe(false)
    })

  it('an unrestricted admin previewing an SA via ?as= gets the slot even with the switch off (the viewer is the admin)', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = ['admin']
    adminAccess = openAdmin
    expect(await showGuide({ searchParams: Promise.resolve({ as: 'emp-subject' }) })).toBe(true)
  })

  it('a restricted admin previewing an SA gets no slot, even with the switch on and a subject who could see it', async () => {
    viewerRoles = ['admin']
    adminAccess = restrictedAdmin
    expect(await showGuide({ searchParams: Promise.resolve({ as: 'emp-subject' }) })).toBe(false)
    expect(await showGuide({ ...mcdo, searchParams: Promise.resolve({ as: 'emp-subject' }) })).toBe(false)
  })
})
