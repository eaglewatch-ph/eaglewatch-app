// app/api/cron/training-recert-sweep/route.ts
// Daily Vercel-Cron worker: finds module cycles whose refresher is due_soon / overdue, fans
// out a supervisor "refresher due" notice AND a guard-personal "your refresher is due" notice
// (both deduped per cycle), and stamps refresher_notified_tiers. Mirrors
// training-stuck-sweep. Bearer auth, admin-client guard, heartbeat, and
// run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { trainingRecertSweep } from '@/lib/cron-health/registry'
import { runTrainingRecertSweep } from '@/lib/training/recert-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(trainingRecertSweep, async () => {
  return { ...(await runTrainingRecertSweep()) }
})
