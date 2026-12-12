import { describe, it, expect } from 'vitest'
import { isManagerOf, type AdminAccess } from '@/lib/admin-rbac/access'

function access(partial: Partial<AdminAccess>): AdminAccess {
  return {
    userId: 'u1', roles: [], isSuperAdmin: false, isDepartmentManager: false,
    isAdmin: false, isActive: true, classifications: [], managerClassifications: [],
    restrictions: new Set(), ...partial,
  }
}

describe('isManagerOf', () => {
  it('is true when the classification is in managerClassifications', () => {
    expect(isManagerOf(access({ managerClassifications: ['deployment'] }), 'deployment')).toBe(true)
  })
  it('is false when not a manager of that department', () => {
    expect(isManagerOf(access({ managerClassifications: ['manhour'] }), 'deployment')).toBe(false)
  })
  it('is false for null access', () => {
    expect(isManagerOf(null, 'deployment')).toBe(false)
  })
})
