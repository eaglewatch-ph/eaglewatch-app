// lib/ci-stats/types.ts
// Output shapes of public.ci_stats / ci_stats_now / ci_stats_rows (Task 2 migration).
// Keys here MUST match the SQL's jsonb_build_object keys — the self-review at the
// end of the plan checks them by name.
export const STAGES = ['open', 'resolved', 'emailed'] as const
export type Stage = (typeof STAGES)[number]
export const RISK_KEYS = ['blue', 'red', 'orange', 'green'] as const
export type RiskKey = (typeof RISK_KEYS)[number]
export type GroupBy = 'day' | 'week' | 'month'
export type Basis = 'incident' | 'filed' | 'resolved' | 'emailed'
// 'no_form' is the quality gauge's own set — requested with no form on file. It is not
// a step of the funnel like the other four; it is the gap between two of them, which is
// why neither 'requested' (its denominator) nor 'form' (its complement) can stand in.
export const CCTV_FILTERS = ['requested', 'form', 'given', 'outstanding', 'no_form'] as const
export type CctvFilter = (typeof CCTV_FILTERS)[number]
export type CctvState = 'none' | 'requested' | 'form' | 'given'
export type CritBand = 'minor' | 'moderate' | 'serious' | 'severe'
export const BLOCKERS = ['no_photos', 'no_time_spent', 'time_spent_suspicious', 'cctv_form_missing', 'cctv_not_given', 'cctv_given_no_form', 'no_site'] as const
export type Blocker = (typeof BLOCKERS)[number]
export const OTHER_TYPE_KEY = '__other'

/** Targets read from app_settings (admin client) and passed into the RPC as p.targets. */
export type Targets = {
  resolve_days: number
  resolved_within_share: number
  email_days: number
  filed_within_24h: number
  cctv_form: number
  photo_rate: number
  time_spent: number
  delivery_lag_from: string   // YYYY-MM-DD
}
export const DEFAULT_TARGETS: Targets = {
  resolve_days: 14, resolved_within_share: 0.8, email_days: 2, filed_within_24h: 0.8, cctv_form: 1, photo_rate: 0.9, time_spent: 1, delivery_lag_from: '2026-08-21',
}

export type Hist = { counts: number[]; median: number | null; n: number }
export type Bucketed<T> = { bucket: string } & T

export type CiStatsKpis = {
  total: number; open: number; resolved: number; emailed: number; resolved_any: number; sites: number; sas: number; red_blue: number
  resolved_n: number; ttr_p50_d: number | null; ttr_p90_d: number | null; within_target: number
  lag_n: number; lag_p50_d: number | null; lag_within: number
  filed_within_24h: number; filing_lag_p50_h: number | null
  with_photo: number; with_video: number; with_gps: number; time_spent_filled: number; hours_claimed: number
  median_crit: number | null; median_agency: number | null; median_guard: number | null
  serious: number; serious_no_response: number; guard_controllable: number
  cctv_requested: number; cctv_form: number; cctv_given: number; cctv_outstanding: number; given_no_form: number
  open_past_target: number; open_past_30d: number; oldest_open_days: number; oldest_open_ref: string | null; oldest_open_site: string | null; median_open_age_d: number | null
}

export type SiteRow = { detachment_id: string | null; site: string; n: number; open: number; median_crit: number | null; oldest_open_days: number; photo_rate: number }
export type RepeatSiteRow = { detachment_id: string; site: string | null; n: number; open: number; same_type: boolean; top_type: string | null; span_days: number; last_day: string }
export type BySaRow = { sa_id: string | null; name: string | null; filed: number; open: number; lag_p50_h: number | null; over_24h: number; cctv_requested: number; form_missing: number; crit_med: number | null; agency_med: number | null; guard_med: number | null; hours: number; time_missing: number }
export type CalibrationRow = { sa_id: string | null; name: string | null; n: number; crit_med: number | null; agency_med: number | null; guard_med: number | null }
export type ByResolverRow = { user_id: string; name: string | null; resolved: number; p50_d: number | null; within_target: number; owned_now: number; last_resolved: string | null }
export type CaseRef = { id: string; ref: string | null; site: string | null; detachment_id: string | null }

