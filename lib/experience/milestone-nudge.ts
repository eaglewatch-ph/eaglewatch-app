// lib/experience/milestone-nudge.ts
// Pure decision logic for the monthly loyalty-award milestone nudge
// (app/api/cron/experience-milestone-nudge). Fires on the 1st of each month
// and asks one question: did last month's 1/5/10-yr milestone anniversaries
// actually get actioned? A clean month (0 un-actioned) must stay silent, or
// the nudge becomes noise people filter out.
//
// Anniversary math is NOT re-derived here — `rows` is expected to be the
// Awards worklist's already-computed trailing-12-month rows
// (loadAwardsWorklist / lib/experience/selectors.ts:milestonesForMonth), and
// `lastMonthKey`/`thisMonthKey` should come from the same
// lib/experience/flow.ts:trailing12Months(today) array the worklist uses
// (the 2nd-to-last and last entries) rather than being recomputed.
import { MILESTONE_YEARS } from './constants'
import type { MilestoneAwardRow } from './types'

export type TierCount = { years: number; count: number }

export type MilestoneNudgePlan =
  | {
      notify: false
      lastMonthKey: string
      totalLastMonth: number
    }
  | {
      notify: true
      lastMonthKey: string
      totalLastMonth: number
      unactionedLastMonth: number
      /** Un-actioned counts by milestone year, in MILESTONE_YEARS order (ascending). */
      tierBreakdown: TierCount[]
      thisMonthKey: string
      upcomingThisMonth: number
    }

/**
 * Decide whether the monthly nudge should fire, and with what counts.
 *
 * `rows` — full Awards worklist rows (any month in the trailing-12-month
 *          window; this function filters to `lastMonthKey`/`thisMonthKey`).
 * `lastMonthKey` — the month that just closed ('YYYY-MM').
 * `thisMonthKey` — the current month ('YYYY-MM'), for the heads-up count.
 *
 * Silent (`notify: false`) when last month has zero un-actioned ('pending')
 * milestones — including when it has zero milestones at all.
 */
export function planMilestoneNudge(
  rows: MilestoneAwardRow[],
  lastMonthKey: string,
  thisMonthKey: string,
): MilestoneNudgePlan {
  const lastMonthRows = rows.filter(r => r.monthKey === lastMonthKey)
  const unactioned = lastMonthRows.filter(r => r.status === 'pending')

  if (unactioned.length === 0) {
    return { notify: false, lastMonthKey, totalLastMonth: lastMonthRows.length }
  }

  // Only tiers that actually have un-actioned milestones. The ladder runs to 30
  // rungs of which a given month typically hits one or two, so keeping the
  // zeroes would render the nudge as "1-yr: 28 · 5-yr: 0 · 10-yr: 0 · 15-yr: 0
  // · …" — noise that buries the number the reader needs. Ladder order is kept.
  const tierBreakdown: TierCount[] = MILESTONE_YEARS
    .map(years => ({ years, count: unactioned.filter(r => r.milestoneYears === years).length }))
    .filter(t => t.count > 0)

  const upcomingThisMonth = rows.filter(r => r.monthKey === thisMonthKey).length

  return {
    notify: true,
    lastMonthKey,
    totalLastMonth: lastMonthRows.length,
    unactionedLastMonth: unactioned.length,
    tierBreakdown,
    thisMonthKey,
    upcomingThisMonth,
  }
}
