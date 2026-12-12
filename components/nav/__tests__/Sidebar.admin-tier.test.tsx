import { describe, it, expect, vi, beforeEach } from 'vitest'

// Admin tier: Sidebar reads the RBAC matrix (getAdminAccess)
// only for the admin tier, decided by isAdminRole — not by the 'admin' role that is injected at
// write time. A department_manager-only / super_admin-only profile (NO 'admin' role) must still
// get the snapshot read; a non-tier role must not pay for it. (lib/nav/build-viewer is covered
// separately; this pins the gate that decides whether the snapshot is fetched at all.)

const state: { roles: string[] } = { roles: [] }
const getAdminAccess = vi.fn(async () => ({
  userId: 'u1', roles: state.roles, isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: [], managerClassifications: [], restrictions: new Set<string>(),
}))

vi.mock('@/lib/auth', () => ({
  getMyProfile: async () => ({ id: 'u1', full_name: 'T', email: 't@example.com', roles: state.roles, status: 'active', admin_classifications: [] }),
  activeRoles: (p: { status?: string; roles: string[] } | null) => (p?.status === 'active' ? p.roles : []),
}))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<object>()),
  getAdminAccess: () => getAdminAccess(),
}))
vi.mock('@/lib/impersonation/active', () => ({ getActiveImpersonationCached: async () => null }))
vi.mock('@/app/dashboard/admin/settings/impersonation-actions', () => ({ stopImpersonation: async () => {} }))

import Sidebar from '../Sidebar'

beforeEach(() => getAdminAccess.mockClear())

describe('Sidebar — the access-snapshot read follows the admin tier', () => {
  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) reads the snapshot', async (role) => {
    state.roles = [role]
    await Sidebar()
    expect(getAdminAccess).toHaveBeenCalledTimes(1)
  })

  it.each([['guard'], ['sa'], ['supervisor']])('%s never reads the snapshot', async (role) => {
    state.roles = [role]
    await Sidebar()
    expect(getAdminAccess).not.toHaveBeenCalled()
  })
})
