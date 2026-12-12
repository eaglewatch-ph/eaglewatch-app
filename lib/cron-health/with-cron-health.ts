import 'server-only'
import { NextResponse } from 'next/server'
import { assertCronAuth } from '@/lib/cron/auth'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { recordCronOutcome } from './outcome'
import type { HeartbeatCron } from './types'

/** Service-role client, untyped at the boundary like every cron route (the
 *  generated Database type is stale — see CLAUDE.md). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

/** The route body. Returns the JSON success payload (merged under {ok:true})
 *  and THROWS on failure. When lifting an existing route body in here, any
 *  mid-body `return NextResponse.json({error}, {status:4xx/5xx})` MUST become
 *  a throw — otherwise a failure would be recorded as a success.
 *
 *  Typed Record<string, unknown> (not `object`) so arrays / class instances —
 *  whose spread would produce garbage keys — are rejected at compile time.
 *  Routes lifting an interface-typed lib result should spread it into a fresh
 *  literal (`return { ...(await runX()) }`), which IS assignable here — that's
 *  the intended pattern.
 *
 *  Reserved payload keys: `degraded: true` marks the run as completed-with-
 *  issues (NON-PAGING amber verdict; e.g. the email pump when some sends
 *  failed and will be retried next run); `degraded_detail` (string) is the
 *  human-readable reason shown on the Cron Health page. `skipped: true`
 *  additionally marks the run as a cheap no-op (registry-gated / not the
 *  config day) — its duration is stamped but NOT folded into the slowdown
 *  baseline, so mostly-skipping crons don't drag the EMA toward ~0 and
 *  false-flag their next real run. `skipped` should mean the run did no
 *  meaningful work — a handler that computes fully and skips only its final
 *  write should NOT set it (awol-unverified-sweep predates this convention
 *  and is tolerated: its baseline merely pauses while the sweep is disabled). */
export type CronHandler = (sb: AdminClient, request: Request) => Promise<Record<string, unknown> | void>

/** Wrap a Vercel cron route with bearer auth + admin-client guard + heartbeat +
 *  run-outcome recording, mirroring app/api/cron/ddo-automation/route.ts. The
 *  route keeps its own module-level runtime/dynamic/maxDuration exports. */
export function withCronHealth(cron: HeartbeatCron, handler: CronHandler) {
  return async function GET(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    if (!hasAdminClient()) {
      return NextResponse.json({ error: 'Service-role client not configured' }, { status: 503 })
    }
    const sb: AdminClient = createAdminClient()

    // Heartbeat on EVERY authed invocation (incl. registry-gated skips) so the
    // watchdog can tell "stalled" from "ran but skipped". Best-effort — a
    // transient stamp failure must not abort the run or leak a raw 500.
    try {
      await sb.from('app_settings').upsert(
        { key: cron.heartbeatKey, value: new Date().toISOString() },
        { onConflict: 'key' },
      )
    } catch { /* heartbeat is best-effort observability */ }

    const startedAtMs = Date.now()
    try {
      const payload = (await handler(sb, request)) ?? {}
      const degraded = payload.degraded === true
      const degradedDetail = typeof payload.degraded_detail === 'string' ? payload.degraded_detail : null
      const skipped = payload.skipped === true
      await recordCronOutcome(sb, cron, {
        status: degraded ? 'degraded' : 'ok',
        error: degraded ? degradedDetail : null,
        durationMs: Date.now() - startedAtMs,
        skipFold: skipped,
      })
      // Payload spread FIRST so a handler payload containing an `ok` key can
      // never shadow the wrapper's success signal — ok:true always wins.
      return NextResponse.json({ ...payload, ok: true })
    } catch (e) {
      console.error('[cron] run failed', { cronKey: cron.key, error: e })
      const error = (e as Error)?.message ?? `${cron.label} failed.`
      // recordCronOutcome never throws (internal try/catch — see
      // lib/cron-health/outcome.ts), so this failure path can't itself blow up.
      await recordCronOutcome(sb, cron, { status: 'failed', error, durationMs: Date.now() - startedAtMs })
      return NextResponse.json({ ok: false, error }, { status: 500 })
    }
  }
}
