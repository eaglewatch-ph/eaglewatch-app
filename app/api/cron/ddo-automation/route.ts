import { NextResponse } from 'next/server'
import { assertCronAuth } from '@/lib/cron/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { runDdoAutomation } from '@/lib/ddo/automation-run'
import { recordCronOutcome } from '@/lib/cron-health/outcome'
import { ddoAutomation } from '@/lib/cron-health/registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export async function GET(request: Request) {
  const denied = assertCronAuth(request)
  if (denied) return denied
  if (!hasAdminClient()) {
    return NextResponse.json({ error: 'Service-role client not configured' }, { status: 503 })
  }

  const sb = createAdminClient() as any
  const today = todayPHT()

  // Heartbeat: stamp on EVERY invocation (after auth, regardless of gates) so the
  // dashboard card can detect a stalled cron. Runs every 6h now. Best-effort — a
  // transient stamp failure must not abort the run or leak a raw 500.
  try {
    await sb.from('app_settings').upsert({ key: ddoAutomation.heartbeatKey, value: new Date().toISOString() }, { onConflict: 'key' })
  } catch { /* heartbeat is best-effort observability */ }

  const startedAtMs = Date.now()
  try {
    const outcome = await runDdoAutomation(sb, { today, dryRun: false })
    await recordCronOutcome(sb, ddoAutomation, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: true, ...outcome })
  } catch (e) {
    console.error('[cron/ddo-automation] failed', e)
    await recordCronOutcome(sb, ddoAutomation, { status: 'failed', error: (e as Error)?.message ?? 'DDO automation failed.', durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: false, error: (e as Error)?.message ?? 'DDO automation failed.' }, { status: 500 })
  }
}
