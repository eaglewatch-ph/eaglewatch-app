import { describe, it, expect } from 'vitest'
import { canEditSettings } from '@/lib/admin-rbac/access'
import type { AdminAccess } from '@/lib/admin-rbac/access'

// canEditSettings only reads isSuperAdmin / isDepartmentManager, so build a
// minimal stub and cast — avoids coupling the test to the full AdminAccess shape.
function access(partial: Partial<AdminAccess>): AdminAccess {
  return { isSuperAdmin: false, isDepartmentManager: false, ...partial } as unknown as AdminAccess
}

describe('canEditSettings', () => {
  it('allows Super Admin', () => {
    expect(canEditSettings(access({ isSuperAdmin: true }))).toBe(true)
  })
  it('allows Department Manager', () => {
    expect(canEditSettings(access({ isDepartmentManager: true }))).toBe(true)
  })
  it('denies a plain admin (neither flag)', () => {
    expect(canEditSettings(access({}))).toBe(false)
  })
  it('denies null', () => {
    expect(canEditSettings(null)).toBe(false)
  })
})
