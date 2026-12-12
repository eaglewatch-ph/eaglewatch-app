// lib/dashboard/health/cards/manhour-trend.ts
// ManhourTrendCard compute (§3.1) — reads the manhour_period_totals snapshot
// table (fed by the daily cron) and aggregates across detachments per bucket.
// Pure builder exported for tests.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { halfMonthKey, halfMonthStart, defaultWindow } from '@/lib/manhour/crosscheck-trend'
import type { ManhourTrendData, ManhourTrendPoint } from '../types'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export type PeriodTotalRow = {
  period_start: string
  billed_hours: number | string
  actual_hours: number | string
  // NULL on a row computed before 20260924130000 landed — the "not computed
  // yet" marker, filled by the next cron tick (planTemporaryBackfill).
  // Until then it reads as 0 (no temporary authorization adjustment).
  temporary_hours?: number | string | null
}

/** 'YYYY-MM-H1' → 'Jun 1–15'; H2 → 'Jun 16–EOM' (short axis label). */
function shortLabel(key: string): string {
  const [, m, half] = key.split('-')
  return `${MONTHS[Number(m) - 1]} ${half === 'H1' ? '1–15' : '16–EOM'}`
}

export function buildManhourTrend(rows: PeriodTotalRow[], _today: string): ManhourTrendData {
  const byStart = new Map<string, { billed: number; actual: number; temporary: number }>()
  for (const r of rows) {
    const agg = byStart.get(r.period_start) ?? { billed: 0, actual: 0, temporary: 0 }
    agg.billed += Number(r.billed_hours ?? 0)
    agg.actual += Number(r.actual_hours ?? 0)
    agg.temporary += Number(r.temporary_hours ?? 0)
    byStart.set(r.period_start, agg)
  }

  let points: ManhourTrendPoint[] = [...byStart.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([start, agg]) => {
      const key = halfMonthKey(start)
      return {
        key,
        label: shortLabel(key),
        billed: Math.round(agg.billed * 10) / 10,
        actual: Math.round(agg.actual * 10) / 10,
        temporary: Math.round(agg.temporary * 10) / 10,
      }
    })

  // Trim leading buckets with zero actuals — DTR data only exists from
  // 2026-04-27; a flat-zero actual line against real billed is misleading.
  const firstWithActual = points.findIndex(p => p.actual > 0)
  const noActuals = firstWithActual === -1
  if (firstWithActual > 0) points = points.slice(firstWithActual)
  if (noActuals && points.length > 0) points = points.slice(-1)

  const last = points[points.length - 1] ?? null
  return {
    points,
    // No actuals anywhere (day-one / broken DTR feed): a −billed headline would
    // scream a huge fake deficit — null the headline, keep the point for context.
    // Judged against permanent + temporary authorization (owner decision
    // 2026-09-24) — an approved augmentation no longer reads as unexplained
    // excess, and a temporary reduction no longer reads as shortfall. billed
    // itself (the point's own `billed` field) is untouched.
    currentDeltaHrs: last && !noActuals ? Math.round((last.actual - (last.billed + last.temporary)) * 10) / 10 : null,
    currentLabel: last?.label ?? null,
    currentTemporaryHrs: last ? last.temporary : null,
    asOfMs: Date.now(),
  }
}

export async function computeManhourTrend(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<ManhourTrendData> {
  const windowStart = halfMonthStart(defaultWindow(halfMonthKey(ctx.today), 8).fromKey)
  // ~300 detachments × 8 buckets ≈ 2400 rows → fetchAllRows (PostgREST 1000-row cap).
  // manhour_period_totals has no `id` — its PK is (detachment_id, period_start).
  const rows = await fetchAllRows<PeriodTotalRow>(
    () =>
      (ctx.supabase as any)
        .from('manhour_period_totals')
        .select('period_start, billed_hours, actual_hours, temporary_hours')
        .gte('period_start', windowStart),
    1000,
    { tiebreak: ['detachment_id', 'period_start'] },
  )
  return buildManhourTrend(rows, ctx.today)
}
