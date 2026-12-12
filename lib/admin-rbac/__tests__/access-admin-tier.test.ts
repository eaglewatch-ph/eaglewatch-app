import { describe, it, expect, vi, beforeEach } from 'vitest'

// The REAL getAdminAccess() snapshot and the gates built on it, fed profiles that carry NO injected
// 'admin' role bit (mergeAdminRoles() adds it today; its retirement must not change an answer).
// Only the data layer is faked: getAuthUser / getMyProfile and the restriction-matrix read.

const h = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  profile: null as null | { roles: string[]; admin_classifications?: string[]; manager_classifications?: string[] },
  restrictions: [] as { classification: string; section_key: string; restricted_action: string }[],
}))

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => h.user),
  // getAdminAccess grants nothing to a non-active profile (#1433): these viewers are active accounts.
  getMyProfile: vi.fn(async () => (h.profile ? { status: 'active', ...h.profile } : h.profile)),
  getMyProfileRead: vi.fn(async () => ({ profile: h.profile ? { status: 'active', ...h.profile } : h.profile, readFailed: false })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => ({ select: async () => ({ data: h.restrictions, error: null }) }),
  })),
}))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))

import { getAdminAccess } from '../access'
import { requireAdminSectionEdit, requireSectionEdit } from '../require'

beforeEach(() => {
  h.user = { id: 'u1' }
  h.profile = null
  h.restrictions = []
})

describe('getAdminAccess().isAdmin follows the admin tier, not the injected admin bit', () => {
  it.each([
    [['department_manager'], 'department manager'],
    [['super_admin'], 'super admin'],
    [['admin'], 'admin'],
  ])('isAdmin is true for %j (%s)', async (roles) => {
    h.profile = { roles }
    const access = await getAdminAccess()
    expect(access?.isAdmin).toBe(true)
    expect(access?.roles).toEqual(roles)
  })

  it('a department_manager-only profile is flagged DM, not super', async () => {
    h.profile = { roles: ['department_manager'] }
    expect(await getAdminAccess()).toMatchObject({ isAdmin: true, isDepartmentManager: true, isSuperAdmin: false })
  })

  it('a super_admin-only profile is flagged super, not DM', async () => {
    h.profile = { roles: ['super_admin'] }
    expect(await getAdminAccess()).toMatchObject({ isAdmin: true, isSuperAdmin: true, isDepartmentManager: false })
  })

  it('isAdmin is false for supervisor + sa', async () => {
    h.profile = { roles: ['supervisor', 'sa'] }
    expect(await getAdminAccess()).toMatchObject({ isAdmin: false, isSuperAdmin: false, isDepartmentManager: false })
  })

  it('isAdmin is false for a guard and for an empty profile', async () => {
    h.profile = { roles: ['guard'] }
    expect((await getAdminAccess())?.isAdmin).toBe(false)
    h.profile = null
    expect((await getAdminAccess())?.isAdmin).toBe(false)
  })

  it('no session → null', async () => {
    h.user = null
    expect(await getAdminAccess()).toBeNull()
  })
})

describe('requireAdminSectionEdit passes the admin tier without the admin bit', () => {
  it.each([[['department_manager']], [['super_admin']]])('passes a %j-only user', async (roles) => {
    h.profile = { roles }
    // A restriction that would block a classified admin must not reach the tier that bypasses classification.
    h.restrictions = [{ classification: 'operations', section_key: 'reports-sa', restricted_action: 'write' }]
    const gate = await requireAdminSectionEdit('reports-sa', 'edit this')
    expect(gate.ok).toBe(true)
  })

  it('refuses supervisor + sa with the "Only admins" message', async () => {
    h.profile = { roles: ['supervisor', 'sa'] }
    const gate = await requireAdminSectionEdit('reports-sa', 'edit this')
    expect(gate).toEqual({ ok: false, error: 'Only admins can edit this' })
  })

  it('still narrows a classified admin by a read-only restriction', async () => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations'] }
    h.restrictions = [{ classification: 'operations', section_key: 'reports-sa', restricted_action: 'write' }]
    const gate = await requireAdminSectionEdit('reports-sa', 'edit this')
    expect(gate).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
})

// What this proves is the canEditSection bypass (super_admin / department_manager never read the matrix). It does
// not bite on isAdmin: a non-admin passes requireSectionEdit either way; isAdmin is pinned in the describes above.
describe('requireSectionEdit: DM-only / Super-only bypass a classification restriction', () => {
  it.each([[['department_manager']], [['super_admin']]])('a %j-only user is not narrowed by an "all" restriction', async (roles) => {
    h.profile = { roles }
    h.restrictions = [{ classification: 'operations', section_key: 'reports-sa', restricted_action: 'all' }]
    expect((await requireSectionEdit('reports-sa')).ok).toBe(true)
  })
})
