// NBSP (U+00A0) below is deliberate — the shared format.ts helpers join a
// number to its unit with a non-breaking space so it cannot wrap onto its
// own line; do not 'clean' these expectations back to a plain space.
import { describe, it, expect } from 'vitest'
import { buildSummary, summaryToMarkdown } from './summary'
import { NBSP } from './format'
import { DEFAULT_TARGETS } from './targets'
import type { UirStatsResult } from './types'

const base: UirStatsResult = {
  meta: { from: '2026-05-01', to: '2026-09-02', basis: 'incident', by: 'month', generated_at: '2026-09-03T10:00:00Z', row_count: 8337 },
  kpis: {
    total: 8337, pending: 262, for_revision: 0, approved: 7947, rejected: 128, decided: 8075,
    guards: 158, sites: 110, pending_over_7d: 52, oldest_pending_days: 26.4,
    turnaround_p50_h: 24.6, turnaround_p90_h: 189.5, within_24h: 4680,
    with_photo: 6204, with_gps: 7961,
    agency_notified: 3080, red_blue: 2608, red_blue_agency: 1591,
  },
  status_split: { pending: 262, for_revision: 0, approved: 7947, rejected: 128 },
  // Stand-ins for the two collapsed-section headlines. buildSummary does not read them,
  // but the fixture is a full UirStatsResult, so they are part of the contract:
  // sa_count == by_sa.length and hour_counts == heatmapGrid(hour_dow).hourTotals.
  headlines: { sa_count: 0, hour_counts: Array<number>(24).fill(0) },
  guard_days: { days: 4300, ge2: 3700 },
  series_status: [
    { bucket: '2026-05-01', status: 'approved', n: 504 }, { bucket: '2026-06-01', status: 'approved', n: 1231 },
    { bucket: '2026-07-01', status: 'approved', n: 2294 }, { bucket: '2026-08-01', status: 'approved', n: 3823 },
  ],
  series_risk: [], series_type: [], series_area: [], series_client: [],
  type_totals: [
    { type: 'Other Information', risk: 'green', n: 1894 },
    { type: 'Defective Equipment / Security Hardware', risk: 'orange', n: 661 },
    { type: 'Security Policy Violations', risk: 'red', n: 526 },
  ],
  top_sites: [],
  backlog_age: { lt1d: 81, d1_3: 43, d3_7: 86, gt7: 52 },
  turnaround: { buckets: [] },
  daily: [], pareto: [], by_area_city: [], by_region_pc: [], sites: [], repeat_issues: [], controllable_by_type: [], dow: [],
  hour_dow: [],
  quality: { total: 0, agency_notified: 0, with_photo: 0, with_gps: 0, filed_within_2h: 0, red_blue: 0, red_blue_agency: 0 },
  markers: { go_lives: [] },
  backlog: { waterfall: { opening: 137, new: 4040, approved: 3894, rejected: 77, closing: 206, other: 0 }, per_day: [] },
  rejection_reasons: [],
  by_sa: [],
  by_reviewer: [],
  guards: { most_filed: [], most_rejected: [], below_2: [] },
  data_quality: { total: 8337, no_risk: 45, no_gps: 393, gps_measured: 6325, gps_far: 1393, late_gt24h: 962,
    future_incident: 213, unlinked_mcdo_sites: 69, unlinked_mcdo_uirs: 0, sites_without_sa: 140, pending_without_sa: 0 },
  streaks: [],
}

describe('buildSummary', () => {
  it('produces the five lines with the headline numbers', () => {
    const lines = buildSummary(base, null)
    expect(lines).toHaveLength(6)
    expect(lines[0]).toContain('8,337 UIRs')
    expect(lines[0]).toContain('158 guards')
    expect(lines[0]).toContain('110 sites')
    expect(lines[1]).toContain(`98.4${NBSP}% approved`)
    expect(lines[1]).toContain(`24.6${NBSP}h`)
    expect(lines[2]).toContain('262 pending')
    expect(lines[2]).toContain('52 older than a week')
    expect(lines[3]).toContain(`Other Information (23${NBSP}%)`)
    expect(lines[4]).toContain('1.94 UIRs per guard-day')
    expect(lines[4]).toContain(`86${NBSP}% of guard-days`)
  })
  it('adds the change against the previous period when given', () => {
    const prev = { ...base, kpis: { ...base.kpis, total: 4820, approved: 4600, decided: 4700 } }
    const lines = buildSummary(base, prev)
    expect(lines[0]).toContain(`up 73${NBSP}% on the previous period`)
  })
  it('handles an empty result without dividing by zero', () => {
    const empty = { ...base, kpis: { ...base.kpis, total: 0, approved: 0, decided: 0, pending: 0, guards: 0, sites: 0, guard_days: 0, guard_days_ge2: 0, turnaround_p50_h: null, turnaround_p90_h: null }, type_totals: [] }
    const lines = buildSummary(empty, null)
    expect(lines[0]).toContain('0 UIRs')
    expect(lines.join(' ')).not.toContain('NaN')
  })
  it('sixth line says comparison is off when there is no previous window', () => {
    const lines = buildSummary(base, null)
    expect(lines).toHaveLength(6)
    expect(lines[5]).toContain('Comparison is off')
  })

  it('keeps the UIRs acronym intact in the sixth line', () => {
    // A plain toLowerCase() rendered "uirs per guard-day" on the live summary card.
    const prev = { ...base, kpis: { ...base.kpis, total: 4820, approved: 4600, decided: 4700 } }
    const line = buildSummary(base, prev, DEFAULT_TARGETS)[5]
    expect(line).not.toContain('uirs')
    if (line.includes('short of target')) expect(line).toContain('UIRs per guard-day')
  })

  it('sixth line counts what improved and what is short of target', () => {
    const prev = { ...base, kpis: { ...base.kpis, total: 4820, approved: 4600, decided: 4700 } }
    const lines = buildSummary(base, prev, DEFAULT_TARGETS)
    expect(lines).toHaveLength(6)
    expect(lines[5]).toMatch(/\d+ of 8 headline figures improved/)
    // base has within_24h 4,680 of 8,075 decided = 58 %, under the 80 % default.
    expect(lines[5]).toContain('short of target on')
  })
})

describe('summaryToMarkdown', () => {
  it('renders a heading, the period and bullets', () => {
    const md = summaryToMarkdown(base, null)
    expect(md.startsWith('# UIR Statistics — 1 May 2026 to 2 Sep 2026')).toBe(true)
    expect(md).toContain('\n- 8,337 UIRs')
  })
})
