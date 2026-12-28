// The approvals page is for approvers only (issue #393). The real section gate and matrix run; only who is signed in and the reads are faked.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const m = vi.hoisted(() => ({ access: null as unknown, load: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<object>()), getAdminAccess: async () => m.access }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => (m.access as AdminAccess).roles }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/seven-day/load', () => ({
  loadSevenDayApprovals: m.load,
  loadSevenDayStatus: async () => ({ ok: true, data: { active: true, floor: null, paused: false } }),
}))

import SevenDayApprovalsPage from '../page'

const who = (roles: string[], restrictions: string[] = []): AdminAccess => ({
  userId: 'u1', roles, isSuperAdmin: false, isDepartmentManager: false, isAdmin: roles.includes('admin'), isActive: true,
  classifications: ['deployment'] as AdminAccess['classifications'], managerClassifications: [], restrictions: new Set(restrictions),
})

beforeEach(() => {
  m.load.mockReset()
  m.load.mockResolvedValue({ ok: true, data: { rows: [], totalGroups: 0, truncated: false, advance: [], advanceForApproval: 0 } })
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
    await expect(SevenDayApprovalsPage()).rejects.toThrow('redirect /dashboard/reports/securityassistant')
    expect(m.load).not.toHaveBeenCalled()
  })

  it('lets an approver in and reads the list', async () => {
    m.access = who(['admin'])
    await expect(SevenDayApprovalsPage()).resolves.toBeTruthy()
    expect(m.load).toHaveBeenCalled()
  })
})
