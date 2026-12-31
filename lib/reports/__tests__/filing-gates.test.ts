// lib/reports/__tests__/filing-gates.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state: Record<string, unknown> = {}

vi.mock('next/navigation', () => ({ redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }) }))
vi.mock('@/lib/auth', async () => ({
  // The real activeRoles: a non-active profile has no actable roles.
  activeRoles: (await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')).activeRoles,
  requireUser: vi.fn(async () => { if (!state.user) { throw { digest: 'NEXT_REDIRECT;replace;/login;307;' } } return state.user }),
  requireAdmin: vi.fn(async () => { if (!state.user) throw { digest: 'NEXT_REDIRECT;replace;/login;307;' }; if (!state.isAdmin) throw new Error('Forbidden: admin role required') }),
  findEmployeeIdForUser: vi.fn(async () => state.employeeId ?? null),
  // The result-returning variant the writers use: a failed read (state.employeeReadFailed) is NOT "no employee" (#2096).
  findEmployeeIdForUserRead: vi.fn(async () => ({ employeeId: state.employeeReadFailed ? null : (state.employeeId ?? null), readFailed: state.employeeReadFailed === true })),
  getAuthUser: vi.fn(async () => state.user ?? null),
  getMyProfile: vi.fn(async () => state.profile ?? null),
  getMyProfileRead: vi.fn(async () => ({ profile: state.profile ?? null, readFailed: state.readFailed === true })),
}))
vi.mock('@/lib/dar-scope', () => ({
  requireSupervisorCoverageOrAdmin: vi.fn(async () => {
    if (!state.darAccess) throw { digest: 'NEXT_REDIRECT;replace;/dashboard/supervisors-portal?error=no_dar_access;307;' }
    return state.darAccess
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => (state.sectionEdit ?? { ok: true, access: {} })),
  requireAdminSectionEdit: vi.fn(async () => (state.adminSectionEdit ?? { ok: true, access: {} })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: vi.fn(async () => (state.disciplineEditor ?? { ok: true, access: {} })),
}))
// A fully chainable query stub: every filter method (.eq/.or/.is/.order/…)
// returns itself, and either terminal (.single/.maybeSingle) resolves with
// whatever the test put at state.rows[table].
const calls: string[] = []
function chain(table: string) {
  const result = { data: (state.rows as Record<string, unknown>)?.[table] ?? null, error: (state.errors as Record<string, unknown>)?.[table] ?? null, status: (state.statuses as Record<string, number> | undefined)?.[table] }
  const rec = (m: string) => (...a: unknown[]) => { calls.push(`${table}.${m}(${a.map(String).join(',')})`); return c }
  const c: any = {
    eq: rec('eq'), or: rec('or'), is: rec('is'), order: () => c, limit: () => c,
    single: async () => result,
    maybeSingle: async () => result,
  }
  return c
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({ select: () => chain(table) }),
    auth: { getUser: async () => ({ data: { user: state.user ?? null } }) },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => ({ select: () => chain(table) }),
  }),
}))

beforeEach(() => { for (const k of Object.keys(state)) delete state[k]; calls.length = 0 })

import {
  gateCiFiling, gateGuardUirFiling, gateGuardUirResubmit, gateIasSave, gateIasIncidentEdit,
  gateInspectionFiling, gateInspectionEdit, gateDarAdmin, gateDarSupervisor,
} from '../filing-gates'

