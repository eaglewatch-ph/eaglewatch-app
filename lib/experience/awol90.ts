// lib/experience/awol90.ts
// The 90-day AWOL deep-dive (insights backlog D1b). The "Early exits by
// reason" panel established THAT half of all permanent AWOLs happen inside a
// guard's first 90 days (51.5% on 2026-08-07 prod, vs ~10% for resignations/
// dismissals); this module answers WHERE: which detachments, clients and hire
// cohorts the early AWOLs concentrate in, and how early inside the 90 days
// they actually happen. Its by-unit output is also the seed for the planned
// 90-day retention worklist (backlog D4) — see highChurnUnits().
//
// Everything here is trailing-12-month and company-wide by design: per-unit
// counts are single digits, and slicing them by a page window or unit filter
// would leave nothing but noise. Same posture as the early-attrition KPI.
//
// Only DATED exits classify — an AWOL whose closing episode has no recorded
// start date has an unknown stint length and sits outside every early bucket
// (isEarlyExit is null-safe). The 2026-05-27 placeholder-exit cohort never
// reaches this module at all (dropped by the loader), and as of 2026-08-11
// zero of its 186 rows are awol_permanent anyway — the AWOL numerator is the
// one exit population the backfill artifact does NOT distort.
import { DAYS_PER_YEAR } from './constants'
import { isEarlyExit, EARLY_EXIT_DAYS } from './early-attrition'
import { trailing12Months } from './flow'
import { median } from './stats'
import type { EpisodeRow, LostRow } from './types'

export const AWOL_EXIT_REASON = 'awol_permanent'

const MS_PER_DAY = 86_400_000

/** Whole days on post for a dated lost row. tenureAtExitYears is
 *  `wholeDays / DAYS_PER_YEAR`, so multiplying back and rounding recovers the
 *  exact integer (float error is orders of magnitude below 0.5 days). */
export function tenureDays(row: LostRow): number | null {
  return row.tenureAtExitYears == null ? null : Math.round(row.tenureAtExitYears * DAYS_PER_YEAR)
}

/** All permanent-AWOL exits in the set (dated + undated). */
export function awolRows(lost: LostRow[]): LostRow[] {
  return lost.filter(r => r.reason === AWOL_EXIT_REASON)
}

/** The deep-dive's subject population: dated AWOLs inside the first 90 days. */
export function earlyAwolRows(lost: LostRow[]): LostRow[] {
  return awolRows(lost).filter(isEarlyExit)
}

export type Awol90Kpis = {
  /** Dated AWOL exits inside the first 90 days. */
  early: number
  /** AWOL exits with a known stint length (the ratio denominator). */
  dated: number
  /** AWOL exits whose stint length is unknown — excluded from every bucket. */
  undated: number
  /** All AWOL exits (dated + undated). */
  total: number
  /** early / dated. Null when nothing is classifiable — not "0% early". */
  pctOfAwol: number | null
  /** Median days on post among the early AWOLs. Null when there are none. */
  medianDaysToAwol: number | null
  /** % of early AWOLs gone inside the first 30 days. Null when early is 0. */
  firstMonthSharePct: number | null
}

export function awol90Kpis(lost: LostRow[]): Awol90Kpis {
  const awol = awolRows(lost)
  const dated = awol.filter(r => r.tenureAtExitYears != null)
  const earlyDays = awol.filter(isEarlyExit).map(r => tenureDays(r) as number)
  return {
    early: earlyDays.length,
    dated: dated.length,
    undated: awol.length - dated.length,
    total: awol.length,
    pctOfAwol: dated.length > 0 ? (earlyDays.length / dated.length) * 100 : null,
    medianDaysToAwol: earlyDays.length ? median(earlyDays) : null,
    firstMonthSharePct: earlyDays.length
      ? (earlyDays.filter(d => d < 30).length / earlyDays.length) * 100
      : null,
  }
}

