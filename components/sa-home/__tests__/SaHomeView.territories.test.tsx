// SaHomeView shows the Territories link only to a viewer the map page would admit (passesSectionView on reports-sa),
// and only on the standalone home (the McDonald's / Planet Sports dashboards have their own tab bar).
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
import SaTerritoriesLink from '../SaTerritoriesLink'

const base: AdminAccess = {
  isActive: true, userId: 'u1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(),
}
const restrictedAdmin: AdminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'], restrictions: new Set(['hr:reports-sa:all']) }
const restrictedAdminWithSa: AdminAccess = { ...restrictedAdmin, roles: ['admin', 'sa'] }
const openAdmin: AdminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'] }

function has(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(has)
  if (!isValidElement(node)) return false
  const el = node as ReactElement<{ children?: ReactNode }>
  return el.type === SaTerritoriesLink || has(el.props.children)
}
const shows = async (props: Parameters<typeof SaHomeView>[0]) => has(await SaHomeView(props))

const standalone = { searchParams: Promise.resolve({}) }
const asSubject = { searchParams: Promise.resolve({ as: 'emp-subject' }) }

beforeEach(() => {
  viewerRoles = ['sa']
  adminAccess = { ...base, roles: viewerRoles }
})

describe('SaHomeView Territories link', () => {
  it('an SA gets it on the standalone home', async () => {
    expect(await shows(standalone)).toBe(true)
  })

  it('not on the per-client dashboards, which already have the Territories tab', async () => {
    expect(await shows({ ...standalone, forcedClient: 'McDonalds', variant: 'dashboard' })).toBe(false)
    expect(await shows({ ...standalone, forcedClient: 'Planet Sports', variant: 'dashboard' })).toBe(false)
  })

  it('an unrestricted admin previewing an SA gets it', async () => {
    viewerRoles = ['admin']
    adminAccess = openAdmin
    expect(await shows(asSubject)).toBe(true)
  })

  it('an admin restricted from the SA reports section does not (the map page would bounce them)', async () => {
    viewerRoles = ['admin']
    adminAccess = restrictedAdmin
    expect(await shows(asSubject)).toBe(false)
  })

  it('an admin who also holds the sa role passes the page gate, so they get it', async () => {
    viewerRoles = ['admin', 'sa']
    adminAccess = restrictedAdminWithSa
    expect(await shows(standalone)).toBe(true)
  })

  it('no admin access resolved fails closed', async () => {
    adminAccess = null
    expect(await shows(standalone)).toBe(false)
  })
})