describe('gateCiFiling', () => {
  it('denies a supervisor (read-only) before any employee lookup', async () => {
    // employeeId null: if the role check ran AFTER the employee lookup the error
    // would be the "no employee record" one, so this pins the order.
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['supervisor'], employeeId: null }; state.employeeId = null
    const g = await gateCiFiling()
    expect(g).toEqual({ ok: false, error: 'Only Security Assistants and admins can file a Critical Incident.' })
  })
  it('a failed profile read is unverified (retryable), not a role denial, and asks no later question', async () => {
    state.user = { id: 'u1' }; state.profile = null; state.readFailed = true; state.employeeId = 'e1'
    const g = await gateCiFiling()
    expect(g).toMatchObject({ ok: false, reason: 'unverified', retryAfter: expect.any(Number) })
    expect(g).not.toEqual({ ok: false, error: 'Only Security Assistants and admins can file a Critical Incident.' })
  })
  it('a missing profile row (read succeeded) stays a role denial', async () => {
    state.user = { id: 'u1' }; state.profile = null; state.employeeId = 'e1'
    expect(await gateCiFiling()).toEqual({ ok: false, error: 'Only Security Assistants and admins can file a Critical Incident.' })
  })
  // The failed-read verdict and the roles come from the SAME read: a deactivated / pending admin still carries its stored
  // roles, which must not file, and the gate asks the profile reader exactly once.
  it.each([['inactive'], ['pending'], ['rejected']])('a %s admin profile is a role denial (stored roles are not actable)', async (status) => {
    state.user = { id: 'u1' }; state.profile = { status, roles: ['admin', 'sa'] }; state.employeeId = 'e1'
    expect(await gateCiFiling()).toEqual({ ok: false, error: 'Only Security Assistants and admins can file a Critical Incident.' })
  })
  it('reads the profile once: the unverified verdict and the roles come from one result', async () => {
    const { getMyProfileRead, getMyProfile } = await import('@/lib/auth')
    vi.mocked(getMyProfileRead).mockClear(); vi.mocked(getMyProfile).mockClear()
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['sa'] }; state.employeeId = 'e1'
    expect(await gateCiFiling()).toEqual({ ok: true, userId: 'u1', employeeId: 'e1' })
    expect(getMyProfileRead).toHaveBeenCalledTimes(1)
    expect(getMyProfile).not.toHaveBeenCalled()
  })
  it('denies a guard', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['guard'] }; state.employeeId = 'e1'
    expect(await gateCiFiling()).toEqual({ ok: false, error: 'Only Security Assistants and admins can file a Critical Incident.' })
  })
  it('denies with no employee record', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['sa', 'supervisor'] }; state.employeeId = null
    const g = await gateCiFiling()
    expect(g).toEqual({ ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
  // #2096: a failed employees read is "could not verify" (retryable), never "no employee linked" (a permanent refusal on replay).
  it('a failed employee-link read is unverified (retryable), not "no employee linked"', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['sa', 'supervisor'] }; state.employeeReadFailed = true
    expect(await gateCiFiling()).toEqual({ ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified' })
  })
  it('a genuine no-link (read succeeded, no match) keeps the "no employee record" denial, without retryAfter', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['sa'] }; state.employeeReadFailed = false; state.employeeId = null
    expect(await gateCiFiling()).toEqual({ ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
  it('denies an admin whose classification is read-only on reports-sa', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['admin'] }; state.employeeId = 'e1'
    state.sectionEdit = { ok: false, error: 'Read-only access for your classification' }
    expect(await gateCiFiling()).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
  it('allows a linked SA', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['sa', 'supervisor'] }; state.employeeId = 'e1'
    expect(await gateCiFiling()).toEqual({ ok: true, userId: 'u1', employeeId: 'e1' })
  })
  it('allows a linked admin', async () => {
    state.user = { id: 'u1' }; state.profile = { status: 'active', roles: ['admin'] }; state.employeeId = 'e1'
    expect(await gateCiFiling()).toEqual({ ok: true, userId: 'u1', employeeId: 'e1' })
  })
  it('rethrows the unauthenticated redirect', async () => {
    state.user = null
    await expect(gateCiFiling()).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
  })
})

