// lib/training/recert-trend.ts
// PURE, EDGE-SAFE trend math for the recert compliance trend (PR7b §B). No
// `server-only`, no node/next imports — shared by the snapshot writer
// (recert-snapshot.ts), the page reader's rate math, the dashboard card, and tests.
// Mirrors the pure/server split of recert.ts <-> recert-admin.ts.
import type { RecertAnalytics, CohortStat } from '@/lib/training/recert-analytics'
import type { TrainingAudience } from '@/lib/training/dashboard-state'

export type SnapshotScope = 'global' | 'client' | 'curriculum' | 'position'

/** One persisted snapshot row (matches training_recert_compliance_snapshots cols). */
export interface ComplianceSnapshotRow {
  audience: TrainingAudience
  day: string // YYYY-MM-DD (PHT)
  scope: SnapshotScope
  scope_id: string | null
  compliant: number
  due_soon: number
  overdue: number
  total: number
}

/** A single read-back trend point (rate derived from compliant/total). */
export interface TrendPoint {
  day: string
  rate: number // compliant / total x 100, one decimal; 0 when total = 0
  compliant: number
  dueSoon: number
  overdue: number
  total: number
}

/** Deltas of the latest point vs the newest point on/before (latestDay - lookback). */
export interface KpiDeltas {
  rateDeltaPts: number // percentage points
  compliantDelta: number
  dueSoonDelta: number
  overdueDelta: number
  baselineDay: string
}

const DAY_MS = 24 * 60 * 60 * 1000

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

/** compliant / total x 100, one decimal; 0 when no guards. */
export function rateOf(compliant: number, total: number): number {
  return total === 0 ? 0 : round1((compliant / total) * 100)
}

/** Global + per-client + per-curriculum rows to upsert for `day`. The cohort stats
 *  already carry compliant/dueSoon/overdue/total per cohort (PR7a engine). */
export function buildComplianceSnapshotRows(a: RecertAnalytics, day: string, audience: TrainingAudience = 'guards'): ComplianceSnapshotRow[] {
  const rows: ComplianceSnapshotRow[] = [
    {
      day,
      audience,
      scope: 'global',
      scope_id: null,
      compliant: a.kpis.compliant,
      due_soon: a.kpis.dueSoon,
      overdue: a.kpis.overdue,
      total: a.kpis.totalGuards,
    },
  ]
  const push = (scope: SnapshotScope, stats: CohortStat[]) => {
    for (const s of stats) {
      rows.push({ day, audience, scope, scope_id: s.key, compliant: s.compliant, due_soon: s.dueSoon, overdue: s.overdue, total: s.totalGuards })
    }
  }
  if (audience === 'office') push('position', a.byPosition)
  else push('client', a.byClient)
  push('curriculum', a.byCurriculum)
  return rows
}

/** Map ascending-by-day snapshot rows to trend points (rate computed). */
export function toTrendPoints(
  rows: { day: string; compliant: number; due_soon: number; overdue: number; total: number }[],
): TrendPoint[] {
  return rows.map((r) => ({
    day: r.day,
    rate: rateOf(r.compliant, r.total),
    compliant: r.compliant,
    dueSoon: r.due_soon,
    overdue: r.overdue,
    total: r.total,
  }))
}

/** Deltas of the latest point vs the newest point on/before (latestDay - lookbackDays).
 *  `points` MUST be ascending by day. Returns null when there is no latest point or no
 *  baseline old enough. */
export function computeKpiDeltas(points: TrendPoint[], lookbackDays: number): KpiDeltas | null {
  if (points.length === 0) return null
  const latest = points[points.length - 1]
  const cutoffMs = Date.parse(latest.day + 'T00:00:00Z') - lookbackDays * DAY_MS
  let baseline: TrendPoint | null = null
  for (const p of points) {
    if (Date.parse(p.day + 'T00:00:00Z') <= cutoffMs) baseline = p
    else break
  }
  if (!baseline || baseline.day === latest.day) return null
  return {
    rateDeltaPts: round1(latest.rate - baseline.rate),
    compliantDelta: latest.compliant - baseline.compliant,
    dueSoonDelta: latest.dueSoon - baseline.dueSoon,
    overdueDelta: latest.overdue - baseline.overdue,
    baselineDay: baseline.day,
  }
}

// ---- Throughput (B2) reshape ----------------------------------------------

export interface ThroughputRpcRow {
  bucket_key: string
  bucket_start: string
  source: string
  n: number
}

export interface ThroughputBarRow {
  bucket: string // 'YYYY-MM' (stable key)
  label: string // "Mon 'YY"
  initial: number
  retake: number
  recert: number
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 'YYYY-MM' -> "Mon 'YY" (e.g. "Jun '26"). Pure string parse — no Date/timezone. */
export function monthLabel(bucketKey: string): string {
  const [y, m] = bucketKey.split('-')
  const mi = Number(m) - 1
  return `${MONTHS[mi] ?? m} '${(y ?? '').slice(2)}`
}

/** Reshape throughput RPC rows into wide rows for the stacked bar chart: one row per
 *  month with initial/retake/recert counts, ascending by bucket key. */
export function shapeThroughputRows(rpcRows: ThroughputRpcRow[]): ThroughputBarRow[] {
  const byBucket = new Map<string, ThroughputBarRow>()
  for (const r of rpcRows) {
    let row = byBucket.get(r.bucket_key)
    if (!row) {
      row = { bucket: r.bucket_key, label: monthLabel(r.bucket_key), initial: 0, retake: 0, recert: 0 }
      byBucket.set(r.bucket_key, row)
    }
    const n = Number(r.n) || 0
    if (r.source === 'initial') row.initial += n
    else if (r.source === 'retake') row.retake += n
    else if (r.source === 'recert') row.recert += n
  }
  return [...byBucket.values()].sort((a, b) => a.bucket.localeCompare(b.bucket))
}
