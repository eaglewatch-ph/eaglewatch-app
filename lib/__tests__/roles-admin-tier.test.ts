import { describe, it, expect } from 'vitest'
import { ADMIN_TIER_ROLES, isAdminRole } from '../roles'

// ADMIN_TIER_ROLES is the single source of truth for "who counts as admin":
// isAdminRole() reads it and DB admin-pool lookups spread it into
// `.overlaps('roles', [...ADMIN_TIER_ROLES])`.
describe('ADMIN_TIER_ROLES / isAdminRole', () => {
  it('is exactly admin, super_admin, department_manager', () => {
    expect([...ADMIN_TIER_ROLES].sort()).toEqual(['admin', 'department_manager', 'super_admin'])
  })

  it('isAdminRole admits each tier role on its own', () => {
    for (const role of ADMIN_TIER_ROLES) expect(isAdminRole([role])).toBe(true)
  })

  it('isAdminRole rejects operational roles and empty input', () => {
    expect(isAdminRole(['sa', 'guard', 'supervisor', 'discipline_officer'])).toBe(false)
    expect(isAdminRole([])).toBe(false)
    expect(isAdminRole(null)).toBe(false)
    expect(isAdminRole(undefined)).toBe(false)
  })
})
