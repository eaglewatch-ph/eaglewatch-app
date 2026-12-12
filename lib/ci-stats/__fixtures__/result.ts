// Fixed CiStatsResult for Task 5 / Task 6 tests — the mockup's numbers (plan
// Task 5 Step 1). Typed as CiStatsResult (not `as const`, no `as any`) so tsc
// catches a missing key. Every array is [], every histogram is the empty
// shape, every count not called out by the mockup is 0/null.
import type { CiStatsResult, Hist } from '../types'

const EMPTY_HIST: Hist = { counts: Array(10).fill(0), median: null, n: 0 }

export const FIXTURE: CiStatsResult = {
  meta: {
    from: '2026-04-25', to: '2026-08-30', basis: 'incident', by: 'week',
    generated_at: '2026-08-30T12:00:00+08:00', row_count: 92,
    targets: { resolve_days: 14, email_days: 2, delivery_lag_from: '2026-08-21' },
    no_site_excluded: 0,
  },
  kpis: {
    total: 92, open: 30, resolved: 1, emailed: 61, resolved_any: 62, sites: 49, sas: 6, red_blue: 68,
    resolved_n: 62, ttr_p50_d: 10.7, ttr_p90_d: 36, within_target: 34,
    lag_n: 0, lag_p50_d: null, lag_within: 0,
    filed_within_24h: 27, filing_lag_p50_h: 42,
    with_photo: 0, with_video: 0, with_gps: 0, time_spent_filled: 0, hours_claimed: 0,
    median_crit: null, median_agency: null, median_guard: null,
    serious: 0, serious_no_response: 0, guard_controllable: 0,
    cctv_requested: 43, cctv_form: 34, cctv_given: 14, cctv_outstanding: 0, given_no_form: 4,
    open_past_target: 0, open_past_30d: 15, oldest_open_days: 50, oldest_open_ref: 'INC-2026-053', oldest_open_site: 'McDo Guiguinto', median_open_age_d: 31,
  },
  guard_days: { days: 0 },
  headlines: { type_count: 0, red_n: 0, resolver_count: 0, hour_bands: [0, 0, 0, 0, 0, 0], repeat_site_count: 0 },
  stage_split: { open: 30, resolved: 1, emailed: 61 },
  series_stage: [],
  series_risk: [],
  series_type: [],
  series_type_all: [],
  series_area: [],
  series_client: [],
  type_totals: [
    { type: 'Managers Theft', risk: 'red', n: 12 },
    { type: 'Other Accident', risk: 'orange', n: 10 },
    { type: 'Lost and Found', risk: 'green', n: 10 },
  ],
  crit_hist: EMPTY_HIST, agency_hist: EMPTY_HIST, guard_hist: EMPTY_HIST,
  crit_by_period: [],
  quadrant: [],
  guard_ctrl_by_type: [],
  cctv: {
    funnel: { requested: 43, form: 34, given: 14, requested_form: 34, requested_given: 14 },
    by_type: [], by_period: [],
    lag_form_p50_d: null, lag_given_p50_d: null, unknown_dates: 0,
    outstanding: [], given_no_form: [],
  },
  resolution: {
    ttr_buckets: { lt1: 0, d1_3: 0, d3_7: 0, d7_14: 0, d14_30: 0, gt30: 0 },
    by_band: [], flow: [],
  },
  delivery: {
    status: { delivered: 58, sent: 0, delivery_delayed: 0, bounced: 0, complained: 0, failed: 0, no_record: 3 },
    resends: 0, awaiting: [], share_issued: 0, share_opened: 0, sites_without_recipient: 0,
  },
  by_area_city: [],
  by_region_pc: [],
  sites: [],
  repeat_sites: [],
  calendar: [],
  hour_bands: [0, 0, 0, 0, 0, 0],
  hour_dow: [],
  dow: [0, 0, 0, 0, 0, 0, 0],
  quality: { filed_within_24h: 0, photos: 0, video: 0, gps: 0, time_spent: 0, cctv_form_num: 0, cctv_form_den: 0, total: 0 },
  filing_lag_hist: { lt2h: 0, h2_24: 0, d1_3: 0, d3_7: 0, gt7: 0 },
  evidence_by_site: [],
  by_sa: [],
  calibration: [],
  by_resolver: [],
  effort: { hours_total: 0, by_period: [], by_type: [], median_h: null, missing: 0, suspicious: 0, missing_list: [] },
  data_quality: {
    unlinked_mcdo_sites: { sites: 0, n: 0 }, no_site: 0, time_missing: 0, time_suspicious: 0, filed_over_24h: 0, incident_after_filing: 0,
    no_photos: 0, no_video: 0, no_gps: 0, given_no_form: 0, cctv_dates_unknown: 0, open_over_30d: 0, no_delivery_record: 0, bounced_failed: 0,
    low_agency_sas: 0, sites_without_recipient: 0,
  },
}
