import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type FatigueSummary = {
  count: number
  /** Subset of `count` whose streak began after an OBSERVED rest day
   *  (`streak_start_evidence = 'rested'`). The rest either sit at a site that
   *  missed a filing, or predate that site's attendance filing entirely. */
  boundedCount: number
  minStreak: number
}

/** Guards currently on a fatiguing streak (≥ minStreak consecutive days, worked
 *  within the last day) whose detachment is in scope. The definer RPC takes
 *  `p_detachment_ids` (first arg) so scoping happens server-side; args POST in the
 *  request body, so the .in()-URL-length limit doesn't apply (no chunking needed).
 *
 *  Deliberately NOT filtered to bounded streaks, unlike the ≥14 anomaly rule in
 *  lib/dashboard/anomalies/rules/fatigue.ts. This card is a preventive nudge —
 *  "these guards need a rest day" — and that call holds whether or not day 0 is
 *  observable, so hiding the unprovable ones would hide guards who need rest.
 *  It reports the provable subset alongside instead. */
export async function getFatigueForDetachments(detIds: string[], minStreak = 7): Promise<FatigueSummary> {
  const empty = { count: 0, boundedCount: 0, minStreak }
  if (detIds.length === 0) return empty
  const recentCutoff = addDaysPHT(getRequestTodayPHT(), -1)
  // 🚨 SERVICE KEY. The RPC does no authorization of its own, so p_detachment_ids
  // is a filter and not a gate — it is service_role-only since 20260907150000.
  // `detIds` MUST therefore already be the caller's scope, resolved server-side
  // by the supervisor home page; passing an unvalidated list here would read
  // detachments the supervisor cannot see.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('get_current_duty_streaks', {
    p_detachment_ids: detIds,
    p_min_streak: minStreak,
    p_since: recentCutoff,
  })
  if (error || !Array.isArray(data)) return empty
  const rows = data as Array<{ streak_start_evidence: string | null }>
  return {
    count: rows.length,
    boundedCount: rows.filter((r) => r.streak_start_evidence === 'rested').length,
    minStreak,
  }
}
