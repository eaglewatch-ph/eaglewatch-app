// lib/uir-stats/types.ts
// Shape of public.uir_stats(p) output (migration 20260903120000) and the scope
// passed into it. Keep in lockstep with the SQL; the JSON keys are the contract
// the export also publishes.
//
// Since 20260909110000 a caller may ask for a subset (p.keys), so a consumer that is
// handed a tier's partial result works with Partial<UirStatsResult> -- see
// lib/uir-stats/keys.ts for which keys each part of the page needs, and
// lib/stats/tiered-store.ts for the merge. The keys themselves never change shape:
// a key is either fully built or absent, never half-populated and never null.

export const UIR_STATUSES = ['pending', 'for_revision', 'approved', 'rejected'] as const
export type UirStatus = (typeof UIR_STATUSES)[number]

export const RISK_KEYS = ['blue', 'red', 'orange', 'green', 'none'] as const
export type RiskKey = (typeof RISK_KEYS)[number]

export type GroupBy = 'day' | 'week' | 'month'
export type Basis = 'incident' | 'submitted' | 'decided'

/** null = unscoped (admin). Arrays = the viewer's accessible ids (SA). */
export type StatsScope = { storeIds: string[] | null; detachmentIds: string[] | null }

export type UirStatsKpis = {
  total: number
  pending: number
  for_revision: number
  approved: number
  rejected: number
  decided: number
  guards: number
  sites: number
  pending_over_7d: number
  oldest_pending_days: number
  turnaround_p50_h: number | null
  turnaround_p90_h: number | null
  within_24h: number
  with_photo: number
  with_gps: number
  agency_notified: number
  red_blue: number
  red_blue_agency: number
}

export type TurnaroundBucketKey = 'lt4h' | 'h4_24' | 'd1_3' | 'd3_7' | 'gt7d'

/** One row of uir_stats.sites — every site in the filter (PR2). */
export type SiteRow = {
  detachment_id: string | null
  site: string
  client: string | null
  area: string | null
  city: string | null
  n: number
  red_blue: number
  rejected: number
  decided: number
  approved: number
  with_photo: number
  /** UIRs the filing guard flagged as NOT guard-controllable (the store's side). */
  store_side: number
  /** Blue 4 · Red 3 · Orange 2 · Green 1, summed. Divide by guard_days for the ranking. */
  weighted: number
  median_h: number | null
  /** Guard-days at this site (one per guard per PHT day with a live start sound-off or confirmed attendance — v_uir_guard_attendance). */
  guard_days: number
  /** Distinct guards who sounded off at this site in the period (quadrant dot size). */
  guards: number
}

export type UirStatsWhereWhen = {
  /** Every PHT day in range, zero days included. n on the basis day; gd = guard-days that day. */
  daily: { day: string; n: number; gd: number; avg7: number }[]
  pareto: { type: string | null; risk: RiskKey; n: number; cum_share: number }[]
  by_area_city: { area: string; city: string; detachment_id: string | null; site: string; n: number; red_blue: number; rejected: number }[]
  /** McDonald's rows only; region/pc null = "no store record linked". */
  by_region_pc: { region: string | null; pc: string | null; n: number; red_blue: number; rejected: number; sites: number }[]
  sites: SiteRow[]
  repeat_issues: { detachment_id: string; site: string; type: string; risk: RiskKey; n: number; first: string; last: string; span_days: number }[]
  controllable_by_type: { type: string | null; risk: RiskKey; guard: number; store: number; unknown: number }[]
  /** ISO weekday 1 (Mon) .. 7 (Sun), always seven rows. */
  dow: { dow: number; n: number; guard_days: number }[]
  /** Non-zero cells only. */
  hour_dow: { dow: number; hour: number; n: number }[]
  quality: { total: number; agency_notified: number; with_photo: number; with_gps: number; filed_within_2h: number; red_blue: number; red_blue_agency: number }
  markers: { go_lives: { day: string; site: string; detachment_id: string }[] }
}

/** One guard row on a leaderboard. `guard` / `guard_code` are null when RLS hides the employee. */
export type GuardRow = {
  guard_id: string
  guard_code: string | null
  guard: string | null
  site: string | null
  n: number
  rejected: number
  with_photo: number
  guard_days: number
  /** UIRs per guard-day; null when the guard has no guard-day in range. */
  per_duty_day: number | null
}

