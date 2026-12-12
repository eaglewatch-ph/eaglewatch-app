import { describe, expect, it } from 'vitest'
import registry from '@/lib/notifications/__fixtures__/registry-audience.json'
import { KIND_AUDIENCE, KIND_LABELS, NOTIFICATION_KINDS, OPTIONAL_NOTIFICATIONS } from '../types'
import { audienceRolesFor, KIND_NARROWING, kindsForAudience, kindsForLogin, ownerDigestInAppFrom, ownerDigestViewerFields } from '@/lib/notifications/kind-audience'
import { DEPARTMENT_SCOPE_KEYS } from '@/lib/deployment-stats/digest-scopes'

const ROLES = ['admin', 'supervisor', 'sa', 'guard']
const IMPLIES_ADMIN = new Set(['owner', 'department_manager_global', 'all_admins', 'class_admin', 'class_manager'])
const IMPLIES_SUPERVISOR = new Set(['detachment_supervisor', 'filing_supervisor'])
const AMBIGUOUS = new Set(['filer', 'assignee', 'retain', 'specific_users', 'external_emails']) // role depends on who did the thing

describe('KIND_AUDIENCE completeness', () => {
  it('has an entry for every notification kind and nothing else', () => {
    expect(Object.keys(KIND_AUDIENCE).sort()).toEqual([...NOTIFICATION_KINDS].sort())
    expect(Object.keys(KIND_AUDIENCE).sort()).toEqual(Object.keys(KIND_LABELS).sort())
  })
  it('every audience is non-empty, valid and duplicate-free', () => {
    for (const k of NOTIFICATION_KINDS) {
      const a = KIND_AUDIENCE[k]
      expect(a.length, k).toBeGreaterThan(0)
      expect(new Set(a).size, k).toBe(a.length)
      for (const r of a) expect(ROLES, `${k}: ${r}`).toContain(r)
    }
  })
})

describe('KIND_AUDIENCE vs notification_registry.audience (admin and supervisor)', () => {
  const rows = registry as { source: string; key: string; targets: string[] }[]
  for (const kind of NOTIFICATION_KINDS) {
    const mine = rows.filter((r) => r.key === kind)
    if (mine.length === 0) continue // kinds with no registry row yet (no producer)
    const implied = new Set<string>()
    for (const r of mine) {
      if (r.source === 'admin') implied.add('admin')
      for (const t of r.targets) { if (IMPLIES_ADMIN.has(t)) implied.add('admin'); if (IMPLIES_SUPERVISOR.has(t)) implied.add('supervisor') }
    }
    it(`${kind}: every admin/supervisor the registry reaches is in KIND_AUDIENCE`, () => {
      for (const role of implied) expect(KIND_AUDIENCE[kind], `${kind} misses ${role}`).toContain(role)
    })
    const ambiguous = mine.some((r) => r.targets.some((t) => AMBIGUOUS.has(t)))
    if (!ambiguous) {
      it(`${kind}: KIND_AUDIENCE does not add admin/supervisor the registry never reaches`, () => {
        for (const role of ['admin', 'supervisor']) if (KIND_AUDIENCE[kind].includes(role as never)) expect(implied, `${kind} has extra ${role}`).toContain(role)
      })
    }
  }
})

