// __tests__/lib/settings/landing-options.test.ts
import { describe, it, expect } from 'vitest'
import {
  LANDING_OPTIONS,
  landingOptionsForRoles, roleHomePath, resolveLandingPath, normalizeLandingChoice,
} from '@/lib/settings/landing-options'
import type { UserRole } from '@/types/auth'

const R = (...r: string[]) => r as UserRole[]

describe('roleHomePath', () => {
  it('admin → admin dashboard', () => {
    expect(roleHomePath(R('admin'))).toBe('/dashboard/admin')
  })
  it('supervisor → supervisors portal', () => {
    expect(roleHomePath(R('supervisor'))).toBe('/dashboard/supervisors-portal')
  })
  it('sa → SA home', () => {
    expect(roleHomePath(R('sa'))).toBe('/dashboard/reports/securityassistant')
  })
  it('guard → guard home', () => {
    expect(roleHomePath(R('guard'))).toBe('/dashboard/reports/guard')
  })
  it('no role → inbox', () => {
    expect(roleHomePath(R())).toBe('/dashboard/notifications')
  })
  it('admin wins when multi-role', () => {
    expect(roleHomePath(R('guard', 'admin'))).toBe('/dashboard/admin')
  })
})

describe('landingOptionsForRoles', () => {
  it('guard sees Notifications but not overview (removed) or admin-only targets', () => {
    const values = landingOptionsForRoles(R('guard')).map((o) => o.value)
    expect(values).toContain('/dashboard/notifications')
    expect(values).not.toContain('/dashboard/overview')
    expect(values).not.toContain('/dashboard/admin/deployment/guard-movement')
  })

  it('guard sees both Guard Home and Guard Sound-off as landing options', () => {
    const values = landingOptionsForRoles(R('guard')).map((o) => o.value)
    expect(values).toContain('/dashboard/reports/guard')
    expect(values).toContain('/dashboard/reports/guard/soundoff')
  })

  it('admin sees admin-only targets', () => {
    const values = landingOptionsForRoles(R('admin')).map((o) => o.value)
    expect(values).toContain('/dashboard/admin/deployment/guard-movement')
  })
})

describe('LANDING_OPTIONS', () => {
  it('every value is unique', () => {
    const values = LANDING_OPTIONS.map((o) => o.value)
    expect(new Set(values).size).toBe(values.length)
  })
})

describe('resolveLandingPath', () => {
  it('returns the stored value when accessible', () => {
    expect(resolveLandingPath('/dashboard/admin/manhour', R('admin')))
      .toBe('/dashboard/admin/manhour')
  })

  it('falls back to role home when stored value is inaccessible by role', () => {
    expect(resolveLandingPath('/dashboard/admin/manhour', R('guard')))
      .toBe(roleHomePath(R('guard')))
  })

  it('falls back to role home for null', () => {
    expect(resolveLandingPath(null, R('admin'))).toBe(roleHomePath(R('admin')))
  })

  it('falls back to role home for empty string', () => {
    expect(resolveLandingPath('', R('admin'))).toBe(roleHomePath(R('admin')))
  })

  it('open-redirect guard: rejects absolute URL', () => {
    expect(resolveLandingPath('https://evil.example.com', R('admin')))
      .toBe(roleHomePath(R('admin')))
  })

  it('open-redirect guard: rejects off-whitelist path', () => {
    expect(resolveLandingPath('/dashboard/admin/secret', R('admin')))
      .toBe(roleHomePath(R('admin')))
  })
})

describe('normalizeLandingChoice', () => {
  it('removed /dashboard/overview falls back → null for guard', () => {
    expect(normalizeLandingChoice('/dashboard/overview', R('guard'))).toBeNull()
  })

  it('absolute URL (evil) → null', () => {
    expect(normalizeLandingChoice('https://evil', R('admin'))).toBeNull()
  })

  it('inaccessible path for role → null', () => {
    expect(normalizeLandingChoice('/dashboard/admin/manhour', R('guard'))).toBeNull()
  })

  it('valid accessible choice is stored', () => {
    expect(normalizeLandingChoice('/dashboard/admin/manhour', R('admin')))
      .toBe('/dashboard/admin/manhour')
  })
})
