// lib/deployment-stats/summary-source-status.test.ts
import { describe, expect, it } from 'vitest'
import {
  SUMMARY_STATUS_META,
  SUMMARY_STATUS_ORDER,
  isManualPair,
  manualMetricKeys,
  metricSourceStatus,
  parseSummaryStatus,
  summaryRowStatus,
  type SummarySourceStatus,
} from './summary-source-status'
import { SUMMARY_SECTIONS } from './summary-rows'
import { expandDynamicRows } from './summary-table'
import type { StatRow } from './types'

describe('isManualPair', () => {
  it('accepts scalar HR metrics on the empty dim', () => {
    expect(isManualPair('hr_applied', '')).toBe(true)
    expect(isManualPair('hr_applied', 'total')).toBe(false)
  })
  it('accepts fixed dims and rejects app-owned dims of the same metric', () => {
    expect(isManualPair('awol_notice', '2nd')).toBe(true)
    expect(isManualPair('awol_notice', '1st')).toBe(false) // app-computed dim
    expect(isManualPair('warning', 'double')).toBe(true)
    expect(isManualPair('warning', 'total')).toBe(false)
  })
  it("includes the auto-written 'total' of autoTotal metrics", () => {
    expect(isManualPair('accessibility_category', 'total')).toBe(true)
    expect(isManualPair('accessibility_category', 'a')).toBe(true)
  })
  it('accepts any dim of a free-dims metric', () => {
    expect(isManualPair('barracks_occupancy', 'Room 3')).toBe(true)
  })
  it('rejects metrics not in the Manual Entry registry', () => {
    expect(isManualPair('resigned', 'total')).toBe(false)
  })
})

describe('metricSourceStatus', () => {
  it('manual beats app for manual-enterable pairs', () => {
    expect(metricSourceStatus('hr_applied', '')).toBe('manual')
  })
  it('app when coverage has an appStart', () => {
    expect(metricSourceStatus('resigned', 'total')).toBe('app')
    expect(metricSourceStatus('biometric_violation', 'total')).toBe('app')
  })
  it('sheet_only when appStart is null and not manual', () => {
    expect(metricSourceStatus('warning', 'total')).toBe('sheet_only')
    expect(metricSourceStatus('not_a_real_metric', '')).toBe('sheet_only')
  })
})

describe('parseSummaryStatus', () => {
  it('accepts the four categories and rejects everything else', () => {
    expect(parseSummaryStatus('app')).toBe('app')
    expect(parseSummaryStatus('manual')).toBe('manual')
    expect(parseSummaryStatus('sheet_only')).toBe('sheet_only')
    expect(parseSummaryStatus('derived')).toBe('derived')
    expect(parseSummaryStatus('bogus')).toBeNull()
    expect(parseSummaryStatus(undefined)).toBeNull()
  })
})

