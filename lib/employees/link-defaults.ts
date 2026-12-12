// lib/employees/link-defaults.ts
//
// Defaults applied when an auth account is linked to an employee record.
//
// Why linking is the right moment: `position` and `employment_type` are both
// `required` on the employee form, they live on a tab that may be collapsed,
// and a blank one fails validation invisibly. Worse, Position is load-bearing
// for ROLE — employee-form-parse recomputes `employee_type` from it on every
// save (see employeeTypeFromPosition) — so a record that reaches the form with
// a blank position is one save away from being classified by the fallback
// rather than by the truth.
//
// The rule (owner decision 2026-09-15): field employee + Security Guard,
// UNLESS the person already holds a detachment-roster assignment, in which case
// their roster title is the truth and we use it. Because
// `detachment_supervisors.position` and `employees.position` now speak the same
// vocabulary (the `Position` union — see lib/employees.ts), that is a straight
// copy rather than a translation.
//
// Only BLANK fields are filled. A value an admin already chose is never
// overwritten by a link.
import type { EmploymentType } from '@/types/master-lists'
import { employeeTypeFromPosition, employmentTypeFromPosition, pickSupervisoryTitle } from '@/lib/employees'

/** The default position for someone with no detachment-roster assignment. */
export const DEFAULT_LINK_POSITION = 'Security Guard'

export interface LinkDefaultsInput {
  /** The employee's currently-stored position (may be blank). */
  position: string | null | undefined
  /** The employee's currently-stored employment type (may be blank). */
  employmentType: string | null | undefined
  /**
   * Every `detachment_supervisors.position` this employee holds. Empty for a
   * plain guard. More than one when they cover several sites — the highest
   * rank in the command hierarchy wins.
   */
  supervisorTitles?: readonly (string | null | undefined)[]
  /**
   * The employee's STORED employee_type. When given, a blank position is
   * defaulted from it (guard → Security Guard, sa → Security Assistant,
   * supervisor → roster title or Supervisor, office → left blank) and a roster
   * title of another class is ignored — so the default can never disagree with
   * the stored type. The employee edit form and linkEmployeeByGuardCode both pass
   * it: neither writes employee_type, so a head-office employee with a blank
   * position stays blank instead of becoming a Security Guard.
   */
  storedType?: string | null
}

const POSITION_DEFAULT_FOR_TYPE: Record<string, string> = {
  guard: DEFAULT_LINK_POSITION,
  sa: 'Security Assistant',
  supervisor: 'Supervisor',
}

/**
 * The fields to patch onto the employee row at link time. Returns an EMPTY
 * object when nothing is blank, so the caller can skip the write entirely.
 */
export function resolveLinkDefaults(input: LinkDefaultsInput): {
  position?: string
  employment_type?: EmploymentType
} {
  const patch: { position?: string; employment_type?: EmploymentType } = {}

  const storedPosition = (input.position ?? '').trim()
  const storedType = input.storedType ?? null
  let position: string | null
  if (storedPosition) {
    position = storedPosition
  } else if (storedType) {
    const roster = pickSupervisoryTitle(input.supervisorTitles ?? [])
    position =
      roster && employeeTypeFromPosition(roster, storedType as never) === storedType
        ? roster
        : (POSITION_DEFAULT_FOR_TYPE[storedType] ?? null)
  } else {
    position = pickSupervisoryTitle(input.supervisorTitles ?? []) || DEFAULT_LINK_POSITION
  }

  if (!storedPosition && position) patch.position = position

  // Derived from the resolved position rather than hardcoded to
  // 'field_employee': an office title must not be filed as a field employee,
  // which is the same rule the form applies on save.
  if (!(input.employmentType ?? '').trim()) {
    patch.employment_type = position
      ? employmentTypeFromPosition(position)
      : storedType === 'office' ? 'office_employee' : employmentTypeFromPosition(null)
  }

  return patch
}

/**
 * Every detachment-roster title this employee holds.
 *
 * Takes the Supabase client as a parameter (the `fetchAssignableEmployees`
 * pattern) so this module stays importable from anywhere. Returns `[]` on
 * error rather than throwing: a link must not fail because the roster lookup
 * did — the caller then falls back to the plain-guard default, which is the
 * pre-existing behaviour.
 */
export async function fetchSupervisorTitles(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employeeId: string,
): Promise<string[]> {
  const { data, error } = await supabase
    .from('detachment_supervisors')
    .select('position')
    .eq('employee_id', employeeId)
  if (error || !data) return []
  return (data as { position: string | null }[])
    .map((r) => r.position)
    .filter((p): p is string => !!p)
}
