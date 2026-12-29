// lib/uir/guard-day-counts.ts
//
// The UIRs of a guard's duty day, filed at ANY site (issue 411). The 2-UIR target is per guard and day, but the UIR views answer under
// the viewer's own row security, so a UIR (or a night-shift start) at another SA's site is invisible to them. Screens keep listing
// days from their view and take the count from public.uir_guard_day_counts (SECURITY DEFINER, its own gate).
//
// Ask for EVERY guard-day on screen, not only the short ones: a hidden night shift can also move a UIR to another day. A guard-day the
// caller may not see returns NO row. A day the view lists can still get none, for one of two reasons:
//   1. a live start or day-off the viewer cannot see cancels it (a DTR-only day), so it is not a duty day; or
//   2. the viewer reads it only through an own-row arm of the read policies (e.g. an SA who filed the start for a guard at a site
//      outside their own). The function leaves those arms out on purpose: the day is real, and that site's SA and admins see it.
// Either way it is left out, as the SQL readers of 20270311100000 do, and never read as 0. So "no row" does not prove "cancelled".
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

const guardDayKey = (guardId: string, date: string) => `${guardId}:${date}`

export type UirGuardDayCounts = Map<string, number>

/** `sb` is the caller's session client. Throws on a failed read. */
export async function loadUirGuardDayCounts(
  sb: Pick<SupabaseClient, 'rpc'>,
  guardIds: string[],
  from: string,
  to: string,
): Promise<UirGuardDayCounts> {
  const ids = [...new Set(guardIds)]
  if (ids.length === 0) return new Map()
  const rows = await fetchAllRows<{ guard_id: string; duty_date: string; uir_count: number }>(
    () => sb.rpc('uir_guard_day_counts', { p_guard_ids: ids, p_from: from, p_to: to }),
    1000,
    { tiebreak: ['guard_id', 'duty_date'] },
  )
  return new Map(rows.map((r) => [guardDayKey(r.guard_id, r.duty_date), r.uir_count]))
}

/** Each row with its day's any-site count; a row whose guard-day got no count row is left out. */
export function withGuardDayCounts<T extends { guard_id: string; report_date: string; uir_count: number }>(
  rows: T[],
  counts: UirGuardDayCounts,
): T[] {
  return rows.flatMap((r) => {
    const count = counts.get(guardDayKey(r.guard_id, r.report_date))
    return count === undefined ? [] : [{ ...r, uir_count: count }]
  })
}
