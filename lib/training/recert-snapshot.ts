// lib/training/recert-snapshot.ts
// SERVER-ONLY snapshot writer + trend readers for the recert compliance trend (PR7b).
// The writer is called daily by app/api/cron/training-recert-snapshot; the readers
// feed the Analytics tab rate line + throughput bars + the dashboard scorecard
// sparkline. Pure math lives in recert-trend.ts (TDD'd). Service-role throughout:
// the writer needs RLS-bypass writes; the readers are only ever called from
// admin-gated server code, and the snapshot table's RLS is defense-in-depth.
import 'server-only'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import {
  buildComplianceSnapshotRows,
  toTrendPoints,
  shapeThroughputRows,
  type SnapshotScope,
  type TrendPoint,
  type ThroughputBarRow,
  type ThroughputRpcRow,
} from '@/lib/training/recert-trend'

/** PHT calendar date (YYYY-MM-DD) for an instant (invariant #5: "now in PHT"). */
function phtDay(now: Date): string {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Stamp today's (PHT) compliance snapshot: one global row + one per client + one
 *  per curriculum. Idempotent — re-running the same day overwrites on the unique
 *  (day, scope, scope_id, audience) key. Loads each audience once and only emits
 *  its existing cohorts. Throws on a hard upsert error (the cron catches it). */
export async function snapshotRecertCompliance(now: Date = new Date()): Promise<{ day: string; rows: number }> {
  const admin = createAdminClient() as any
  const day = phtDay(now)
  const audiences: TrainingAudience[] = ['guards', 'office']
  const batches = await Promise.all(audiences.map(async (audience) => {
    const analytics = await loadRecertAnalytics({ now, audience })
    return buildComplianceSnapshotRows(analytics, day, audience)
  }))
  const rows = batches.flat()
  if (rows.length > 0) {
    const { error } = await admin
      .from('training_recert_compliance_snapshots')
      .upsert(rows, { onConflict: 'day,scope,scope_id,audience' })
    if (error) throw new Error(`snapshotRecertCompliance upsert: ${error.message}`)
  }
  return { day, rows: rows.length }
}

/** Trend series for ONE scope, ascending by day. `null` when the read does not
 *  load; [] only when there are no snapshots. */
export async function loadComplianceTrend(args: {
  audience?: TrainingAudience
  scope: SnapshotScope
  scopeId?: string | null
  fromDay: string
  toDay: string
}): Promise<TrendPoint[] | null> {
  const admin = createAdminClient() as any
  let q = admin
    .from('training_recert_compliance_snapshots')
    .select('day, compliant, due_soon, overdue, total')
    .eq('audience', args.audience ?? 'guards')
    .eq('scope', args.scope)
    .gte('day', args.fromDay)
    .lte('day', args.toDay)
    .order('day', { ascending: true })
  // scope_id is null for global; for client/curriculum it equals the cohort key.
  q = args.scope === 'global' ? q.is('scope_id', null) : q.eq('scope_id', args.scopeId ?? '')
  const { data, error, status } = await q
  // An error-less status 0 reply is a network failure, not an empty history.
  if (error || status === 0) {
    console.error('[loadComplianceTrend] query failed', { code: error?.code })
    return null
  }
  return toTrendPoints((data ?? []) as any[])
}

/** Monthly recert-activity throughput (initial/retake/recert) for the bar chart.
 *  Calls the SECURITY DEFINER RPC via the service-role client (execute granted to
 *  service_role only). Works day 1 over existing completed_at timestamps. `null` when the read does not load. */
export async function loadRecertThroughput(args: { fromDay: string; toDay: string }): Promise<ThroughputBarRow[] | null> {
  const admin = createAdminClient() as any
  const { data, error, status } = await admin.rpc('training_recert_throughput_trend', {
    p_from: args.fromDay,
    p_to: args.toDay,
    p_group_by: 'source',
  })
  if (error || status === 0) {
    console.error('[loadRecertThroughput] rpc failed', { code: error?.code })
    return null
  }
  return shapeThroughputRows((data ?? []) as ThroughputRpcRow[])
}
