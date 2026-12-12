import { describe, it, expect } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { canResolveDmcConflicts } from '../can-resolve-conflicts'

const access = (over: Partial<AdminAccess>): AdminAccess => ({
  userId: 'u1', roles: ['admin'], isAdmin: true, isSuperAdmin: false, isDepartmentManager: false,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set<string>(), ...over,
} as AdminAccess)

describe('canResolveDmcConflicts', () => {
  it('an admin with Manhour edit can resolve', () => {
    expect(canResolveDmcConflicts(true, access({}))).toBe(true)
  })

  it('an admin whose classification is read-only on Manhour cannot', () => {
    expect(canResolveDmcConflicts(true, access({ restrictions: new Set(['operations:manhour:write']) }))).toBe(false)
  })

  it('super admins and department managers bypass classification, as requireSectionEdit does', () => {
    const readOnly = new Set(['operations:manhour:write'])
    expect(canResolveDmcConflicts(true, access({ isSuperAdmin: true, restrictions: readOnly }))).toBe(true)
    expect(canResolveDmcConflicts(true, access({ isDepartmentManager: true, restrictions: readOnly }))).toBe(true)
  })

  it('an admin with no access snapshot cannot', () => {
    expect(canResolveDmcConflicts(true, null)).toBe(false)
  })

  it('a non-admin is left to per-date coverage (canAmendDates), whatever the admin classification says', () => {
    expect(canResolveDmcConflicts(false, null)).toBe(true)
  })
})
