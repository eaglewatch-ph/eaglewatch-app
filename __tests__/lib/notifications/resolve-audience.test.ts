import { describe, it, expect, vi } from 'vitest'

// resolveAudience now verifies every non-role recipient against
// profiles.status = 'active' (Codex review 2026-09-11, finding 2): a contextual
// id used to be added raw, so a deactivated assignee kept receiving email about
// records RLS would refuse to show them. That makes this an impure function on
// every path, where the contextual-only path used to touch no DB at all — hence
// the mock. ACTIVE_IDS = null means "every id asked about is active", which
// reproduces the pre-fix behaviour and keeps the parity assertions below about
// the id MAPPING, which is what they exist to pin.
let ACTIVE_IDS: string[] | null = null
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          in: (_col: string, ids: string[]) => Promise.resolve({
            data: (ACTIVE_IDS ?? ids).filter((id) => ids.includes(id)).map((id) => ({ id })),
            error: null,
          }),
        }),
      }),
    }),
  }),
}))
import { profileFilterFor, resolveAudience } from '@/lib/notifications/resolve-audience'
import { planAudience } from '@/lib/notifications/audience'

describe('resolveAudience — pure-contextual parity kernel (no DB)', () => {
  it('filing_supervisor + subject_guard resolves to exactly those two ids (the approved/flagged parity claim)', async () => {
    // Pure-contextual audience => profileFilterFor returns or=null => no ROLE query.
    // This is the exact set the legacy {supervisor, subject_guard} path pushes.
    const plan = planAudience([{ t: 'filing_supervisor' }, { t: 'subject_guard' }])
    const ids = await resolveAudience(plan, { filingSupervisorId: 's1', subjectGuardUserId: 'g1' })
    expect(new Set(ids)).toEqual(new Set(['s1', 'g1']))
  })
  it('drops a null contextual id (no phantom recipient)', async () => {
    const plan = planAudience([{ t: 'filing_supervisor' }, { t: 'subject_guard' }])
    const ids = await resolveAudience(plan, { filingSupervisorId: 's1', subjectGuardUserId: null })
    expect(ids).toEqual(['s1'])
  })
  it('DROPS a contextual id whose profile is not active (the finding-2 regression)', async () => {
    // The whole point of the fix: a deactivated assignee/subject must not be
    // returned for email targeting. Without the active check both ids come back.
    ACTIVE_IDS = ['s1']
    try {
      const plan = planAudience([{ t: 'filing_supervisor' }, { t: 'subject_guard' }])
      const ids = await resolveAudience(plan, { filingSupervisorId: 's1', subjectGuardUserId: 'g-deactivated' })
      expect(ids).toEqual(['s1'])
    } finally { ACTIVE_IDS = null }
  })
  it('unions subjectGuardUserId + subjectGuardUserIds (multi-account subject_guard)', async () => {
    const plan = planAudience([{ t: 'subject_guard' }])
    const ids = await resolveAudience(plan, {
      subjectGuardUserId: 'u1', subjectGuardUserIds: ['u1', 'u2-linked'],
    })
    expect(new Set(ids)).toEqual(new Set(['u1', 'u2-linked']))
  })
})

describe('profileFilterFor', () => {
  it('builds an OR predicate for roles + admin + manager classifications', () => {
    const f = profileFilterFor({
      roles: ['super_admin'], adminClassifications: ['deployment'],
      managerClassifications: ['deployment'], specificUserIds: [], externalEmails: [], contextual: [], retain: false,
    })
    expect(f.or).toContain('roles.cs.{super_admin}')
    expect(f.or).toContain('admin_classifications.cs.{deployment}')
    expect(f.or).toContain('manager_classifications.cs.{deployment}')
    // comma-joined for PostgREST .or()
    // a manager clause is `and(...)`, so its inner comma is not a top-level separator
    expect(f.or).toBe(
      'roles.cs.{super_admin},admin_classifications.cs.{deployment},'
      + 'and(manager_classifications.cs.{deployment},roles.ov.{admin,super_admin,department_manager})',
    )
  })
  // Failure caught: a non-admin (supervisor/SA/guard) who still carries a stale department
  // Manager classification is matched and gets manager notices.
  it('a manager classification clause requires an admin-tier role', () => {
    const f = profileFilterFor({
      roles: [], adminClassifications: [], managerClassifications: ['deployment', 'manhour'],
      specificUserIds: [], externalEmails: [], contextual: [], retain: false,
    })
    expect(f.or).toBe(
      'and(manager_classifications.cs.{deployment},roles.ov.{admin,super_admin,department_manager}),'
      + 'and(manager_classifications.cs.{manhour},roles.ov.{admin,super_admin,department_manager})',
    )
  })
  it('returns null predicate when only contextual/specific targets', () => {
    const f = profileFilterFor({
      roles: [], adminClassifications: [], managerClassifications: [],
      specificUserIds: ['u1'], externalEmails: [], contextual: ['detachment_supervisor'], retain: false,
    })
    expect(f.or).toBeNull()
  })
  it('emits one clause per classification when several are present', () => {
    const f = profileFilterFor({
      roles: [], adminClassifications: ['deployment', 'manhour'], managerClassifications: [],
      specificUserIds: [], externalEmails: [], contextual: [], retain: false,
    })
    expect(f.or).toBe('admin_classifications.cs.{deployment},admin_classifications.cs.{manhour}')
  })
})
