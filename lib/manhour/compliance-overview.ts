// lib/manhour/compliance-overview.ts — aggregates all compliance signals for the
// Manhour landing into one typed bundle. DB-calling function at the bottom;
// the pure shaping helpers above are exported for unit testing.

import type { SupabaseClient } from '@supabase/supabase-js'
import { snapHalfMonthRange } from '@/lib/dmc-period'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { fetchSinglePostReconData } from '@/lib/manhour/single-post-recon-query'
import {
  detectDiscrepancies,
  aggregateOverview,
  SEVERITY,
  type OverviewRow,
  type FlagCode,
} from '@/lib/manhour/single-post-recon'
import {
  halfMonthKey,
  defaultWindow,
  windowDates,
  enumerateHalfMonths,
  computeMovers,
  shapeSeries,
  type Series,
  type Mover,
} from '@/lib/manhour/crosscheck-trend'
import { runCrosscheckTrendQuery } from '@/lib/manhour/crosscheck-trend-query'
import { countSinglePostCasesFiled } from '@/lib/manhour/single-post-recon-escalations-query'

// ---------------------------------------------------------------------------
// Severity weight map (high=3, medium=2, low=1)
// ---------------------------------------------------------------------------
export const SEVERITY_WEIGHT: Record<string, number> = { high: 3, medium: 2, low: 1 }

/**
 * Compute the severity-weighted score for an OverviewRow.
 * Σ count × weight[SEVERITY[flag]] over all flags in byFlag.
 */
export function severityScore(row: OverviewRow): number {
  let score = 0
  for (const [flag, count] of Object.entries(row.byFlag) as [FlagCode, number][]) {
    if (!count) continue
    const sev = SEVERITY[flag]
    score += count * (SEVERITY_WEIGHT[sev] ?? 1)
  }
  return score
}

/**
 * Sort overview rows by descending severity score and return the top N.
 */
export function topFlaggedByWeight(rows: OverviewRow[], n: number): OverviewRow[] {
  return [...rows].sort((a, b) => severityScore(b) - severityScore(a)).slice(0, n)
}

/**
 * Filter mover list to the top N regressing entries.
 * Regressing = delta > 0 (violation count went up). Already sorted
 * descending by delta inside computeMovers, so just slice.
 */
