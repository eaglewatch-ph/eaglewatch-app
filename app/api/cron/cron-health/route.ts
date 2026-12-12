import { NextResponse } from 'next/server'
import { assertCronAuth } from '@/lib/cron/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { runCronHealthWatchdog } from '@/lib/cron-health/watchdog'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// 300s: the watchdog loop is sequential per cron (read + conditional email
// fan-out + upsert); a correlated bad hour across 31 jobs can exceed 60s, and
// a mid-loop timeout silently skips every later registry entry.
export const maxDuration = 300

export async function GET(request: Request) {
  const denied = assertCronAuth(request)
  if (denied) return denied
  if (!hasAdminClient()) {
    return NextResponse.json({ error: 'Service-role client not configured' }, { status: 503 })
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  try {
    const summary = await runCronHealthWatchdog(sb)
    return NextResponse.json({ ok: true, ...summary })
  } catch (e) {
    console.error('[cron/cron-health] failed', e)
    return NextResponse.json({ ok: false, error: (e as Error)?.message ?? 'Cron health watchdog failed.' }, { status: 500 })
  }
}
