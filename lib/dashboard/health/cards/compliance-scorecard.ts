// lib/dashboard/health/cards/compliance-scorecard.ts
// ComplianceScorecardCard compute (§3.6): DAR submission % today (live, same
// definition as the dar_compliance_pct SQL key), sound-off compliance (kpi
// series, McDo+PS scope: guards started vs authorised posts), open IAS + pending
// violations counts. Combined score = mean of available %s (IAS shown as count,
// excluded from score).

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { addDaysPHT } from '@/lib/datetime/pht'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { ComplianceScorecardData, ScorecardMetric } from '../types'

export type KpiRow = { kpi_key: string; day: string; value: number | null }

type ScorecardInputs = {
  enrolledCount: number
  submittedDetachments: number
  kpiRows: KpiRow[]
  openIasCount: number
  pendingViolationsCount: number
  today: string
}

/**
 * Distinct submitters restricted to the enrolled set (mirrors the SQL
 * dar_compliance_pct CTE — enrolled-set intersection ensures headline ↔ sparkline agree).
 */
export function countEnrolledSubmitters(
  rows: Array<{ detachment_id: string }>,
  enrolledIds: Set<string>,
): number {
  return new Set(rows.map(r => r.detachment_id).filter(id => enrolledIds.has(id))).size
}

/** Trailing-7-day series (today-6 … today), null where no row. */
function sparklineFor(rows: KpiRow[], key: string, today: string): Array<number | null> {
  const byDay = new Map(rows.filter(r => r.kpi_key === key).map(r => [r.day, r.value == null ? null : Number(r.value)]))
  const out: Array<number | null> = []
  for (let i = 6; i >= 0; i--) {
    out.push(byDay.get(addDaysPHT(today, -i)) ?? null)
  }
  return out
}

export function buildScorecard(inputs: ScorecardInputs): ComplianceScorecardData {
  const darPct = inputs.enrolledCount > 0
    ? Math.round(100 * inputs.submittedDetachments / inputs.enrolledCount)
    : null

  const soundoffSpark = sparklineFor(inputs.kpiRows, 'soundoff_compliance_pct_mcdo_ps', inputs.today)
  const soundoffLatest = [...soundoffSpark].reverse().find(v => v != null) ?? null
  const soundoffPct = soundoffLatest != null ? Math.round(soundoffLatest) : null

  const metrics: ScorecardMetric[] = [
    {
      key: 'dar',
      label: 'DAR submitted today',
      pct: darPct,
      sparkline: sparklineFor(inputs.kpiRows, 'dar_compliance_pct', inputs.today),
      detail: `${inputs.submittedDetachments}/${inputs.enrolledCount} detachments`,
      href: '/dashboard/admin/manhour/dar',
    },
    {
      key: 'soundoff',
      label: 'Sound-off fill rate (McDo + PS)',
      pct: soundoffPct,
      sparkline: soundoffSpark,
      detail: 'guards started vs authorised posts',
      href: '/dashboard/reports/guard/soundoff',
    },
  ]

  const available = metrics.map(m => m.pct).filter((p): p is number => p != null)
  const combinedScore = available.length > 0
    ? Math.round(available.reduce((a, b) => a + b, 0) / available.length)
    : null

  return {
    metrics,
    openIasCount: inputs.openIasCount,
    pendingViolationsCount: inputs.pendingViolationsCount,
    combinedScore,
    asOfMs: Date.now(),
  }
}

export async function computeScorecard(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<ComplianceScorecardData> {
  const sb = ctx.supabase as any
  const weekStart = addDaysPHT(ctx.today, -6)

  const [enrolledRows, submittedRows, kpiRows, iasRes, violationsRes] = await Promise.all([
    // Fetch enrolled IDs so we can intersect with submitted set — mirrors the
    // SQL dar_compliance_pct CTE (enrolled-set intersection keeps headline ↔ sparkline in parity).
    fetchAllRows<{ id: string }>(() =>
      sb.from('detachments')
        .select('id')
        .eq('is_dar_enabled', true)
        .in('status', [...DETACHMENT_ACTIVE_STATUSES]),
    ),
    // distinct detachments with a submitted/amended entry today — fetch ids,
    // dedupe in TS (PostgREST has no count-distinct head query).
    fetchAllRows<{ detachment_id: string }>(() =>
      sb.from('dar_entries')
        .select('detachment_id')
        .eq('work_date', ctx.today)
        .in('draft_or_submitted', ['submitted', 'amended']),
    ),
    // kpi_daily_snapshots has no `id` — its PK is (kpi_key, day).
    fetchAllRows<KpiRow>(
      () =>
        sb.from('kpi_daily_snapshots')
          .select('kpi_key, day, value')
          .in('kpi_key', ['dar_compliance_pct', 'soundoff_compliance_pct_mcdo_ps'])
          .gte('day', weekStart),
      1000,
      { tiebreak: ['kpi_key', 'day'] },
    ),
    sb.from('ias_records')
      .select('id', { count: 'exact', head: true })
      .is('voided_at', null)
      .is('action_taken', null),
    sb.from('biometric_violations')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending'),
  ])

  if (iasRes.error) throw iasRes.error
  if (violationsRes.error) throw violationsRes.error

  const enrolledIds = new Set(enrolledRows.map(r => r.id))

  return buildScorecard({
    enrolledCount: enrolledIds.size,
    submittedDetachments: countEnrolledSubmitters(submittedRows, enrolledIds),
    kpiRows,
    openIasCount: iasRes.count ?? 0,
    pendingViolationsCount: violationsRes.count ?? 0,
    today: ctx.today,
  })
}