export type CiStatsResult = {
  meta: { from: string; to: string; basis: Basis; by: GroupBy; generated_at: string; row_count: number; targets: { resolve_days: number; email_days: number; delivery_lag_from: string }; no_site_excluded: number }
  kpis: CiStatsKpis
  /**
   * Guard-days, its own key rather than two fields of `kpis` (20260909120000, design D9).
   * On this page it is the whole shell tier: its cost scales with the DATE WINDOW rather
   * than the incident count, and on the 90-day default that is 155 ms of a 231 ms shell
   * -- more than all 38 keys' incident work put together. The "per 100 guard-days" tile
   * and the same figure in the volume headline show a placeholder until it lands.
   */
  guard_days: { days: number }
  /**
   * Single-row stand-ins for five of the six collapsed-section headlines. <Section>
   * renders its `headline` WHILE COLLAPSED, so each was read on every request and held a
   * whole grouped key above the fold. The SQL asserts each equals the key it replaces
   * (20260909120000_ci_stats_keys.sql). `dq`'s gap count is the sixth and cannot reduce
   * (design D8) -- it arrives with its own section.
   */
  headlines: {
    /** == type_totals.length, the null-type group included. */
    type_count: number
    /** == the red sum over series_risk, which the `types` headline shows as a share. */
    red_n: number
    /** == by_resolver.length. */
    resolver_count: number
    /** 6 entries == hour_bands; the `when` headline is its argmax. */
    hour_bands: number[]
    /** == repeat_sites.length. */
    repeat_site_count: number
  }
  stage_split: Record<Stage, number>
  series_stage: Bucketed<{ stage: Stage; n: number }>[]
  series_risk: Bucketed<{ risk: RiskKey; n: number }>[]
  /** top 6 types + '__other'; risk is the type's mode code (or 'none' for other) */
  series_type: Bucketed<{ type: string; risk: RiskKey | 'none'; n: number }>[]
  series_type_all: Bucketed<{ type: string; risk: RiskKey; n: number }>[]
  series_area: Bucketed<{ area: string; n: number }>[]
  /** `client` is the display name (`coalesce(client_name, 'Unknown')`); `client_id` is what
   *  the `client` filter param takes, and is null for an incident with no site. Both, because
   *  the stack is keyed and ordered by the name a reader sees while the drill needs the uuid
   *  (migration 20260915090000). */
  series_client: Bucketed<{ client: string; client_id: string | null; n: number }>[]
  type_totals: { type: string; risk: RiskKey | 'none'; n: number }[]
  crit_hist: Hist; agency_hist: Hist; guard_hist: Hist
  crit_by_period: Bucketed<{ median: number | null; n: number }>[]
  quadrant: { id: string; ref: string | null; crit: number; agency: number; type: string | null; site: string | null; detachment_id: string | null; risk: RiskKey }[]
  guard_ctrl_by_type: { type: string; n: number; controllable: number }[]
  cctv: {
    /** `form`/`given` are independent booleans with no CHECK tying them to `requested`
     *  -- `given` in particular is NOT a subset of `form` (a recording can be handed
     *  over with no form on file, see `given_no_form` below). `requested_form` /
     *  `requested_given` are the properly-nested counts (both subsets of `requested`),
     *  added so a card can build a real funnel instead of dividing by a population its
     *  numerator isn't inside (20260909120000 follow-up). */
    funnel: { requested: number; form: number; given: number; requested_form: number; requested_given: number }
    by_type: { type: string; requested: number; form: number; given: number }[]
    by_period: Bucketed<{ requested: number; given: number }>[]
    lag_form_p50_d: number | null; lag_given_p50_d: number | null; unknown_dates: number
    outstanding: (CaseRef & { stage: Stage; requested_at: string | null; days_since: number | null; form: boolean })[]
    given_no_form: CaseRef[]
  }
  resolution: {
    ttr_buckets: { lt1: number; d1_3: number; d3_7: number; d7_14: number; d14_30: number; gt30: number }
    by_band: { band: CritBand; n: number; p50: number | null; within_target: number }[]
    flow: Bucketed<{ new: number; resolved: number; open_at_end: number }>[]
  }
  delivery: {
    status: { delivered: number; sent: number; delivery_delayed: number; bounced: number; complained: number; failed: number; no_record: number }
    resends: number
    awaiting: (CaseRef & { resolved_at: string; days: number })[]
    share_issued: number; share_opened: number; sites_without_recipient: number
  }
  by_area_city: { area: string; city: string; n: number; open: number }[]
  by_region_pc: { region: string | null; pc: string | null; n: number; open: number }[]
  sites: SiteRow[]
  repeat_sites: RepeatSiteRow[]
  calendar: { day: string; n: number }[]
  hour_bands: number[]                    // six: 00–04 … 20–24
  hour_dow: { dow: number; hour: number; n: number }[]   // dow 1 = Monday
  dow: number[]                           // seven, Monday first
  quality: { filed_within_24h: number; photos: number; video: number; gps: number; time_spent: number; cctv_form_num: number; cctv_form_den: number; total: number }
  filing_lag_hist: { lt2h: number; h2_24: number; d1_3: number; d3_7: number; gt7: number }
  evidence_by_site: { detachment_id: string | null; site: string; n: number; photo_rate: number; video_rate: number; gps_rate: number }[]
  by_sa: BySaRow[]
  calibration: CalibrationRow[]
  by_resolver: ByResolverRow[]
  effort: {
    hours_total: number; by_period: Bucketed<{ hours: number }>[]; by_type: { type: string; hours: number }[]; median_h: number | null; missing: number; suspicious: number
    /** ci_stats_rows' effort block emits no detachment_id — do not restore CaseRef here. */
    missing_list: { id: string; ref: string | null; site: string | null; sa: string | null }[]
  }
  data_quality: {
    unlinked_mcdo_sites: { sites: number; n: number }; no_site: number; time_missing: number; time_suspicious: number; filed_over_24h: number; incident_after_filing: number
    no_photos: number; no_video: number; no_gps: number; given_no_form: number; cctv_dates_unknown: number; open_over_30d: number; no_delivery_record: number; bounced_failed: number
    low_agency_sas: number; sites_without_recipient: number
  }
}

