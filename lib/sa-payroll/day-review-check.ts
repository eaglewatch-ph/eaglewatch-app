// lib/sa-payroll/day-review-check.ts
//
// PURE: which days of a pay period the APPROVER has ticked, and whether each tick is still current. Loading is done by the callers
// (day-review-gate.ts for the approve paths, the pages for display) so this file has no I/O and the rule has one home.
// Only rows with reviewedBy === approverUserId count (owner decision Q3): another admin's ticks never unlock Approve.
// Contract: `reviews` are ONE DMC's rows (loadDayReviewsForDmc scopes the read); dmcId is not re-checked here. Rows dated outside periodDays are ignored.

import type { LedgerSummary } from './duty-ledger'
import { DAY_FINGERPRINT_VERSION, fingerprintDay, type DayVisit } from './day-fingerprint'
import type { DayReviewRow } from './day-reviews-read'

export type DayReviewState = 'current' | 'stale' | 'none'

type CheckArgs = {
  reviews: DayReviewRow[]
  approverUserId: string
  summary: LedgerSummary
  visitsByDay: Map<string, DayVisit[]>
  periodDays: string[]
}

export function dayReviewStates(args: CheckArgs): Map<string, DayReviewState> {
  const mine = new Map<string, DayReviewRow>()
  for (const r of args.reviews) if (r.reviewedBy === args.approverUserId) mine.set(r.workDate, r)
  const out = new Map<string, DayReviewState>()
  for (const day of args.periodDays) {
    const row = mine.get(day)
    if (!row) { out.set(day, 'none'); continue }
    const fresh =
      row.dayFingerprintVersion === DAY_FINGERPRINT_VERSION &&
      row.dayFingerprint === fingerprintDay(args.summary, args.visitsByDay.get(day) ?? [], day)
    out.set(day, fresh ? 'current' : 'stale')
  }
  return out
}

export function checkDayReviews(args: CheckArgs): { ok: true } | { ok: false; missing: string[]; stale: string[] } {
  const states = dayReviewStates(args)
  const missing = args.periodDays.filter((d) => states.get(d) === 'none')
  const stale = args.periodDays.filter((d) => states.get(d) === 'stale')
  return missing.length === 0 && stale.length === 0 ? { ok: true } : { ok: false, missing, stale }
}

/** First day AFTER `after` whose state is not `current`; wraps to the earliest earlier day; null when every day is current. */
export function nextUnreviewedDay(states: Map<string, DayReviewState>, periodDays: string[], after: string): string | null {
  const i = periodDays.indexOf(after)
  const order = i < 0 ? periodDays : [...periodDays.slice(i + 1), ...periodDays.slice(0, i + 1)]
  return order.find((d) => d !== after && states.get(d) !== 'current') ?? null
}

/** "May 3" - a date-only key rendered at noon UTC so no timezone can move it (CLAUDE.md invariant 5). */
export function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export function dayReviewBlockedMessage(missing: string[], stale: string[]): string {
  const parts = [`Review every day first: ${missing.length} not reviewed, ${stale.length} changed since you ticked.`]
  if (missing.length > 0) parts.push(`Not reviewed: ${missing.map(dayLabel).join(', ')}.`)
  if (stale.length > 0) parts.push(`Changed since you ticked: ${stale.map(dayLabel).join(', ')}.`)
  return parts.join(' ')
}

/** The bulk result's one-line reason (the day names live behind the row's link). */
export function dayReviewSkipReason(missing: string[], stale: string[]): string {
  return `Review every day first — ${missing.length} not reviewed, ${stale.length} changed`
}
