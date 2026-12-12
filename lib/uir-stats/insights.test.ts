import { describe, it, expect } from 'vitest'
import { buildInsights } from './insights'
import { viewParams } from './view'
import { parseUirStatsParams } from './params'
import { DEFAULT_TARGETS } from './targets'
import type { UirStatsResult } from './types'

/** The page window every case below is evaluated over: 30 days ending 14 Sep, by day. */
const WINDOW = { from: '2026-08-16', to: '2026-09-14', by: 'day' } as const

function res(over: Record<string, unknown> = {}): UirStatsResult {
  return {
    kpis: { total: 100, pending: 10, for_revision: 0, approved: 80, rejected: 10, decided: 90,
      guards: 20, sites: 5, pending_over_7d: 0, oldest_pending_days: 0,
      turnaround_p50_h: 5, turnaround_p90_h: 20, within_24h: 80,
      with_photo: 90, with_gps: 95,
      agency_notified: 40, red_blue: 20, red_blue_agency: 18 },
    guard_days: { days: 100, ge2: 50 },
    series_risk: [],
    type_totals: [],
    sites: [],
    streaks: [],
    by_sa: [],
    data_quality: { total: 100, no_risk: 0, no_gps: 0, gps_measured: 0, gps_far: 0, late_gt24h: 0,
      future_incident: 0, unlinked_mcdo_sites: 0, unlinked_mcdo_uirs: 0, sites_without_sa: 0, pending_without_sa: 0 },
    ...over,
  } as unknown as UirStatsResult
}