/** Ordered sub-buckets of the first 90 days. Bounds are half-open [lo, hi). */
export const AWOL_TIMING_BUCKETS: ReadonlyArray<{ key: string; label: string; lo: number; hi: number }> = [
  { key: 'd0_14', label: 'Days 0–14', lo: 0, hi: 15 },
  { key: 'd15_29', label: 'Days 15–29', lo: 15, hi: 30 },
  { key: 'd30_59', label: 'Days 30–59', lo: 30, hi: 60 },
  { key: 'd60_89', label: `Days 60–${EARLY_EXIT_DAYS - 1}`, lo: 60, hi: EARLY_EXIT_DAYS },
]

export type AwolTimingBucket = { key: string; label: string; count: number }

/** Histogram of WHEN inside the first 90 days the early AWOLs happen. All four
 *  buckets are always present (a zero bucket is the finding, not noise — this
 *  chart carries no rowHrefs, so a zero bar renders honestly at 0). */
export function awolTimingBuckets(lost: LostRow[]): AwolTimingBucket[] {
  const days = earlyAwolRows(lost).map(r => tenureDays(r) as number)
  return AWOL_TIMING_BUCKETS.map(b => ({
    key: b.key,
    label: b.label,
    count: days.filter(d => d >= b.lo && d < b.hi).length,
  }))
}

/**
 * Hire events: one per employment STINT, carrying the hire episode's
 * detachment — the site the guard was hired INTO, which is the denominator a
 * per-site early-AWOL rate needs. (gainedRows resolves the guard's CURRENT
 * detachment instead, which would credit a hire to wherever the guard sits
 * today — wrong site for "who is burning new hires".)
 *
 * Rehire-aware, NOT one-per-guard: a later episode start counts as a NEW hire
 * only when a terminal exit sits between it and the previous counted hire —
 * otherwise it is a transfer/continuation of the same stint and is folded in.
 * A guard hired in Oct, AWOL in Nov, and rehired in Mar is two hire events;
 * deduping to one (the first cut of this function) made the Mar rehire a
 * member of NO cohort and dropped its early AWOL from the cohort chart
 * entirely. Future-dated starts (data-entry typos) are excluded — the main
 * page excludes them via its window end, and counting them here would inflate
 * unit hire counts the cohort chart can't see.
 */
export type HireEvent = { employeeId: string; hireDate: string; detachmentId: string | null }

export function hireEvents(
  episodes: EpisodeRow[], lostEpisodes: EpisodeRow[], today: string,
): HireEvent[] {
  const startsByGuard = new Map<string, EpisodeRow[]>()
  for (const e of episodes) {
    if (e.start_date == null || e.start_date > today) continue
    const cur = startsByGuard.get(e.employee_id)
    if (cur) cur.push(e)
    else startsByGuard.set(e.employee_id, [e])
  }
  const endsByGuard = new Map<string, string[]>()
  for (const e of lostEpisodes) {
    if (e.exit_reason == null || e.end_date == null) continue
    const cur = endsByGuard.get(e.employee_id)
    if (cur) cur.push(e.end_date)
    else endsByGuard.set(e.employee_id, [e.end_date])
  }
  const events: HireEvent[] = []
  for (const [employeeId, starts] of startsByGuard) {
    starts.sort((a, b) => ((a.start_date as string) < (b.start_date as string) ? -1 : 1))
    const ends = endsByGuard.get(employeeId) ?? []
    let lastHire: string | null = null
    for (const e of starts) {
      const s = e.start_date as string
      const isNewStint = lastHire == null
        || ends.some(end => end >= (lastHire as string) && end <= s)
      if (!isNewStint) continue
      events.push({ employeeId, hireDate: s, detachmentId: e.detachment_id })
      lastHire = s
    }
  }
  return events
}

