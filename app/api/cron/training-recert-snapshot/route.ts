// app/api/cron/training-recert-snapshot/route.ts
// Daily Vercel-Cron worker (23:55 PHT): stamps today's recert compliance snapshot
// (global + per-client + per-curriculum) so the Analytics rate line + dashboard
// scorecard sparkline accrue forward history. Mirrors training-recert-sweep.
// Also manually invokable to stamp "today".
//
// Auth via the shared assertCronAuth (CRON_SECRET bearer). Monitored by cron-health:
// stamps a heartbeat on every invocation and records its run outcome.
import { NextResponse } from 'next/server'
import { assertCronAuth } from '@/lib/cron/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { snapshotRecertCompliance } from '@/lib/training/recert-snapshot'
import { recordCronOutcome } from '@/lib/cron-health/outcome'
import { trainingRecertSnapshot } from '@/lib/cron-health/registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const denied = assertCronAuth(request)
  if (denied) return denied
  if (!hasAdminClient()) return NextResponse.json({ error: 'Service-role client not configured' }, { status: 503 })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any

  // Heartbeat on every invocation (after the guards). Best-effort. snapshotRecertCompliance
  // makes its own admin client internally — this client is only for health writes.
  try {
    await sb.from('app_settings').upsert({ key: trainingRecertSnapshot.heartbeatKey, value: new Date().toISOString() }, { onConflict: 'key' })
  } catch { /* heartbeat is best-effort observability */ }

  const startedAtMs = Date.now()
  try {
    const result = await snapshotRecertCompliance()
    await recordCronOutcome(sb, trainingRecertSnapshot, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: true, ...result })
  } catch (e) {
    console.error('[cron/training-recert-snapshot] failed', e)
    await recordCronOutcome(sb, trainingRecertSnapshot, { status: 'failed', error: (e as Error)?.message ?? 'Snapshot failed', durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: false, error: 'Snapshot failed' }, { status: 500 })
  }
}
