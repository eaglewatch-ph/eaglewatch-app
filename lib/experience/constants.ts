// lib/experience/constants.ts
// Shared experience constants — dependency-free (no 'use server', no server-only),
// safe to import from both client and server. Mirrors the lib/employee-statuses.ts style.
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_OUT_STATUSES } from '@/lib/employee-statuses'
import type { ExperienceBand } from './types'

/** One year = 365.25 days (spec §1). */
export const DAYS_PER_YEAR = 365.25

/** Ordered bands; drives every band-keyed output shape. `unknown` = no usable start data. */
export const BANDS: readonly ExperienceBand[] = ['<1y', '1-3y', '3-5y', '5-10y', '10y+', 'unknown'] as const

/**
 * Inclusive-exclusive upper bounds in DAYS for each non-unknown band, in order.
 * A value < bound falls in that band (first match wins); >= last bound => '10y+'.
 */
export const BAND_UPPER_DAYS: ReadonlyArray<{ band: ExperienceBand; upperDays: number }> = [
  { band: '<1y', upperDays: 1 * DAYS_PER_YEAR },
  { band: '1-3y', upperDays: 3 * DAYS_PER_YEAR },
  { band: '3-5y', upperDays: 5 * DAYS_PER_YEAR },
  { band: '5-10y', upperDays: 10 * DAYS_PER_YEAR },
]

/** Terminal exit reasons on employment episodes (= the 5 permanent-out statuses). */
export const TERMINAL_EXIT_REASONS: readonly string[] = EMPLOYEE_INACTIVE_STATUSES

/**
 * The one terminal reason that represents ZERO service (owner ruling
 * 2026-08-13): a back-out accepted the job but never reported for duty. Their
 * episode's date span is paperwork lag (opened at hiring, closed when the
 * back-out was filed — median 8 days on prod), not time served. Consequences,
 * each keying on this constant via isNeverStartedExit():
 *   • tenure-at-exit is null (lib/experience/flow.ts lostRows) — out of the
 *     exit-timing median, the early-attrition ratio and the `?tenure=` drills;
 *   • out of the boomerang populations (never a "leaver who came back");
 *   • out of the undated-exit backfill worklist (no start date exists to find);
 *   • experience-day sums exclude the episodes at the SQL source — migration
 *     20260813150000 (v_guard_experience_days + get_experience_snapshot).
 * Back-outs REMAIN real exits: they still count in exit totals, the Lost
 * table/KPI, lost-by-reason head-counts and the attrition trend.
 */
export const NEVER_STARTED_EXIT_REASON = 'backout'

/** True when this exit reason means the guard never actually served. */
export function isNeverStartedExit(reason: string | null | undefined): boolean {
  return reason === NEVER_STARTED_EXIT_REASON
}

/**
 * Terminal exit reasons whose episodes can meaningfully be given a start date
 * — everything except back-outs. The undated-exit backfill worklist and its
 * write actions key on THIS set: asking HR to find a back-out's start date in
 * the 201 file is asking for a date that doesn't exist (53 of the worklist's
 * 128 pending rows before this exclusion).
 */
export const DATABLE_EXIT_REASONS: readonly string[] =
  TERMINAL_EXIT_REASONS.filter(r => !isNeverStartedExit(r))

/**
 * "Experience at risk" statuses — guards not permanently out but off-post
 * (the 8 leave types + AWOL-unverified/confirmed + under-investigation + suspended).
 * Their experience could walk next. Reuses EMPLOYEE_OUT_STATUSES (the canonical
 * off-post set) so the tile stays in sync with the rest of the app.
 */
export const OUT_STATUSES_AT_RISK: readonly string[] = EMPLOYEE_OUT_STATUSES

/**
 * Milestone anniversaries (years of continuous service) worth flagging.
 * Must stay ASCENDING — `nextMilestone` takes the first entry greater than
 * the guard's completed years and relies on that order.
 *
 * The ladder runs to 30 because the longest-serving active guards are already
 * at 28 years; stopping at 10 (as it originally did) meant a 21-year veteran
 * saw no "next milestone" on their portal card and could never earn another
 * certificate. Every entry here needs a matching row in MILESTONE_TIERS
 * (app/dashboard/admin/human-resources/experience/tiers.ts) for its badge and
 * label — tiers.test.ts fails if the two drift apart.
 */
