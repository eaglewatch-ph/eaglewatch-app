// app/api/cron/sa-payroll-period-digest/route.ts
// Daily Vercel cron (05:30 PHT): the day after an SA payroll period ends,
// digest per-SA totals to admins. Bearer auth, admin-client guard, heartbeat,
// and run-outcome recording live in withCronHealth; idempotency lives in the
// runner's end-date cursor (safe to re-run any number of times).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { saPayrollPeriodDigest } from '@/lib/cron-health/registry'
import { runSaPayrollPeriodDigest } from '@/lib/sa-payroll/period-digest'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(saPayrollPeriodDigest, async (sb) => {
  return { ...(await runSaPayrollPeriodDigest(sb)) }
})