describe('gateGuardUirFiling', () => {
  it('rethrows the unauthenticated redirect', async () => {
    state.user = null
    await expect(gateGuardUirFiling()).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
  })
  it('looks the guard up with employee_type = guard', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: { id: 'g1', store_id: 's' } }
    await gateGuardUirFiling()
    expect(calls).toContain('employees.eq(employee_type,guard)')
    expect(calls.some((c) => c.startsWith('employees.or('))).toBe(true)
  })
  it('denies with no guard record', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: null }
    expect(await gateGuardUirFiling()).toEqual({ ok: false, error: 'No Guard record is linked to your account.' })
  })
  // #2096: .single() answers a genuine no / ambiguous row with PGRST116; any OTHER error, or a dead connection, is "could not verify".
  const UNV = { ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified' }
  it('a failed employees read is unverified (retryable), not "No Guard record"', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: null }; state.errors = { employees: { message: 'db down', code: '57P01' } }
    expect(await gateGuardUirFiling()).toEqual(UNV)
  })
  it('a dead connection (status 0) is unverified', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: null }; state.statuses = { employees: 0 }
    expect(await gateGuardUirFiling()).toEqual(UNV)
  })
  it('PGRST116 (no row / ambiguous) is a genuine no-link: the existing message, no retryAfter', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: null }; state.errors = { employees: { message: '0 rows', code: 'PGRST116' } }
    expect(await gateGuardUirFiling()).toEqual({ ok: false, error: 'No Guard record is linked to your account.' })
  })
  // #716: a turned-off login reads no guard row; "No Guard record" failed the queued report for good.
  it.each([['inactive'], ['pending'], ['rejected']])('no guard row on a %s login is a retryable "login not active" answer', async (status) => {
    state.user = { id: 'u1' }; state.rows = { employees: null }; state.profile = { status, roles: ['guard'] }
    expect(await gateGuardUirFiling()).toEqual({ ok: false, error: 'This login is not active. Ask the office to turn it on, then try again.', retryAfter: 60, reason: 'unverified' })
  })
  it('no guard row on an active login keeps the "No Guard record" message', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: null }; state.profile = { status: 'active', roles: ['guard'] }
    expect(await gateGuardUirFiling()).toEqual({ ok: false, error: 'No Guard record is linked to your account.' })
  })
  it('no guard row and a failed profile read is unverified, not "No Guard record"', async () => {
    state.user = { id: 'u1' }; state.rows = { employees: null }; state.readFailed = true
    expect(await gateGuardUirFiling()).toEqual(UNV)
  })
  it('allows a linked guard', async () => {
    state.user = { id: 'u1' }
    state.rows = { employees: { id: 'g1' } }
    expect(await gateGuardUirFiling()).toEqual({ ok: true, userId: 'u1', employeeId: 'g1' })
  })
})

describe('gateGuardUirResubmit', () => {
  it('denies a UIR not owned by the caller', async () => {
    state.user = { id: 'u1' }; state.rows = { guard_uirs: null }
    expect(await gateGuardUirResubmit('r1')).toEqual({ ok: false, error: 'UIR not found or not yours.' })
  })
  it('denies a UIR not in for_revision', async () => {
    state.user = { id: 'u1' }; state.rows = { guard_uirs: { id: 'r1', review_status: 'pending', submitted_by: 'u1' } }
    expect(await gateGuardUirResubmit('r1')).toEqual({ ok: false, error: 'This UIR is not awaiting revision.' })
  })
  it('allows an own for_revision UIR', async () => {
    const row = { id: 'r1', review_status: 'for_revision', submitted_by: 'u1', revision_count: 2 }
    state.user = { id: 'u1' }; state.rows = { guard_uirs: row }
    const g = await gateGuardUirResubmit('r1')
    expect(g).toEqual({ ok: true, userId: 'u1', row })
  })
  it('scopes the lookup to the caller and live rows', async () => {
    state.user = { id: 'u1' }; state.rows = { guard_uirs: null }
    await gateGuardUirResubmit('r1')
    expect(calls).toContain('guard_uirs.eq(id,r1)')
    expect(calls).toContain('guard_uirs.eq(submitted_by,u1)')
    expect(calls).toContain('guard_uirs.is(deleted_at,)'.replace(',)', ',null)'))
  })
})

