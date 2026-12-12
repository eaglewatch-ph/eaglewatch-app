// KPI deltas against the previous window. `fmtDelta`'s word tuple is [good, bad]
// keyed on TONE (documented above fmtDelta) — with goodWhen 'down', ['faster','slower'].
import { fmtDelta, type Delta } from './format'
import type { CiStatsForViewerShape } from './viewer-projection'

export type KpiDeltas = {
  total: Delta | null; per_100_guard_days: Delta | null; sites: Delta | null; red_blue_share: Delta | null
  resolved_any: Delta | null; ttr_p50_d: Delta | null; within_target_share: Delta | null; emailed: Delta | null; lag_p50_d: Delta | null
  cctv_requested: Delta | null; cctv_given: Delta | null; filed_within_24h_share: Delta | null; hours_claimed: Delta | null
}
const share = (n: number, d: number) => (d ? (n / d) * 100 : 0)

/**
 * fmtDelta renders an absolute difference. For a raw count the meaningful delta
 * is the percentage change, so feed the change itself against a zero baseline
 * (plan bug fix — see AMENDMENTS Ruling 1; used for `total` only, every other
 * field below keeps its plan-specified call unchanged).
 */
function pctChangeDelta(cur: number, prev: number, goodWhen: 'up' | 'down'): Delta | null {
  if (!prev) return null
  return fmtDelta(Math.round(((cur - prev) / prev) * 100), 0, { goodWhen, unit: '%' })
}

// Typed against the PROJECTED shape (a superset of CiStatsResult: the admin-only
// delivery fields are optional), so both the dashboard and the export route can
// pass what they hold. Reads only `kpis`, none of which is redacted.
export function kpiDeltas(cur: CiStatsForViewerShape, prev: CiStatsForViewerShape | null): KpiDeltas {
  const none: KpiDeltas = { total: null, per_100_guard_days: null, sites: null, red_blue_share: null, resolved_any: null, ttr_p50_d: null, within_target_share: null, emailed: null, lag_p50_d: null, cctv_requested: null, cctv_given: null, filed_within_24h_share: null, hours_claimed: null }
  if (!prev) return none
  const k = cur.kpis, p = prev.kpis
  return {
    total: pctChangeDelta(k.total, p.total, 'down'),
    // guard_days is its own top-level key since 20260909120000 (design D9), so both
    // windows must have carried it here -- the caller waits for it before building deltas.
    per_100_guard_days: cur.guard_days.days && prev.guard_days.days
      ? fmtDelta((k.total / cur.guard_days.days) * 100, (p.total / prev.guard_days.days) * 100, { goodWhen: 'down', unit: '', decimals: 1 })
      : null,
    sites: fmtDelta(k.sites, p.sites, { goodWhen: 'down', unit: '' }),
    red_blue_share: fmtDelta(share(k.red_blue, k.total), share(p.red_blue, p.total), { goodWhen: 'down', unit: 'pts' }),
    resolved_any: fmtDelta(k.resolved_any, p.resolved_any, { goodWhen: 'up', unit: '' }),
    ttr_p50_d: k.ttr_p50_d != null && p.ttr_p50_d != null ? fmtDelta(k.ttr_p50_d, p.ttr_p50_d, { goodWhen: 'down', unit: 'd', word: ['faster', 'slower'], decimals: 1 }) : null,
    within_target_share: fmtDelta(share(k.within_target, k.resolved_n), share(p.within_target, p.resolved_n), { goodWhen: 'up', unit: 'pts' }),
    emailed: fmtDelta(k.emailed, p.emailed, { goodWhen: 'up', unit: '' }),
    lag_p50_d: k.lag_p50_d != null && p.lag_p50_d != null ? fmtDelta(k.lag_p50_d, p.lag_p50_d, { goodWhen: 'down', unit: 'd', word: ['faster', 'slower'], decimals: 1 }) : null,
    cctv_requested: fmtDelta(k.cctv_requested, p.cctv_requested, { goodWhen: 'down', unit: '' }),
    cctv_given: fmtDelta(k.cctv_given, p.cctv_given, { goodWhen: 'up', unit: '' }),
    filed_within_24h_share: fmtDelta(share(k.filed_within_24h, k.total), share(p.filed_within_24h, p.total), { goodWhen: 'up', unit: 'pts' }),
    hours_claimed: fmtDelta(k.hours_claimed, p.hours_claimed, { goodWhen: 'down', unit: 'h', decimals: 0 }),
  }
}
