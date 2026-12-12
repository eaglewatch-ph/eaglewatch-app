// lib/experience/selectors.ts
// Leaderboard (crews by avg years), milestone anniversaries, lost-by-reason.
import { MILESTONE_YEARS } from './constants'
import { bandCounts } from './experience'
import { daysToYears, scopeDays } from './experience'
import type {
  ExperienceScope, GroupResolver, GuardFact, LeaderRow, LoserRow, LostRow, MilestoneAwardRow, MilestoneRow,
  ReasonYears, SubReasonYears,
} from './types'

type NameFn = (id: string) => string
type CodeFn = (id: string) => string | null
type DetFn = (id: string | null) => string

type GroupOpt = { resolve: GroupResolver }

/** Crews ranked by avg experience-years, min crew size (default 3). Groups by
 *  current detachment by default; pass `group` to roll up by client (rows
 *  whose detachment has no client mapping bucket under synthetic "No client"). */
export function leaderboard(
  facts: GuardFact[], scope: ExperienceScope, det: DetFn, minCrew = 3, group?: GroupOpt,
): LeaderRow[] {
  const byGroup = new Map<string, { label: string; crew: GuardFact[] }>()
  for (const f of facts) {
    const g = group
      ? (group.resolve(f.det) ?? { id: '__no_client__', label: 'No client' })
      : (f.det == null ? null : { id: f.det, label: det(f.det) })
    if (g == null) continue
    const cur = byGroup.get(g.id) ?? { label: g.label, crew: [] }
    cur.crew.push(f)
    byGroup.set(g.id, cur)
  }
  const rows: LeaderRow[] = []
  for (const [id, { label, crew }] of byGroup) {
    if (crew.length < minCrew) continue
    const avgYears = crew.reduce((s, f) => s + daysToYears(scopeDays(f, scope)), 0) / crew.length
    rows.push({ detachmentId: id, detachment: label, crewSize: crew.length, avgYears, bands: bandCounts(crew, scope) })
  }
  return rows.sort((a, b) => b.avgYears - a.avgYears)
}

/** Whole-year anniversary count from a start date to `today` (date-only strings,
 *  no timezone parsing — pure calendar-day comparison). Exported so callers
 *  outside this module reuse this exact math instead of re-deriving it
 *  (duplicated anniversary math will drift): lib/experience/exited-milestones.ts
 *  mirrors it for exited guards, and the guard-facing milestone-progress
 *  helpers reuse it for "years completed". */
export function anniversaryYears(start: string, today: string): number {
  const [sy, sm, sd] = start.split('-').map(Number)
  const [ty, tm, td] = today.split('-').map(Number)
  let years = ty - sy
  if (tm < sm || (tm === sm && td < sd)) years -= 1
  return years
}

/** Exported for the same reason as `anniversaryYears` above. */
export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

/**
 * The calendar date `years` after `start`'s anniversary (same month/day,
 * year + `years`), clamped from Feb-29 to Feb-28 when the target year isn't
 * a leap year (mirrors the leap-day handling below in `milestonesForMonth`,
 * which uses the same construction inline for the "this month" scan).
 * Exported so the guard-facing "next milestone" helper (lib/experience/
 * milestone-progress.ts) reuses this instead of re-deriving the leap-day rule.
 */
export function anniversaryDateForYear(start: string, years: number): string {
  const [sy, sm, sd] = start.split('-')
  const year = String(Number(sy) + years)
  const isFeb29 = sm === '02' && sd === '29'
  const displayDay = isFeb29 && !isLeapYear(Number(year)) ? '28' : sd
  return `${year}-${sm}-${displayDay}`
}

/** Guards crossing a 1/5/10-yr milestone in `monthKey` ('YYYY-MM'), from the
 *  current open-stint start. Works for past months too (the Awards worklist's
 *  trailing-12-month view) — facts are CURRENT facts, so a stint that started
 *  after `monthKey` simply yields a non-milestone year count and drops out. */
export function milestonesForMonth(
  facts: GuardFact[], monthKey: string, name: NameFn, code: CodeFn, det: DetFn,
): MilestoneRow[] {
  const year = monthKey.slice(0, 4)
  const milestoneSet = new Set(MILESTONE_YEARS)
  const rows: MilestoneRow[] = []
  for (const f of facts) {
    if (f.os == null) continue
    const [, sm] = f.os.split('-')          // anniversary month = start month
    const sd = f.os.slice(8, 10)
    // Use the raw (unclamped) start day for the year count — pasting the exact
    // start day/month onto the display year is only used arithmetically here,
    // so a Feb-29 start still counts correctly. Only the displayed/exported
    // date needs to be a real, parseable calendar date (see clamp below).
    const rawAnniversary = `${year}-${sm}-${sd}`
    if (rawAnniversary.slice(0, 7) !== monthKey) continue
    const years = anniversaryYears(f.os, rawAnniversary)
    if (!milestoneSet.has(years)) continue
    rows.push({
      id: f.id, name: name(f.id), code: code(f.id), detachment: det(f.det),
      milestoneYears: years, anniversaryDate: anniversaryDateForYear(f.os, years),
    })
  }
  return rows.sort((a, b) => b.milestoneYears - a.milestoneYears || (a.anniversaryDate < b.anniversaryDate ? -1 : 1))
}