describe('gateIasSave', () => {
  it('denies without deployment edit', async () => {
    state.adminSectionEdit = { ok: false, error: 'Read-only access for your classification' }
    expect(await gateIasSave(null)).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
  it('denies an existing voided record', async () => {
    state.adminSectionEdit = { ok: true, access: {} }
    state.rows = { ias_records: { voided_at: '2026-01-01', discipline_officer_signed_at: null } }
    expect(await gateIasSave('ias1')).toEqual({ ok: false, error: 'This IAS is voided — un-void it before editing.' })
  })
  it('denies an existing DO-signed record', async () => {
    state.adminSectionEdit = { ok: true, access: {} }
    state.rows = { ias_records: { voided_at: null, discipline_officer_signed_at: '2026-01-01' } }
    expect(await gateIasSave('ias1')).toEqual({ ok: false, error: 'This case is finalized (Discipline signed). Void and re-file to change it.' })
  })
  it('denies an unknown existing id', async () => {
    state.adminSectionEdit = { ok: true, access: {} }
    state.rows = { ias_records: null }
    expect(await gateIasSave('nope')).toEqual({ ok: false, error: 'IAS record not found.' })
  })
  it('denies when the parent RBTD movement is acknowledged (the real action freezes it)', async () => {
    state.adminSectionEdit = { ok: true, access: {} }
    state.rows = { ias_records: { voided_at: null, discipline_officer_signed_at: null, guard_movement_reports: { review_status: 'acknowledged' } } }
    expect(await gateIasSave('ias1')).toEqual({ ok: false, error: 'IAS is frozen — parent RBTD already acknowledged' })
  })
  it('allows an editable existing record', async () => {
    state.adminSectionEdit = { ok: true, access: {} }
    state.rows = { ias_records: { voided_at: null, discipline_officer_signed_at: null, guard_movement_reports: { review_status: 'pending' } } }
    expect(await gateIasSave('ias1')).toEqual({ ok: true })
  })
  it('allows a create (no existingId)', async () => {
    state.adminSectionEdit = { ok: true, access: {} }
    expect(await gateIasSave(null)).toEqual({ ok: true })
  })
})

describe('gateIasIncidentEdit', () => {
  it('denies without discipline-editor access', async () => {
    state.disciplineEditor = { ok: false, error: 'Only Discipline staff can void or edit IAS records.' }
    expect(await gateIasIncidentEdit('ias1')).toEqual({ ok: false, error: 'Only Discipline staff can void or edit IAS records.' })
  })
  it('denies a voided record', async () => {
    state.disciplineEditor = { ok: true, access: {} }
    state.rows = { ias_records: { voided_at: '2026-01-01', discipline_officer_signed_at: null } }
    expect(await gateIasIncidentEdit('ias1')).toEqual({ ok: false, error: 'This IAS is voided — un-void it before editing.' })
  })
  it('denies a DO-signed record', async () => {
    state.disciplineEditor = { ok: true, access: {} }
    state.rows = { ias_records: { voided_at: null, discipline_officer_signed_at: '2026-01-01' } }
    expect(await gateIasIncidentEdit('ias1')).toEqual({ ok: false, error: 'This case is finalized (Discipline signed). Void and re-file to change it.' })
  })
  it('denies an unknown id', async () => {
    state.disciplineEditor = { ok: true, access: {} }
    state.rows = { ias_records: null }
    expect(await gateIasIncidentEdit('nope')).toEqual({ ok: false, error: 'IAS record not found.' })
  })
  it('allows an editable record, and returns the discipline-editor access', async () => {
    state.disciplineEditor = { ok: true, access: { userId: 'u1' } }
    state.rows = { ias_records: { voided_at: null, discipline_officer_signed_at: null } }
    expect(await gateIasIncidentEdit('ias1')).toEqual({ ok: true, access: { userId: 'u1' } })
  })
})

describe('gateInspectionFiling', () => {
  it('denies with no employee and no super admin', async () => {
    state.user = { id: 'u1' }; state.employeeId = null; state.rows = { profiles: { status: 'active', roles: ['sa'] } }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
  // #2096: same rule as gateCiFiling — a failed employees read must not read as "no employee linked".
  it.each([['sa_inspections_sp'], ['sa_inspections_planet_sports_sp']] as const)(
    'a failed employee-link read is unverified (retryable), not "no employee linked" (%s)',
    async (table) => {
      state.user = { id: 'u1' }; state.employeeReadFailed = true; state.rows = { profiles: { status: 'active', roles: ['sa'] } }
      state.sectionEdit = { ok: true, access: {} }
      expect(await gateInspectionFiling(table)).toEqual({ ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified' })
    },
  )
  it('a failed employee-link read is unverified even for a super admin (the link is unknown, not absent)', async () => {
    state.user = { id: 'u1' }; state.employeeReadFailed = true; state.rows = { profiles: { status: 'active', roles: ['super_admin'] } }
    state.sectionEdit = { ok: true, access: {} }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified' })
  })
  it('a role denial still wins over a failed employee-link read (a non-SA gets "Not allowed.")', async () => {
    state.user = { id: 'u1' }; state.employeeReadFailed = true; state.rows = { profiles: { status: 'active', roles: ['supervisor'] } }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Not allowed.', reason: 'role' })
  })
  it('allows a super admin with no employee', async () => {
    state.user = { id: 'u1' }; state.employeeId = null
    state.rows = { profiles: { status: 'active', roles: ['super_admin'] } }
    state.sectionEdit = { ok: true, access: {} }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: true, userId: 'u1', employeeId: null, isAdmin: true })
  })
  it('denies without reports-sa edit', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: ['sa'] } }
    state.sectionEdit = { ok: false, error: 'Read-only access for your classification' }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
  // Owner decision 2026-10-06: a supervisor who is not also an SA may not file. Every
  // real SA carries `supervisor` too, so the gate is canOpenSoundoffInspection.
  it.each([['sa_inspections_sp'], ['sa_inspections_planet_sports_sp']] as const)(
    'denies a supervisor who is not an SA, even with a linked employee record (%s)',
    async (table) => {
      state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: ['supervisor'] } }
      state.sectionEdit = { ok: true, access: {} }
      expect(await gateInspectionFiling(table)).toEqual({ ok: false, error: 'Not allowed.', reason: 'role' })
    },
  )
  // A failed profile READ is "could not verify", not "not allowed": the offline replay
  // handler only retries a result carrying retryAfter, so a transient DB error must not
  // look like a role denial and drop a real SA's queued submission.
  it('a profile read ERROR is retryable and distinct from a role denial', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.errors = { profiles: { message: 'db down' } }
    state.sectionEdit = { ok: true, access: {} }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({
      ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified',
    })
  })
  // The reports-sa section gate reads the profile too (getAdminAccess). Its failed read comes back with retryAfter; the
  // filing gate must keep it retryable ('unverified'), not flatten it to a plain refusal the replay handler would drop.
  it('a failed profile read inside the section gate stays retryable (unverified + retryAfter)', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: ['sa'] } }
    state.sectionEdit = { ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30 }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({
      ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified',
    })
  })
  // A deactivated / pending / rejected profile keeps its stored roles: it is refused exactly like a role-less one.
  it.each([['inactive'], ['pending'], ['rejected']])('a %s profile that still stores sa / admin-tier roles is refused like a role-less one', async (status) => {
    for (const roles of [['guard', 'supervisor', 'sa'], ['admin'], ['super_admin'], ['department_manager']]) {
      state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status, roles } }
      state.sectionEdit = { ok: true, access: {} }
      expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Not allowed.', reason: 'role' })
    }
  })
  it('a MISSING profile row (no error) stays fail-closed: Not allowed, flagged as a role denial', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: null }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Not allowed.', reason: 'role' })
  })
  it('flags a role denial with reason role (the actions refuse on it before the replay short-circuit)', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: ['supervisor'] } }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Not allowed.', reason: 'role' })
  })
  it('does not flag the employee-link / section denials as role denials', async () => {
    state.user = { id: 'u1' }; state.employeeId = null; state.rows = { profiles: { status: 'active', roles: ['sa'] } }
    expect(await gateInspectionFiling('sa_inspections_sp')).not.toHaveProperty('reason')
  })
  it('denies a guard + supervisor with no sa role', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: ['guard', 'supervisor'] } }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: false, error: 'Not allowed.', reason: 'role' })
  })
  it('allows an SA-shaped profile (guard + supervisor + sa)', async () => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: ['guard', 'supervisor', 'sa'] } }
    state.sectionEdit = { ok: true, access: {} }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: true, userId: 'u1', employeeId: 'e1', isAdmin: false })
  })
  it.each([['admin'], ['department_manager']])('allows the admin tier (%s) with an employee record', async (role) => {
    state.user = { id: 'u1' }; state.employeeId = 'e1'; state.rows = { profiles: { status: 'active', roles: [role] } }
    state.sectionEdit = { ok: true, access: {} }
    expect(await gateInspectionFiling('sa_inspections_sp')).toEqual({ ok: true, userId: 'u1', employeeId: 'e1', isAdmin: true })
  })
})

