// setUserAdminRoles is the single write path for admin tier + departments
// (Settings > Access control, Manage Users, bulk promote). It must refuse to
// leave a plain Admin with no department — that account can open and edit no
// classified admin section — before it writes anything.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const update = vi.fn()
// .eq() chains of any length, ending in .single() (the profile read) or
// .maybeSingle() (the office-employee lookup — none here).
function chain(): Record<string, unknown> {
  return {
    eq: () => chain(),
    single: async () => ({ data: before, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
  }
}
const before = { roles: ['sa'], admin_classifications: [], status: 'active' }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => chain(),
      update: (patch: unknown) => { update(patch); return { eq: async () => ({ error: null }) } },
    }),
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSettingsEdit: async () => ({ userId: 'caller', isSuperAdmin: true }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { admin_rbac: { user_roles_updated: 'x' } } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { setUserAdminRoles } from '../actions'

beforeEach(() => update.mockReset())

describe('setUserAdminRoles — departmentless plain Admin', () => {
  it('refuses, and writes nothing', async () => {
    const res = await setUserAdminRoles('u1', { admin: true, superAdmin: false, departmentManager: false, classifications: [] })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/at least one department/i)
    expect(update).not.toHaveBeenCalled()
  })

  it('saves a plain Admin with a department', async () => {
    const res = await setUserAdminRoles('u1', { admin: true, superAdmin: false, departmentManager: false, classifications: ['operations'] })
    expect(res.ok).toBe(true)
    expect(update).toHaveBeenCalled()
  })

  it('saves a Department Manager with no department (bulk promote path)', async () => {
    const res = await setUserAdminRoles('u1', { superAdmin: false, departmentManager: true, classifications: [] })
    expect(res.ok).toBe(true)
  })

  it('still lets admin access be removed entirely', async () => {
    const res = await setUserAdminRoles('u1', { admin: false, superAdmin: false, departmentManager: false, classifications: [] })
    expect(res.ok).toBe(true)
  })
})