describe('the shipped registry — every row pinned (the drift alarm)', () => {
  // If a coverage or Manual Entry registry change flips a row's badge, this
  // fails loudly and the pin gets consciously updated — never silently.
  const EXPECTED: Record<string, SummarySourceStatus> = {
    // Daily summary
    exits: 'derived', net_movement: 'derived', idof_gap: 'derived',
    lacking_relievers_headline: 'app', lacking_relievers_6_1_headline: 'app',
    temporary_out_headline: 'app',
    // Discipline
    resigned: 'app', resigned_desirable: 'app', resigned_undesirable: 'app',
    dismissed: 'app', dismissed_may_reapply: 'app', dismissed_blacklisted: 'app',
    backout: 'app', backout_interview: 'app', backout_ojt: 'app', backout_other: 'app',
    awol_1st: 'app', awol_2nd: 'manual', awol_3rd: 'manual', awol_4th: 'app',
    awol_open: 'app',
    suspension: 'app', suspension_5d: 'app', suspension_10d: 'app',
    suspension_15d: 'app', suspension_over_15d: 'app', suspension_deferred: 'app',
    under_investigation: 'app',
    warning: 'sheet_only', warning_double: 'manual', warning_triple: 'manual',
    deceased: 'app',
    // HR applicants
    hr_applied: 'manual', hr_passed: 'manual', hr_failed: 'manual',
    hr_backout: 'manual', hr_backout_application: 'manual', hr_referrals: 'manual',
    hr_201_in_process: 'manual', hr_forwarded: 'manual',
    // Depo Part 1 — Lacking relievers
    lr41: 'app', lr41_mm: 'derived', lr41_mm_up_hub: 'app', lr41_mm_eton: 'app',
    lr41_mm_accenture: 'app', lr41_mm_mcdo_ncr: 'app', lr41_mm_others: 'app',
    lr41_prov: 'derived', lr41_prov_cavite: 'app', lr41_prov_pililia: 'app',
    lr41_prov_mcdo_r3: 'app', lr41_prov_others: 'app',
    lr61: 'app', lr61_mm: 'derived', lr61_prov: 'derived',
    gds_without_dayoff: 'app',
    // Depo Part 2 — Temporary out
    to_total: 'app', to_sl: 'app', to_el: 'app', to_vl: 'app', to_ptry_mtry: 'app',
    to_int: 'app', to_ojt: 'app', to_trg: 'app', to_201: 'app', to_susp: 'app',
    to_ui: 'app', to_awol: 'app', to_other: 'app',
    // Depo Part 3 — Movement
    mv_in: 'app', mv_in_leave: 'derived', mv_in_pipeline: 'derived',
    mv_in_discipline: 'derived',
    mv_out: 'app', mv_out_leave: 'derived', mv_out_discipline: 'derived',
    mv_out_exit: 'derived', mv_net: 'derived',
    // The two sub-rows each SUM several dims, so they classify as derived —
    // the same as the mv_in_leave / mv_out_exit sub-rows above them.
    status_unfiled: 'app', status_unfiled_duty: 'derived', status_unfiled_exit: 'derived',
    // Borrowed guard loans (app only)
    loans_started: 'app', loans_returned: 'app',
    // Depo Part 4 — Guard balance
    gb_active: 'app', gb_deployed: 'app', gb_authorized: 'app', gb_gap: 'derived',
    // Operations
    b12_total: 'app', b12_client: 'app', b12_hazard: 'app', b12_le4h: 'app',
    b12_gt4h: 'app',
    unmanned_total: 'app', unmanned_partial: 'app', unmanned_filed: 'app',
    access_filed: 'app',
    access_total: 'manual', access_a: 'manual', access_b: 'manual',
    access_c: 'manual', access_d: 'manual', access_e: 'manual', access_f: 'manual',
    bio_total: 'app', bio_no_in_out: 'app', bio_excessive_io: 'app',
    bio_successive_do: 'app', bio_workday_pattern: 'app',
    bio_tardiness_mounting: 'app', bio_tardiness_official: 'app',
  }

  it('derives the pinned category for every declared row', () => {
    const actual: Record<string, SummarySourceStatus> = {}
    for (const section of SUMMARY_SECTIONS) {
      for (const row of section.rows) actual[row.id] = summaryRowStatus(row)
    }
    expect(actual).toEqual(EXPECTED)
  })

  it('pins the category counts', () => {
    const counts: Record<SummarySourceStatus, number> = { app: 0, manual: 0, sheet_only: 0, derived: 0 }
    for (const status of Object.values(EXPECTED)) counts[status]++
    expect(counts).toEqual({ app: 73, manual: 19, sheet_only: 1, derived: 17 })
  })

  it('dynamic barracks rows are manual; the All-rooms rollup is derived', () => {
    const statRows = [
      { day: '2026-08-01', metric_key: 'barracks_occupancy', dim: 'Room A', value: 3, source: 'manual' },
      { day: '2026-08-01', metric_key: 'barracks_occupancy', dim: 'Room B', value: 2, source: 'manual' },
    ] as StatRow[]
    const defs = expandDynamicRows(statRows, 'barracks_occupancy')
    const byId = Object.fromEntries(defs.map((d) => [d.id, summaryRowStatus(d)]))
    expect(byId['barracks_occupancy__all']).toBe('derived')
    expect(byId['barracks_occupancy__Room A']).toBe('manual')
    expect(byId['barracks_occupancy__Room B']).toBe('manual')
  })
})

describe('meta / helpers', () => {
  it('SUMMARY_STATUS_ORDER covers every status exactly once', () => {
    expect([...SUMMARY_STATUS_ORDER].sort()).toEqual(Object.keys(SUMMARY_STATUS_META).sort())
  })
  it('manualMetricKeys lists every Manual Entry metric', () => {
    expect(manualMetricKeys().sort()).toEqual([
      'accessibility_category', 'awol_notice', 'barracks_occupancy',
      'hr_201_in_process', 'hr_applied', 'hr_backout', 'hr_backout_application',
      'hr_failed', 'hr_forwarded', 'hr_passed', 'hr_referrals', 'warning',
    ])
  })
})