describe('gateInspectionEdit', () => {
  it('denies when unauthenticated', async () => {
    state.user = null
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: false, error: 'Not authenticated.' })
  })
  it('denies an unknown record', async () => {
    state.user = { id: 'u1' }; state.rows = { sa_inspections_sp: null }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: false, error: 'Record not found.' })
  })
  // Admin TIER, not the injected 'admin' bit: a department_manager-only and a super_admin-only
  // non-owner (no 'admin' in roles) may edit too.
  it.each([[['admin']], [['department_manager']], [['super_admin']]])(
    'allows a non-owner %j and returns the row',
    async (roles) => {
      const row = { submitted_by: 'u1', photo_url: 'p.jpg' }
      state.user = { id: 'u2' }; state.sectionEdit = { ok: true, access: {} }
      state.rows = { sa_inspections_sp: row, profiles: { status: 'active', roles } }
      expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: true, row, isAdmin: true })
    },
  )
  it.each([[['department_manager']], [['super_admin']]])(
    'allows a non-owner %j on the Planet Sports table too',
    async (roles) => {
      const row = { submitted_by: 'u1', photo_url: null }
      state.user = { id: 'u2' }; state.sectionEdit = { ok: true, access: {} }
      state.rows = { sa_inspections_planet_sports_sp: row, profiles: { status: 'active', roles } }
      expect(await gateInspectionEdit('sa_inspections_planet_sports_sp', 'r1')).toEqual({ ok: true, row, isAdmin: true })
    },
  )
  it('both tables filter deleted_at: a trashed inspection is never editable (2d — the PS twin used not to filter)', async () => {
    state.user = { id: 'u1' }; state.sectionEdit = { ok: true, access: {} }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: null }, sa_inspections_planet_sports_sp: { submitted_by: 'u1', photo_url: null }, profiles: { status: 'active', roles: ['sa'] } }
    await gateInspectionEdit('sa_inspections_sp', 'r1')
    expect(calls).toContain('sa_inspections_sp.is(deleted_at,null)')
    calls.length = 0
    await gateInspectionEdit('sa_inspections_planet_sports_sp', 'r1')
    expect(calls).toContain('sa_inspections_planet_sports_sp.eq(id,r1)')
    expect(calls).toContain('sa_inspections_planet_sports_sp.is(deleted_at,null)')
  })
  it('denies a non-owner non-admin', async () => {
    state.user = { id: 'u2' }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1' }, profiles: { status: 'active', roles: ['sa'] } }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: false, error: 'You do not have permission to edit this inspection.' })
  })
  it('denies an owner who lacks reports-sa edit', async () => {
    state.user = { id: 'u1' }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1' }, profiles: { status: 'active', roles: ['admin'] } }
    state.sectionEdit = { ok: false, error: 'Read-only access for your classification' }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
  // Owner decision 2026-10-06: a supervisor who is not also an SA may not edit, not
  // even a row they filed themselves. SA-shaped profiles (which also carry
  // `supervisor`) keep today's own-rows-only rule.
  it.each([['sa_inspections_sp'], ['sa_inspections_planet_sports_sp']] as const)(
    'denies a supervisor who is not an SA, even on their own row (%s)',
    async (table) => {
      state.user = { id: 'u1' }; state.sectionEdit = { ok: true, access: {} }
      state.rows = { [table]: { submitted_by: 'u1', photo_url: null }, profiles: { status: 'active', roles: ['supervisor'] } }
      expect(await gateInspectionEdit(table, 'r1')).toEqual({ ok: false, error: 'You do not have permission to edit this inspection.', reason: 'role' })
    },
  )
  it('a profile read ERROR is retryable and distinct from a permission denial', async () => {
    state.user = { id: 'u1' }; state.sectionEdit = { ok: true, access: {} }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: null } }
    state.errors = { profiles: { message: 'db down' } }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({
      ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30, reason: 'unverified',
    })
  })
  it.each([['inactive'], ['pending'], ['rejected']])('a %s SA or admin is refused like a role-less user, even on their own row', async (status) => {
    for (const roles of [['guard', 'supervisor', 'sa'], ['admin']]) {
      state.user = { id: 'u1' }; state.sectionEdit = { ok: true, access: {} }
      state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: null }, profiles: { status, roles } }
      expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: false, error: 'You do not have permission to edit this inspection.', reason: 'role' })
    }
  })
  it('a MISSING profile row (no error) stays fail-closed', async () => {
    state.user = { id: 'u1' }; state.sectionEdit = { ok: true, access: {} }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: null }, profiles: null }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toMatchObject({ ok: false, error: 'You do not have permission to edit this inspection.' })
  })
  it('refuses a non-SA before it consults the reports-sa section gate', async () => {
    const { requireSectionEdit } = await import('@/lib/admin-rbac/require')
    vi.mocked(requireSectionEdit).mockClear()
    state.user = { id: 'u1' }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: null }, profiles: { status: 'active', roles: ['supervisor'] } }
    await gateInspectionEdit('sa_inspections_sp', 'r1')
    expect(requireSectionEdit).not.toHaveBeenCalled()
  })
  it('allows an SA-shaped profile (guard + supervisor + sa) to edit their own row', async () => {
    state.user = { id: 'u1' }; state.sectionEdit = { ok: true, access: {} }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: null }, profiles: { status: 'active', roles: ['guard', 'supervisor', 'sa'] } }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: true, row: { submitted_by: 'u1', photo_url: null }, isAdmin: false })
  })
  it('allows the owner', async () => {
    state.user = { id: 'u1' }
    state.rows = { sa_inspections_sp: { submitted_by: 'u1', photo_url: 'p.jpg' }, profiles: { status: 'active', roles: ['sa'] } }
    state.sectionEdit = { ok: true, access: {} }
    expect(await gateInspectionEdit('sa_inspections_sp', 'r1')).toEqual({ ok: true, row: { submitted_by: 'u1', photo_url: 'p.jpg' }, isAdmin: false })
  })
})