export const MILESTONE_YEARS: readonly number[] = [1, 5, 10, 15, 20, 25, 30] as const

/** Composite identity of one milestone award (matches the DB unique key). */
export const milestoneAwardKey = (employeeId: string, milestoneYears: number, anniversaryDate: string) =>
  `${employeeId}|${milestoneYears}|${anniversaryDate}`

/** Max items per bulk award-lifecycle server-action call (awards/actions.ts).
 *  Client-safe home so AwardsWorklistClient ('use client') can import it
 *  without pulling the 'use server' actions module into the client bundle. */
export const AWARDS_MAX_BATCH = 500

/** Hide "+N.N outside" style readouts below this (avoids a "+0.0" render). */
export const OUTSIDE_YEARS_DISPLAY_MIN = 0.05

/**
 * Movement smaller than this reads as no movement at all. Matches the display
 * threshold `signedYears` / `netTone` use on the tiles, so a figure a KPI
 * renders as "0.0 yrs" is never labelled a gain or a loss in an export either.
 * Shared by every producer that has to name a direction in words because the
 * signed number itself can't be written into a CSV cell — see
 * `lib/experience/trend-export.ts` and `lib/experience/stock-decomposition.ts`.
 */
export const FLAT_YEARS = 0.05

/**
 * Day range [minDays, maxDays) for a band, for server-side facet predicates on
 * an integer day column. `maxDays: null` = open-ended (10y+). `unknown` has no
 * day range (filter on has_usable_start = false instead). Bounds are fractional
 * (365.25/yr) and compared numerically against the int column — no rounding.
 */
export function bandDayRange(band: ExperienceBand): { minDays: number; maxDays: number | null } | null {
  switch (band) {
    case '<1y':   return { minDays: 0, maxDays: 1 * DAYS_PER_YEAR }
    case '1-3y':  return { minDays: 1 * DAYS_PER_YEAR, maxDays: 3 * DAYS_PER_YEAR }
    case '3-5y':  return { minDays: 3 * DAYS_PER_YEAR, maxDays: 5 * DAYS_PER_YEAR }
    case '5-10y': return { minDays: 5 * DAYS_PER_YEAR, maxDays: 10 * DAYS_PER_YEAR }
    case '10y+':  return { minDays: 10 * DAYS_PER_YEAR, maxDays: null }
    case 'unknown': return null
  }
}

/**
 * System milestone: the whole exit history was encoded in May 2026, in one
 * `xls_import` pass. Exits whose real date was recoverable kept it (those
 * populate every month before May '26); the rest were stamped with the
 * import's run date — see EXIT_BACKFILL_DATE. Not derivable from the data
 * itself, hence the constant.
 */
export const EXIT_TRACKING_START_MONTH = '2026-05'

/**
 * The one-time 2026-05-27 bulk-close day. 4,467 episodes whose real exit date
 * was NOT recoverable were stamped with this `end_date` — it is a placeholder,
 * not an event. Treat these as "exit date unknown" everywhere a date is
 * meaningful: they are excluded from the date-bucketed Experience surfaces
 * (see lib/experience/load.ts) and from as-of-a-past-date roster
 * reconstruction (see get_experience_snapshot()).
 */
export const EXIT_BACKFILL_DATE = '2026-05-27'

/**
 * `employee_employment_episodes.source` of the bulk import above. Pinning the
 * source as well as the date keeps a genuine exit that someone later backdates
 * to 2026-05-27 out of the exclusion. (Verified 2026-07-27: every one of the
 * 4,467 episodes ending on that date is `xls_import`, and `source` is never
 * NULL, so date+source is exact today and safe as data grows.)
 */
export const EXIT_BACKFILL_SOURCE = 'xls_import'

