// app/api/cron/accessibility-nudge/route.ts
// Weekly Vercel cron (Mondays 09:00 PHT / 01:00 UTC): nudge every overdue
// non-admin user for a missing accessibility report. Bearer auth, admin-client
// guard, heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { accessibilityNudge } from '@/lib/cron-health/registry'
import { runAccessibilityNudge } from '@/lib/accessibility/nudge'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(accessibilityNudge, async (sb) => {
  const { applied, skipped, failed } = await runAccessibilityNudge(sb, {
    userIds: 'all',
    actorUserId: null,
    source: 'cron',
  })
  return { applied, skipped: skipped.length, failed }
})
