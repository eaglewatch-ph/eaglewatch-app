// app/api/cron/dmc-signed-overdue/route.ts
// Daily Vercel cron (08:30 PHT): in-app reminder to each Security Assistant whose store's signed DMC is past its due date, plus a daily count
// notice to the Manhour admins / managers. Bearer auth, admin-client guard, heartbeat and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { dmcSignedOverdue } from '@/lib/cron-health/registry'
import { runDmcSignedOverdue } from '@/lib/dmc/overdue-reminder'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(dmcSignedOverdue, async (sb) => {
  const out = await runDmcSignedOverdue(sb)
  // A store-period that failed is counted, not thrown: surface it as a completed-with-issues run (amber), the same way the email pump does.
  return Number(out.errors) > 0 ? { ...out, degraded: true, degraded_detail: `${out.errors} overdue-DMC notice(s) failed; they are retried on the next run` } : { ...out }
})
