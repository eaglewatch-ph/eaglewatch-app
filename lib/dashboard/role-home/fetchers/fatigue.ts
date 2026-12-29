import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { StreakStartEvidence } from '@/lib/deviations/streak-label'

export type FatigueSummary = {
  count: number
  /** Subset of `count` with a break before the streak: a filed rest day, an
   *  unfiled day off, or a week or more without duty (`streak_start_evidence`
   *  rested / filing_gap / after_break). The others were filed absent the day
   *  before, or predate that site's attendance filing. */
  afterBreakCount: number
  minStreak: number
}

const BREAK_BEFORE_STREAK: ReadonlySet<string> = new Set<StreakStartEvidence>(['rested', 'filing_gap', 'after_break'])

/** Guards currently on a fatiguing streak (≥ minStreak consecutive days, worked
 *  within the last day) whose detachment is in scope. The definer RPC takes
 *  `p_detachment_ids` (first arg) so scoping happens server-side; args POST in the
 *  request body, so the .in()-URL-length limit doesn't apply (no chunking needed).
 *
 *  Deliberately NOT filtered by start evidence, unlike the ≥14 anomaly rule in
 *  lib/dashboard/anomalies/rules/fatigue.ts (which drops `unknown`). This card
 *  is a preventive nudge — "these guards need a rest day" — and that call holds
 *  whether or not day 0 is observable, so hiding those would hide guards who
 *  need rest. It reports the subset with a break before the streak alongside. */
export async function getFatigueForDetachments(detIds: string[], minStreak = 7): Promise<FatigueSummary> {
  const empty = { count: 0, afterBreakCount: 0, minStreak }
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
    afterBreakCount: rows.filter((r) => BREAK_BEFORE_STREAK.has(r.streak_start_evidence ?? '')).length,
    minStreak,
  }
}
