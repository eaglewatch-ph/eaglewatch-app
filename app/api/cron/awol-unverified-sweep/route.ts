// app/api/cron/awol-unverified-sweep/route.ts
//
// Vercel-Cron worker for the AWOL (Unverified) auto-status sweep (daily 06:00
// PHT). Bearer auth, admin-client guard, heartbeat, and run-outcome recording
// live in withCronHealth. The sweep self-gates on AWOL_UNVERIFIED_SWEEP_ENABLED
// (returns `{ skipped, wouldFlip }` when off — a dry run that only logs who
// WOULD flip) and aborts without flipping if the cohort exceeds the runaway cap.

import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { awolUnverifiedSweep } from '@/lib/cron-health/registry'
import { runAwolUnverifiedSweep } from '@/lib/movements/awol-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(awolUnverifiedSweep, async () => {
  return { ...(await runAwolUnverifiedSweep({ notify: true })) }
})
