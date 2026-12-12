import { describe, it, expect } from 'vitest'
import { isAnomalyRuleVisible } from '../visibility'
import { canUseSaPayrollAdmin } from '@/lib/sa-payroll/admin-access'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const access = (over: Partial<AdminAccess> = {}): AdminAccess => ({
  isActive: true, userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['manhour'], managerClassifications: [], restrictions: new Set<string>(), ...over,
})
const rule = { classification: 'manhour' as const, visibleWhen: canUseSaPayrollAdmin }

describe('isAnomalyRuleVisible — visibleWhen', () => {
  it('shows the card to an admin the predicate admits', () => { expect(isAnomalyRuleVisible(rule, access())).toBe(true) })
  it('hides it when the predicate refuses (restricted from reports-admin, or not an admin)', () => {
    expect(isAnomalyRuleVisible(rule, access({ restrictions: new Set(['manhour:reports-admin:all']) }))).toBe(false)
    expect(isAnomalyRuleVisible(rule, access({ isAdmin: false }))).toBe(false)
  })
  it('still requires the classification, and a rule without visibleWhen behaves exactly as before', () => {
    expect(isAnomalyRuleVisible(rule, access({ classifications: ['accounting'] }))).toBe(false)
    expect(isAnomalyRuleVisible({ classification: 'manhour' }, access({ restrictions: new Set(['manhour:reports-admin:all']) }))).toBe(true)
    expect(isAnomalyRuleVisible(rule, null)).toBe(false)
  })
  it('visibleWhen is consulted AFTER superAdminOnly (a superAdminOnly rule is still super-admin only)', () => {
    expect(isAnomalyRuleVisible({ ...rule, superAdminOnly: true }, access())).toBe(false)
  })
})
