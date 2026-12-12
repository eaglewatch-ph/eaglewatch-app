// app/api/cron/awol-detection-sweep/route.ts
//
// Vercel-Cron worker that surfaces new AWOL candidates (daily 00:30 PHT) and
// pings admins when any were opened. Bearer auth, admin-client guard,
// heartbeat, and run-outcome recording live in withCronHealth.

import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { awolDetectionSweep } from '@/lib/cron-health/registry'
import { runAwolDetectionSweep } from '@/lib/awol/sweep'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(awolDetectionSweep, async () => {
  const result = await runAwolDetectionSweep()
  if (result.opened > 0) {
    // Best-effort: a notify failure must not record the (successful) sweep as failed.
    try {
      await notifyAdmins({
        allFailed: 'queue',
        type: 'awol.candidate_surfaced',
        priority: 'high',
        title: `${result.opened} new AWOL candidate(s) detected`,
        body: 'Review and confirm in AWOL Notices → Review.',
        payload: { opened: result.opened },
      })
    } catch (notifyErr) {
      console.error('[cron/awol-detection-sweep] notify failed', notifyErr)
    }
  }
  return { ...result }
})