/** Guards crossing a milestone this calendar month. */
export function milestones(
  facts: GuardFact[], today: string, name: NameFn, code: CodeFn, det: DetFn,
): MilestoneRow[] {
  return milestonesForMonth(facts, today.slice(0, 7), name, code, det)
}

/** Groups ranked by total experience-years lost in window, descending.
 *  Detachment-grouped by default; pass `group` to roll up by client
 *  (rows whose detachment has no client mapping bucket under synthetic "No client"). */
export function biggestLosers(lost: LostRow[], group?: GroupOpt): LoserRow[] {
  const by = new Map<string, { label: string; yearsLost: number; count: number }>()
  for (const r of lost) {
    const g = group
      ? (group.resolve(r.detachmentId) ?? { id: '__no_client__', label: 'No client' })
      : { id: r.detachmentId ?? '__unassigned__', label: r.detachment }
    if (g == null) continue
    const cur = by.get(g.id) ?? { label: g.label, yearsLost: 0, count: 0 }
    cur.yearsLost += r.totalYearsLost
    cur.count += 1
    by.set(g.id, cur)
  }
  return [...by.entries()]
    .map(([detachmentId, v]) => ({ detachmentId, detachment: v.label, yearsLost: v.yearsLost, count: v.count }))
    .sort((a, b) => b.yearsLost - a.yearsLost)
}

/** Years lost per terminal reason (+ guard count behind each), descending by years. */
export function lostByReason(lost: LostRow[]): ReasonYears[] {
  const by = new Map<string, { years: number; count: number }>()
  for (const r of lost) {
    const cur = by.get(r.reason) ?? { years: 0, count: 0 }
    cur.years += r.totalYearsLost
    cur.count += 1
    by.set(r.reason, cur)
  }
  return [...by.entries()].map(([reason, v]) => ({ reason, ...v })).sort((a, b) => b.years - a.years)
}

/**
 * Guards + years lost per exit SUB-reason (pay/distance/…), over CAPTURED
 * exits only — a null sub-reason is "not captured", which the caller reports
 * as a separate coverage figure (`lost.length - Σcount`), never as a bucket
 * that could be misread as a real reason. Sorted by guard count (the panel's
 * question is "how many left for X", not years), then years, then key.
 */
export function lostBySubReason(lost: LostRow[]): SubReasonYears[] {
  const by = new Map<string, { years: number; count: number }>()
  for (const r of lost) {
    if (r.subReason == null) continue
    const cur = by.get(r.subReason) ?? { years: 0, count: 0 }
    cur.years += r.totalYearsLost
    cur.count += 1
    by.set(r.subReason, cur)
  }
  return [...by.entries()]
    .map(([subReason, v]) => ({ subReason, ...v }))
    .sort((a, b) => b.count - a.count || b.years - a.years
      || (a.subReason < b.subReason ? -1 : a.subReason > b.subReason ? 1 : 0))
}

/** An "overdue" milestone: nobody has actioned it (still `pending`) AND its
 *  anniversary has already passed. Plain `YYYY-MM-DD` lexicographic string
 *  comparison — correct for this format and the rest of lib/experience's
 *  convention (no `Date` objects, no timezone trap; see the `lint:tz` guard).
 *  An anniversary later this month, or falling exactly on `today`, is due —
 *  not late — so both compare false here. */
export function isOverdueMilestone(
  row: Pick<MilestoneAwardRow, 'status' | 'anniversaryDate'>, today: string,
): boolean {
  return row.status === 'pending' && row.anniversaryDate < today
}

/** Count of overdue rows in `rows` — see isOverdueMilestone. */
export function countOverdue(
  rows: Pick<MilestoneAwardRow, 'status' | 'anniversaryDate'>[], today: string,
): number {
  return rows.reduce((n, r) => (isOverdueMilestone(r, today) ? n + 1 : n), 0)
}

/** Whole days between an overdue milestone's anniversary and today, for the
 *  "Overdue · Nd" row pill. Noon-UTC anchored (same convention as
 *  lib/non-conforming-tags.ts:daysLapsed) so the diff is stable regardless of
 *  runtime timezone — exempt from lint:tz (no toLocale* call). Callers should
 *  gate on isOverdueMilestone first; a same-day or future anniversary clamps
 *  to 0 rather than going negative. */
export function daysLateMilestone(anniversaryDate: string, today: string): number {
  const anniv = new Date(`${anniversaryDate}T12:00:00Z`).getTime()
  const now = new Date(`${today}T12:00:00Z`).getTime()
  return Math.max(0, Math.floor((now - anniv) / 86_400_000))
}