describe('gateDarAdmin', () => {
  it('denies a non-admin', async () => {
    state.user = { id: 'u1' }; state.isAdmin = false
    await expect(gateDarAdmin('d1', '2026-09-28')).rejects.toThrow('Forbidden: admin role required')
  })
  it('denies an admin without manhour edit, with the section error (a return, not a throw)', async () => {
    state.user = { id: 'u1' }; state.isAdmin = true; state.sectionEdit = { ok: false, error: 'Read-only access for your classification' }
    expect(await gateDarAdmin('d1', '2026-09-28')).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
  it('allows an admin with manhour edit', async () => {
    state.user = { id: 'u1' }; state.isAdmin = true; state.sectionEdit = { ok: true, access: {} }
    expect(await gateDarAdmin('d1', '2026-09-28')).toEqual({ ok: true })
  })
})

describe('gateDarSupervisor', () => {
  it('denies with no coverage', async () => {
    state.darAccess = null
    await expect(gateDarSupervisor('d1', '2026-09-28')).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
  })
  it('allows a covering supervisor', async () => {
    state.darAccess = { userId: 'u1', employeeId: 'e1', role: 'covering_supervisor' }
    expect(await gateDarSupervisor('d1', '2026-09-28')).toEqual({ ok: true, access: state.darAccess })
  })
})