export type CiCase = {
  // `age_days` is ROUNDED to whole days by ci_stats_now — it is a display value.
  // `past_target` is computed in SQL from the EXACT age against the same
  // v_resolve_days that tiles.past_target uses, so never re-derive "is this past
  // target" from age_days: rounding makes a 14.25-day case fail `> 14` while the
  // tile counts it (Codex review 2026-09-11, finding 9).
  id: string; ref: string | null; age_days: number; past_target: boolean; criticality: number | null; risk: RiskKey; type: string | null; site: string | null; detachment_id: string | null
  owner_id: string | null; owner_name: string | null; sa_name: string | null; cctv_state: CctvState; created_at: string; blockers: Blocker[]
}
export type CiStatsNow = {
  generated_at: string
  targets: { resolve_days: number; email_days: number }
  tiles: { open: number; past_target: number; past_30d: number; oldest_days: number; oldest_ref: string | null; oldest_id: string | null; median_age_days: number; awaiting_email: number; awaiting_past_target: number; cctv_outstanding: number; cctv_no_form: number }
  owners: { user_id: string | null; name: string | null; open: number; oldest_days: number; past_target: number }[]
  age_buckets: { lt7: number; d7_14: number; d14_30: number; gt30: number }
  cases: CiCase[]
  awaiting: (CaseRef & { type: string | null; risk: RiskKey; criticality: number | null; resolved_at: string; days: number })[]
}

/** One row of ci_stats_rows (the CSV / panel shape). */
export type CiStatsRow = Record<string, unknown> & { id: string }
