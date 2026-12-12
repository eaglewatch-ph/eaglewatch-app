import { describe, it, expect } from 'vitest'
import { kpiDeltas } from './deltas'
import { DEFAULT_TARGETS } from './targets'
import type { UirStatsResult, UirStatsKpis } from './types'

function kpis(over: Partial<UirStatsKpis> = {}): UirStatsKpis {
  return {
    total: 100, pending: 10, for_revision: 0, approved: 80, rejected: 10, decided: 90,
    guards: 20, sites: 5, pending_over_7d: 2, oldest_pending_days: 9,
    turnaround_p50_h: 5, turnaround_p90_h: 20, within_24h: 72,
    with_photo: 90, with_gps: 95,
    agency_notified: 40, red_blue: 20, red_blue_agency: 18, ...over,
  }
}
// guard_days is its own top-level key since 20260909110000 (design D9) — it left kpis
// so the shell tier can ask for kpis without paying for the guard-day join.
function result(k: UirStatsKpis, gd: { days: number; ge2: number } = { days: 50, ge2: 25 }): UirStatsResult {
  return { kpis: k, guard_days: gd } as unknown as UirStatsResult
}

describe('kpiDeltas', () => {
  it('is empty without a previous window', () => {
    expect(kpiDeltas(result(kpis()), null, DEFAULT_TARGETS)).toEqual([])
  })

  it('returns one row per headline KPI', () => {
    const rows = kpiDeltas(result(kpis()), result(kpis({ total: 50 })), DEFAULT_TARGETS)
    expect(rows.map((r) => r.key)).toEqual([
      'total', 'per_guard_day', 'ge2', 'pending', 'approval_rate', 'turnaround_p50', 'within_24h', 'photo_rate',
    ])
  })

  it('marks a drop in pending as good and a drop in approval rate as bad', () => {
    const rows = kpiDeltas(result(kpis()), result(kpis({ pending: 40, approved: 90, decided: 90 })), DEFAULT_TARGETS)
    expect(rows.find((r) => r.key === 'pending')?.delta?.tone).toBe('good')
    expect(rows.find((r) => r.key === 'approval_rate')?.delta?.tone).toBe('bad')
  })

  it('reports a faster median turnaround as "faster", not "fewer"', () => {
    const rows = kpiDeltas(result(kpis({ turnaround_p50_h: 3 })), result(kpis({ turnaround_p50_h: 9 })), DEFAULT_TARGETS)
    expect(rows.find((r) => r.key === 'turnaround_p50')?.delta?.text).toContain('faster')
  })

  it('flags the rows that are under target', () => {
    const rows = kpiDeltas(result(kpis({ within_24h: 9, decided: 90 })), result(kpis()), DEFAULT_TARGETS)
    expect(rows.find((r) => r.key === 'within_24h')?.underTarget).toBe(true)
    expect(rows.find((r) => r.key === 'total')?.underTarget).toBe(false)
  })

  it('survives a zero denominator without producing NaN', () => {
    const zero = { days: 0, ge2: 0 }
    const rows = kpiDeltas(result(kpis({ decided: 0 }), zero), result(kpis({ decided: 0 }), zero), DEFAULT_TARGETS)
    for (const r of rows) expect(Number.isNaN(r.current)).toBe(false)
  })
})
