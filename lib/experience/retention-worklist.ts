// lib/experience/retention-worklist.ts
// Pure math for the 90-day retention worklist (insights backlog D4): the
// guards CURRENTLY inside their first 90 days, so supervisors can run standing
// check-ins where the early-AWOL deep-dive (awol90.ts) says they matter —
// median day-to-AWOL is ~23 and ~58% of early AWOLs are gone inside the first
// month, so the window that counts is weeks 1–4, not day 80.
//
// The one non-obvious piece is WHEN a guard's first 90 days started. Neither
// ready-made anchor is right:
//   - facts.os (latest open episode start) resets on a mid-stint TRANSFER, so
//     a 3-year guard moved last week would read as "day 6 of 90";
//   - hireEvents() (awol90.ts) folds transfers into stints only when both
//     starts sit inside its 12-month load window — a transfer episode whose
//     real stint began before the window has nothing to fold into and would
//     count as a brand-new hire.
// So the worklist computes the stint start exactly, from the candidate's FULL
// episode history: the earliest non-backfill start strictly after the last
// terminal exit (or the earliest ever, for a first stint). A guard genuinely
// inside their first 90 days always has facts.os inside the last 90 days
// (os >= stint start), which keeps the full-history fetch to a small
// candidate set.
import { AWOL_TIMING_BUCKETS } from './awol90'
import { TERMINAL_EXIT_REASONS } from './constants'
import { EARLY_EXIT_DAYS } from './early-attrition'

const MS_PER_DAY = 86_400_000

/**
 * First-month boundary for the "critical window" flag. Deliberately the fixed
 * 30-day bucket edge (AWOL_TIMING_BUCKETS' d15_29 → d30_59 boundary), not a
 * live percentile — the flag must mean the same thing on every visit; the
 * page cites the LIVE first-month share next to it.
 */
export const CHECK_IN_CRITICAL_DAYS = 30

/** One row of a guard's full episode history (all episodes, not window-scoped). */
export type StintEpisode = {
  employee_id: string
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  source: string | null
}

/**
 * The start of the guard's CURRENT employment stint: the earliest dated,
 * non-future, non-backfill_201 episode start strictly after the guard's last
 * terminal exit (or the earliest ever when there is none). Null when no
 * episode qualifies — the caller treats that guard as unplaceable rather
 * than guessing.
 *
 * Strictly after: a one-day stint has start == its own terminal end, and
 * `>=` would hand that ended stint's start back as the "current" one. The
 * cost is a same-day exit-and-rehire (rare) reading as unplaceable — safer
 * than a 3-year transferee reading as a day-6 hire.
 * backfill_201 rows are paper history about long-ended stints (entered today,
 * dated in the past) — same exclusion the flow pipeline applies at load.
 */
export function currentStintStart(episodes: StintEpisode[], today: string): string | null {
  let lastTerminalEnd: string | null = null
  for (const e of episodes) {
    if (e.exit_reason == null || e.end_date == null) continue
    // A future-dated terminal end is a typo (an exit is a past event), and
    // letting it through would make every real start read as `<= lastTerminalEnd`
    // and silently unplace the guard — same future-date posture as the start
    // loop below.
    if (e.end_date > today) continue
    if (!(TERMINAL_EXIT_REASONS as readonly string[]).includes(e.exit_reason)) continue
    if (lastTerminalEnd == null || e.end_date > lastTerminalEnd) lastTerminalEnd = e.end_date
  }
  let earliest: string | null = null
  for (const e of episodes) {
    const s = e.start_date
    if (s == null || s > today) continue
    if (e.source === 'backfill_201') continue
    if (lastTerminalEnd != null && s <= lastTerminalEnd) continue
    if (earliest == null || s < earliest) earliest = s
  }
  return earliest
}

/** Whole days since the stint start (0 on the hire date itself) — the same
 *  "days on post" grain as awol90's tenureDays/median. Negative for a
 *  future-dated start (data-entry typo); callers exclude those. */
export function daysOnPost(stintStart: string, today: string): number {
  return Math.round(
    (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${stintStart}T12:00:00Z`)) / MS_PER_DAY,
  )
}

/** True while the guard is inside the first 90 days (day 0–89). */
export function isInFirst90(days: number): boolean {
  return days >= 0 && days < EARLY_EXIT_DAYS
}

/** The AWOL-timing bucket the guard is currently sitting in — the worklist
 *  reuses the deep-dive's exact buckets so "Days 15–29" means the same thing
 *  on both pages. Null outside day 0–89. */
export function watchWindowFor(days: number): { key: string; label: string } | null {
  const b = AWOL_TIMING_BUCKETS.find(b => days >= b.lo && days < b.hi)
  return b ? { key: b.key, label: b.label } : null
}

/** One guard on the worklist. Plain serializable data (crosses the RSC
 *  boundary into the client table). */
export type RetentionGuardRow = {
  id: string
  name: string
  code: string | null
  /** Raw employees.status key — the table renders STATUS_LABELS[status]. */
  status: string
  /** Current-stint start (see currentStintStart). */
  hireDate: string
  daysOnPost: number
  /** Bucket label ("Days 15–29") — position inside the 90-day watch. */
  window: string
  /** Inside the first CHECK_IN_CRITICAL_DAYS days. */
  critical: boolean
  detachmentId: string | null
  detachment: string
  client: string | null
  /** Current site is one of the high-churn (≥3 early AWOLs / 12 mo) sites. */
  highChurn: boolean
  /** Active supervisors assigned to the current site. */
  supervisors: string[]
}

/** Highest risk first: fewest days on post, then name for a stable order. */
export function sortWorklistRows(rows: RetentionGuardRow[]): RetentionGuardRow[] {
  return [...rows].sort(
    (a, b) => a.daysOnPost - b.daysOnPost || a.name.localeCompare(b.name),
  )
}

export type RetentionKpis = {
  /** First-90-day guards at high-churn sites — the worklist proper. */
  onWatch: number
  /** Of onWatch, inside the first CHECK_IN_CRITICAL_DAYS days. */
  critical: number
  /** All first-90-day guards company-wide (the "All sites" view). */
  companyWide: number
  /** Of companyWide, inside the first CHECK_IN_CRITICAL_DAYS days. */
  companyWideCritical: number
}

export function retentionKpis(rows: RetentionGuardRow[]): RetentionKpis {
  let onWatch = 0, critical = 0, companyWideCritical = 0
  for (const r of rows) {
    if (r.highChurn) {
      onWatch += 1
      if (r.critical) critical += 1
    }
    if (r.critical) companyWideCritical += 1
  }
  return { onWatch, critical, companyWide: rows.length, companyWideCritical }
}
