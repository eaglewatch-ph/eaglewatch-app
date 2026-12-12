// lib/doc201/clinic-planner.ts
//
// Pure shaping for the Overview clinic capacity planner. ONE unit everywhere: a GUARD clinic episode over
// APE + Chest PA ("one visit per guard"), plan R7-3 / R8-7 / R9-9.
//
//   backlog   distinct active guards with an overdue APE or Chest PA (a guard with no record of one of the two
//             is not overdue for it, like medical.overdue)
//   cohorts   distinct guards per month of their EARLIEST APE / Chest PA due date (one visit renews both)
//   clearance a guard-day on which the renewal events took a guard from >= 1 of the two overdue to neither
//   inflow    a guard whose earliest expiry date crossed into the past that day (expiry dates, not import events)
//
// The reconstruction itself (walking the current expiry backwards through the renewal events) is SQL:
// doc201_clinic_episodes / doc201_clinic_flow, migration 20261109150000 section 8, proven by
// supabase/tests/doc201_clinic_planner.test.sql. This module only turns their rows into the panel's inputs.
//
// The per-document counts (medical-reader's overdue / monthlyCohorts, DOC201_CLINIC_KEYS renewals) stay for the
// other cards; none of them feeds the planner any more.
//
// No Supabase, no React, no clock (the caller hands `today`) — vitest-covered.

import { addDaysPHT } from '@/lib/datetime/pht'
import { monthKeysFrom } from './due-by-month'
import { MEASURED_FLOW_MIN_DAYS, type MeasuredFlow } from './measured-flow'

/** One row of doc201_clinic_episodes. */
export interface ClinicEpisodeRow {
  /** 'overdue' or 'YYYY-MM' */
  month: string
  guards: number
}

export interface ClinicEpisodes {
  /** Distinct active guards with an overdue APE or Chest PA. */
  backlog: number
  /** Distinct guards per horizon month (zero-filled), by their earliest due date. */
  cohorts: Array<{ month: string; count: number }>
}

/** The scope the panel states, verbatim. One string so copy and tests cannot drift. */
export const CLINIC_PLANNER_SCOPE = 'APE + Chest PA, one visit per guard'

export function shapeClinicEpisodes(rows: readonly ClinicEpisodeRow[], today: string, months: number): ClinicEpisodes {
  const byMonth = new Map<string, number>()
  let backlog = 0
  for (const r of rows) {
    if (r.month === 'overdue') backlog += r.guards
    else byMonth.set(r.month, (byMonth.get(r.month) ?? 0) + r.guards)
  }
  return {
    backlog,
    cohorts: monthKeysFrom(today, months).map((month) => ({ month, count: byMonth.get(month) ?? 0 })),
  }
}

/** One row of doc201_clinic_flow (days with nothing are omitted by the function). */
export interface ClinicFlowDay {
  /** PHT calendar date, 'YYYY-MM-DD' */
  day: string
  clearances: number
  inflow: number
}

export interface ClinicWeek {
  /** First day of the 7-day bucket, 'YYYY-MM-DD'. */
  weekStart: string
  clearances: number
}

/** Inclusive day span between two 'YYYY-MM-DD' strings (noon-anchored UTC arithmetic, lint:tz idiom). */
function spanDays(from: string, to: string): number {
  const a = Date.parse(`${from}T12:00:00Z`)
  const b = Date.parse(`${to}T12:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0
  return Math.floor((b - a) / 86_400_000) + 1
}

/**
 * Full 7-day buckets ending on `today`, oldest first, none starting before `windowFrom`. A leading partial week is left
 * out of the TREND (a short bucket would read as a dip) but its days stay in the totals and the rate.
 */
export function weeklyClearances(days: readonly ClinicFlowDay[], windowFrom: string, today: string): ClinicWeek[] {
  const weeks: ClinicWeek[] = []
  for (let k = 0; ; k++) {
    const end = addDaysPHT(today, -7 * k)
    const start = addDaysPHT(end, -6)
    if (start < windowFrom) break
    let clearances = 0
    for (const d of days) if (d.day >= start && d.day <= end) clearances += d.clearances
    weeks.push({ weekStart: start, clearances })
  }
  return weeks.reverse()
}

/**
 * The measured clinic flow the panel runs on. `windowFrom` is the later of "N days ago" and the day the event ledger
 * starts for these two documents, so a young ledger is never divided over days it did not cover. Fewer than
 * MEASURED_FLOW_MIN_DAYS observed days (or no ledger at all: `windowFrom` null) reports no weekly rate — the biweekly
 * import cadence would make a shorter window a guess.
 */
export function measureClinicFlow(
  days: readonly ClinicFlowDay[],
  windowFrom: string | null,
  today: string,
): MeasuredFlow {
  if (!windowFrom) {
    return {
      inflow: 0, clearance: 0, net: 0, firstDay: null, lastDay: null, observedDays: 0,
      inflowPerWeek: null, clearancePerWeek: null, weekly: [],
    }
  }
  const inWindow = days.filter((d) => d.day >= windowFrom && d.day <= today)
  const clearance = inWindow.reduce((n, d) => n + d.clearances, 0)
  const inflow = inWindow.reduce((n, d) => n + d.inflow, 0)
  const observedDays = spanDays(windowFrom, today)
  const rate = (n: number) =>
    observedDays >= MEASURED_FLOW_MIN_DAYS ? Math.round((n / observedDays) * 7 * 10) / 10 : null
  return {
    inflow,
    clearance,
    net: inflow - clearance,
    firstDay: windowFrom,
    lastDay: today,
    observedDays,
    inflowPerWeek: rate(inflow),
    clearancePerWeek: rate(clearance),
    weekly: weeklyClearances(inWindow, windowFrom, today),
  }
}
