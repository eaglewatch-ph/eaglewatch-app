import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { StreakStartEvidence } from '@/lib/deviations/streak-label'
import { ACTIONABLE_EVIDENCE } from '@/lib/fatigue/fatigue-rules'

export type FatigueSummary = {
  count: number
  /** Subset of `count` with a day without duty before the streak: every start
   *  in ACTIONABLE_EVIDENCE. The others predate that site's attendance filing.
   *  A filed absence is counted like a blank day, so the two numbers cannot
   *  give one away (the reader is below the admin tier). */
  afterBreakCount: number
  minStreak: number
}

/** Guards currently on a fatiguing streak (≥ minStreak consecutive days, worked
 *  within the last day) whose detachment is in scope. The definer RPC takes
 *  `p_detachment_ids` (first arg) so scoping happens server-side; args POST in the
 *  request body, so the .in()-URL-length limit doesn't apply (no chunking needed).
 *
 *  Deliberately NOT filtered by start evidence, unlike the ≥14 anomaly rule in
 *  lib/dashboard/anomalies/rules/fatigue.ts (which drops `unknown`). This card
 *  is a preventive nudge — "these guards need a rest day" — and that call holds
 *  whether or not day 0 is observable, so hiding those would hide guards who
 *  need rest. It reports the subset with a day without duty before the streak alongside. */
export async function getFatigueForDetachments(detIds: string[], minStreak = 7): Promise<FatigueSummary> {
  if (detIds.length === 0) return { count: 0, afterBreakCount: 0, minStreak }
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
  // Thrown, never read as nobody on a long streak.
  if (error || !Array.isArray(data)) throw new Error(`get_current_duty_streaks failed: ${error?.message ?? 'no reply'}`)
  const rows = data as Array<{ streak_start_evidence: StreakStartEvidence | null }>
  return {
    count: rows.length,
    afterBreakCount: rows.filter((r) => r.streak_start_evidence != null && ACTIONABLE_EVIDENCE.includes(r.streak_start_evidence)).length,
    minStreak,
  }
}
