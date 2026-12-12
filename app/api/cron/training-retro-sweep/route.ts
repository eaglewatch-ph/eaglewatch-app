// app/api/cron/training-retro-sweep/route.ts
// Daily Vercel-Cron worker: (1) auto-flips retro mode soft→hard at the scheduled time,
// (2) fires deduped personal grace-warning notifications to within-grace guards.
// Mirrors training-recert-sweep. Bearer auth, admin-client guard, heartbeat,
// and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { trainingRetroSweep } from '@/lib/cron-health/registry'
import { runTrainingRetroSweep } from '@/lib/training/retro-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(trainingRetroSweep, async () => {
  return { ...(await runTrainingRetroSweep()) }
})
