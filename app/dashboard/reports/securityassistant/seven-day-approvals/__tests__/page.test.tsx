// The approvals page is for approvers only (issue #393), and one failed read must not blank the others. The real section gate and matrix run;
// only who is signed in and the reads are faked.
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const m = vi.hoisted(() => ({ access: null as unknown, status: vi.fn(), load: vi.fn(), overview: vi.fn(), sas: vi.fn(), view: () => null }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<object>()), getAdminAccess: async () => m.access }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => (m.access as AdminAccess).roles }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/seven-day/load', () => ({ loadSevenDayApprovals: m.load, loadSevenDayStatus: m.status }))
vi.mock('@/lib/seven-day/overview-load', () => ({ loadSevenDayOverview: m.overview, loadSasBySite: m.sas }))
vi.mock('@/components/seven-day/SevenDayApprovals', () => ({ default: m.view }))

import SevenDayApprovalsPage from '../page'

const who = (roles: string[], restrictions: string[] = []): AdminAccess => ({
  userId: 'u1', roles, isSuperAdmin: false, isDepartmentManager: false, isAdmin: roles.includes('admin'), isActive: true,
  classifications: ['deployment'] as AdminAccess['classifications'], managerClassifications: [], restrictions: new Set(restrictions),
})
const page = () => SevenDayApprovalsPage({ searchParams: Promise.resolve({}) })

/** The props the page hands to the screen. */
function screenProps(node: ReactNode): Record<string, unknown> | null {
  if (Array.isArray(node)) return node.map(screenProps).find(Boolean) ?? null
  if (!isValidElement(node)) return null
  const el = node as ReactElement<Record<string, unknown>>
  return el.type === m.view ? el.props : screenProps(el.props.children as ReactNode)
}

const LIST = { rows: [], totalGroups: 0, truncated: false, advance: [], advanceForApproval: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  m.status.mockResolvedValue({ ok: true, data: { active: true, floor: null, paused: false } })
  m.load.mockResolvedValue({ ok: true, data: LIST })
  m.overview.mockResolvedValue({ ok: true, data: [] })
  m.sas.mockResolvedValue({ ok: true, data: new Map() })
})

describe('7th-Day Approvals page gate', () => {
  // Each of these would otherwise see every client's cases in one list, which only an approver may work from.
  it.each([
    ['an SA', who(['sa'])],
    ['a supervisor', who(['supervisor'])],
    ['a view-only admin', who(['admin'], ['deployment:reports-sa:write'])],
    ['a view-only admin who is also an SA', who(['admin', 'sa'], ['deployment:reports-sa:all'])],
  ])('turns %s away before reading the list', async (_name, access) => {
    m.access = access
    await expect(page()).rejects.toThrow('redirect /dashboard/reports/securityassistant')
    expect(m.load).not.toHaveBeenCalled()
    expect(m.overview).not.toHaveBeenCalled()
  })

  it('lets an approver in and reads the list', async () => {
    m.access = who(['admin'])
    await expect(page()).resolves.toBeTruthy()
    expect(m.load).toHaveBeenCalled()
  })
})

describe('one failed read', () => {
  const failed = { error: "Couldn't load." }

  // A failure that takes the other reads with it, or arrives as an empty result, reads as "nothing to do".
  it.each([
    ['list', () => m.load.mockResolvedValue(failed), { list: null, overview: [], sasBySite: [] }],
    ['overview', () => m.overview.mockResolvedValue(failed), { list: LIST, overview: null, sasBySite: [] }],
    ['SA names', () => m.sas.mockResolvedValue(failed), { list: LIST, overview: [], sasBySite: null }],
    ['switch (and its floor date)', () => m.status.mockResolvedValue(failed), { list: LIST, overview: null, sasBySite: [] }],
  ])('of the %s is passed on as missing and leaves the others', async (_name, fail, expected) => {
    m.access = who(['admin'])
    fail()
    expect(screenProps(await page())).toMatchObject(expected)
  })
})
