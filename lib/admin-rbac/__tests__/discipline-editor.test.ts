// lib/admin-rbac/__tests__/discipline-editor.test.ts
//
// TDD centerpiece for PR1 (discipline-authority):
// Proves that the Section C edit gate (requireDisciplineEditor / canEditDiscipline)
// correctly admits discipline-classification admins AND rejects non-discipline,
// non-privileged users — closing the gap left when discipline_officer ceased to
// be a live role.
//
// The test exercises the REAL canEditDiscipline helper directly — the same
// function called by requireDisciplineEditor and page.tsx, so any drift in
// the gate logic is immediately caught here.

import { describe, it, expect } from 'vitest'
import { canViewDiscipline, canEditDiscipline, canActOnAutoFiledResignation } from '../access'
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

// ── SECTION C EDIT GATE (the PR1 centerpiece) ──────────────────────────────────

describe('canEditDiscipline (requireDisciplineEditor inner logic)', () => {
  // PR1 goal: this test MUST pass — a discipline-classification admin with no
  // discipline_officer role must be allowed through the Section C gate.
  it('ALLOWS a discipline-classification admin with no restrictions (the PR1 gap now closed)', () => {
    const access: AdminAccess = {
      ...base,
      classifications: ['discipline'],
    }
    expect(canEditDiscipline(access)).toBe(true)
  })

  it('REJECTS a user with no role, no classification, no admin privileges', () => {
    expect(canEditDiscipline(base)).toBe(false)
  })

  it('REJECTS a deployment-only admin when no restrictions exist (deployment ≠ discipline)', () => {
    // Deployment admins can edit the deployment section, but they are NOT
    // discipline editors unless explicitly carrying the discipline classification.
    const access: AdminAccess = {
      ...base,
      classifications: ['deployment'],
    }
    // classifications.includes('discipline') → false → short-circuits
    expect(canEditDiscipline(access)).toBe(false)
  })

  it('ALLOWS super_admin regardless of classifications', () => {
    expect(canEditDiscipline({ ...base, isSuperAdmin: true })).toBe(true)
  })

  it('ALLOWS department_manager regardless of classifications', () => {
    expect(canEditDiscipline({ ...base, isDepartmentManager: true })).toBe(true)
  })

  it('ALLOWS the legacy discipline_officer role (kept for back-compat)', () => {
    expect(canEditDiscipline({ ...base, roles: ['discipline_officer'] })).toBe(true)
  })

  it('REJECTS a discipline-classification admin who is blocked by a write restriction on the discipline section', () => {
    // The write-restriction means "can view but cannot mutate" — the editor gate
    // must also be denied.
    const restrictions = new Set(['discipline:discipline:write'])
    const access: AdminAccess = {
      ...base,
      classifications: ['discipline'],
      restrictions,
    }
    // canEditSection: restricted 'write' → returns false → isDisciplineStaff = false
    expect(canEditDiscipline(access)).toBe(false)
  })

  it('REJECTS a discipline-classification admin who is denied the whole section (all restriction)', () => {
    const restrictions = new Set(['discipline:discipline:all'])
    const access: AdminAccess = {
      ...base,
      classifications: ['discipline'],
      restrictions,
    }
    expect(canEditDiscipline(access)).toBe(false)
  })

  it('ALLOWS a user carrying BOTH discipline AND deployment when discipline is unrestricted', () => {
    // "any allowing classification wins" — one unrestricted classification suffices.
    const access: AdminAccess = {
      ...base,
      classifications: ['deployment', 'discipline'],
    }
    expect(canEditDiscipline(access)).toBe(true)
  })

  it('ALLOWS a discipline-classification admin even if deployment section is restricted (cross-section isolation)', () => {
    // A deployment-section write restriction must NOT block the discipline editor gate.
    const restrictions = new Set(['deployment:deployment:write'])
    const access: AdminAccess = {
      ...base,
      classifications: ['discipline'],
      restrictions,
    }
    expect(canEditDiscipline(access)).toBe(true)
  })
})

// ── canViewDiscipline (pre-existing; extended for completeness) ─────────────────

describe('canViewDiscipline', () => {
  it('allows a discipline-classification admin (no restrictions)', () => {
    expect(canViewDiscipline({ ...base, classifications: ['discipline'] })).toBe(true)
  })

  it('denies a user with no classification and no special roles', () => {
    expect(canViewDiscipline(base)).toBe(false)
  })

  it('denies a discipline-classification admin blocked by an all restriction', () => {
    const restrictions = new Set(['discipline:discipline:all'])
    expect(canViewDiscipline({ ...base, classifications: ['discipline'], restrictions })).toBe(false)
  })
})

// ── canActOnAutoFiledResignation (#2607 ruling f; the SQL twin resignation_sweep_actor_ok runs the same case table in
//    supabase/tests/resignation_overdue_movement.test.sql, P1–P11) ───────────────────────────────────────────────────

describe('canActOnAutoFiledResignation', () => {
  const admin: AdminAccess = { ...base, roles: ['admin'], isAdmin: true }

  it('ALLOWS a super admin and a department manager', () => {
    expect(canActOnAutoFiledResignation({ ...admin, roles: ['admin', 'super_admin'], isSuperAdmin: true })).toBe(true)
    expect(canActOnAutoFiledResignation({ ...admin, roles: ['admin', 'department_manager'], isDepartmentManager: true })).toBe(true)
  })

  it('ALLOWS discipline, deployment, and hr + deployment admins', () => {
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['discipline'] })).toBe(true)
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['deployment'] })).toBe(true)
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['hr', 'deployment'] })).toBe(true)
  })

  // Catches: HR (or a medical / unclassified admin) acknowledging an auto-filed Resignation.
  it('DENIES hr-only, medical-only and unclassified admins', () => {
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['hr'] })).toBe(false)
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['medical'] })).toBe(false)
    expect(canActOnAutoFiledResignation(admin)).toBe(false)
  })

  it('DENIES an inactive account, a non-admin and a signed-out caller', () => {
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['deployment'], isActive: false })).toBe(false)
    expect(canActOnAutoFiledResignation({ ...base, classifications: ['deployment'] })).toBe(false)
    expect(canActOnAutoFiledResignation(null)).toBe(false)
  })

  // Catches: the SQL and TS rules drifting apart on decision 11 (a recipient whose link redirects them away from Guard Movement).
  it('DENIES a deployment admin write-restricted on Deployment, and a discipline admin restricted from Deployment', () => {
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['deployment'], restrictions: new Set(['deployment:deployment:write']) })).toBe(false)
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['discipline'], restrictions: new Set(['discipline:deployment:write']) })).toBe(false)
    // any allowing classification wins: hr is not restricted on Deployment
    expect(canActOnAutoFiledResignation({ ...admin, classifications: ['hr', 'deployment'], restrictions: new Set(['deployment:deployment:write']) })).toBe(true)
  })
})
