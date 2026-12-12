import type { ReactElement, ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Admin tier: the dashboard shell, the notifications inbox and
// the admin notification bell decide "is an admin" with isAdminRole, not with the 'admin' role
// that is injected at write time. A department_manager-only / super_admin-only viewer (NO 'admin'
// role) must get the admin rendering; a non-tier role must not.

let viewerRoles: string[] = []
let viewerClassifications: string[] = []
let viewerRestrictions = new Set<string>()
const loadNavBadges = vi.fn(async (_args: unknown) => ({}))
const getAdminAccess = vi.fn(async () => ({
  userId: 'u-viewer',
  roles: viewerRoles,
  isSuperAdmin: viewerRoles.includes('super_admin'),
  isDepartmentManager: viewerRoles.includes('department_manager'),
  isAdmin: true,
  classifications: viewerClassifications,
  managerClassifications: [],
  restrictions: viewerRestrictions,
}))
const getCachedBellData = vi.fn(async (_id: string, load: () => Promise<unknown>) => { void load; return { unreadCount: 0, recent: [] } })

vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('@/lib/settings/get-display-prefs', () => ({
  getDisplayPrefs: vi.fn(async () => ({ tableDensity: 'comfortable', navOpenGroups: [], pinnedPages: [] })),
  getCurrentUserRoles: vi.fn(async () => viewerRoles),
}))
vi.mock('@/lib/auth', () => ({
  getMyProfile: vi.fn(async () => ({ id: 'u-viewer', roles: viewerRoles, full_name: 'V', email: 'v@example.com' })),
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
}))
vi.mock('@/lib/impersonation/is-impersonating', () => ({ isImpersonatingStrict: vi.fn(async () => false) }))
vi.mock('@/lib/nav/nav-badges', () => ({ loadNavBadges: (args: unknown) => loadNavBadges(args) }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<object>()),
  getAdminAccess: () => getAdminAccess(),
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-06T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-06',
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const result = {
        data: [{ id: 'n-1', kind: 'info', created_at: '2026-10-06T00:00:00Z', read_at: null, payload: {} }],
        error: null,
      }
      const chain: any = new Proxy({}, {
        get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain),
      })
      return chain
    },
  })),
}))
vi.mock('@/lib/notifications/bell-cache', () => ({
  getCachedBellData: (id: string, load: () => Promise<unknown>) => getCachedBellData(id, load),
}))
vi.mock('@/lib/notifications/bell-data', () => ({ readBellData: vi.fn() }))
vi.mock('@/app/dashboard/notifications/actions', () => ({ markAllRead: vi.fn() }))
vi.mock('@/app/dashboard/notifications/NotificationCard', () => ({
  default: function NotificationCard() { return null },
}))
vi.mock('@/components/admin/AdminNotificationBellClient', () => ({
  AdminNotificationBellClient: function AdminNotificationBellClient() { return null },
}))

import DashboardLayout from '../layout'
import NotificationsPage from '../notifications/page'
import ShellTopBar from '@/components/nav/ShellTopBar'
import { CmdKProvider } from '@/components/cmdk/CmdKProvider'
import { AdminNotificationBellLoader } from '@/components/admin/AdminNotificationBellLoader'

function find(node: ReactNode, match: (el: ReactElement) => boolean): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const f = find(n, match); if (f) return f }
    return null
  }
  const el = node as ReactElement<{ children?: ReactNode }>
  if (match(el)) return el
  return find(el.props?.children, match)
}

beforeEach(() => {
  viewerRoles = []
  viewerClassifications = []
  viewerRestrictions = new Set<string>()
  loadNavBadges.mockClear()
  getAdminAccess.mockClear()
  getCachedBellData.mockClear()
})

