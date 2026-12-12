// lib/training/office-staff-pure.ts
// PURE, and deliberately free of `server-only`: the office-staff title and
// INSERT-payload rules, split out of office-staff.ts so a plain node script
// (scripts/backfill-office-staff-training.mjs, via scripts/alias-hook.mjs) can
// import the real thing instead of mirroring it. Server glue stays in
// office-staff.ts.
import { OFFICE_POSITIONS, isFixturePosition } from '@/lib/employees'
import { isAdminRole } from '@/lib/roles'

export type ProfileLite = { full_name: string | null; email: string | null; roles: readonly string[] | null }

/** Human position label for the highest admin tier the user holds. */
export function positionForRoles(roles: readonly string[] | null | undefined): string {
  const r = roles ?? []
  if (r.includes('super_admin')) return 'Super Admin'
  if (r.includes('department_manager')) return 'Department Manager'
  return 'Administrator'
}

/**
 * Pure: the office title an account SHOULD carry now, or `null` to leave the
 * stored one alone.
 *
 * `buildOfficeStaffInsert` mints `position` from the admin's tier at INSERT
 * time only, so a Department Manager later promoted to Super Admin kept reading
 * "Department Manager" forever. `setUserAdminRoles` calls this on every tier
 * change to close that gap.
 *
 * Deliberately conservative — it re-titles ONLY a row that is already carrying
 * one of the three titles this module mints, and only while the account still
 * holds an admin-family role:
 *  - a hand-set or roster-derived title (e.g. someone filed an office person as
 *    "Security Assistant") is left alone rather than overwritten;
 *  - a fixture row (`Perf Test Fixture`) is never touched — it is office-typed
 *    but not a person, and retitling it would drag it into the office cohort;
 *  - stripping the last admin role does NOT retitle, because
 *    `positionForRoles` bottoms out at 'Administrator' and a demoted account
 *    must not be relabelled as one. The de-provisioning path is
 *    `reconcileAccessStatus`, which sends such an account back to 'pending'.
 */
export function nextOfficePosition(
  currentPosition: string | null | undefined,
  nextRoles: readonly string[] | null | undefined,
): string | null {
  const current = (currentPosition ?? '').trim()
  if (isFixturePosition(current)) return null
  if (!(OFFICE_POSITIONS as readonly string[]).includes(current)) return null
  const roles = nextRoles ?? []
  // No admin tier left → not ours to rename. See the doc comment above.
  if (!isAdminRole(roles)) return null
  const next = positionForRoles(roles)
  return next === current ? null : next
}

/** Pure: the exact INSERT payload for a training-only office record. */
export function buildOfficeStaffInsert(userId: string, profile: ProfileLite) {
  return {
    user_id: userId,
    full_name: (profile.full_name?.trim() || profile.email || 'Admin'),
    employee_type: 'office' as const,
    status: 'office_staff' as const,
    position: positionForRoles(profile.roles),
    // Both fields are `required` on the employee form and a blank one fails
    // validation from a collapsed tab. An office title is always an office
    // employee, so derive it rather than leaving it null for a later backfill.
    employment_type: 'office_employee' as const,
    guard_code: null as string | null,
    detachment_id: null as string | null,
  }
}

/**
 * Pure: an insert error that only means "this login already has an employee" (a concurrent load won the insert, or the
 * account was linked meanwhile). The unique index on (user_id) says "duplicate key"; trg_employees_one_holder_per_account
 * (20261230100000) says `account_already_linked`. Either way the caller re-resolves the existing row instead of logging a failure.
 */
export function isBenignDuplicateInsertError(message: string | null | undefined): boolean {
  return /duplicate key|unique|account_already_linked/i.test(message ?? '')
}
