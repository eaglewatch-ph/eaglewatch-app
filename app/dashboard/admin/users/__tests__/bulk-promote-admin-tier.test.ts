import { beforeEach, describe, expect, it, vi } from 'vitest'

// bulkPromoteToAdmin skips accounts that are ALREADY in the admin tier
// (isAdminRole: admin | super_admin | department_manager). An account whose roles
// carry ONLY department_manager or super_admin (no injected legacy 'admin') is
// already an admin and must be skipped, not re-promoted; a supervisor is promoted.

const mocks = vi.hoisted(() => ({
  rolesById: {} as Record<string, string[]>,
  setUserAdminRoles: vi.fn(async () => ({ ok: true as const })),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  requireUserEditPermission: vi.fn(async () => undefined),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadOneEmployeePii: vi.fn(async () => ({ contact_number: null, email: null, emails: [] })),
}))
vi.mock('@/lib/employees/link-defaults', () => ({
  resolveLinkDefaults: () => ({}),
  fetchSupervisorTitles: async () => [],
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isSuperAdmin: true }),
}))
vi.mock('@/app/dashboard/admin/settings/admin-classifications/actions', () => ({
  setUserAdminRoles: mocks.setUserAdminRoles,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      let id = ''
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = (_c: string, v: string) => { id = v; return q }
      q.maybeSingle = async () => ({ data: { roles: mocks.rolesById[id] ?? [] }, error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({}) }))

import { bulkPromoteToAdmin } from '../actions'

beforeEach(() => {
  mocks.setUserAdminRoles.mockClear()
  mocks.rolesById = {
    'u-dm': ['department_manager'],
    'u-super': ['super_admin'],
    'u-sup': ['supervisor'],
  }
})

describe('bulkPromoteToAdmin — admin tier without the legacy admin role', () => {
  it('skips a department_manager-only and a super_admin-only account; promotes a supervisor', async () => {
    const res = await bulkPromoteToAdmin(['u-dm', 'u-super', 'u-sup'])
    expect(res).toEqual({ ok: 1, skipped: 2, failed: 0, errors: [] })
    expect(mocks.setUserAdminRoles).toHaveBeenCalledTimes(1)
    expect(mocks.setUserAdminRoles).toHaveBeenCalledWith('u-sup', expect.anything())
  })

  // Catches (#3528 R1-B1): the bulk dialog tells the owner the accounts get activated, but without the opt-in setUserAdminRoles refused every
  // pending / deactivated account in the selection.
  it('passes the activation opt-in for each promoted account', async () => {
    await bulkPromoteToAdmin(['u-sup'])
    expect(mocks.setUserAdminRoles).toHaveBeenCalledWith('u-sup', expect.objectContaining({ confirmActivation: true }))
  })
})
