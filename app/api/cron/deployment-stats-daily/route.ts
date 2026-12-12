// app/api/cron/deployment-stats-daily/route.ts
//
// Nightly (00:45 PHT) Vercel cron: the Deployment Statistics rollup — was the
// pg_cron job of the same name until PR4 moved it here so it could report a
// `degraded` verdict when its upstream sources are empty (O3; a pg_cron entry
// structurally cannot — see lib/deployment-stats/rollup.ts). Runs after the
// demand snapshot (23:55 PHT), the unmanned materialization (00:15 PHT) and
// the DAR roster snapshot (00:30 PHT), so the day it rolls up is complete.
// The compute itself is the unchanged compute_deployment_stats(p_date) RPC.
//
// The nightly run recomputes the previous ROLLUP_TRAILING_DAYS (120) days,
// not just yesterday: movement metrics count a movement on the day it
// HAPPENED and filings lag by days to weeks, so each day must stay open for
// late arrivals (see lib/deployment-stats/rollup.ts). Idempotent per day.
//
// Backfill / ad-hoc use: ?from=YYYY-MM-DD&to=YYYY-MM-DD (or ?days=N) — same
// contract as unmanned-materialize. `to` is clamped to yesterday PHT and the
// span capped at ROLLUP_MAX_DAYS.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { deploymentStatsDaily } from '@/lib/cron-health/registry'
import { runDeploymentStatsRollup } from '@/lib/deployment-stats/rollup'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// ~0.1–0.2 s per day: the 120-day nightly window is ~25 s and a 180-day
// backfill ~40 s; the source checks only cover the alert window. 120 leaves
// headroom for a slow night without letting a runaway run for minutes.
export const maxDuration = 120

export const GET = withCronHealth(deploymentStatsDaily, async (sb, request) => {
  const url = new URL(request.url)
  const daysRaw = url.searchParams.get('days')
  const days = daysRaw ? Number(daysRaw) : null

  return {
    ...(await runDeploymentStatsRollup(sb, {
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      days: Number.isFinite(days) ? days : null,
    })),
  }
})
