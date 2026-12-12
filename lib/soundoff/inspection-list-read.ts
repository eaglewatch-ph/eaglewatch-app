// lib/soundoff/inspection-list-read.ts
//
// The server reads shared by the two SP inspection list pages (McDonald's, Planet Sports). Every figure on those pages (list, stat
// cards, SA Activity, heatmap, CSV) is derived from ONE complete row set for the selected range, so the rows are paged to the end
// (fetchAllRows: PostgREST caps a response at 1,000 rows) instead of capped at the newest 500, and any failed page fails the read:
// the page then shows a retry message, never a dashboard of zeros.
import { fetchAllRows, FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { validWindowBound, type InspectionListFilters, type ResolvedInspectionRange } from '@/lib/soundoff/inspection-list-filters'

export type SpListTable = 'sa_inspections_sp' | 'sa_inspections_planet_sports_sp'

export const SP_LIST_SELECT =
  'id, inspection_ref, overall_score, submitted_at, inspected_at, guard_name, store_id, sa_id, submitted_by, travel_time_mins, time_spent_mins, stores:detachments(name), security_assistants:employees!sa_id(full_name), travel_path_signed, health_declaration_done, opening_closing_checklist_done, lfo_compliant, tickler_policy_compliant, bag_inspection_compliant, midnight_sales_violation, parking_overstaying, break_receipts_compliant, generator_set_ok, alarm_backdoor_ok, parking_monitored, rm_mic_on_duty'

/**
 * A FRESH query for the list's rows (fetchAllRows calls it once per page). Scope, unchanged from the capped read it replaces:
 * submitted_by for a non-elevated viewer, sa_id, store_id, the sound-off duty window (from/to: exact instants on the VISIT
 * instant, inspected_at, as [from, to): an approved correction can write a Start at exactly HH:MM:00, so a visit sitting exactly on the
 * next duty's Start belongs to that next duty, matching inspectionInDutyWindow in lib/soundoff/inspection-links.ts), deleted_at null. New: the calendar range, [gteUtc, ltUtc), also on inspected_at; it intersects the duty window.
 * Order: visit time, then filing time; fetchAllRows appends the unique `id` tiebreak so offset pages never overlap.
 */
export function buildInspectionRowsQuery(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  table: SpListTable,
  opts: { userId: string; isElevated: boolean; filters: InspectionListFilters; range: ResolvedInspectionRange },
) {
  const { userId, isElevated, filters, range } = opts
  let query = supabase
    .from(table)
    .select(SP_LIST_SELECT)
    .is('deleted_at', null)
    .order('inspected_at', { ascending: false })
    .order('submitted_at', { ascending: false })

  if (!isElevated) query = query.eq('submitted_by', userId)
  if (filters.sa_id) query = query.eq('sa_id', filters.sa_id)
  const fromBound = validWindowBound(filters.from)
  const toBound = validWindowBound(filters.to)
  if (fromBound) query = query.gte('inspected_at', fromBound)
  if (toBound) query = query.lt('inspected_at', toBound)
  if (filters.store_id) query = query.eq('store_id', filters.store_id)
  if (range.gteUtc) query = query.gte('inspected_at', range.gteUtc)
  if (range.ltUtc) query = query.lt('inspected_at', range.ltUtc)
  return query
}

/** Every row of the range; throws (FetchAllRowsError) when any page fails. */
export function readInspectionRows<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  table: SpListTable,
  opts: Parameters<typeof buildInspectionRowsQuery>[2],
): Promise<T[]> {
  return fetchAllRows<T>(() => buildInspectionRowsQuery(supabase, table, opts))
}

/** The data of a single (unpaged) read, or a throw when it failed: a failed read must not look like an empty table. */
export function dataOrThrow<T>(res: { data: T | null; error: { message?: string; code?: string } | null }): T | null {
  if (res.error) throw new FetchAllRowsError(res.error)
  return res.data
}

/**
 * Ids (of `ids`) that have a live, unrevoked, unexpired public share link. The table is admin-RLS only, so `admin` is the service
 * client. ONE paged read of the live tokens of this resource kind (a chunked lookup by report id cost ~60 requests on a 3,000-row
 * range), then intersected with `ids` here. Paged by its primary key `token` (it has no `id`), which is never selected: token values
 * do not leave the server. Chips are advisory, so a failed read (or no admin client) yields `undefined` (no chips), never a short,
 * wrong set. `makeAdmin` runs only when there are ids to look up.
 */
export async function readLiveShareIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  makeAdmin: () => any,
  kind: 'sp' | 'ps_sp',
  ids: string[],
  nowIso: string,
): Promise<Set<string> | undefined> {
  if (ids.length === 0) return new Set()
  try {
    const admin = makeAdmin()
    const rows = await fetchAllRows<{ resource_id: string }>(
      () =>
        admin
          .from('inspection_share_tokens')
          .select('resource_id')
          .eq('resource_kind', kind)
          .is('revoked_at', null)
          .gt('expires_at', nowIso),
      1000,
      { tiebreak: 'token' },
    )
    const wanted = new Set(ids)
    return new Set(rows.map((t) => t.resource_id).filter((id) => wanted.has(id)))
  } catch (error) {
    console.error('[sp-inspection-list] share-link read failed', { kind, error })
    return undefined
  }
}