export function topRegressingMovers(movers: Mover[], n: number): Mover[] {
  return movers.slice(0, n)
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type KpiBundle = {
  /** Count of biometric_violations with status='pending'. */
  biometricPending: number
  /** Detachment count with at least one flag in the current half-month. */
  singlePostFlaggedPosts: number
  /** Sum of all flag instances across all flagged detachments. */
  singlePostTotalFlags: number
  /** Single-post disciplinary cases filed for the current half-month. */
  singlePostCasesFiled: number
  /** DAR submitted (unique det-date rows with submitted/amended status) for today. */
  darSubmittedToday: number
  /** Count of DAR-enrolled detachments. */
  darEnrolledTotal: number
  /** Pending manpower deviations across extensions + undertime + unmanned, or null if not available. */
  manpowerPending: number | null
}

export type AttentionFlaggedPost = {
  detachment_id: string
  detachment_name: string
  client_name: string | null
  total: number
  byFlag: Partial<Record<FlagCode, number>>
  score: number
}

export type AttentionRegressor = {
  groupKey: string
  label: string
  delta: number
}

export type ComplianceOverview = {
  kpis: KpiBundle
  trendSeries: Series[]
  trendBuckets: string[]
  topFlaggedPosts: AttentionFlaggedPost[]
  regressingDetachments: AttentionRegressor[]
}

// ---------------------------------------------------------------------------
// DB aggregator — server-only
// ---------------------------------------------------------------------------

/**
 * Build the full compliance overview bundle. Called once per page render on
 * the Manhour landing; the admin supabase client is passed in.
 *
 * NOTE: This function performs DB I/O and is NOT unit-tested. The pure
 * shaping helpers above are unit-tested separately.
 */
export async function buildComplianceOverview(
  admin: SupabaseClient,
  todayIso: string,
): Promise<ComplianceOverview> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = admin as any

  // ── 1. Current half-month range ────────────────────────────────────────────
  const { from: hmFrom, to: hmTo } = snapHalfMonthRange(todayIso)

  // ── 2. Trend window (8 half-months ending at current bucket) ──────────────
  const currentBucket = halfMonthKey(todayIso)
  const { fromKey, toKey } = defaultWindow(currentBucket, 8)
  const trendBuckets = enumerateHalfMonths(fromKey, toKey)
  const { from: trendFrom, to: trendTo } = windowDates(fromKey, toKey, todayIso)

  // ── 3. Fire all queries in parallel ───────────────────────────────────────
  const [
    bioViolRes,
    darSubmittedRows,
    darEnrolledRes,
    extPendingRes,
    utPendingRes,
    unmannedPendingRes,
    singlePostData,
    trendRaw,
    casesFiledRes,
  ] = await Promise.all([
    // Biometric violations with status='pending'
    sb
      .from('biometric_violations')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending'),

    // DAR submitted today — DISTINCT detachments with submitted/amended
    // entries. `dar_entries` is unique per (detachment, work_date, post,
    // shift), so an exact row count would credit a multi-post site once per
    // post while the denominator beside it counts the site once — a site with
    // three posts could read "3 / 5". Fetch the ids and Set-size them: the
    // read is one day wide, so it is a handful of rows.
    fetchAllRows<{ detachment_id: string }>(() =>
      sb
        .from('dar_entries')
        .select('detachment_id')
        .in('draft_or_submitted', ['submitted', 'amended'])
        .eq('work_date', todayIso),
    ),

    // DAR-enrolled detachments total
    sb
      .from('detachments')
      .select('id', { count: 'exact', head: true })
      .eq('is_dar_enabled', true),

    // Pending duty extensions (manpower deviation) — scoped to the current half-month
    // so the KPI reflects "this pay period", not the all-time review backlog.
    sb
      .from('duty_extensions')
      .select('id', { count: 'exact', head: true })
      .eq('review_status', 'pending')
      .gte('work_date', hmFrom)
      .lte('work_date', hmTo),

    // Pending undertime reports (this half-month)
    sb
      .from('undertime_reports')
      .select('id', { count: 'exact', head: true })
      .eq('review_status', 'pending')
      .gte('work_date', hmFrom)
      .lte('work_date', hmTo),

    // Pending unmanned post reviews (this half-month)
    sb
      .from('unmanned_post_reviews')
      .select('id', { count: 'exact', head: true })
      .eq('review_status', 'pending')
      .gte('work_date', hmFrom)
      .lte('work_date', hmTo),

    // Single-post DTR × sound-off recon for the current half-month
    fetchSinglePostReconData(admin, hmFrom, hmTo),

    // Biometric trend (group by detachment, all violation families)
    runCrosscheckTrendQuery(admin, {
      from: trendFrom,
      to: trendTo,
      violationTypes: null,
      groupBy: 'detachment',
      detachmentIds: null,
    }),

    // Single-post disciplinary cases filed for the current half-month
    countSinglePostCasesFiled(admin, hmFrom),
  ])

  // ── 4. KPIs ────────────────────────────────────────────────────────────────
  const biometricPending: number = bioViolRes?.count ?? 0
  const darSubmittedToday: number = new Set(darSubmittedRows.map((r) => r.detachment_id)).size
  const darEnrolledTotal: number = darEnrolledRes?.count ?? 0

  // Manpower pending = sum across 3 deviation streams
  const extPending: number = extPendingRes?.count ?? 0
  const utPending: number = utPendingRes?.count ?? 0
  const unmannedPending: number = unmannedPendingRes?.count ?? 0
  const manpowerPending: number = extPending + utPending + unmannedPending

  // ── 5. Single-post flags ───────────────────────────────────────────────────
  const discrepancies = detectDiscrepancies({ ...singlePostData, todayIso })
  const overview = aggregateOverview(discrepancies)
  const singlePostFlaggedPosts = overview.length
  const singlePostTotalFlags = overview.reduce((s, r) => s + r.total, 0)
  const singlePostCasesFiled: number = casesFiledRes ?? 0

  // ── 6. Trend shaping ───────────────────────────────────────────────────────
  // Resolve detachment labels: the numerator rows carry a group_key which is
  // the detachment_id for groupBy='detachment'. Fetch names for all unique ids.
  const numeratorRows = trendRaw.numerator
  const uniqueDetIds = Array.from(new Set(numeratorRows.map((r) => r.group_key)))

  // Fetch names in a single query (or empty)
  let detNameMap = new Map<string, string>()
  if (uniqueDetIds.length > 0) {
    // Respect the CLAUDE.md rule: don't stuff >100 UUIDs into .in() — but
    // trend data will rarely exceed 50 detachments, so one call is fine.
    const { data: detRows } = await sb
      .from('detachments')
      .select('id, name')
      .in('id', uniqueDetIds.slice(0, 100))
    if (detRows) {
      for (const d of detRows as Array<{ id: string; name: string }>) {
        detNameMap.set(d.id, d.name)
      }
    }
  }

  const trendSeries = shapeSeries({
    numerator: numeratorRows,
    observed: trendRaw.observed,
    buckets: trendBuckets,
    labelFor: (gk) => detNameMap.get(gk) ?? gk,
  })

  // ── 7. Movers ──────────────────────────────────────────────────────────────
  const { regressed } = computeMovers(trendSeries, 'count', 5)

  // ── 8. Attention lists ─────────────────────────────────────────────────────
  const topFlaggedRaw = topFlaggedByWeight(overview, 5)
  const topFlaggedPosts: AttentionFlaggedPost[] = topFlaggedRaw.map((row) => ({
    detachment_id: row.detachment_id,
    detachment_name: row.detachment_name,
    client_name: row.client_name,
    total: row.total,
    byFlag: row.byFlag,
    score: severityScore(row),
  }))

  const regressingDetachments: AttentionRegressor[] = topRegressingMovers(regressed, 5).map(
    (m) => ({
      groupKey: m.groupKey,
      label: m.label,
      delta: m.delta,
    }),
  )

  return {
    kpis: {
      biometricPending,
      singlePostFlaggedPosts,
      singlePostTotalFlags,
      singlePostCasesFiled,
      darSubmittedToday,
      darEnrolledTotal,
      manpowerPending,
    },
    trendSeries,
    trendBuckets,
    topFlaggedPosts,
    regressingDetachments,
  }
}