export type AwolUnitRow = {
  id: string
  label: string
  /** Dated AWOLs inside the first 90 days whose exit closed at this unit. */
  earlyAwol: number
  /** ALL AWOL exits at this unit in the window (dated + undated). */
  allAwol: number
  /** Hire events at this unit in the window (see HireEvent). */
  hires: number
  /**
   * earlyAwol / hires — an APPROXIMATE burn rate, not a true cohort rate: the
   * numerator is exit-windowed (its hires may predate the window by up to 89
   * days) while the denominator is hire-windowed (its newest hires haven't had
   * 90 days of exposure yet). Over 12 months the edge effects are small and
   * they pull in opposite directions. Null when the unit had no window hires —
   * unknowable, not 0%. An early AWOL can outnumber or lack window hires:
   * the hire may fall shortly before the window, or land at a different site
   * than the exit — AWOLs attribute to the CLOSING site, hires to the HIRE
   * site, so a mid-stint transfer splits them; rates can also exceed 100%.
   */
  ratePerHirePct: number | null
}

/**
 * Early-AWOL concentration by unit (detachment or client, via `resolve`).
 * Sorted by early count desc (the concentration question), then all-AWOL desc,
 * then label. Units appear when they have ANY window AWOL — a unit with 4
 * late AWOLs and 0 early ones is part of the answer ("not concentrated here").
 * `unresolvedEarly` counts early AWOLs the resolver dropped (null return, e.g.
 * a detachment with no client) so the page can say what the rows don't cover.
 */
export function earlyAwolByUnit(
  lost: LostRow[],
  hires: HireEvent[],
  resolve: (detachmentId: string | null) => { id: string; label: string } | null,
): { rows: AwolUnitRow[]; unresolvedEarly: number } {
  const units = new Map<string, AwolUnitRow>()
  const unit = (detachmentId: string | null): AwolUnitRow | null => {
    const u = resolve(detachmentId)
    if (!u) return null
    let row = units.get(u.id)
    if (!row) {
      row = { id: u.id, label: u.label, earlyAwol: 0, allAwol: 0, hires: 0, ratePerHirePct: null }
      units.set(u.id, row)
    }
    return row
  }

  let unresolvedEarly = 0
  for (const r of awolRows(lost)) {
    const row = unit(r.detachmentId)
    if (!row) {
      if (isEarlyExit(r)) unresolvedEarly += 1
      continue
    }
    row.allAwol += 1
    if (isEarlyExit(r)) row.earlyAwol += 1
  }
  for (const h of hires) {
    const row = units.get(resolve(h.detachmentId)?.id ?? '')
    // Hires only accrue to units that already have an AWOL — a unit with hires
    // and no AWOL is (happily) not part of this page's question.
    if (row) row.hires += 1
  }
  for (const row of units.values()) {
    row.ratePerHirePct = row.hires > 0 ? (row.earlyAwol / row.hires) * 100 : null
  }
  const rows = [...units.values()].sort(
    (a, b) => b.earlyAwol - a.earlyAwol || b.allAwol - a.allAwol || a.label.localeCompare(b.label),
  )
  return { rows, unresolvedEarly }
}

export type AwolCohortRow = {
  /** Hire month, 'YYYY-MM'. */
  month: string
  hires: number
  /** Of this month's hires, how many went permanently AWOL within 90 days of
   *  their hire date (whether or not that exit falls in the load window). */
  awolLt90: number
  /** awolLt90 / hires. Null when the month had no hires. */
  pct: number | null
  /**
   * A cohort is mature once its LAST hire has had a full 90 days of exposure
   * (last day of month + 90 ≤ today). Immature cohorts still show — their
   * count is a real floor — but the page must mark them, or a low bar on a
   * recent month reads as improvement when it is just unfinished exposure.
   */
  mature: boolean
}

function monthMature(month: string, today: string): boolean {
  const [y, m] = month.split('-').map(Number)
  // Day 0 of the next month = the last day of `month`; noon UTC for stable day math.
  const lastDay = Date.UTC(y, m, 0, 12)
  return new Date(lastDay + EARLY_EXIT_DAYS * MS_PER_DAY).toISOString().slice(0, 10) <= today
}

