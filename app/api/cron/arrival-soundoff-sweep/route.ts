// app/api/cron/arrival-soundoff-sweep/route.ts
//
// Vercel-Cron worker for the Arrival Sound-off overdue + reminder sweep (every
// 15 min). Bearer auth, admin-client guard, heartbeat, and run-outcome
// recording live in withCronHealth. The sweep self-gates on the
// ARRIVAL_SOUNDOFF_ENABLED kill-switch (returns `skipped` when off) and is
// idempotent via its two timestamp columns, so re-runs never double-send.

import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { arrivalSoundoffSweep } from '@/lib/cron-health/registry'
import { runArrivalSweep } from '@/lib/deployment-soundoff/sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(arrivalSoundoffSweep, async () => {
  return { ...(await runArrivalSweep()) }
})
