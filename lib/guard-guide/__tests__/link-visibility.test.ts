// canShowGuideLink: the one visibility rule behind every non-sidebar Guard Guide entry point.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { canShowGuideLink } from '../link-visibility'

const base: AdminAccess = {
  isActive: true, userId: 'u1',
  roles: [],
  isSuperAdmin: false,
  isDepartmentManager: false,
  isAdmin: false,
  classifications: [],
  managerClassifications: [],
  restrictions: new Set(),
}
const plain = (roles: string[]): AdminAccess => ({ ...base, roles })
const admin = (roles: string[]): AdminAccess => ({ ...base, roles, isAdmin: true, classifications: ['hr'] })
// An admin whose only classification is denied `reports-guard`.
const restricted = (roles: string[]): AdminAccess => ({
  ...admin(roles),
  restrictions: new Set(['hr:reports-guard:all']),
})

beforeEach(() => vi.stubEnv('GUARD_GUIDE_ENABLED', 'true'))
afterEach(() => vi.unstubAllEnvs())

describe('canShowGuideLink', () => {
  it.each([
    [['admin']],
    [['admin', 'guard']],
    [['admin', 'sa']],
    [['admin', 'supervisor', 'sa', 'guard']],
  ])('is false for an admin restricted from reports-guard: %j', (roles) => {
    expect(canShowGuideLink(roles, restricted(roles))).toBe(false)
  })

  it('is false for a restricted admin even with the switch on and the sa role (sa lifts only reports-sa)', () => {
    expect(canShowGuideLink(['admin', 'sa'], restricted(['admin', 'sa']))).toBe(false)
  })

  it('is false for an admin with no access object (fail closed)', () => {
    expect(canShowGuideLink(['admin'], null)).toBe(false)
  })

  it('is true for an unrestricted admin with the switch off', () => {
    vi.stubEnv('GUARD_GUIDE_ENABLED', '')
    expect(canShowGuideLink(['admin'], admin(['admin']))).toBe(true)
  })

  it('is true for a super admin and a department manager', () => {
    expect(canShowGuideLink(['super_admin'], { ...admin(['super_admin']), isSuperAdmin: true })).toBe(true)
    expect(canShowGuideLink(['department_manager'], { ...admin(['department_manager']), isDepartmentManager: true })).toBe(true)
  })

  it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']]])(
    'follows the switch for %j (on = true)',
    (roles) => {
      expect(canShowGuideLink(roles, plain(roles))).toBe(true)
      expect(canShowGuideLink(roles, null)).toBe(true)
    },
  )

  it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']]])(
    'follows the switch for %j (off = false)',
    (roles) => {
      vi.stubEnv('GUARD_GUIDE_ENABLED', '')
      expect(canShowGuideLink(roles, plain(roles))).toBe(false)
    },
  )

  it('is false for a user with none of the guide roles', () => {
    expect(canShowGuideLink(['hr'], plain(['hr']))).toBe(false)
    expect(canShowGuideLink(null, null)).toBe(false)
  })
})
