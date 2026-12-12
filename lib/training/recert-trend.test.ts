// lib/training/recert-trend.test.ts
import { describe, it, expect } from 'vitest'
import {
  rateOf,
  buildComplianceSnapshotRows,
  toTrendPoints,
  computeKpiDeltas,
  shapeThroughputRows,
  monthLabel,
  type TrendPoint,
} from './recert-trend'
import type { RecertAnalytics } from './recert-analytics'

function analytics(over: Partial<RecertAnalytics> = {}): RecertAnalytics {
  return {
    kpis: { totalGuards: 10, compliant: 7, dueSoon: 1, overdue: 2, rate: 70, modulesTracked: 12 },
    byPosition: [],
    byClient: [
      { key: 'c1', label: 'McDo', totalGuards: 6, compliant: 4, dueSoon: 1, overdue: 1, rate: 66.7 },
      { key: 'c2', label: 'Planet', totalGuards: 4, compliant: 3, dueSoon: 0, overdue: 1, rate: 75 },
    ],
    byDetachment: [],
    byCurriculum: [
      { key: 'cur1', label: 'Basic', totalGuards: 10, compliant: 7, dueSoon: 1, overdue: 2, rate: 70 },
    ],
    byModule: [],
    aging: { d0_30: 1, d31_60: 1, d61_90: 0, d90_plus: 0 },
    cadenceSourceSplit: { module: 2, client: 0, detachment: 0 },
    ...over,
  }
}

describe('rateOf', () => {
  it('returns 0 when total is 0', () => expect(rateOf(0, 0)).toBe(0))
  it('rounds to one decimal', () => expect(rateOf(2, 3)).toBe(66.7))
  it('is 100 when all compliant', () => expect(rateOf(5, 5)).toBe(100))
})

describe('buildComplianceSnapshotRows', () => {
  it('emits one global + one per client + one per curriculum row', () => {
    const rows = buildComplianceSnapshotRows(analytics(), '2026-06-30')
    expect(rows).toHaveLength(1 + 2 + 1)
    const global = rows.find((r) => r.scope === 'global')!
    expect(global).toMatchObject({ day: '2026-06-30', scope_id: null, compliant: 7, due_soon: 1, overdue: 2, total: 10 })
    expect(rows.filter((r) => r.scope === 'client')).toHaveLength(2)
    const c1 = rows.find((r) => r.scope === 'client' && r.scope_id === 'c1')!
    expect(c1).toMatchObject({ compliant: 4, due_soon: 1, overdue: 1, total: 6 })
    const cur = rows.find((r) => r.scope === 'curriculum')!
    expect(cur).toMatchObject({ scope_id: 'cur1', compliant: 7, total: 10 })
  })
  it('emits only the global row when there are no cohorts', () => {
    const rows = buildComplianceSnapshotRows(analytics({ byClient: [], byCurriculum: [] }), '2026-06-30')
    expect(rows).toHaveLength(1)
    expect(rows[0].scope).toBe('global')
  })
})

describe('toTrendPoints', () => {
  it('derives rate from compliant/total', () => {
    const pts = toTrendPoints([
      { day: '2026-06-01', compliant: 5, due_soon: 1, overdue: 4, total: 10 },
      { day: '2026-06-02', compliant: 0, due_soon: 0, overdue: 0, total: 0 },
    ])
    expect(pts[0]).toMatchObject({ day: '2026-06-01', rate: 50, dueSoon: 1, overdue: 4 })
    expect(pts[1].rate).toBe(0)
  })
})

describe('computeKpiDeltas', () => {
  const pts: TrendPoint[] = [
    { day: '2026-06-01', rate: 60, compliant: 6, dueSoon: 2, overdue: 2, total: 10 },
    { day: '2026-06-15', rate: 65, compliant: 13, dueSoon: 3, overdue: 4, total: 20 },
    { day: '2026-06-29', rate: 70, compliant: 14, dueSoon: 1, overdue: 5, total: 20 },
  ]
  it('compares latest to the newest point on/before (latest - lookback)', () => {
    const d = computeKpiDeltas(pts, 28)!
    expect(d.baselineDay).toBe('2026-06-01')
    expect(d.rateDeltaPts).toBe(10)
    expect(d.compliantDelta).toBe(8)
    expect(d.dueSoonDelta).toBe(-1)
    expect(d.overdueDelta).toBe(3)
  })
  it('returns null when no baseline is old enough', () => {
    expect(computeKpiDeltas(pts, 365)).toBeNull()
  })
  it('returns null when the only baseline on/before the cutoff is the latest point (lookback 0)', () => {
    expect(computeKpiDeltas(pts, 0)).toBeNull()
  })
  it('returns null for an empty series', () => {
    expect(computeKpiDeltas([], 28)).toBeNull()
  })
})

describe('shapeThroughputRows', () => {
  it('groups by bucket, sums per source, sorts ascending, labels the month', () => {
    const rows = shapeThroughputRows([
      { bucket_key: '2026-06', bucket_start: '2026-06-01', source: 'recert', n: 3 },
      { bucket_key: '2026-05', bucket_start: '2026-05-01', source: 'initial', n: 4 },
      { bucket_key: '2026-06', bucket_start: '2026-06-01', source: 'initial', n: 2 },
      { bucket_key: '2026-06', bucket_start: '2026-06-01', source: 'retake', n: 1 },
    ])
    expect(rows.map((r) => r.bucket)).toEqual(['2026-05', '2026-06'])
    expect(rows[1]).toMatchObject({ label: "Jun '26", initial: 2, retake: 1, recert: 3 })
    expect(rows[0]).toMatchObject({ label: "May '26", initial: 4, retake: 0, recert: 0 })
  })
  it('coerces string bigint counts to numbers', () => {
    const rows = shapeThroughputRows([{ bucket_key: '2026-06', bucket_start: '2026-06-01', source: 'recert', n: '5' as unknown as number }])
    expect(rows[0].recert).toBe(5)
  })
})

describe('monthLabel', () => {
  it("formats 'YYYY-MM' as \"Mon 'YY\"", () => {
    expect(monthLabel('2026-01')).toBe("Jan '26")
    expect(monthLabel('2026-12')).toBe("Dec '26")
  })
})

describe('snapshot audiences', () => {
  it.each(['guards', 'office'] as const)('stamps every scope row as %s', (audience) => {
    const rows = buildComplianceSnapshotRows(analytics(), '2026-09-16', audience)
    expect(rows).toHaveLength(audience === 'office' ? 2 : 4)
    expect(rows.every((r) => r.audience === audience)).toBe(true)
  })
  it('defaults existing callers to guards', () => {
    expect(buildComplianceSnapshotRows(analytics(), '2026-09-16').every((r) => r.audience === 'guards')).toBe(true)
  })
})

describe('office position snapshots', () => {
  it('persists office position labels and never mixes in client scopes', () => {
    const a = analytics({ byPosition: [{ key: 'Department Manager', label: 'Department Manager', totalGuards: 3, compliant: 1, dueSoon: 1, overdue: 1, rate: 33.3 }] })
    const office = buildComplianceSnapshotRows(a, '2026-09-16', 'office')
    expect(office.find((r) => r.scope === 'position')).toMatchObject({ audience: 'office', scope_id: 'Department Manager', total: 3, compliant: 1, due_soon: 1, overdue: 1 })
    expect(office.some((r) => r.scope === 'client')).toBe(false)
    expect(buildComplianceSnapshotRows(a, '2026-09-16', 'guards').some((r) => r.scope === 'position')).toBe(false)
  })
})