describe('buildInsights', () => {
  it('returns nothing at all when there is no previous window', () => {
    expect(buildInsights(res({ series_risk: [{ bucket: '2026-08', risk: 'blue', n: 3 }] }), null, DEFAULT_TARGETS, WINDOW)).toEqual([])
  })

  it('blue: fires on a Code Blue, silent without one', () => {
    const withBlue = buildInsights(res({ series_risk: [{ bucket: '2026-08', risk: 'blue', n: 3 }] }), res(), DEFAULT_TARGETS, WINDOW)
    expect(withBlue.some((i) => i.kind === 'blue')).toBe(true)
    const withoutBlue = buildInsights(res({ series_risk: [{ bucket: '2026-08', risk: 'red', n: 3 }] }), res(), DEFAULT_TARGETS, WINDOW)
    expect(withoutBlue.some((i) => i.kind === 'blue')).toBe(false)
  })

  it('spike: fires at 2x on a base of 10, silent at 2x on a base of 9', () => {
    const big = buildInsights(
      res({ type_totals: [{ type: 'CCTV', risk: 'red', n: 20 }] }),
      res({ type_totals: [{ type: 'CCTV', risk: 'red', n: 10 }] }), DEFAULT_TARGETS, WINDOW)
    expect(big.some((i) => i.kind === 'spike')).toBe(true)
    const small = buildInsights(
      res({ type_totals: [{ type: 'CCTV', risk: 'red', n: 18 }] }),
      res({ type_totals: [{ type: 'CCTV', risk: 'red', n: 9 }] }), DEFAULT_TARGETS, WINDOW)
    expect(small.some((i) => i.kind === 'spike')).toBe(false)
  })

  it('streak: fires on a streak row, silent on an empty streaks array', () => {
    const on = buildInsights(res({ streaks: [{ detachment_id: 'd1', site: 'McDo Camarin', type: 'CCTV', n: 9 }] }), res(), DEFAULT_TARGETS, WINDOW)
    expect(on.some((i) => i.kind === 'streak')).toBe(true)
    expect(buildInsights(res(), res(), DEFAULT_TARGETS, WINDOW).some((i) => i.kind === 'streak')).toBe(false)
  })

  it('backlog: fires when an SA is over the pending target, silent at the target', () => {
    const over = buildInsights(res({ by_sa: [{ sa_id: 's1', sa: 'Cruz', n: 60, pending: 51 }] }), res(), DEFAULT_TARGETS, WINDOW)
    expect(over.some((i) => i.kind === 'backlog')).toBe(true)
    const at = buildInsights(res({ by_sa: [{ sa_id: 's1', sa: 'Cruz', n: 60, pending: 50 }] }), res(), DEFAULT_TARGETS, WINDOW)
    expect(at.some((i) => i.kind === 'backlog')).toBe(false)
  })

  it('unassigned: fires on pending at a site with no SA, silent at zero', () => {
    const on = buildInsights(res({ data_quality: { ...res().data_quality, pending_without_sa: 4, sites_without_sa: 2 } }), res(), DEFAULT_TARGETS, WINDOW)
    expect(on.some((i) => i.kind === 'unassigned')).toBe(true)
    expect(buildInsights(res(), res(), DEFAULT_TARGETS, WINDOW).some((i) => i.kind === 'unassigned')).toBe(false)
  })

  // -----------------------------------------------------------------------------------
  // The two drills that lost their restriction (findings D1 and D2, 2026-09-11 review).
  // Both are measured the same way: the number the SENTENCE quotes and the cohort the
  // DRILL opens have to be the same population. These assertions are the positive
  // control — each one goes red against the drill the insight shipped with.
  it('streak: drills only the three periods it counted, not the whole window', () => {
    const cur = res({ streaks: [{ detachment_id: 'd1', site: 'McDo Camarin', type: 'CCTV', n: 9 }] })
    const [streak] = buildInsights(cur, res(), DEFAULT_TARGETS, WINDOW).filter((i) => i.kind === 'streak')
    expect(streak.drill!.card).toBe('repeat')
    expect(streak.drill!.drill.map((d) => d.key)).toEqual(['det', 'type', 'since'])
    // by=day over a window ending 14 Sep: the last three buckets are 12, 13 and 14 Sep.
    // "(9 reports)" counts those three days; the drill must not open the other 27.
    expect(streak.drill!.drill.find((d) => d.key === 'since')!.value).toBe('2026-09-12')
    const base = parseUirStatsParams(new URLSearchParams(`from=${WINDOW.from}&to=${WINDOW.to}`), WINDOW.to)
    const p = viewParams(base, { card: 'repeat', drill: streak.drill!.drill })
    expect(p.from).toBe('2026-09-12')
    expect(p.to).toBe('2026-09-14')
    expect(p.det).toBe('d1')
    expect(p.type).toEqual(['CCTV'])
  })

  it('streak: follows the page grouping, because so does the SQL that counted it', () => {
    const cur = res({ streaks: [{ detachment_id: 'd1', site: 'A', type: 'CCTV', n: 9 }] })
    const byWeek = buildInsights(cur, res(), DEFAULT_TARGETS, { ...WINDOW, by: 'week' })
      .find((i) => i.kind === 'streak')!.drill!.drill.find((d) => d.key === 'since')!.value
    expect(byWeek).toBe('2026-08-31')
    const byMonth = buildInsights(cur, res(), DEFAULT_TARGETS, { ...WINDOW, by: 'month' })
      .find((i) => i.kind === 'streak')!.drill!.drill.find((d) => d.key === 'since')!.value
    expect(byMonth).toBe('2026-07-01')
  })

  it('unassigned: keeps the "no Security Assistant" restriction its own sentence is about', () => {
    // Prod, 2026-09-14, default window: the line said "5 pending at 5 sites with no
    // Security Assistant"; status=pending alone opened 124 and status=pending + nosa
    // opens exactly 5.
    const cur = res({ data_quality: { ...res().data_quality, pending_without_sa: 5, sites_without_sa: 5 } })
    const [un] = buildInsights(cur, res(), DEFAULT_TARGETS, WINDOW).filter((i) => i.kind === 'unassigned')
    expect(un.drill!.drill.map((d) => `${d.key}=${d.value}`).sort()).toEqual(['nosa=1', 'status=pending'])
    const base = parseUirStatsParams(new URLSearchParams(`from=${WINDOW.from}&to=${WINDOW.to}`), WINDOW.to)
    const p = viewParams(base, { card: 'dq', drill: un.drill!.drill })
    expect(p.nosa).toBe(true)
    expect(p.status).toEqual(['pending'])
  })

  it('compliance: fires on a 3-point move, silent on a 2-point move', () => {
    const moved = buildInsights(res(), res({ guard_days: { days: 100, ge2: 47 } }), DEFAULT_TARGETS, WINDOW)
    expect(moved.some((i) => i.kind === 'compliance')).toBe(true)
    const still = buildInsights(res(), res({ guard_days: { days: 100, ge2: 48 } }), DEFAULT_TARGETS, WINDOW)
    expect(still.some((i) => i.kind === 'compliance')).toBe(false)
  })

  it('caps at six and keeps the severity order', () => {
    const out = buildInsights(
      res({
        series_risk: [{ bucket: '2026-08', risk: 'blue', n: 3 }],
        type_totals: [{ type: 'CCTV', risk: 'red', n: 20 }, { type: 'Theft', risk: 'red', n: 40 }],
        sites: [{ detachment_id: 'd1', site: 'A', n: 30 } as never],
        streaks: [{ detachment_id: 'd1', site: 'A', type: 'CCTV', n: 9 }],
        by_sa: [{ sa_id: 's1', sa: 'Cruz', n: 60, pending: 90 } as never],
        data_quality: { ...res().data_quality, pending_without_sa: 4, sites_without_sa: 2 },
      }),
      res({
        type_totals: [{ type: 'CCTV', risk: 'red', n: 10 }, { type: 'Theft', risk: 'red', n: 10 }],
        sites: [{ detachment_id: 'd1', site: 'A', n: 10 } as never],
        guard_days: { days: 100, ge2: 40 },
      }), DEFAULT_TARGETS, WINDOW)
    expect(out.length).toBeLessThanOrEqual(6)
    expect(out[0].kind).toBe('blue')
    const order = ['blue', 'spike', 'streak', 'backlog', 'unassigned', 'compliance']
    const idx = out.map((i) => order.indexOf(i.kind))
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })
})
