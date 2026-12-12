import { describe, it, expect } from 'vitest'
import { withPreservedRbacRoles, computeRolesForEmployeeType } from './roles'
import type { UserRole } from '@/types/auth'

describe('withPreservedRbacRoles', () => {
  it('keeps RBAC-family roles when operational roles are recomputed', () => {
    const prev: UserRole[] = ['guard', 'supervisor', 'department_manager', 'admin']
    // Unlink resets operational roles to just guard.
    expect(withPreservedRbacRoles(prev, ['guard'])).toEqual([
      'guard',
      'department_manager',
      'admin',
    ])
  })

  it('preserves super_admin + admin through a relink (computeRolesForEmployeeType result)', () => {
    const prev: UserRole[] = ['guard', 'super_admin', 'admin']
    const next = computeRolesForEmployeeType('sa') // ['guard','supervisor','sa']
    expect(withPreservedRbacRoles(prev, next)).toEqual([
      'guard',
      'supervisor',
      'sa',
      'super_admin',
      'admin',
    ])
  })

  it('is a no-op for a plain account with no RBAC roles', () => {
    expect(withPreservedRbacRoles(['guard', 'supervisor'], ['guard'])).toEqual(['guard'])
  })

  it('dedups an operational role that also appears in prev', () => {
    expect(withPreservedRbacRoles(['guard', 'super_admin'], ['guard', 'guard'])).toEqual([
      'guard',
      'super_admin',
    ])
  })

  it('treats null/undefined prev as empty', () => {
    expect(withPreservedRbacRoles(null, ['guard'])).toEqual(['guard'])
    expect(withPreservedRbacRoles(undefined, ['guard', 'supervisor'])).toEqual([
      'guard',
      'supervisor',
    ])
  })
})
