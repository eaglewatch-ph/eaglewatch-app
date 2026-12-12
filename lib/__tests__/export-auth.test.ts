import { describe, it, expect, vi, beforeEach } from 'vitest'

// The employee roster export (app/api/export/employees) reads with the SERVICE-ROLE
// client, which column grants do not apply to. Once the employees column grant
// lands, its gate is the only thing between a caller and 25 PII columns for all
// 11,318 employees — so the ROLE SET that gate admits is worth asserting
// directly, not just mocking.
//
// The route-level tests next door mock the gate function and prove it runs
// before the service-role client is constructed. This file proves the opposite
// half: which roles it actually lets through. Both are needed — a gate that
// runs first but admits everyone is not a gate.

const { getUser, single } = vi.hoisted(() => ({
  getUser: vi.fn(),
  single: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    from: () => ({ select: () => ({ eq: () => ({ single }) }) }),
  }),
}))

const { requireSectionView } = vi.hoisted(() => ({ requireSectionView: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))

import { requireAdminExportAccess } from '../export-auth'
import { isAdminRole } from '../roles'

const asRoles = (roles: string[], status = 'active') => {
  getUser.mockResolvedValue({ data: { user: { id: 'u1' } } })
  single.mockResolvedValue({ data: { roles, status } })
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionView.mockResolvedValue({ ok: true, access: { isAdmin: true } })
})

describe('requireAdminExportAccess — the admin-tier gate for the roster and the DATA REMEDIATION exports', () => {
  // Admin tier, never the injected 'admin' bit: a department_manager-only and a
  // super_admin-only profile (no 'admin' in roles) must pass, so the gate survives
  // the retirement of that bit. Their pages are gated by requireAdmin() (isAdminRole);
  // anyone fewer and a department manager's own Export button 403s.
  it('admits admin', async () => {
    asRoles(['admin'])
    expect(await requireAdminExportAccess('human-resources')).toBeNull()
  })

  it('admits a department_manager-only profile WITHOUT the injected admin bit', async () => {
    asRoles(['department_manager'])
    expect(await requireAdminExportAccess('human-resources')).toBeNull()
  })

  it('admits a super_admin-only profile WITHOUT the injected admin bit', async () => {
    asRoles(['super_admin'])
    expect(await requireAdminExportAccess('human-resources')).toBeNull()
  })

  // The owner decision of 2026-09-08, asserted by name. These roles held every
  // other export when it was made, and must NOT pass here; if this file ever goes
  // green with them admitted, the narrowing has been reverted.
  it.each([['supervisor'], ['sa'], ['guard']])('refuses %s with 403', async (role) => {
    asRoles([role])
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
  })

  it('refuses a non-tier role combination (supervisor + sa) with 403', async () => {
    asRoles(['supervisor', 'sa'])
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
  })

  it('refuses a role list that is empty or missing', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'u1' } } })
    single.mockResolvedValue({ data: null })
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
  })

  // A deactivated / pending / rejected profile keeps its stored roles: it must get exactly what a role-less caller gets.
  it.each([['inactive'], ['pending'], ['rejected']])('refuses a %s admin-tier profile like a role-less caller (403), never reaching the section check', async (status) => {
    for (const role of ['admin', 'super_admin', 'department_manager']) {
      asRoles([role], status)
      expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
    }
    expect(requireSectionView).not.toHaveBeenCalled()
  })

  it('refuses an anonymous caller with 401, without reading a profile', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(401)
    expect(single).not.toHaveBeenCalled()
  })

  it('agrees with isAdminRole — the page gate — on every role set', async () => {
    const sets = [[], ['admin'], ['super_admin'], ['department_manager'], ['supervisor'], ['sa'],
      ['guard'], ['supervisor', 'sa'], ['sa', 'department_manager'], ['discipline_officer']]
    for (const roles of sets) {
      asRoles(roles)
      const admitted = (await requireAdminExportAccess('human-resources')) === null
      expect({ roles, admitted }).toEqual({ roles, admitted: isAdminRole(roles) })
    }
  })
})

describe('requireAdminExportAccess — the section VIEW on top of the role rule (owner decision 2026-11-12)', () => {
  it('asks for the named section and admits when its view passes', async () => {
    asRoles(['admin'])
    expect(await requireAdminExportAccess('clients')).toBeNull()
    expect(requireSectionView).toHaveBeenCalledWith('clients')
  })

  it('refuses an admin whose classification cannot view the section with 403', async () => {
    asRoles(['admin'])
    requireSectionView.mockResolvedValue({ ok: false, error: 'Your classification does not have access to this section' })
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
  })

  it('refuses with 403 when the access snapshot says not an admin, though the role gate admitted (inconsistent state fails closed)', async () => {
    asRoles(['admin'])
    requireSectionView.mockResolvedValue({ ok: true, access: { isAdmin: false, roles: [] } })
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
  })

  it('never reaches the section check for a role the tier rule already refuses', async () => {
    asRoles(['supervisor'])
    expect((await requireAdminExportAccess('human-resources'))?.status).toBe(403)
    expect(requireSectionView).not.toHaveBeenCalled()
  })
})
