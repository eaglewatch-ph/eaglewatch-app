// app/api/cron/master-sheet-check/route.ts
//
// Daily master sheet check (06:00 PHT): reads the Google master sheet's job-specs tab, compares it with the app (job specs, headcount per
// day, statuses) and publishes the differences the Tools page, the IDOF "Sheet vs IDOF" tab, the card and the dashboard rule show.
// The work lives in lib/master-sheet/run-check.ts. The handler throws on failure (withCronHealth records it); a check that is
// already running, or one a newer check has overtaken, is `skipped`.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { masterSheetCheck } from '@/lib/cron-health/registry'
import { runMasterSheetCheck } from '@/lib/master-sheet/run-check'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(masterSheetCheck, async (sb) => {
  const res = await runMasterSheetCheck(sb, 'cron', null, todayPHT())
  return 'skipped' in res ? { skipped: true, reason: res.reason } : { run_id: res.runId, open: res.open, resolved: res.resolved }
})