/** One Security Assistant row. `sa_id` is null for the "No SA on record" bucket. */
export type SaRow = {
  sa_id: string | null
  sa: string
  n: number
  pending: number
  approved: number
  rejected: number
  decided: number
  within_24h: number
  sites: number
  median_h: number | null
  guard_days: number
  guard_days_ge2: number
}

export type UirStatsPipeline = {
  backlog: {
    /** `other` is the residual a for_revision row carrying a reviewed_at would create. 0 today. */
    waterfall: { opening: number; new: number; approved: number; rejected: number; closing: number; other: number }
    /** Pending at end of each PHT day in range. Ignores the status chips by design. */
    per_day: { day: string; pending: number }[]
    /** No `age` here: PR1's top-level `backlog_age` already carries the pending age
     *  buckets, from `inp`. BacklogAgeCard reads that one. */
  }
  /** Keyword groups; always sums to kpis.rejected because blanks get their own group. */
  rejection_reasons: { group: string; n: number }[]
  by_sa: SaRow[]
  /** Admin only — an empty array unless the caller set include_reviewers. */
  by_reviewer: { reviewer_id: string; reviewer: string | null; decided: number; approved: number; rejected: number; within_24h: number; median_h: number | null }[]
  guards: { most_filed: GuardRow[]; most_rejected: GuardRow[]; below_2: GuardRow[] }
  data_quality: {
    total: number
    no_risk: number
    no_gps: number
    /** UIRs with GPS whose site has rooftop-grade coordinates — the denominator for gps_far. */
    gps_measured: number
    gps_far: number
    late_gt24h: number
    future_incident: number
    unlinked_mcdo_sites: number
    unlinked_mcdo_uirs: number
    sites_without_sa: number
    pending_without_sa: number
  }
  /** Repeat issues present in each of the three most recent buckets. Empty under three buckets. */
  streaks: { detachment_id: string; site: string; type: string; n: number }[]
}

export type UirStatsResult = {
  meta: {
    from: string
    to: string
    basis: Basis
    by: GroupBy
    generated_at: string
    row_count: number
  }
  kpis: UirStatsKpis
  status_split: Record<UirStatus, number>
  /**
   * Single-row stand-ins for the two collapsed-section headlines that would otherwise
   * hold a whole grouped key above the fold — <Section> renders its `headline` while
   * collapsed, so both are read on every request. Both come off the same `agg` pass as
   * `kpis`, and the SQL asserts they equal the keys they replace
   * (20260909100000_uir_stats_headline_scalars.sql).
   */
  headlines: {
    /** == by_sa.length, null-SA group included, the way the `people` headline counts it. */
    sa_count: number
    /** 24 entries, index = PHT hour: heatmapGrid(hour_dow).hourTotals. */
    hour_counts: number[]
  }
  /**
   * Guard-days, its own key rather than two fields of `kpis` (20260909110000, design D9).
   * It is the one figure whose cost scales with the DATE WINDOW instead of the incident
   * count -- 34 % of UIR's shell tier and 67 % of CI's -- so the shell asks for `kpis`
   * without it and the three consumers that need it (SummaryCard, NotableChanges, the
   * "Guards filing >= 2 a day" tile) show a placeholder until the second call lands.
   */
  guard_days: {
    /** One per (guard, PHT date) with a live start sound-off or confirmed attendance (v_uir_guard_attendance) in the filter. */
    days: number
    /** Of those, the ones on which that guard filed two or more UIRs. */
    ge2: number
  }
  series_status: { bucket: string; status: UirStatus; n: number }[]
  series_risk: { bucket: string; risk: RiskKey; n: number }[]
  /** top 10 types by total plus '__other'; risk is the type's code */
  series_type: { bucket: string; type: string; risk: RiskKey; n: number }[]
  series_area: { bucket: string; area: string; n: number }[]
  /** `client` is `coalesce(client_name, 'Unknown')` — a NAME, which is what the legend
   *  shows and what orders the stack. `client_id` is the value the `client` filter takes
   *  (a uuid), null for a report with no site; lib/uir-stats/period-bars.ts withdraws the
   *  drill for any name that does not resolve to exactly one id. */
  series_client: { bucket: string; client: string; client_id: string | null; n: number }[]
  type_totals: { type: string | null; risk: RiskKey; n: number }[]
  top_sites: { detachment_id: string | null; site: string | null; n: number }[]
  backlog_age: { lt1d: number; d1_3: number; d3_7: number; gt7: number }
  turnaround: { buckets: { k: TurnaroundBucketKey; approved: number; rejected: number }[] }
} & UirStatsWhereWhen & UirStatsPipeline

export const OTHER_TYPE_KEY = '__other'
