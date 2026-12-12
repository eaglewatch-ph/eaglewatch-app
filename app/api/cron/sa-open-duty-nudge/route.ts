// app/api/cron/sa-open-duty-nudge/route.ts
// Hourly Vercel cron: personal reminder when an SA's duty Start has no End
// (or an orphan End). Bearer auth, admin-client guard, heartbeat, and
// run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { saOpenDutyNudge } from '@/lib/cron-health/registry'
import { runSaOpenDutyNudge } from '@/lib/sa-payroll/open-duty-nudge'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(saOpenDutyNudge, async (sb) => {
  return { ...(await runSaOpenDutyNudge(sb)) }
})
