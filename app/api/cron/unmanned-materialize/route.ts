// app/api/cron/unmanned-materialize/route.ts
//
// Nightly (00:15 PHT) Vercel cron: materialize `unmanned_post_reviews` for the
// trailing 14 days across the McDonald's + Planet Sports scope, so the reviewer
// queue no longer depends on somebody loading Manpower Deviation. Runs BEFORE
// the deployment-stats rollup (00:45 PHT), which reads these rows for the
// `unmanned_post` metric. Bearer auth, admin-client guard, heartbeat and
// run-outcome recording live in withCronHealth.
//
// Backfill / ad-hoc use: ?from=YYYY-MM-DD&to=YYYY-MM-DD (or ?days=N) overrides
// the window. `to` is always clamped to yesterday PHT and the span capped at
// UNMANNED_SWEEP_MAX_DAYS — see lib/unmanned/sweep.ts.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { unmannedMaterialize } from '@/lib/cron-health/registry'
import { runUnmannedMaterializeSweep } from '@/lib/unmanned/sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// 14 days x ~305 detachments x 2 shifts, plus a paged DTR read. A wide backfill
// chunk is the worst case; give it room.
export const maxDuration = 300

export const GET = withCronHealth(unmannedMaterialize, async (sb, request) => {
  const url = new URL(request.url)
  const daysRaw = url.searchParams.get('days')
  const days = daysRaw ? Number(daysRaw) : null

  return {
    ...(await runUnmannedMaterializeSweep(sb, {
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      days: Number.isFinite(days) ? days : null,
    })),
  }
})
