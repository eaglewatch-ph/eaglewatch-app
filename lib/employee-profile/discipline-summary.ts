import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Counts behind the profile Overview's "Discipline Summary" card.
 *
 * The card used to render five hardcoded `0`s (Offenses / Warnings / ATD /
 * 1 WIP Penalties / Commendations) — placeholders from the Glide port that
 * never had a reader. Now each row is a real count that drills into the tab
 * holding the records. ATD and 1 WIP Penalties have no table anywhere in the
 * schema, so they're gone rather than lying; Commendations lives in the
 * Appraisals tab (`employee_appraisals.recommendation`) as free text with no
 * countable "is a commendation" flag, so it isn't a number either.
 *
 * Read via the service-role client for the same reason `listEmployeeOffenses`
 * does: the profile route is already HR-view-gated, and per-table RLS would
 * otherwise silently zero out the counts for some admin classifications —
 * a wrong number reads as "this guard is clean", the worst failure here.
 *
 * All five counts are `head: true` (no rows transferred) and issued in
 * parallel, so this adds one round-trip's latency to the page, not five.
 */
export type DisciplineSummaryCounts = {
  offenses: number
  warnings: number
  disciplinaryRecords: number
  iasCases: number
  memorandums: number
}

export async function getDisciplineSummary(employeeId: string): Promise<DisciplineSummaryCounts> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = createAdminClient()
  const head = { count: 'exact' as const, head: true }

  const [offenses, warnings, records, ias, memos] = await Promise.all([
    supabase.from('employee_offenses').select('id', head).eq('employee_id', employeeId).eq('kind', 'offense'),
    supabase.from('employee_offenses').select('id', head).eq('employee_id', employeeId).eq('kind', 'warning'),
    supabase.from('disciplinary_records').select('id', head).eq('employee_id', employeeId),
    // Voided IAS records are struck from the blotter — they shouldn't count
    // against the guard on a summary card.
    supabase.from('ias_records').select('id', head).eq('guard_id', employeeId).is('voided_at', null),
    supabase.from('employee_memorandums').select('id', head).eq('employee_id', employeeId),
  ])

  return {
    offenses: offenses.count ?? 0,
    warnings: warnings.count ?? 0,
    disciplinaryRecords: records.count ?? 0,
    iasCases: ias.count ?? 0,
    memorandums: memos.count ?? 0,
  }
}
