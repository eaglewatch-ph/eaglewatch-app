// lib/admin-rbac/__tests__/discipline-viewer.test.ts
//
// PR2 (discipline-dashboard): proves that the Discipline dashboard
// at /dashboard/admin/discipline-cases/overview is reachable by a
// `discipline`-classification admin who holds NO `discipline_officer` role.
// requireDisciplineViewer() delegates its decision to canViewDiscipline(),
// so exercising the pure function is the correct pattern (mirrors
// discipline-editor.test.ts).

import { describe, it, expect } from 'vitest'
import { canViewDiscipline } from '../access'
import type { AdminAccess } from '../access'

/** Minimal valid AdminAccess with no special permissions. */
const base: AdminAccess = {
  userId: 'user-1',
  roles: [],
  isSuperAdmin: false,
  isDepartmentManager: false,
  isAdmin: false,
  isActive: true, classifications: [],
  managerClassifications: [],
  restrictions: new Set(),
}

describe('canViewDiscipline', () => {
  it('denies null', () => {
    expect(canViewDiscipline(null)).toBe(false)
  })

  it('denies an admin with an unrelated role (e.g. guard)', () => {
    expect(canViewDiscipline({ ...base, roles: ['guard'] })).toBe(false)
  })

  it('allows super_admin', () => {
    expect(canViewDiscipline({ ...base, isSuperAdmin: true })).toBe(true)
  })

  it('allows department_manager', () => {
    expect(canViewDiscipline({ ...base, isDepartmentManager: true })).toBe(true)
  })

  it('allows the legacy discipline_officer role', () => {
    expect(canViewDiscipline({ ...base, roles: ['discipline_officer'] })).toBe(true)
  })

  it('allows an admin carrying the discipline classification (with no restrictions)', () => {
    // canViewSection checks: for each classification, none of the
    // restriction keys for 'all' or 'read' are in restrictions.
    // An empty restrictions set = permissive.
    expect(canViewDiscipline({ ...base, classifications: ['discipline'] })).toBe(true)
  })

  it('allows an admin with a non-discipline classification when there are no restrictions (permissive default)', () => {
    // canViewSection: no restriction rows = permissive. Any classification
    // that is not blocked by a restriction key can view any section.
    expect(canViewDiscipline({ ...base, classifications: ['deployment'] })).toBe(true)
  })

  it('denies an admin with the discipline classification when blocked by an all-restriction', () => {
    const restrictions = new Set(['discipline:discipline:all'])
    expect(canViewDiscipline({ ...base, classifications: ['discipline'], restrictions })).toBe(false)
  })

  it('denies a user with no classifications and no special roles', () => {
    expect(canViewDiscipline({ ...base })).toBe(false)
  })
})

// ── PR2 gate test ───────────────────────────────────────────────────────────────
// The Discipline dashboard (/dashboard/admin/discipline-cases/overview) was previously
// branded "Discipline Officer Home" and reachable by the now-retired
// `discipline_officer` role. PR2 re-homes it as the Discipline Dashboard for
// classification-based admins. This suite proves that requireDisciplineViewer()
// — which calls canViewDiscipline() — grants access to a discipline-classification
// admin even when they carry NO `discipline_officer` role at all.

describe('Discipline Dashboard gate (PR2) — classification admin, no discipline_officer role', () => {
  it('ALLOWS a discipline-classification admin with no discipline_officer role (the PR2 primary gate)', () => {
    const access: AdminAccess = {
      ...base,
      // Has the discipline classification — the new canonical path
      classifications: ['discipline'],
      // Explicitly no discipline_officer role
      roles: [],
    }
    expect(canViewDiscipline(access)).toBe(true)
  })

  it('ALLOWS a discipline-classification admin who ALSO has admin role (typical production shape)', () => {
    const access: AdminAccess = {
      ...base,
      classifications: ['discipline'],
      roles: ['admin'],
      isAdmin: true,
    }
    expect(canViewDiscipline(access)).toBe(true)
  })

  it('REJECTS a plain admin with no classification and no discipline_officer role', () => {
    // An admin with NO admin classifications at all (and not super_admin /
    // dept_manager / discipline_officer) is rejected. Note: the matrix is
    // permissive-by-default, so an admin carrying some OTHER classification
    // could pass canViewSection — this case asserts the empty-classification path.
    const access: AdminAccess = {
      ...base,
      roles: ['admin'],
      isAdmin: true,
      classifications: [],   // no discipline classification
    }
    expect(canViewDiscipline(access)).toBe(false)
  })

  it('REJECTS a discipline-classification admin when the discipline section is fully restricted', () => {
    const access: AdminAccess = {
      ...base,
      classifications: ['discipline'],
      roles: [],
      restrictions: new Set(['discipline:discipline:all']),
    }
    expect(canViewDiscipline(access)).toBe(false)
  })
})
