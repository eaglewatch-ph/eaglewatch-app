// lib/dashboard/health/cards/recert-compliance.ts
// Health-card loader for the admin-dashboard recert scorecard. PR7a shipped the
// point-in-time figures; PR7b lights a 14-day rate sparkline + a vs-4-weeks delta
// from the §B1 snapshot trend. Mirrors the compute(ctx) signature of
// compliance-scorecard.ts; self-loads via loadRecertKpis + loadComplianceTrend
// (both provision their own service-role client).
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadRecertKpis } from '@/lib/training/recert-admin'
import { loadComplianceTrend } from '@/lib/training/recert-snapshot'
import { computeKpiDeltas } from '@/lib/training/recert-trend'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { RecertComplianceData } from '../types'

const DAY_MS = 24 * 60 * 60 * 1000
function daysBefore(day: string, n: number): string {
  return new Date(Date.parse(day + 'T00:00:00Z') - n * DAY_MS).toISOString().slice(0, 10)
}

export async function computeRecertCompliance(_ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<RecertComplianceData> {
  const today = getRequestTodayPHT()
  // 35-day window: enough to find a ~28-day baseline for the delta; sparkline shows
  // the trailing 14 points.
  const [kpis, trend] = await Promise.all([
    loadRecertKpis({ audience: 'guards' }),
    loadComplianceTrend({ audience: 'guards', scope: 'global', fromDay: daysBefore(today, 35), toDay: today }),
  ])
  // A trend that does not load only loses the sparkline and the delta: the headline figures still show.
  const points = trend ?? []
  const sparkline = points.slice(-14).map((p) => p.rate)
  const deltaPts = computeKpiDeltas(points, 28)?.rateDeltaPts ?? null
  return {
    asOfMs: Date.now(),
    rate: kpis.totalGuards === 0 ? null : kpis.rate,
    overdueGuards: kpis.overdue,
    totalGuards: kpis.totalGuards,
    sparkline,
    deltaPts,
  }
}
