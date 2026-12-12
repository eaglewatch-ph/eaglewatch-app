// Failures caught: a guard crafting ?as=<other guard> reading someone else's area (the loader id must stay their own);
// a non-guard non-admin getting the page; a restricted admin or a malformed ?as= reaching the loader; the guard-home
// Manpower link dropping the previewed guard.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { isValidElement, type ReactElement } from 'react'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

let roles: string[]
let employeeId: string | null
let adminAccess: AdminAccess | null
const sessionClient = {
  tag: 'session-client',
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Test Guard' } }) }) }) }),
}
const loadGuardManpower = vi.fn()

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
  findEmployeeIdForUserOrThrow: vi.fn(async () => employeeId),
}))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: vi.fn(async () => roles) }))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => adminAccess),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => sessionClient) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-17' }))
vi.mock('@/lib/guard-manpower/load', () => ({ loadGuardManpower: (...a: unknown[]) => loadGuardManpower(...a) }))
const pickerRendered = vi.fn()
vi.mock('@/components/dashboard/role-home/SubjectHomePicker', () => ({
  SubjectHomePicker: (props: unknown) => { pickerRendered(props); return null },
}))
vi.mock('@/components/dashboard/CardShell', () => ({ CardShell: () => null }))

import GuardManpowerPage from '../page'
import ManpowerCard from '@/components/guard-home/cards/ManpowerCard'

const GUARD_B = '11111111-2222-4333-8444-555555555555'
const base: AdminAccess = {
  isActive: true, userId: 'u1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(),
}
const page = (searchParams: { as?: string } = {}) => GuardManpowerPage({ searchParams: Promise.resolve(searchParams) })
const asAdmin = (restrictions: string[] = []) => {
  roles = ['admin']
  adminAccess = { ...base, roles: ['admin'], isAdmin: true, classifications: ['hr'], restrictions: new Set(restrictions) }
}

beforeEach(() => {
  cleanup()
  loadGuardManpower.mockReset()
  pickerRendered.mockClear()
  roles = ['guard']
  employeeId = 'emp-1'
  adminAccess = { ...base, roles: ['guard'] }
  loadGuardManpower.mockResolvedValue({ hasAssignment: false, groupsUnavailable: false, clients: [] })
})

describe('guard manpower page', () => {
  it('loads with the guard\'s own employee id on the session client', async () => {
    render(await page())
    expect(loadGuardManpower).toHaveBeenCalledWith(sessionClient, { employeeId: 'emp-1', today: '2026-11-17' })
    expect(screen.getByText("You're not assigned to a store yet")).toBeTruthy()
  })

  it('shows the empty state without any read when the account has no employee record', async () => {
    employeeId = null
    render(await page())
    expect(loadGuardManpower).not.toHaveBeenCalled()
    expect(screen.getByText("You're not assigned to a store yet")).toBeTruthy()
  })

  it.each([['sa'], ['supervisor']])('refuses a %s viewer (guard or admin only), even with ?as=', async (role) => {
    roles = [role]
    await expect(page({ as: GUARD_B })).rejects.toThrow('redirect /dashboard')
    expect(loadGuardManpower).not.toHaveBeenCalled()
  })
})

describe('guard manpower page ?as= preview', () => {
  it('an admin with ?as=<guard id> loads that guard on the session client', async () => {
    asAdmin()
    render(await page({ as: GUARD_B }))
    expect(loadGuardManpower).toHaveBeenCalledWith(sessionClient, { employeeId: GUARD_B, today: '2026-11-17' })
    expect(screen.getByText("You're not assigned to a store yet")).toBeTruthy()
  })

  it('a guard with ?as=<another guard> still loads their own id', async () => {
    await page({ as: GUARD_B })
    expect(loadGuardManpower).toHaveBeenCalledWith(sessionClient, { employeeId: 'emp-1', today: '2026-11-17' })
  })

  it('an admin who is also a guard keeps the picker on their own record (after Change clears ?as=); a restricted one gets none', async () => {
    asAdmin()
    roles = ['admin', 'guard']
    render(await page())
    expect(loadGuardManpower).toHaveBeenCalledWith(sessionClient, { employeeId: 'emp-1', today: '2026-11-17' })
    expect(pickerRendered).toHaveBeenCalledTimes(1)
    cleanup(); pickerRendered.mockClear()
    asAdmin(['hr:reports-guard:all'])
    roles = ['admin', 'guard']
    render(await page())
    expect(pickerRendered).not.toHaveBeenCalled()
  })

  it('an uppercase ?as= reaches the loader lowercased (the You marker compares against the database id)', async () => {
    asAdmin()
    const lower = 'abcdef12-3456-4abc-8def-0123456789ab' // hex letters, so toUpperCase() really changes it
    await page({ as: lower.toUpperCase() })
    expect(loadGuardManpower).toHaveBeenCalledWith(sessionClient, { employeeId: lower, today: '2026-11-17' })
  })

  it('an admin restricted from reports-guard is redirected, with or without ?as=', async () => {
    asAdmin(['hr:reports-guard:all'])
    await expect(page({ as: GUARD_B })).rejects.toThrow('redirect /dashboard')
    await expect(page()).rejects.toThrow('redirect /dashboard')
    expect(loadGuardManpower).not.toHaveBeenCalled()
  })

  it('an admin with no or a malformed ?as= gets the picker prompt and no load', async () => {
    asAdmin()
    render(await page())
    expect(screen.getByText('Select a guard')).toBeTruthy()
    cleanup()
    render(await page({ as: "x' or 1=1" }))
    expect(screen.getByText('Select a guard')).toBeTruthy()
    expect(loadGuardManpower).not.toHaveBeenCalled()
  })
})

describe('guard home Manpower card link', () => {
  const linkFor = (previewEmployeeId: string | null) => {
    const ctx: RoleHomeContext = { role: 'guard', viewerUserId: 'u1', detachmentIds: [], employeeId: 'e', previewEmployeeId }
    const el = ManpowerCard({ ctx })
    expect(isValidElement(el)).toBe(true)
    return (el as ReactElement<{ viewAllHref: string }>).props.viewAllHref
  }
  it('carries ?as= only while an admin previews a guard', () => {
    expect(linkFor(GUARD_B)).toBe(`/dashboard/reports/guard/manpower?as=${GUARD_B}`)
    expect(linkFor(null)).toBe('/dashboard/reports/guard/manpower')
  })
})