describe('audienceRolesFor / kindsForAudience', () => {
  it('a retired admin role and the tier roles all map to the admin audience', () => {
    for (const r of ['admin', 'super_admin', 'department_manager']) expect(audienceRolesFor([r])).toContain('admin')
  })
  it('operational roles map to themselves', () => expect(audienceRolesFor(['supervisor', 'sa', 'guard']).sort()).toEqual(['guard', 'sa', 'supervisor']))
  it('a user with only a retired/unknown role gets every audience (never an empty page)', () => {
    expect(audienceRolesFor(['discipline_officer']).sort()).toEqual(['admin', 'guard', 'sa', 'supervisor'])
    expect(audienceRolesFor([]).length).toBe(4)
    expect(audienceRolesFor(null).length).toBe(4)
  })
  it('an SA sees SA payroll nudges and not the admin digest; an admin sees the digest and not the SA nudges', () => {
    expect(kindsForAudience(['sa'])).toContain('sa_payroll.unsubmitted_nudge')
    expect(kindsForAudience(['sa'])).not.toContain('sa_payroll.period_digest')
    expect(kindsForAudience(['admin'])).toContain('sa_payroll.period_digest')
    expect(kindsForAudience(['admin'])).not.toContain('sa_payroll.unsubmitted_nudge')
  })
  it('the Deployment statistics weekly emails are optional and the admin tier is their role-level audience (kindsForLogin narrows further)', () => {
    for (const k of ['deployment_stats.weekly_digest', 'deployment_stats.weekly_digest_department'] as const) {
      expect(OPTIONAL_NOTIFICATIONS.has(k), k).toBe(true)
      expect(kindsForAudience(['admin'])).toContain(k)
      expect(kindsForAudience(['supervisor', 'sa', 'guard'])).not.toContain(k)
    }
  })
  it('every optional kind is reachable by at least one audience', () => {
    for (const k of OPTIONAL_NOTIFICATIONS) expect(kindsForAudience(['admin', 'supervisor', 'sa', 'guard'])).toContain(k)
  })
})