/**
 * True when a terminal episode carries the bulk-close PLACEHOLDER end_date
 * rather than a real exit date. Such an exit really happened — we just can't
 * place it in time, so it must never land in a month bucket.
 *
 * SQL twin: `public.is_undated_exit(end_date, source)` (migration
 * 20260727170000_undated_exit_single_source.sql), used by
 * get_experience_snapshot(). The two are held in sync by
 * undated-exit-parity.test.ts — change one and that test fails.
 */
export function isUndatedExit(ep: { end_date: string | null; source?: string | null }): boolean {
  return ep.end_date === EXIT_BACKFILL_DATE && ep.source === EXIT_BACKFILL_SOURCE
}

/**
 * Date-only form, for consumers that carry an exit DATE but not the episode's
 * source (e.g. the already-projected LostRow in recalibrate.ts). Slightly
 * broader than isUndatedExit: it would also drop a genuine exit backdated to
 * the import's run date. Prefer isUndatedExit whenever `source` is in hand.
 */
export function isUndatedExitDate(exitDate: string | null): boolean {
  return exitDate === EXIT_BACKFILL_DATE
}

/**
 * PostgREST `.or()` filter that KEEPS every episode except the bulk-close
 * placeholders — "date isn't the placeholder OR source isn't the import".
 * Single definition so the loader's exclusion and its companion count query
 * can never disagree about what they're excluding.
 */
export const NOT_UNDATED_EXIT_OR_FILTER =
  `end_date.neq.${EXIT_BACKFILL_DATE},source.neq.${EXIT_BACKFILL_SOURCE}`

/**
 * Human labels for terminal exit reasons (drill tables, CSV, PDF, anomaly
 * subtext). Keys are the canonical episode `exit_reason` values
 * (= the 5 permanent-out statuses).
 */
export const EXIT_REASON_LABELS: Record<string, string> = {
  resigned: 'Resigned',
  dismissed: 'Dismissed',
  backout: 'Back-out',
  awol_permanent: 'AWOL (Permanent)', // matches lib/employee-status-pill.ts casing
  deceased: 'Deceased',
}

export function exitReasonLabel(reason: string): string {
  return EXIT_REASON_LABELS[reason] ?? reason
}

// Exit SUB-reason labels (pay/distance/…): the canonical source lives with
// the movement taxonomy (lib/movements/labels.ts — also client-safe and
// dependency-free); re-exported here so experience surfaces import their
// exit vocabulary from one module.
export { EXIT_SUB_REASON_LABEL, exitSubReasonLabel } from '@/lib/movements/labels'

/**
 * Pretty band labels (chart ticks, legends, facets). The detachments-map
 * lens overrides `unknown` → "No crew" (site-level semantic).
 */
export const BAND_LABELS: Record<ExperienceBand, string> = {
  '<1y': '< 1 yr',
  '1-3y': '1–3 yrs',
  '3-5y': '3–5 yrs',
  '5-10y': '5–10 yrs',
  '10y+': '10+ yrs',
  unknown: 'Unknown',
}

/** Band colors: single-hue sequential green ramp (light = least tenure,
 *  dark = most — magnitude, not alarm; "new" isn't "bad"). Monotonic
 *  lightness (dataviz sequential rule; adjacent-green CVD separation is in
 *  the 8–12 floor band, legal because every consumer pairs the color with a
 *  labeled legend). `unknown` = slate-400 — slate-300's lightness (~0.85) is
 *  nearly identical to green-300's (~0.87), a deutan grey/pale-green
 *  confusion the palette validator surfaced. Used by the placement map
 *  crew-experience mode, Guard Fit, the detachments-map Experience lens, and
 *  chart legends. */
export const BAND_COLORS: Record<ExperienceBand, string> = {
  '<1y':   '#86efac', // green-300 — newest
  '1-3y':  '#4ade80', // green-400
  '3-5y':  '#22c55e', // green-500
  '5-10y': '#16a34a', // green-600
  '10y+':  '#15803d', // green-700 — most seasoned
  'unknown': '#94a3b8', // slate-400 — data gap, not a band
}
