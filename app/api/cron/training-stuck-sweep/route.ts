// app/api/cron/training-stuck-sweep/route.ts
// Daily Vercel-Cron worker: identifies guards with no training activity for
// stuckThresholdDays days, fans out supervisor + admin notifications, and
// stamps stuck_notified_days to deduplicate future runs. Bearer auth,
// admin-client guard, heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { trainingStuckSweep } from '@/lib/cron-health/registry'
import { runTrainingStuckSweep } from '@/lib/training/stuck-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(trainingStuckSweep, async () => {
  return { ...(await runTrainingStuckSweep()) }
})