describe('kindsForLogin: per-kind narrowing of the two weekly digest switches', () => {
  const OWNER = 'deployment_stats.weekly_digest'
  const DEPT = 'deployment_stats.weekly_digest_department'
  const IN_SCOPE = DEPARTMENT_SCOPE_KEYS[0]

  it('with the owner kind email-only, a super admin sees the owner switch; a plain admin-tier login sees neither', () => {
    const owner = kindsForLogin({ roles: ['admin', 'super_admin'], managerClassifications: [], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
    expect(owner).toContain(OWNER)
    expect(owner).not.toContain(DEPT)
    for (const roles of [['admin'], ['admin', 'class_admin']]) {
      const k = kindsForLogin({ roles, managerClassifications: [], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
      expect(k, roles.join()).not.toContain(OWNER)
      expect(k, roles.join()).not.toContain(DEPT)
    }
  })
  it('with the owner kind publishing in-app, every admin-tier login keeps the owner switch (it is their only way to hide the broadcast); a non-admin never gets it', () => {
    for (const roles of [['admin'], ['admin', 'class_admin'], ['admin', 'super_admin'], ['admin', 'department_manager']]) {
      expect(kindsForLogin({ roles, managerClassifications: [], ownerDigestInApp: true, ownerDigestRowsVisible: false, ownerDigestOptedOut: false }), roles.join()).toContain(OWNER)
    }
    for (const roles of [['supervisor'], ['sa'], ['guard'], ['discipline_officer'], []]) {
      expect(kindsForLogin({ roles, managerClassifications: [], ownerDigestInApp: true, ownerDigestRowsVisible: false, ownerDigestOptedOut: false }), roles.join()).not.toContain(OWNER)
    }
  })
  it('a super admin keeps the owner switch whatever the channel state', () => {
    for (const ownerDigestInApp of [true, false]) expect(kindsForLogin({ roles: ['super_admin'], managerClassifications: [], ownerDigestInApp, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })).toContain(OWNER)
  })
  it('the in-app channel never touches the department switch', () => {
    expect(kindsForLogin({ roles: ['admin'], managerClassifications: [], ownerDigestInApp: true, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })).not.toContain(DEPT)
  })
  it('ownerDigestInAppFrom: true only when the registry channels list includes in_app (a missing row or odd value is off)', () => {
    expect(ownerDigestInAppFrom(['email', 'in_app'])).toBe(true)
    expect(ownerDigestInAppFrom(['email'])).toBe(false)
    expect(ownerDigestInAppFrom([])).toBe(false)
    expect(ownerDigestInAppFrom(null)).toBe(false)
    expect(ownerDigestInAppFrom(undefined)).toBe(false)
    expect(ownerDigestInAppFrom('in_app')).toBe(false)
  })
  it('a department manager with an in-scope classification sees the department switch only', () => {
    const k = kindsForLogin({ roles: ['admin', 'department_manager'], managerClassifications: [IN_SCOPE], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
    expect(k).toContain(DEPT)
    expect(k).not.toContain(OWNER)
  })
  it('a department manager with only out-of-scope (or no) classifications sees neither', () => {
    for (const managerClassifications of [['payroll_only_not_a_scope'], []]) {
      const k = kindsForLogin({ roles: ['admin', 'department_manager'], managerClassifications, ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
      expect(k).not.toContain(DEPT)
      expect(k).not.toContain(OWNER)
    }
  })
  it('an admin-tier login WITHOUT the department_manager role but with an in-scope manager classification sees the department switch (a class_manager audience can email them)', () => {
    for (const roles of [['admin'], ['admin', 'class_admin']]) {
      const k = kindsForLogin({ roles, managerClassifications: ['deployment'], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
      expect(k, roles.join()).toContain(DEPT)
      expect(k, roles.join()).not.toContain(OWNER)
    }
  })
  it('an admin with no manager classification, or only classifications outside the digest scopes, has no department switch', () => {
    for (const managerClassifications of [[], ['manhour']]) {
      const k = kindsForLogin({ roles: ['admin'], managerClassifications, ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
      expect(k, managerClassifications.join()).not.toContain(DEPT)
    }
  })
  it('a non-admin login never gets the department switch, whatever its classifications', () => {
    for (const roles of [['supervisor'], ['sa'], ['guard'], []]) {
      expect(kindsForLogin({ roles, managerClassifications: [IN_SCOPE], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false }), roles.join()).not.toContain(DEPT)
    }
  })
  it('a super admin who is also an in-scope department manager sees both (they need the department one when they opt out of the owner one)', () => {
    const k = kindsForLogin({ roles: ['admin', 'super_admin', 'department_manager'], managerClassifications: [IN_SCOPE], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
    expect(k).toContain(OWNER)
    expect(k).toContain(DEPT)
  })
  it('narrowing never adds a kind and leaves every other kind alone', () => {
    const roles = ['admin', 'department_manager']
    const wide = kindsForAudience(audienceRolesFor(roles))
    const narrow = kindsForLogin({ roles, managerClassifications: [], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
    expect(wide.filter((k) => !narrow.includes(k)).sort()).toEqual([OWNER, DEPT].sort())
    expect(Object.keys(KIND_NARROWING).sort()).toEqual([OWNER, DEPT].sort())
  })
  it('the narrowing roles mirror the registry audience for the two kinds (owner = super_admin, department_manager_global = department_manager)', () => {
    const rows = registry as { source: string; key: string; targets: string[] }[]
    const ROLE_FOR_TARGET: Record<string, string> = { owner: 'super_admin', department_manager_global: 'department_manager' }
    for (const kind of [OWNER, DEPT] as const) {
      const targets = rows.filter((r) => r.key === kind).flatMap((r) => r.targets)
      expect(targets.length, kind).toBe(1)
      const role = ROLE_FOR_TARGET[targets[0]]
      expect(role, kind).toBeTruthy()
      const probe = { roles: [role], managerClassifications: [IN_SCOPE], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false }
      expect(KIND_NARROWING[kind]?.(probe), kind).toBe(true)
      // A plain admin is not in the owner audience; the department kind keys on a digest-scope classification, not a role.
      const plain = { roles: ['admin'], managerClassifications: kind === DEPT ? [] : [IN_SCOPE], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false }
      expect(KIND_NARROWING[kind]?.(plain), kind).toBe(false)
    }
  })
})

describe('owner digest switch outlives the in-app channel while it still matters (#1859)', () => {
  const OWNER = 'deployment_stats.weekly_digest'
  const DEPT = 'deployment_stats.weekly_digest_department'
  const base = { managerClassifications: [] as string[], ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false }
  const ADMINS = [['admin'], ['admin', 'class_admin'], ['admin', 'department_manager']]
  const NON_ADMINS = [['supervisor'], ['sa'], ['guard'], ['discipline_officer'], []]

  it('in-app off + a visible, non-archived owner-digest row: a plain admin keeps the switch', () => {
    for (const roles of ADMINS) expect(kindsForLogin({ ...base, roles, ownerDigestRowsVisible: true }), roles.join()).toContain(OWNER)
  })
  it('in-app off + a stored opt-out (the view now hides the rows from them): a plain admin keeps the switch to undo it', () => {
    for (const roles of ADMINS) expect(kindsForLogin({ ...base, roles, ownerDigestOptedOut: true }), roles.join()).toContain(OWNER)
  })
  it('in-app off, no visible row, no opt-out: a plain admin has no owner switch', () => {
    for (const roles of ADMINS) expect(kindsForLogin({ ...base, roles }), roles.join()).not.toContain(OWNER)
  })
  it('a super admin keeps the switch whatever the three inputs are', () => {
    for (const inApp of [true, false]) for (const rows of [true, false]) for (const out of [true, false]) {
      expect(kindsForLogin({ ...base, roles: ['super_admin'], ownerDigestInApp: inApp, ownerDigestRowsVisible: rows, ownerDigestOptedOut: out })).toContain(OWNER)
    }
  })
  it('a non-admin never gets the owner switch from visible rows or an opt-out', () => {
    for (const roles of NON_ADMINS) {
      expect(kindsForLogin({ ...base, roles, ownerDigestRowsVisible: true, ownerDigestOptedOut: true }), roles.join()).not.toContain(OWNER)
    }
  })
  it('the department switch is untouched by visible rows or an opt-out', () => {
    expect(kindsForLogin({ ...base, roles: ['admin'], ownerDigestRowsVisible: true, ownerDigestOptedOut: true })).not.toContain(DEPT)
    const k = kindsForLogin({ ...base, roles: ['admin', 'department_manager'], managerClassifications: [DEPARTMENT_SCOPE_KEYS[0]], ownerDigestRowsVisible: true })
    expect(k).toContain(DEPT)
  })

  describe('ownerDigestViewerFields (the one helper Settings page and save both use)', () => {
    const fields = (over: Partial<Parameters<typeof ownerDigestViewerFields>[0]> = {}) =>
      ownerDigestViewerFields({ channels: ['email'], registryUnreadable: false, visibleRows: [], rowsUnreadable: false, storedPrefs: null, ...over })

    it('maps the registry channels, the visible rows and the stored pref onto the viewer fields', () => {
      expect(fields()).toEqual({ ownerDigestInApp: false, ownerDigestRowsVisible: false, ownerDigestOptedOut: false })
      expect(fields({ channels: ['email', 'in_app'] }).ownerDigestInApp).toBe(true)
      expect(fields({ visibleRows: [{ id: 'n1' }] }).ownerDigestRowsVisible).toBe(true)
      expect(fields({ storedPrefs: { [OWNER]: false } }).ownerDigestOptedOut).toBe(true)
    })
    it('only an explicit stored false is an opt-out (true, absent, a non-boolean or no prefs row are not)', () => {
      for (const storedPrefs of [{ [OWNER]: true }, {}, { [OWNER]: 'false' }, { [OWNER]: null }, null, undefined]) {
        expect(fields({ storedPrefs }).ownerDigestOptedOut, JSON.stringify(storedPrefs)).toBe(false)
      }
    })
    it('prefsUnreadable (the page could not read the stored prefs) counts as opted out, so the switch stays listed (#1876)', () => {
      expect(fields({ prefsUnreadable: true }).ownerDigestOptedOut).toBe(true)
      expect(fields({ prefsUnreadable: true, storedPrefs: null }).ownerDigestOptedOut).toBe(true)
      expect(kindsForLogin({ ...base, roles: ['admin'], ...fields({ prefsUnreadable: true }) })).toContain(OWNER)
      for (const prefsUnreadable of [false, undefined]) expect(fields({ prefsUnreadable }).ownerDigestOptedOut).toBe(false)
      expect(fields({ prefsUnreadable: false, storedPrefs: { [OWNER]: false } }).ownerDigestOptedOut).toBe(true)
    })
    it('a missing or odd visible-rows answer is "none visible"', () => {
      for (const visibleRows of [null, undefined, [], 'x']) expect(fields({ visibleRows }).ownerDigestRowsVisible).toBe(false)
    })
    it('fails OPEN (switch shown) when the registry read or the view read was unreadable', () => {
      expect(fields({ registryUnreadable: true }).ownerDigestInApp).toBe(true)
      expect(fields({ rowsUnreadable: true }).ownerDigestInApp).toBe(true)
      expect(kindsForLogin({ ...base, roles: ['admin'], ...fields({ rowsUnreadable: true }) })).toContain(OWNER)
    })
  })
})