/**
 * Hire-month cohorts ("recruitment batches" — hiring here is rolling, so the
 * calendar month is the only batch grain that exists) over the trailing 12
 * months: how many joined, and how many of THOSE were gone to permanent AWOL
 * within 90 days of joining.
 *
 * Attribution is per raw episode, not per lost-row: a guard hired in Jan who
 * AWOL'd in Feb and was rehired in May would carry only the LATER exit in the
 * deduped lost rows, silently un-counting the early AWOL from the Jan cohort.
 * An AWOL end strictly BEFORE the hire (a prior stint's exit) never counts —
 * daysBetween clamps negatives to 0, which would otherwise read as "AWOL on
 * day 0".
 */
export function awolHireCohorts(
  hires: HireEvent[],
  lostEpisodes: EpisodeRow[],
  today: string,
): AwolCohortRow[] {
  const awolEndsByGuard = new Map<string, string[]>()
  for (const e of lostEpisodes) {
    if (e.exit_reason !== AWOL_EXIT_REASON || e.end_date == null) continue
    const cur = awolEndsByGuard.get(e.employee_id)
    if (cur) cur.push(e.end_date)
    else awolEndsByGuard.set(e.employee_id, [e.end_date])
  }
  const months = trailing12Months(today)
  const byMonth = new Map<string, { hires: number; awol: number }>(
    months.map(m => [m, { hires: 0, awol: 0 }]),
  )
  for (const h of hires) {
    const bucket = byMonth.get(h.hireDate.slice(0, 7))
    // Defensive: the loader window is aligned to the first day of the oldest
    // bucket and hireEvents caps at today, so every event should land.
    if (!bucket) continue
    bucket.hires += 1
    const cutoff = new Date(Date.parse(`${h.hireDate}T12:00:00Z`) + EARLY_EXIT_DAYS * MS_PER_DAY)
      .toISOString().slice(0, 10)
    const ends = awolEndsByGuard.get(h.employeeId)
    if (ends?.some(end => end >= h.hireDate && end < cutoff)) bucket.awol += 1
  }
  return months.map(month => {
    const b = byMonth.get(month) as { hires: number; awol: number }
    return {
      month,
      hires: b.hires,
      awolLt90: b.awol,
      pct: b.hires > 0 ? (b.awol / b.hires) * 100 : null,
      mature: monthMature(month, today),
    }
  })
}

/**
 * The D4 seed: units with enough early AWOLs in 12 months to justify standing
 * check-ins on their new hires. A plain count threshold (not a rate) — a rate
 * threshold would flag a 1-hire/1-AWOL kiosk over a site burning 15 of 71,
 * and the point of the worklist is where the VOLUME of new hires is at risk.
 * The planned 90-day retention worklist (backlog D4) imports this to decide
 * which detachments' first-90-day guards it lists.
 */
export const HIGH_CHURN_MIN_EARLY_AWOL = 3

export function highChurnUnits(rows: AwolUnitRow[]): AwolUnitRow[] {
  return rows.filter(r => r.earlyAwol >= HIGH_CHURN_MIN_EARLY_AWOL)
}

/** One early-AWOL guard for the drill table/CSV. `hireDate` is reconstructed
 *  from the exit date minus the (integer) days on post — LostRow carries no
 *  start date, but the pair round-trips exactly. */
export type AwolGuardRow = {
  id: string
  name: string
  code: string | null
  hireDate: string
  exitDate: string
  daysToAwol: number
  detachmentId: string | null
  detachment: string
  client: string | null
}

export function earlyAwolGuardRows(
  lost: LostRow[],
  clientOf: (detachmentId: string | null) => string | null,
): AwolGuardRow[] {
  return earlyAwolRows(lost)
    .map(r => {
      const days = tenureDays(r) as number
      const hireDate = new Date(Date.parse(`${r.exitDate}T12:00:00Z`) - days * MS_PER_DAY)
        .toISOString().slice(0, 10)
      return {
        id: r.id, name: r.name, code: r.code,
        hireDate, exitDate: r.exitDate, daysToAwol: days,
        detachmentId: r.detachmentId, detachment: r.detachment,
        client: clientOf(r.detachmentId),
      }
    })
    .sort((a, b) => (a.exitDate < b.exitDate ? 1 : a.exitDate > b.exitDate ? -1 : a.name.localeCompare(b.name)))
}
