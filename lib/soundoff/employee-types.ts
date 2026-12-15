// lib/soundoff/employee-types.ts
// The employee_type values that file their own guard sound-offs. SAs cover guard duty at small detachments and
// Detachment Commanders / Assistant Detachment Commanders (employee_type 'supervisor') stand post, so all three count.
// Alphabetical on purpose: .order('employee_type', { ascending: true }) then prefers the guard row when one person
// has several rows (guard < sa < supervisor).
import { pickPrimaryOrLoneAlias } from '@/lib/employees/employee-for-user'

export const SOUNDOFF_EMPLOYEE_TYPES = ['guard', 'sa', 'supervisor'] as const

/**
 * Which of a login's matching employee rows files its sound-offs. The same rule offline identity uses (employeeForUser):
 * rows in type order guard < sa < supervisor, then pickPrimaryOrLoneAlias: the login's own (user_id) row first, else a lone
 * alias row, else null (an alias on two or more eligible rows is ambiguous: never a guess). The form page, the submit action and
 * offline identity therefore agree on the row.
 */
export function pickSoundoffEmployee<T extends { user_id: string | null; employee_type: string | null }>(
  rows: readonly T[] | null | undefined,
  userId: string,
): T | null {
  const rank = (r: T) => {
    const i = SOUNDOFF_EMPLOYEE_TYPES.indexOf(r.employee_type as (typeof SOUNDOFF_EMPLOYEE_TYPES)[number])
    return i === -1 ? SOUNDOFF_EMPLOYEE_TYPES.length : i
  }
  return pickPrimaryOrLoneAlias([...(rows ?? [])].sort((a, b) => rank(a) - rank(b)), userId)
}
