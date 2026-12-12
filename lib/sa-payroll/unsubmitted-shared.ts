// lib/sa-payroll/unsubmitted-shared.ts
//
// CLOCK-FREE constants + pure helpers shared by the unsubmitted-DMC cron modules (unsubmitted-nudge, unsubmitted-digest)
// and by modules the Open duties PAGE reaches (backlog-context, reminder-reach). The cron modules read the clock for
// their `today` fallbacks (`opts.today ?? todayPHT()`); a page-reachable module importing them would pull those fallbacks
// into the render graph (lint:request-now). So this module must import nothing that reads the clock — no datetime
// helpers' now-readers, no notifications, no supabase. The cron modules re-export these names, so existing importers keep working.

/** The notification kind of the "you still owe a payroll DMC" reminder (registry key + notifications.kind). */
export const UNSUBMITTED_NUDGE_KIND = 'sa_payroll.unsubmitted_nudge'

/**
 * How many elapsed periods back to chase. An SA who never submitted eighteen
 * months ago is a payroll-history problem, not something a Monday reminder
 * fixes, and listing it every week trains people to ignore the message. Twelve
 * bi-monthly periods ≈ the last six months: long enough that an unsubmitted
 * period keeps being chased until it is cleared (six dropped May 2026 out of
 * the reminder while 83 of 85 DMC rows were still unsubmitted drafts), short
 * enough to stay bounded.
 */
export const DIGEST_LOOKBACK_PERIODS = 12

/** Pure: the elapsed periods the digest (and the queue's per-row Nudge) chase.
 *  `allPeriods` is newest-first, as readSaPeriods returns it. */
export function selectLookbackPeriods<T extends { end_date: string }>(
  allPeriods: T[],
  today: string,
): T[] {
  return allPeriods.filter((p) => p.end_date < today).slice(0, DIGEST_LOOKBACK_PERIODS)
}
