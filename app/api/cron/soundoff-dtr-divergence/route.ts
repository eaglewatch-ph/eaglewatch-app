// app/api/cron/soundoff-dtr-divergence/route.ts
//
// Vercel-Cron (daily 23:00 UTC = 07:00 PHT invocation; the actual sweep only
// RUNS on Mondays — see below) admin notification when dtr_entries cells
// disagree with the guard's underlying sound-off history (a worked shift
// marked day-off, or a day-off marked present — see lib/soundoff/divergence.ts).
// Kill-switch = notification_registry.enabled.
//
// Monitored by cron-health: stamps a heartbeat on every invocation and records its
// run outcome (a disabled-skip or a not-sweep-day skip both count as healthy runs).
import { NextResponse } from 'next/server'
import { assertCronAuth } from '@/lib/cron/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { loadDayoffDivergences } from '@/lib/soundoff/divergence-load'
import { recordCronOutcome } from '@/lib/cron-health/outcome'
import { soundoffDtrDivergence } from '@/lib/cron-health/registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'soundoff.dtr_divergence'
const SWEEP_DAYS = 28

export async function GET(request: Request) {
  const denied = assertCronAuth(request)
  if (denied) return denied
  if (!hasAdminClient()) return NextResponse.json({ error: 'Service-role client not configured' }, { status: 503 })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any

  // Heartbeat on EVERY invocation (after the guards) so the watchdog can detect a
  // stall. Best-effort — a transient stamp failure must not abort the run. The
  // cron fires daily (so the heartbeat/staleness watchdog behaves normally); the
  // sweep logic itself only runs Mondays (see below) — this mirrors the
  // ddo-automation config-day pattern (daily invocation, conditional work).
  try {
    await sb.from('app_settings').upsert({ key: soundoffDtrDivergence.heartbeatKey, value: new Date().toISOString() }, { onConflict: 'key' })
  } catch { /* heartbeat is best-effort observability */ }

  const startedAtMs = Date.now()
  try {
    // Kill-switch — skip WITHOUT running the sweep. A disabled feature is still a
    // HEALTHY run (record ok so any stale failCount resets).
    const { data: reg } = await sb.from('notification_registry').select('enabled').eq('source', 'admin').eq('key', KIND).maybeSingle()
    if (!reg || reg.enabled !== true) {
      await recordCronOutcome(sb, soundoffDtrDivergence, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs, skipFold: true })
      return NextResponse.json({ skipped: true, reason: 'disabled' })
    }

    // Weekly sweep gate: only run the actual scan on Monday (PHT). The cron fires
    // daily so the heartbeat stays fresh (the stale_hours parser clamps at 168h —
    // a genuinely weekly heartbeat would false-alarm the watchdog), but the sweep
    // itself only needs to run once a week — this is a data-quality report, not a
    // time-critical alert.
    const nowPHT = new Date(Date.now() + 8 * 3600 * 1000)
    if (nowPHT.getUTCDay() !== 1) {
      await recordCronOutcome(sb, soundoffDtrDivergence, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs, skipFold: true })
      return NextResponse.json({ skipped: true, reason: 'not-sweep-day' })
    }

    const { rows } = await loadDayoffDivergences(sb, { days: SWEEP_DAYS })

    let fired = false
    if (rows.length > 0) {
      const workedButDayoff = rows.filter((r) => r.kind === 'worked_but_dayoff_cell').length
      const dayoffButPresent = rows.filter((r) => r.kind === 'dayoff_but_present_cell').length
      const n = rows.length
      const s = n === 1 ? '' : 's'
      const worst = workedButDayoff >= dayoffButPresent
        ? `${workedButDayoff} worked-but-marked-day-off, ${dayoffButPresent} day-off-but-marked-present`
        : `${dayoffButPresent} day-off-but-marked-present, ${workedButDayoff} worked-but-marked-day-off`

      await notifyAdmins({
        allFailed: 'queue',
        type: KIND,
        priority: 'high',
        title: `${n} DTR cell${s} disagree with sound-offs`,
        body: `${worst} over the trailing ${SWEEP_DAYS} days. See the DTR ↔ sound-off divergence report for the full list.`,
        payload: { count: n, workedButDayoff, dayoffButPresent, days: SWEEP_DAYS },
      })
      fired = true
    }

    await recordCronOutcome(sb, soundoffDtrDivergence, { status: 'ok', error: null, durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: true, fired, count: rows.length })
  } catch (e) {
    console.error('[cron/soundoff-dtr-divergence] failed', e)
    await recordCronOutcome(sb, soundoffDtrDivergence, { status: 'failed', error: (e as Error)?.message ?? 'Sound-off/DTR divergence sweep failed.', durationMs: Date.now() - startedAtMs })
    return NextResponse.json({ ok: false, error: (e as Error)?.message ?? 'Sound-off/DTR divergence sweep failed.' }, { status: 500 })
  }
}
