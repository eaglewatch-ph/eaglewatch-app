// lib/doc201/capacity-plan.ts
//
// Pure clinic-capacity simulation for the 201 medical planner panel:
// "if the clinic can see N guards a week, when does the APE/Chest PA backlog
// actually clear, and does the monthly due-cohort leave any room for it?"
//
// Cohort-first each week: guards whose documents come due THIS month must not
// be displaced by backlog work (a due guard slipping becomes new backlog),
// so backlog only consumes the capacity the cohort did not need. An unfinished
// cohort carries forward rather than vanishing.
//
// No Supabase, no React — vitest-covered.

import { addDaysPHT } from '@/lib/datetime/pht'

export interface MonthlyCohort {
  /** 'YYYY-MM' */
  month: string
  count: number
}

export interface CapacityWeek {
  /** 'YYYY-MM-DD' — Monday-agnostic; simply weekStart + 7n. */
  weekStart: string
  onCohort: number
  onBacklog: number
  backlogRemaining: number
  cohortRemaining: number
}

export interface CapacityPlan {
  weeks: CapacityWeek[]
  /** Weeks until the backlog first hits zero, or null if it never does. */
  clearsInWeeks: number | null
  clearsOn: string | null
  summary: string
}

const HORIZON_WEEKS = 26

/** "Sep 14, 2026" — noon-anchored date-only render (lint:tz idiom). */
function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  })
}

/**
 * Simulate `HORIZON_WEEKS` of clinic throughput.
 *
 * @param backlog        Guards already overdue at the start.
 * @param monthlyCohorts Guards coming due per month. Order does not matter —
 *                       duplicate months are summed and the months are sorted
 *                       oldest-first before the simulation runs.
 * @param weeklyCapacity Guards the clinic can process per week.
 * @param startDate      'YYYY-MM-DD' — the first week's start.
 */
export function planClinicCapacity(
  backlog: number,
  monthlyCohorts: MonthlyCohort[],
  weeklyCapacity: number,
  startDate: string,
): CapacityPlan {
  const capacity = Math.max(0, Math.floor(weeklyCapacity))
  // Remaining cohort per month key, consumed as its month comes around and
  // carried forward if that month could not absorb it. Duplicate months in
  // the input are summed rather than overwritten.
  const remainingByMonth = new Map<string, number>()
  for (const c of monthlyCohorts) {
    const prev = remainingByMonth.get(c.month) ?? 0
    remainingByMonth.set(c.month, prev + Math.max(0, c.count))
  }
  // Oldest-first regardless of input order, so priority never depends on
  // array position ('YYYY-MM' strings sort correctly lexicographically).
  const monthOrder = [...remainingByMonth.keys()].sort()

  let backlogRemaining = Math.max(0, backlog)
  let clearsInWeeks: number | null = null
  let clearsOn: string | null = null
  const weeks: CapacityWeek[] = []

  for (let w = 0; w < HORIZON_WEEKS; w++) {
    const weekStart = addDaysPHT(startDate, w * 7)
    const weekMonth = weekStart.slice(0, 7)

    // Every cohort month at or before this week is fair game — that is what
    // makes an over-large month carry forward instead of being dropped.
    const dueNow = monthOrder.filter((m) => m <= weekMonth)

    let left = capacity
    let onCohort = 0
    for (const m of dueNow) {
      if (left === 0) break
      const rem = remainingByMonth.get(m) ?? 0
      if (rem === 0) continue
      const take = Math.min(left, rem)
      remainingByMonth.set(m, rem - take)
      onCohort += take
      left -= take
    }

    const onBacklog = Math.min(left, backlogRemaining)
    backlogRemaining -= onBacklog

    const cohortRemaining = monthOrder.reduce((n, m) => n + (remainingByMonth.get(m) ?? 0), 0)
    weeks.push({ weekStart, onCohort, onBacklog, backlogRemaining, cohortRemaining })

    if (backlogRemaining === 0 && clearsInWeeks === null && backlog > 0) {
      clearsInWeeks = w + 1
      clearsOn = addDaysPHT(startDate, (w + 1) * 7)
    }
  }

  // Every sentence leads with the assumed capacity. This panel simulates a
  // what-if; the Overview's batch trend reports what the committed imports
  // actually did. Phrased as bare assertions ("Backlog is shrinking") the two
  // read as a contradiction whenever the simulation and the observation point
  // opposite ways — which is exactly what shipped. Naming the input keeps the
  // claim conditional, so both sentences can stand on the same page.
  let summary: string
  if (backlog === 0) {
    summary = 'No backlog — capacity goes entirely to the months ahead'
  } else if (clearsInWeeks != null && clearsOn != null) {
    summary = `At ${capacity}/week, backlog clears in ${clearsInWeeks} weeks — ~${dayLabel(clearsOn)}`
  } else if (backlogRemaining < backlog) {
    summary = `At ${capacity}/week, backlog shrinks but does not clear within ${HORIZON_WEEKS} weeks`
  } else {
    summary = `At ${capacity}/week, the monthly inflow absorbs all capacity — backlog does not move`
  }

  return { weeks, clearsInWeeks, clearsOn, summary }
}