describe('dashboard layout shell — isAdmin follows the admin tier', () => {
  async function shell(roles: string[]) {
    viewerRoles = roles
    const tree = (await DashboardLayout({ children: null })) as ReactElement
    const bar = find(tree, (e) => e.type === ShellTopBar)
    const palette = find(tree, (e) => e.type === CmdKProvider)
    expect(bar, 'ShellTopBar rendered').not.toBeNull()
    expect(palette, 'CmdKProvider rendered').not.toBeNull()
    return { bar: bar!.props as { hasBell: boolean; showSearch?: boolean }, palette: palette!.props as { entitySearch: boolean; entityMode: string } }
  }

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) gets the bell, the admin palette and admin badges', async (role) => {
    const { bar, palette } = await shell([role])
    expect(bar.hasBell).toBe(true)
    // The top-bar Search is shown to every role now: the layout passes no showSearch prop.
    expect(bar.showSearch).toBeUndefined()
    expect(palette.entitySearch).toBe(true)
    expect(palette.entityMode).toBe('admin')
    expect(loadNavBadges).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: true }))
    expect(getAdminAccess).toHaveBeenCalled()
  })

  // Supervisors and SAs search their own people and sites (portal mode); guards get pages and actions only.
  it.each([['supervisor', true], ['sa', true], ['guard', false]])('%s gets the non-admin shell', async (role, entitySearch) => {
    const { bar, palette } = await shell([role as string])
    expect(bar.hasBell).toBe(false)
    expect(bar.showSearch).toBeUndefined()
    expect(palette.entitySearch).toBe(entitySearch)
    expect(palette.entityMode).toBe('portal')
    expect(loadNavBadges).toHaveBeenCalledWith(expect.objectContaining({ isAdmin: false }))
    expect(getAdminAccess).not.toHaveBeenCalled()
  })
})

describe('dashboard layout shell — canViewClients gates the Shift-Time Changes count', () => {
  async function canViewClientsFor(roles: string[]) {
    viewerRoles = roles
    await DashboardLayout({ children: null })
    expect(loadNavBadges).toHaveBeenCalledTimes(1)
    return (loadNavBadges.mock.calls[0][0] as { canViewClients: boolean }).canViewClients
  }

  it('super_admin can view Clients', async () => {
    expect(await canViewClientsFor(['super_admin'])).toBe(true)
  })
  it('a non-admin viewer is never gated (the count is admin-only anyway)', async () => {
    expect(await canViewClientsFor(['supervisor'])).toBe(true)
  })
  it('a classified admin without a Clients restriction can view Clients', async () => {
    viewerClassifications = ['operations']
    expect(await canViewClientsFor(['admin'])).toBe(true)
  })
  it.each([['read'], ['all']])('a classified admin with an operations:clients:%s restriction cannot', async (level) => {
    viewerClassifications = ['operations']
    viewerRestrictions = new Set([`operations:clients:${level}`])
    expect(await canViewClientsFor(['admin'])).toBe(false)
  })
})

describe('notifications inbox — NotificationCard isAdmin follows the admin tier', () => {
  async function cardProps(roles: string[]) {
    viewerRoles = roles
    const tree = (await NotificationsPage({ searchParams: Promise.resolve({}) })) as ReactElement
    const card = find(tree, (e) => typeof e.type === 'function' && (e.type as { name?: string }).name === 'NotificationCard')
    expect(card, 'a notification card rendered').not.toBeNull()
    return card!.props as { isAdmin: boolean; isSupervisor: boolean }
  }

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) is an admin', async (role) => {
    expect((await cardProps([role])).isAdmin).toBe(true)
  })

  it.each([['supervisor'], ['sa'], ['guard']])('%s is not an admin', async (role) => {
    expect((await cardProps([role])).isAdmin).toBe(false)
  })
})

describe('AdminNotificationBellLoader — renders the bell for the admin tier only', () => {
  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) gets the bell', async (role) => {
    viewerRoles = [role]
    const out = await AdminNotificationBellLoader()
    expect(out).not.toBeNull()
    expect(getCachedBellData).toHaveBeenCalled()
  })

  it.each([['supervisor'], ['sa'], ['guard']])('%s gets no bell and no bell query', async (role) => {
    viewerRoles = [role]
    expect(await AdminNotificationBellLoader()).toBeNull()
    expect(getCachedBellData).not.toHaveBeenCalled()
  })
})
