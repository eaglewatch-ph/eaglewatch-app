// lib/fatigue/fatigue-rules.ts
// Pure rules for the Guard Fatigue notifications. No I/O — the sweep in
// fatigue-sweep.ts feeds these rows and dispatches the results.
//
// The detection itself is NOT re-derived here. It lives in SQL
// (v_dtr_duty_streak_current + duty_streak_start_evidence, migrations
// 20260818090000 / 20260818140000) and is shared with the Guard Fatigue
// anomaly card; this module only decides WHO to tell and WHEN to stop
// repeating it.

import { addDaysPHT } from '@/lib/datetime/pht'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import type { StreakStartEvidence } from '@/lib/deviations/streak-label'

/**
 * Streak-start verdicts the alarms act on: every one except `unknown`. Shared by
 * the anomaly card, the fatigue sweep and the day-6 email recheck. `unknown`
 * means the day before the run predates the site's dtr_filing_start_date, so no
 * system was there to record a rest day; counting those asserts a violation the
 * data cannot support (on 2026-08-17 it produced 14 phantom guards from one
 * detachment's DTR start date alone).
 */
export const ACTIONABLE_EVIDENCE: StreakStartEvidence[] = ['rested', 'unfiled_off', 'filing_gap', 'absent', 'after_break', 'no_duty']

/** 14 — the admin alarm threshold, shared with the anomaly card. */
export const FATIGUE_ALERT_DAYS = THRESHOLDS.fatigueDays

/**
 * The supervisor watch-list floor. 7 is not an arbitrary second threshold: the
 * supervisor portal's Dashboard to-do list (lib/dashboard/role-home/fetchers/
 * fatigue.ts) already counts from 7, so a digest starting anywhere else would
 * contradict the number those same supervisors see in-app.
 */
export const FATIGUE_WATCH_DAYS = 7

/**
 * Re-alert cadence for a streak that keeps going, in days.
 *
 * Fatigue is a standing condition, so "alert once and never again" lets a guard
 * sit at 30 days in silence, while "alert every day" trains everyone to ignore
 * the kind by week two. Escalating weekly says something new each time: this
 * guard is still working, a week after you were told.
 */
export const FATIGUE_REALERT_EVERY = 7

/** A row of v_dtr_duty_streak_current, camel-cased at the I/O boundary. */
export type StreakRow = {
  guardId: string
  detachmentId: string | null
  latestWorkDate: string
  streak: number
  shift: string | null
  evidence: StreakStartEvidence | null
}

/** A streak row with the names + episode key the messages need. */
export type FatigueRow = StreakRow & {
  guardName: string
  detachmentName: string
  streakStart: string
}

/** What the ledger remembers per episode: highest streak already alerted at. */
export type AlertLedger = Map<string, number>

/**
 * The episode key's date half — the first duty day of the current run.
 *
 * Derived rather than stored because the view reports a *current* streak, and
 * `latest_work_date - (streak - 1)` is stable while that streak grows: day 14
 * and day 21 of the same run yield the same start date, so the ledger row
 * matches. The moment the guard actually rests, the streak resets and the next
 * run derives a different start date — which re-arms the alert exactly when it
 * should be re-armed.
 */
export function streakStartDate(latestWorkDate: string, streak: number): string {
  return addDaysPHT(latestWorkDate, -(Math.max(1, streak) - 1))
}

/** Ledger key for a row. */
export function episodeKey(guardId: string, streakStart: string): string {
  return `${guardId}|${streakStart}`
}

/** A row that should alert this run. `escalation` distinguishes "this guard
 *  just crossed 14 days" from "you were told a week ago and they are STILL
 *  working" — the two deserve different reading urgency, so the alert body
 *  separates them rather than flattening both into one list. */
export type FiredAlert = FatigueRow & { escalation: boolean }

/**
 * Pure: which rows should fire an admin alert this run.
 *
 * Fires when the streak is at or past the threshold AND either the episode has
 * never alerted, or it has grown by a full re-alert cadence since it last did.
 * Rows below the threshold never alert — they are watch-list only.
 */
export function classifyFatigueAlerts(
  rows: FatigueRow[],
  ledger: AlertLedger,
  realertEvery: number = FATIGUE_REALERT_EVERY,
): FiredAlert[] {
  const out: FiredAlert[] = []
  for (const r of rows) {
    if (r.streak < FATIGUE_ALERT_DAYS) continue
    const prev = ledger.get(episodeKey(r.guardId, r.streakStart))
    if (prev === undefined) out.push({ ...r, escalation: false })
    else if (r.streak >= prev + realertEvery) out.push({ ...r, escalation: true })
  }
  return out
}

/** Split a population into the alarm band and the watch band. */
export function splitBands(rows: FatigueRow[]): { urgent: FatigueRow[]; watch: FatigueRow[] } {
  const urgent: FatigueRow[] = []
  const watch: FatigueRow[] = []
  for (const r of rows) {
    if (r.streak >= FATIGUE_ALERT_DAYS) urgent.push(r)
    else if (r.streak >= FATIGUE_WATCH_DAYS) watch.push(r)
  }
  // Longest streaks first — the worst case is the one that should be read.
  const byStreak = (a: FatigueRow, b: FatigueRow) => b.streak - a.streak
  return { urgent: urgent.sort(byStreak), watch: watch.sort(byStreak) }
}
