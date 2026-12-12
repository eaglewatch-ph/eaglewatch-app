import { describe, it, expect } from 'vitest'
import {
  ROLES,
  hasSuperAdminRole,
  hasDepartmentManagerRole,
  isPrivilegedProfile,
  isAdminRole,
  computeRolesForEmployeeType,
  withPreservedRbacRoles,
  getRoleLabel,
  getRoleShortLabel,
  hasRole,
} from '@/lib/roles'

describe('hasSuperAdminRole', () => {
  it('true when roles contains "super_admin"', () => {
    expect(hasSuperAdminRole(['super_admin', 'admin'])).toBe(true)
  })

  it('false when "super_admin" is absent', () => {
    expect(hasSuperAdminRole(['admin', 'department_manager'])).toBe(false)
    expect(hasSuperAdminRole(['guard'])).toBe(false)
    expect(hasSuperAdminRole([])).toBe(false)
  })

  it('false on null / undefined input (defensive)', () => {
    expect(hasSuperAdminRole(null)).toBe(false)
    expect(hasSuperAdminRole(undefined)).toBe(false)
  })

  it('does NOT fall back to legacy "admin" role', () => {
    // Critical: regular admin should NOT be flagged as super-admin.
    expect(hasSuperAdminRole(['admin'])).toBe(false)
  })
})

describe('hasDepartmentManagerRole', () => {
  it('true when "department_manager" is present', () => {
    expect(hasDepartmentManagerRole(['admin', 'department_manager'])).toBe(true)
  })

  it('false otherwise', () => {
    expect(hasDepartmentManagerRole(['admin'])).toBe(false)
    expect(hasDepartmentManagerRole(['super_admin'])).toBe(false)
    expect(hasDepartmentManagerRole(null)).toBe(false)
  })
})

describe('isPrivilegedProfile', () => {
  it('true for admin', () => {
    expect(isPrivilegedProfile({ roles: ['admin'] as never })).toBe(true)
  })

  it('true for super_admin', () => {
    expect(isPrivilegedProfile({ roles: ['super_admin'] as never })).toBe(true)
  })

  it('true for department_manager', () => {
    expect(isPrivilegedProfile({ roles: ['department_manager'] as never })).toBe(true)
  })

  it('false for non-admin family roles', () => {
    expect(isPrivilegedProfile({ roles: ['supervisor', 'sa', 'guard'] as never })).toBe(false)
    expect(isPrivilegedProfile({ roles: [] as never })).toBe(false)
  })
})

describe('computeRolesForEmployeeType', () => {
  it('sa → guard + supervisor + sa', () => {
    expect(computeRolesForEmployeeType('sa')).toEqual(['guard', 'supervisor', 'sa'])
  })

  it('supervisor → guard + supervisor', () => {
    expect(computeRolesForEmployeeType('supervisor')).toEqual(['guard', 'supervisor'])
  })

  it('guard / unknown / null → guard only', () => {
    expect(computeRolesForEmployeeType('guard')).toEqual(['guard'])
    expect(computeRolesForEmployeeType(null)).toEqual(['guard'])
    expect(computeRolesForEmployeeType(undefined)).toEqual(['guard'])
    expect(computeRolesForEmployeeType('mystery')).toEqual(['guard'])
  })

  // Head office holds no operational role — access comes from the Admin
  // Classifications matrix. 'office' must NOT fall through to the guard
  // fallback the way it did before, which put head-office staff in the guard
  // portal and inside guard-facing `roles @> ARRAY['guard']` reads.
  it('office → no operational role at all', () => {
    expect(computeRolesForEmployeeType('office')).toEqual([])
  })

  it('office link preserves every RBAC role the account already holds', () => {
    // The pairing that actually runs in linkEmployeeByGuardCode: an empty
    // operational set must strip nothing, or a super admin would lose the
    // 'admin' RLS-compat bit the legacy RLS policies in docs/rls/admin-tier-baseline.json key on (invariant #18).
    expect(
      withPreservedRbacRoles(['admin', 'super_admin'], computeRolesForEmployeeType('office')),
    ).toEqual(['admin', 'super_admin'])
    expect(
      withPreservedRbacRoles(['admin', 'department_manager'], computeRolesForEmployeeType('office')),
    ).toEqual(['admin', 'department_manager'])
    expect(
      withPreservedRbacRoles(['discipline_officer'], computeRolesForEmployeeType('office')),
    ).toEqual(['discipline_officer'])
  })
})

describe('hasRole', () => {
  it('matches against a single required role', () => {
    expect(hasRole(['admin', 'supervisor'], 'admin')).toBe(true)
    expect(hasRole(['supervisor'], 'admin')).toBe(false)
  })

  it('matches against any of an array of required roles', () => {
    expect(hasRole(['guard'], ['admin', 'guard'])).toBe(true)
    expect(hasRole(['sa'], ['admin', 'supervisor'])).toBe(false)
  })
})

describe('label helpers', () => {
  it('getRoleLabel maps each role to a human label', () => {
    for (const r of ROLES) {
      expect(typeof getRoleLabel(r)).toBe('string')
      expect(getRoleLabel(r).length).toBeGreaterThan(0)
    }
  })

  it('getRoleShortLabel maps each role to a short label', () => {
    for (const r of ROLES) {
      expect(typeof getRoleShortLabel(r)).toBe('string')
      expect(getRoleShortLabel(r).length).toBeGreaterThan(0)
    }
  })
})

describe('isAdminRole', () => {
  it('true for legacy admin', () => {
    expect(isAdminRole(['admin'])).toBe(true)
  })

  it('true for super_admin', () => {
    expect(isAdminRole(['super_admin'])).toBe(true)
  })

  it('true for department_manager', () => {
    expect(isAdminRole(['department_manager'])).toBe(true)
  })

  it('true when any admin-family role is present alongside operational roles', () => {
    expect(isAdminRole(['guard', 'supervisor', 'super_admin'])).toBe(true)
  })

  it('false for operational roles only', () => {
    expect(isAdminRole(['guard', 'supervisor', 'sa'])).toBe(false)
    expect(isAdminRole(['guard'])).toBe(false)
  })

  it('false for empty array', () => {
    expect(isAdminRole([])).toBe(false)
  })

  it('false on null / undefined (defensive)', () => {
    expect(isAdminRole(null)).toBe(false)
    expect(isAdminRole(undefined)).toBe(false)
  })
})
