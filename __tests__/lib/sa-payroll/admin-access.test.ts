import { describe, it, expect } from 'vitest'
import { canUseSaPayrollAdmin } from '@/lib/sa-payroll/admin-access'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const access = (over: Partial<AdminAccess> = {}): AdminAccess => ({
  isActive: true, userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['manhour'], managerClassifications: [], restrictions: new Set<string>(), ...over,
})

describe('canUseSaPayrollAdmin — the one predicate behind the gate, the card and the rule', () => {
  it('admits an admin who can view reports-admin', () => { expect(canUseSaPayrollAdmin(access())).toBe(true) })
  it('refuses an admin restricted from the section (classification:section:action keys)', () => {
    expect(canUseSaPayrollAdmin(access({ restrictions: new Set(['manhour:reports-admin:all']) }))).toBe(false)
    expect(canUseSaPayrollAdmin(access({ restrictions: new Set(['manhour:reports-admin:read']) }))).toBe(false)
  })
  it('a write-only restriction still allows viewing', () => {
    expect(canUseSaPayrollAdmin(access({ restrictions: new Set(['manhour:reports-admin:write']) }))).toBe(true)
  })
  it('refuses a non-admin even when the section check would pass (every SA account carries the supervisor role)', () => {
    expect(canUseSaPayrollAdmin(access({ isAdmin: false, roles: ['guard', 'supervisor', 'sa'], isDepartmentManager: true }))).toBe(false)
  })
  it('super admins pass, signed-out fails', () => {
    expect(canUseSaPayrollAdmin(access({ isSuperAdmin: true, restrictions: new Set(['manhour:reports-admin:all']) }))).toBe(true)
    expect(canUseSaPayrollAdmin(null)).toBe(false)
  })
})
