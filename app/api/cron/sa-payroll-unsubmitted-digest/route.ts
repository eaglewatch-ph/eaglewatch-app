// app/api/cron/sa-payroll-unsubmitted-digest/route.ts
// Weekly Vercel cron (Mon 11:30 PHT): remind each SA of every elapsed payroll
// period they still owe a Weekly Accomplishment DMC for. Bearer auth, admin
// client, heartbeat and run-outcome recording all live in withCronHealth;
// idempotency is the once-per-SA-per-PHT-day dedup inside the sender, so the
// route is safe to re-run any number of times.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { saPayrollUnsubmittedDigest } from '@/lib/cron-health/registry'
import { runSaPayrollUnsubmittedDigest } from '@/lib/sa-payroll/unsubmitted-digest'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(saPayrollUnsubmittedDigest, async (sb) => {
  return { ...(await runSaPayrollUnsubmittedDigest(sb)) }
})
