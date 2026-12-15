// lib/soundoff/employee-types.ts
// The employee_type values that file their own guard sound-offs. SAs cover guard duty at small detachments and
// Detachment Commanders / Assistant Detachment Commanders (employee_type 'supervisor') stand post, so all three count.
// Alphabetical on purpose: .order('employee_type', { ascending: true }) then prefers the guard row when one person
// has several rows (guard < sa < supervisor).
export const SOUNDOFF_EMPLOYEE_TYPES = ['guard', 'sa', 'supervisor'] as const

/**
 * Which of a login's matching employee rows files its sound-offs: the PRIMARY row (user_id = the login) first, else the
 * type order guard < sa < supervisor (an alias-only login). Same primary-first rule as employeeForUser, which offline identity
 * uses, so the form page, the submit action and the offline identity agree. Unlike employeeForUser it never answers null for a
 * login that has an eligible row (an alias on two rows still resolves, by type order): such a login must not be refused.
 */
export function pickSoundoffEmployee<T extends { user_id: string | null; employee_type: string | null }>(
  rows: readonly T[] | null | undefined,
  userId: string,
): T | null {
  const rank = (r: T) => {
    const i = SOUNDOFF_EMPLOYEE_TYPES.indexOf(r.employee_type as (typeof SOUNDOFF_EMPLOYEE_TYPES)[number])
    return i === -1 ? SOUNDOFF_EMPLOYEE_TYPES.length : i
  }
  const ordered = [...(rows ?? [])].sort((a, b) => rank(a) - rank(b))
  return ordered.find((r) => r.user_id === userId) ?? ordered[0] ?? null
}
