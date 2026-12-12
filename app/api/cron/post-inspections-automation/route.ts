// app/api/cron/post-inspections-automation/route.ts
//
// Vercel-Cron (hourly). Post Inspections automation: a missed-round sweep every
// run + an end-of-shift digest when a detachment's shift has just completed.
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live in
// withCronHealth. Service-role reads (findings are system rows). No-ops when the
// admin client is unconfigured (dev). Now(ms) is captured once per invocation.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { postInspectionsAutomation } from '@/lib/cron-health/registry'
import { runPostInspectionsAutomation } from '@/lib/post-inspections/automation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(postInspectionsAutomation, async (sb) => {
  return runPostInspectionsAutomation(sb, Date.now())
})
