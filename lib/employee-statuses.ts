// Named employee status sets used by the EmployeePicker and by callers
// that need to scope picker results narrower than the default rule.
//
// Lives in its own file (not `lib/employee-search.ts`) because that file
// is `'use server'` — only async functions can be exported from there.
// These are plain runtime constants, safe to import from server AND
// client components.

// Inactive statuses excluded by default per CLAUDE.md #9. Operationally-
// terminated — guards in these states cannot be assigned, deployed, or
// otherwise acted on. The picker hides them unless explicitly opted-in.
// Includes the user's original 3 (dismissed/backout/resigned) plus
// awol_permanent (~846 rows — operationally equivalent to dismissed)
// and deceased (~34 rows).
export const EMPLOYEE_INACTIVE_STATUSES = [
  'dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased',
] as const

// True when a status is one of the five permanent-out (Tier IV) statuses.
// Single source of truth for "permanent out" — do not hand-roll the list.
export function isPermanentOutStatus(status: string | null | undefined): boolean {
  return status != null && (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(status)
}

// PostgREST `IN (...)` value list for the permanent-out statuses. Use with
// `.not('<col>', 'in', PERMANENT_OUT_STATUS_IN_LIST)` to exclude them in a query.
export const PERMANENT_OUT_STATUS_IN_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

// Currently-assignable statuses. Use this in forms that pick a guard
// for a NEW assignment / movement / AO — these are the only states
// where a guard is actually available to take on work. Excludes leave,
// awol, suspended, etc. (they're still employees but not assignable
// right now).
export const EMPLOYEE_ASSIGNABLE_STATUSES = [
  'on_duty', 'for_interview', 'for_ojt', 'new_guard', 'reserve',
] as const

// Statuses where a guard exists but is currently out and might be
// processed back to duty / under disciplinary action. Use this for
// back-to-duty forms, investigation logs, leave-extension flows.
export const EMPLOYEE_OUT_STATUSES = [
  'on_vacation_leave', 'on_emergency_leave', 'on_sick_leave',
  'on_maternity_leave', 'on_training_leave',
  'on_educational_leave', 'on_paternity_leave',
  'on_201_completion_leave',
  'awol_unverified', 'awol_confirmed', 'under_investigation', 'suspended',
] as const

// ============================================================
// 4-tier employee status model (per the V3 dashboard spec).
// I.   In Process            — pipeline, not yet deployed
// II.  Active                — currently working
// III. Temporarily Inactive  — on leave / discipline / misc
// IV.  Permanently Inactive  — separated (= existing EMPLOYEE_INACTIVE_STATUSES)
//
// ACTIVE WORKFORCE = II + III. Use EMPLOYEE_ACTIVE_WORKFORCE_STATUSES
// as the denominator for tenure, average-headcount, and any other
// "size of the workforce" KPI.
// ============================================================

export const EMPLOYEE_IN_PROCESS_STATUSES = [
  'new_guard', 'for_interview', 'for_ojt',
] as const

export const EMPLOYEE_II_ACTIVE_STATUSES = [
  'issued_assignment_order', 'on_duty', 'borrowed',
] as const

// The statuses that count as a guard physically working a post for
// headcount / coverage math (on their CURRENT detachment_id). Single source
// for every "on-duty count" site (Spec B B1). NOTE: distinct from
// EMPLOYEE_II_ACTIVE_STATUSES — that also includes issued_assignment_order
// (assigned but not necessarily manning a post yet), which is NOT a working
// headcount.
export const EMPLOYEE_ON_DUTY_COUNTED_STATUSES = ['on_duty', 'borrowed'] as const

export const EMPLOYEE_III_TEMP_INACTIVE_STATUSES = [
  // A. On Leave
  'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
  'on_maternity_leave', 'on_paternity_leave', 'on_201_completion_leave',
  'on_training_leave', 'on_educational_leave',
  // B. Discipline
  'under_investigation', 'suspended',
  'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
  // C. Miscellaneous
  'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation',
] as const

export const EMPLOYEE_ACTIVE_WORKFORCE_STATUSES = [
  ...EMPLOYEE_II_ACTIVE_STATUSES,
  ...EMPLOYEE_III_TEMP_INACTIVE_STATUSES,
] as const

// Tenure metrics use the active workforce (II + III). Excludes I (not started)
// and IV (no longer with us).
export const EMPLOYEE_TENURE_COUNTED_STATUSES = EMPLOYEE_ACTIVE_WORKFORCE_STATUSES

// Guards temporarily out who belong on the Out-Guards tracker: the 8 leave
// types + the 5 discipline/AWOL out-states. THE canonical "out-guard"
// definition — the tracker sources from it; countOutGuards() counts it.
// Distinct from EMPLOYEE_OUT_STATUSES (back-to-duty pickers, 12, no
// awol_notice_sent) and EMPLOYEE_III_TEMP_INACTIVE_STATUSES (adds bench/misc
// reserve/floating/quarantine/on_lockdown/no_transportation the tracker must
// not show).
export const EMPLOYEE_OUT_GUARD_TRACKER_STATUSES = [
  'on_sick_leave','on_emergency_leave','on_vacation_leave','on_educational_leave',
  'on_paternity_leave','on_maternity_leave','on_201_completion_leave','on_training_leave',
  'suspended','under_investigation','awol_unverified','awol_confirmed','awol_notice_sent',
] as const   // 13 statuses

// Training-only office/admin identity (see admin-training-access). NOT part of
// the workforce: deliberately excluded from every operational status set above.
// Single source for the picker/master-list containment. Do NOT add to
// EMPLOYEE_INACTIVE_STATUSES (that means "permanent-out/terminated").
export const EMPLOYEE_TRAINING_ONLY_STATUSES = ['office_staff'] as const

// PostgREST IN-list for `.not('status','in', ...)` exclusions.
export const EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST = `(${EMPLOYEE_TRAINING_ONLY_STATUSES.join(',')})`
