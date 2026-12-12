import { describe, it, expect } from 'vitest'
import { roleHomePath, landingOptionsForRoles, resolveLandingPath, LANDING_OPTIONS } from '../landing-options'
import type { UserRole } from '@/types/auth'

// roleHomePath is the landing fallback. The admin tier goes to the admin home by TIER (isAdminRole),
// not by the 'admin' role bit that mergeAdminRoles() injects today: these profiles carry no such bit.
describe('roleHomePath', () => {
  it.each([[['department_manager']], [['super_admin']], [['admin']]])(
    'sends %j to /dashboard/admin',
    (roles) => {
      expect(roleHomePath(roles as UserRole[])).toBe('/dashboard/admin')
    },
  )

  it('sends a department_manager who is also a supervisor + sa to the admin home, not the supervisors portal', () => {
    expect(roleHomePath(['department_manager', 'supervisor', 'sa'] as UserRole[])).toBe('/dashboard/admin')
  })

  it.each([
    [['supervisor'], '/dashboard/supervisors-portal'],
    [['sa'], '/dashboard/reports/securityassistant'],
    [['guard'], '/dashboard/reports/guard'],
    [[], '/dashboard/notifications'],
  ])('sends %j to %s', (roles, expected) => {
    expect(roleHomePath(roles as UserRole[])).toBe(expected)
  })
})

// requiredRole: 'admin' means the admin TIER: a DM-only / Super-only profile (no injected admin bit) sees and keeps the admin options.
describe('admin landing options follow the admin tier', () => {
  const ADMIN_OPTS = LANDING_OPTIONS.filter((o) => o.requiredRole === 'admin').map((o) => o.value)

  it('there are 5 admin-only options', () => {
    expect(ADMIN_OPTS).toHaveLength(5)
  })

  it.each([[['department_manager']], [['super_admin']], [['admin']]])('%j sees every admin option', (roles) => {
    const values = landingOptionsForRoles(roles as UserRole[]).map((o) => o.value)
    for (const v of ADMIN_OPTS) expect(values).toContain(v)
  })

  it.each([[['department_manager']], [['super_admin']]])('%j keeps a stored admin landing path (not reset to the role home)', (roles) => {
    expect(resolveLandingPath('/dashboard/admin/manhour', roles as UserRole[])).toBe('/dashboard/admin/manhour')
  })

  it.each([[['supervisor', 'sa']], [['guard']]])('%j sees no admin option and a stored admin path falls back to the role home', (roles) => {
    const values = landingOptionsForRoles(roles as UserRole[]).map((o) => o.value)
    for (const v of ADMIN_OPTS) expect(values).not.toContain(v)
    expect(resolveLandingPath('/dashboard/admin/manhour', roles as UserRole[])).toBe(roleHomePath(roles as UserRole[]))
  })
})
