import { describe, it, expect } from 'vitest'
import { canOpenGuardDeviations, deviationsLinkAccess, NO_DEVIATIONS_ACCESS } from './deviations-link'

// Mirrors canViewDutyPattern (lib/dtr/duty-pattern-access.ts): admin tier; else SA / supervisor with the guard's home detachment in
// scope or a readable row. 'supervisor' no longer opens "any guard".
describe('deviationsLinkAccess / canOpenGuardDeviations', () => {
  it('the admin tier opens any guard, even one with no home detachment', () => {
    for (const roles of [['admin'], ['super_admin'], ['department_manager']]) {
      const a = deviationsLinkAccess(roles, [])
      expect(a.all).toBe(true)
      expect(canOpenGuardDeviations(a, 'g1', null)).toBe(true)
      expect(canOpenGuardDeviations(a, 'g1', 'd9')).toBe(true)
    }
  })
  it('a supervisor (also one who is an SA) is scoped, not "any guard"', () => {
    for (const roles of [['supervisor'], ['sa', 'supervisor']]) {
      const a = deviationsLinkAccess(roles, ['d1'], ['gB'])
      expect(a.all).toBe(false)
      expect(canOpenGuardDeviations(a, 'g1', 'd1')).toBe(true)    // home detachment in scope
      expect(canOpenGuardDeviations(a, 'gB', 'd9')).toBe(true)    // borrowed guard with a readable row
      expect(canOpenGuardDeviations(a, 'g2', 'd9')).toBe(false)   // out of scope, no row
      expect(canOpenGuardDeviations(a, 'g3', null)).toBe(false)
    }
  })
  it('an SA with no scope and no readable row opens nothing; a non-SA, non-supervisor opens nothing', () => {
    expect(canOpenGuardDeviations(deviationsLinkAccess(['sa'], []), 'g1', 'd1')).toBe(false)
    expect(deviationsLinkAccess(['guard'], ['d1'], ['g1'])).toEqual(NO_DEVIATIONS_ACCESS)
  })
  it('the fail-closed default opens nothing', () => {
    expect(canOpenGuardDeviations(NO_DEVIATIONS_ACCESS, 'g1', 'd1')).toBe(false)
  })
})
