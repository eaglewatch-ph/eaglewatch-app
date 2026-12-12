import { describe, it, expect } from 'vitest'
import {
  canViewSection,
  canEditSection,
  canEditSettings,
  type AdminAccess,
} from '@/lib/admin-rbac/access'

function makeAccess(overrides: Partial<AdminAccess> = {}): AdminAccess {
  return {
    userId: 'user-1',
    roles: ['admin'],
    isSuperAdmin: false,
    isDepartmentManager: false,
    isAdmin: true,
    isActive: true, classifications: [],
    managerClassifications: [],
    restrictions: new Set<string>(),
    ...overrides,
  }
}

// Restriction key format: `${classification}:${section}:${action}`.
// 'all' = legacy whole-section deny, 'read' / 'write' are per-action.

describe('canViewSection', () => {
  it('returns false when access is null', () => {
    expect(canViewSection(null, 'deployment')).toBe(false)
  })

  it('returns true for SuperAdmin even with matching restriction', () => {
    const access = makeAccess({
      isSuperAdmin: true,
      restrictions: new Set(['deployment:deployment:all']),
    })
    expect(canViewSection(access, 'deployment')).toBe(true)
  })

  it('returns true for Department Manager regardless of restrictions', () => {
    const access = makeAccess({
      isDepartmentManager: true,
      restrictions: new Set(['deployment:deployment:all']),
    })
    expect(canViewSection(access, 'deployment')).toBe(true)
  })

  it('returns true when at least one classification is unrestricted', () => {
    const access = makeAccess({
      classifications: ['deployment', 'operations'],
      restrictions: new Set(['operations:audit-log:all']),
    })
    expect(canViewSection(access, 'audit-log')).toBe(true)
  })

  it('returns false when every classification is restricted on the section ("all")', () => {
    const access = makeAccess({
      classifications: ['deployment', 'operations'],
      restrictions: new Set([
        'deployment:audit-log:all',
        'operations:audit-log:all',
      ]),
    })
    expect(canViewSection(access, 'audit-log')).toBe(false)
  })

  it('a "read" restriction also denies view', () => {
    const access = makeAccess({
      classifications: ['deployment'],
      restrictions: new Set(['deployment:audit-log:read']),
    })
    expect(canViewSection(access, 'audit-log')).toBe(false)
  })

  it('a "write" restriction does NOT deny view (read-only access)', () => {
    const access = makeAccess({
      classifications: ['accounting'],
      restrictions: new Set(['accounting:deployment:write']),
    })
    expect(canViewSection(access, 'deployment')).toBe(true)
  })

  it('returns false when user has no classifications and no special roles', () => {
    const access = makeAccess({ classifications: [] })
    expect(canViewSection(access, 'deployment')).toBe(false)
  })
})

describe('canEditSection', () => {
  it('returns false when access is null', () => {
    expect(canEditSection(null, 'deployment')).toBe(false)
  })

  it('returns true for SuperAdmin even with matching restriction', () => {
    const access = makeAccess({
      isSuperAdmin: true,
      restrictions: new Set(['accounting:deployment:write']),
    })
    expect(canEditSection(access, 'deployment')).toBe(true)
  })

  it('returns true for Department Manager regardless of restrictions', () => {
    const access = makeAccess({
      isDepartmentManager: true,
      restrictions: new Set(['accounting:deployment:write']),
    })
    expect(canEditSection(access, 'deployment')).toBe(true)
  })

  it('denies when ALL of the user\'s classifications have a write restriction', () => {
    const access = makeAccess({
      classifications: ['accounting'],
      restrictions: new Set(['accounting:deployment:write']),
    })
    expect(canEditSection(access, 'deployment')).toBe(false)
  })

  it('denies when ALL of the user\'s classifications have an "all" restriction', () => {
    const access = makeAccess({
      classifications: ['accounting'],
      restrictions: new Set(['accounting:deployment:all']),
    })
    expect(canEditSection(access, 'deployment')).toBe(false)
  })

  it('allows when AT LEAST one classification permits the write', () => {
    // accounting restricted, but operations is clear — operations wins.
    const access = makeAccess({
      classifications: ['accounting', 'operations'],
      restrictions: new Set(['accounting:deployment:write']),
    })
    expect(canEditSection(access, 'deployment')).toBe(true)
  })

  it('"read" restriction does NOT deny edits (it just denies viewing)', () => {
    const access = makeAccess({
      classifications: ['accounting'],
      restrictions: new Set(['accounting:deployment:read']),
    })
    // Read-restricted but not write-restricted. Edit is allowed.
    // (In practice an unviewable section is also un-editable in the UI,
    //  but the pure check models the policy semantics, not enforcement.)
    expect(canEditSection(access, 'deployment')).toBe(true)
  })

  it('denies when user has no classifications', () => {
    const access = makeAccess({ classifications: [] })
    expect(canEditSection(access, 'deployment')).toBe(false)
  })

  it('view + edit interact correctly for the accounting-read-only policy', () => {
    // Accounting classification with a write restriction across all sections.
    const access = makeAccess({
      classifications: ['accounting'],
      restrictions: new Set([
        'accounting:deployment:write',
        'accounting:human-resources:write',
        'accounting:clients:write',
      ]),
    })
    expect(canViewSection(access, 'deployment')).toBe(true)       // can browse
    expect(canEditSection(access, 'deployment')).toBe(false)      // can't mutate
    expect(canViewSection(access, 'human-resources')).toBe(true)
    expect(canEditSection(access, 'human-resources')).toBe(false)
    // A section without a restriction stays editable (unrestricted class).
    expect(canEditSection(access, 'reports-admin')).toBe(true)
  })
})

describe('canEditSettings', () => {
  it('returns false when access is null', () => {
    expect(canEditSettings(null)).toBe(false)
  })

  it('returns true for SuperAdmin or Department Manager', () => {
    expect(canEditSettings(makeAccess({ isSuperAdmin: true }))).toBe(true)
    expect(canEditSettings(makeAccess({ isDepartmentManager: true }))).toBe(true)
    expect(canEditSettings(makeAccess({ classifications: ['deployment'] }))).toBe(false)
    expect(canEditSettings(makeAccess())).toBe(false)
  })
})
