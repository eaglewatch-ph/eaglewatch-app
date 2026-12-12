// Async DB reads for the on-duty rule. Kept apart from on-duty.ts so client bundles that import the pure rule
// never pull in DB helpers.
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

/** Statuses whose count the overdue flip can change: on duty (D3) AND incoming (D4). SQL checks every employee;
 *  checking these is equivalent and cheaper. */
export const OVERDUE_RELEVANT_STATUSES: ReadonlySet<string> = new Set(['on_duty', 'borrowed', 'issued_assignment_order'])

/** Guard ids with an overdue (lapsed, unclosed) leave movement, restricted to `guardIds`. Above 500 ids it reads
 *  the whole (small) view once and filters in memory instead of issuing ~n/50 chunked requests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadOverdueGuardIds(supabase: any, guardIds: string[]): Promise<Set<string>> {
  const unique = Array.from(new Set(guardIds))
  if (unique.length === 0) return new Set()
  const rows = unique.length > 500
    ? await fetchAllRows<{ guard_id: string | null }>(() => supabase.from('v_overdue_movements').select('id, guard_id'))
    : await selectAllInChunks<{ guard_id: string | null }>(
        unique,
        (chunk) => supabase.from('v_overdue_movements').select('id, guard_id').in('guard_id', chunk),
      )
  const wanted = new Set(unique)
  return new Set(rows.map((r) => r.guard_id).filter((g): g is string => !!g && wanted.has(g)))
}

/** The Eaglewatch main office (at most one, unique index). NULL when unset — then SAs count nowhere. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadMainOfficeId(supabase: any): Promise<string | null> {
  const { data, error } = await supabase.from('detachments').select('id').eq('is_main_office', true).maybeSingle()
  if (error) throw new Error('main office lookup failed')
  return (data?.id as string | undefined) ?? null
}
