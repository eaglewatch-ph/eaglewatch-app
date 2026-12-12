// app/api/cron/payroll-period-auto-close/route.ts
//
// Vercel-Cron-triggered nightly job (01:50 PHT): closes every open payroll period that is past its end date
// plus its grace days (batch override, else the Settings default; rule in lib/payroll/period-auto-close.ts,
// run in lib/payroll/period-auto-close-run.ts). Reopen stays manual: a reopened period is closed again once it is past its grace days.
//
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { payrollPeriodAutoClose } from '@/lib/cron-health/registry'
import { runPeriodAutoClose } from '@/lib/payroll/period-auto-close-run'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(payrollPeriodAutoClose, async (sb) => {
  const { skipped, degradedDetail, ...rest } = await runPeriodAutoClose(sb, todayPHT())
  // withCronHealth reads `skipped === true` (no-op run) and `degraded_detail` (shown on the Cron Health page).
  return {
    ...rest,
    ...(skipped ? { skipped: true, skippedReason: skipped } : {}),
    ...(degradedDetail && rest.degraded ? { degraded_detail: degradedDetail } : {}),
  }
})
