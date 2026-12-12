// app/api/cron/detachment-auto-close/route.ts
//
// Vercel-Cron-triggered nightly job (02:30 PHT): closes stores whose authorized manhours have all
// ended, once the payroll period covering their last day is closed, and tells the admins.
// Reconciles earlier closures whose audit entry or notice is still owed FIRST, even when the kill
// switch (app_settings detachment_auto_close_enabled) is off. Rules: lib/detachments/auto-close.ts;
// run order: lib/detachments/auto-close-run.ts.
//
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { detachmentAutoClose } from '@/lib/cron-health/registry'
import { runAutoClose } from '@/lib/detachments/auto-close-run'
import { recordAutoCloseRun } from '@/lib/detachments/auto-close-record'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(detachmentAutoClose, async (sb) => {
  const today = todayPHT()
  const run = await runAutoClose(sb, today)
  // Save the run for the admin page's "Last night" line; a failed insert is logged inside and never fails the run.
  await recordAutoCloseRun(sb, today, run)
  const { skipped, degradedDetail, ...rest } = run
  // withCronHealth reads `skipped === true` (no-op run) and `degraded_detail` (shown on the Cron Health page).
  return {
    ...rest,
    ...(skipped ? { skipped: true, skippedReason: skipped } : {}),
    ...(degradedDetail && rest.degraded ? { degraded_detail: degradedDetail } : {}),
  }
})
