// Client-safe types for the Deployment Statistics read layer. No server
// imports here — this file is imported by client chart components as well
// as the server loader.

export type StatSource = 'sheet' | 'app' | 'manual'

/** One row of `public.deployment_stat_daily`. `day` is a bare 'YYYY-MM-DD'
 *  string (noon-UTC anchored per the repo's PHT date-arithmetic invariant —
 *  see lib/datetime/pht.ts). */
export type StatRow = {
  day: string
  metric_key: string
  dim: string
  value: number
  source: StatSource
  /** The portion of `value` spread from a weekly roster import (shown as ≈).
   *  0 or undefined = the value is exact. `loadStats` always sets it (0 on a
   *  database that predates the `estimated` column); hand-built rows may omit it. */
  estimated?: number
}

/** One row of `public.deployment_stat_import_state`: whether a weekly roster
 *  import has covered `day` yet, written by the same rollup call that wrote the
 *  day's numbers. snake_case like StatRow (it is the table's own shape). */
export type ImportStateRow = {
  day: string
  /** true = no roster import has covered this day yet (its numbers may still change). */
  awaiting: boolean
  /** The import run (its PHT date) that covers this day; null while awaiting. */
  run_day: string | null
  /** First day of that run's window (the days its changes were spread over). */
  window_start: string | null
  /** Status changes / returns to duty that run filed. */
  batch_events: number | null
  batch_returns: number | null
  /** [X2] The window of the run's filed returns (ISO instants): min start / max end of the spans that count for this
   *  day's run. Null/absent while awaiting, on a database without the columns, or when the run filed none. */
  run_span_start?: string | null
  run_span_end?: string | null
  /** The covering window's END day (the day the sheet covers through; = the run day unless the runner recorded an
   *  earlier export day). A window is identified by this, not by `run_day`: two runs on one run day can have different
   *  ends, and several run days can share one end. Absent/null on a database without the column or before the day
   *  was recomputed ⇒ treat as `run_day` (today's behaviour). */
  window_end?: string | null
  /** The earliest run day under that window (`run_day` is the latest); the run days are `first_run_day … run_day`.
   *  Absent/null as for `window_end` ⇒ treat as `run_day`. */
  first_run_day?: string | null
}

/**
 * The full set of metric keys the Deployment Statistics page knows about.
 * `StatRow.metric_key` / `dim` stay plain `string` (the DB is the source of
 * truth and PR3 may add manual-entry keys the registry hasn't caught up
 * with yet) — `MetricKey` is only for the coverage registry and callers
 * that want compile-time checking against the known set.
 */
export const METRIC_KEYS = [
  'resigned',
  'dismissed',
  'awol_notice',
  'awol_cases_open_by_seq',
  'suspension',
  'under_investigation',
  'deceased',
  'warning',
  'backout',
  'movement_in',
  'movement_out',
  'status_change_unfiled',
  'loans_started',
  'loans_returned',
  'temporary_out',
  'lacking_relievers_4_1',
  'lacking_relievers_6_1',
  'gds_without_dayoff_4_1',
  'guard_balance',
  'beyond_12h',
  'unmanned_post',
  'biometric_violation',
  'accessibility_category',
  'accessibility_filed',
  'hr_applied',
  'hr_passed',
  'hr_failed',
  'hr_backout',
  'hr_referrals',
  'hr_201_in_process',
  'hr_backout_application',
  'hr_forwarded',
  'barracks_occupancy',
] as const

export type MetricKey = (typeof METRIC_KEYS)[number]

export type Granularity = 'day' | 'week' | 'month'
