// Guard home: the Guard Guide bottom-bar slot uses the same visibility as the guide page, so an admin
// restricted from reports-guard (who used to get a slot that redirected) does not see it.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { render, screen, cleanup } from '@testing-library/react'
import type { AdminAccess } from '@/lib/admin-rbac/access'

let viewerRoles: string[]
let adminAccess: AdminAccess | null

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
  getMyEmployeeId: vi.fn(async () => 'emp-1'),
}))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: vi.fn(async () => viewerRoles) }))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => adminAccess),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Test Guard' } }) }) }) }),
  })),
}))
vi.mock('@/lib/dashboard/role-home/fetchers/guard/soundoff-state', () => ({
  getGuardTodaySoundoffState: vi.fn(async () => ({ state: 'off' })),
}))
vi.mock('@/components/dashboard/role-home/RoleHomeHeader', () => ({ RoleHomeHeader: () => null }))
vi.mock('@/components/dashboard/role-home/RoleHomeGrid', () => ({ RoleHomeGrid: () => null }))
const pickerRendered = vi.fn()
vi.mock('@/components/dashboard/role-home/SubjectHomePicker', () => ({
  SubjectHomePicker: (props: unknown) => { pickerRendered(props); return null },
}))
vi.mock('@/components/guard-home/SoundoffHero', () => ({ default: () => null }))
vi.mock('@/components/guard-home/GuardHomeBottomBar', () => ({ default: () => null }))

import GuardHomePage from '../page'
import GuardHomeBottomBar from '@/components/guard-home/GuardHomeBottomBar'
import { getGuardTodaySoundoffState } from '@/lib/dashboard/role-home/fetchers/guard/soundoff-state'
import { getMyEmployeeId } from '@/lib/auth'

const base: AdminAccess = {
  isActive: true, userId: 'u1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(),
}

function findBar(node: ReactNode): ReactElement<{ showGuide?: boolean }> | null {
  if (Array.isArray(node)) { for (const n of node) { const r = findBar(n); if (r) return r } return null }
  if (!isValidElement(node)) return null
  const el = node as ReactElement<{ showGuide?: boolean; children?: ReactNode }>
  return el.type === GuardHomeBottomBar ? el : findBar(el.props.children)
}
const showGuide = async (searchParams: { as?: string } = {}) =>
  findBar(await GuardHomePage({ searchParams: Promise.resolve(searchParams) }))?.props.showGuide

beforeEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('GUARD_GUIDE_ENABLED', 'true')
  viewerRoles = ['guard']
  adminAccess = { ...base, roles: viewerRoles }
})

describe('guard home Guard Guide slot', () => {
  it('shows for a guard with the switch on, hides with it off', async () => {
    expect(await showGuide()).toBe(true)
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    expect(await showGuide()).toBe(false)
  })

  it('hides for an admin restricted from reports-guard who is also a guard (was shown, then redirected)', async () => {
    // A restricted admin previewing via ?as= is now redirected by the page itself (see "guard home ?as= access").
    viewerRoles = ['admin', 'guard']
    adminAccess = { ...base, roles: viewerRoles, isAdmin: true, classifications: ['hr'], restrictions: new Set(['hr:reports-guard:all']) }
    expect(await showGuide()).toBe(false)
  })

  it('shows for an unrestricted admin previewing a guard, even with the switch off', async () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    viewerRoles = ['admin']
    adminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'] }
    expect(await showGuide({ as: '11111111-2222-4333-8444-555555555555' })).toBe(true)
  })
})

// ?as= access on the guard home, matching the manpower page: a restricted admin must not read a guard's home through
// the preview, and a malformed or uppercase id must not reach the subject reads as typed.
describe('guard home ?as= access', () => {
  const GUARD_B = '11111111-2222-4333-8444-555555555555'
  const page = (searchParams: { as?: string } = {}) => GuardHomePage({ searchParams: Promise.resolve(searchParams) })
  const asAdmin = (restrictions: string[] = [], extraRoles: string[] = []) => {
    viewerRoles = ['admin', ...extraRoles]
    adminAccess = { ...base, roles: viewerRoles, isAdmin: true, classifications: ['hr'], restrictions: new Set(restrictions) }
  }
  beforeEach(() => {
    cleanup()
    vi.mocked(getGuardTodaySoundoffState).mockClear()
    vi.mocked(getMyEmployeeId).mockClear()
    pickerRendered.mockClear()
  })

  it('redirects an admin restricted from reports-guard who previews a guard (was rendering that guard\'s home)', async () => {
    asAdmin(['hr:reports-guard:all'])
    await expect(page({ as: GUARD_B })).rejects.toThrow('redirect /dashboard')
    expect(getGuardTodaySoundoffState).not.toHaveBeenCalled()
  })

  it('redirects a restricted admin who is not a guard and has no ?as= (was shown the guard picker)', async () => {
    asAdmin(['hr:reports-guard:all'])
    await expect(page()).rejects.toThrow('redirect /dashboard')
  })

  it('keeps a restricted admin who is also a guard on their own home when there is no ?as=, with no picker', async () => {
    asAdmin(['hr:reports-guard:all'], ['guard'])
    render(await page())
    expect(getGuardTodaySoundoffState).toHaveBeenCalledWith(expect.anything(), 'emp-1')
    expect(pickerRendered).not.toHaveBeenCalled()
  })

  it('shows a restricted guard-admin with no linked employee the no-profile message, not the picker', async () => {
    asAdmin(['hr:reports-guard:all'], ['guard'])
    vi.mocked(getMyEmployeeId).mockResolvedValueOnce(null)
    render(await page())
    expect(screen.getByText('No guard profile found')).toBeTruthy()
    expect(pickerRendered).not.toHaveBeenCalled()
  })

  it('treats a malformed ?as= as no subject: picker prompt, no subject reads (was fetching with the raw string)', async () => {
    asAdmin()
    render(await page({ as: "x' or 1=1" }))
    expect(screen.getByText('Select a guard')).toBeTruthy()
    expect(getGuardTodaySoundoffState).not.toHaveBeenCalled()
  })

  it('a guard-admin with a malformed ?as= still loads their own employee id', async () => {
    asAdmin([], ['guard'])
    await page({ as: 'not-a-uuid' })
    expect(getMyEmployeeId).toHaveBeenCalled()
    expect(getGuardTodaySoundoffState).toHaveBeenCalledWith(expect.anything(), 'emp-1')
  })

  it('an allowed admin with an uppercase ?as= renders with the lowercased id', async () => {
    asAdmin()
    const lower = 'abcdef12-3456-4abc-8def-0123456789ab'
    await page({ as: lower.toUpperCase() })
    expect(getGuardTodaySoundoffState).toHaveBeenCalledWith(expect.anything(), lower)
  })
})
