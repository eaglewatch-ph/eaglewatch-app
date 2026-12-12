// app/api/cron/guard-fatigue-digest/route.ts
// Weekly Vercel-Cron worker: sends each detachment's supervisors their own
// fatigue list — guards already past 14 consecutive duty days, plus a 7-13 day
// watch list they can still schedule a rest day for. Runs Monday 08:45 PHT
// (00:45 UTC Monday), at the start of the scheduling week.
//
// Unlike the daily admin alert this is a full standing picture, not an event,
// so it keeps no dedup ledger — every Monday restates the current position.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { guardFatigueDigest } from '@/lib/cron-health/registry'
import { runFatigueDigestSweep } from '@/lib/fatigue/fatigue-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(guardFatigueDigest, async () => {
  const result = await runFatigueDigestSweep()
  return {
    ...result,
    // No `skipped` — the sweep reads the full streak population every run, so
    // even a week with nothing to send is real work (see the alert route).
    // Per-detachment failures don't fail the run (the other sites still got
    // their digest) but must not read as a clean week either.
    ...(result.errors > 0 ? {
      degraded: true,
      degraded_detail: `${result.errors} detachment(s) failed to notify`,
    } : {}),
  }
})
