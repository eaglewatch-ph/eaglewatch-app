// lib/detachments/assignable-employees.ts
//
// Who may be assigned to a detachment on the Supervisors tab.
//
// Historically this was simply `employee_type in ('supervisor','sa')`. That
// filter does two jobs: it limits the picker to eligible people, AND it keeps
// the result under PostgREST's 1000-row cap — without it the list silently
// truncates partway through the alphabet (see the note that used to live at
// both call sites).
//
// Support roles (Safety Marshal / CCTV) broke the first job: they are
// guard-level staff (`employee_type = 'guard'`, see POSITION_TO_TYPE in
// lib/employees.ts) yet they hold a detachment assignment. So eligibility is
// now "supervisor/SA by type, OR a support role by JOB TITLE".
//
// The widening is deliberately narrow — two job titles, not all guards —
// because the second job still matters. Do NOT relax this to
// `employee_type in ('supervisor','sa','guard')`: that is ~11k rows and the
// picker would truncate.
import type { Position } from '@/lib/allowance/types'
import { SUPPORT_POSITIONS } from '@/lib/allowance/types'

/** `employees.position` (job title) values that carry a detachment assignment
 *  despite being guard-typed. Same strings as the assignment positions. */
export const SUPPORT_JOB_TITLES: readonly Position[] = [...SUPPORT_POSITIONS]

/**
 * The column list both eligibility reads select.
 *
 * Held here as a literal rather than taken as a `columns` parameter: a select
 * whose column set arrives from the caller is one `lint:employee-columns`
 * cannot resolve, and employees is column-granted — an unchecked read is how a
 * closed column reaches production as a 42501. Every entry is roster-safe and
 * in AUTHENTICATED_EMPLOYEE_COLUMNS. There is one consumer (the detachment
 * Supervisors tab); widen this list here if a second one needs more.
 */
const ASSIGNABLE_COLUMNS = 'id, full_name, employee_type, guard_code, position, status, awol_notice_sequence'

/**
 * Fetch everyone eligible for a detachment assignment, in one pass.
 *
 * Runs the two eligibility reads in parallel and merges them de-duplicated by
 * id, sorted by name — so callers get exactly the shape the single query used
 * to return.
 */
export async function fetchAssignableEmployees<T extends { id: string; full_name: string | null }>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  /** Throw on a failed read instead of returning a short list. */
  opts: { strict?: boolean } = {},
): Promise<T[]> {
  const [byType, byTitle] = await Promise.all([
    supabase.from('employees').select(ASSIGNABLE_COLUMNS)
      .in('employee_type', ['supervisor', 'sa'])
      .order('full_name'),
    supabase.from('employees').select(ASSIGNABLE_COLUMNS)
      .in('position', [...SUPPORT_JOB_TITLES])
      .order('full_name'),
  ])

  if (opts.strict && (byType.error || byTitle.error)) throw new Error('Could not load the assignable people.')

  const merged = new Map<string, T>()
  for (const row of [...((byType.data ?? []) as T[]), ...((byTitle.data ?? []) as T[])]) {
    merged.set(row.id, row)
  }
  return [...merged.values()].sort((a, b) =>
    (a.full_name ?? '').localeCompare(b.full_name ?? ''))
}
