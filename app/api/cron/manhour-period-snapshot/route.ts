// app/api/cron/manhour-period-snapshot/route.ts
//
// Daily (02:00 PHT) Vercel cron: recompute manhour_period_totals for the
// trailing 8 half-month buckets (current + previous always recomputed because
// DTR backfills land late; missing buckets self-heal — first run backfills all 8).
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live
// in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { manhourPeriodSnapshot } from '@/lib/cron-health/registry'
import { runManhourPeriodSnapshot } from '@/lib/manhour/period-snapshot'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// First run computes 8 buckets × ~300 detachments; allow headroom.
export const maxDuration = 300

export const GET = withCronHealth(manhourPeriodSnapshot, async (sb) => {
  return { ...(await runManhourPeriodSnapshot(sb)) }
})
