// app/api/cron/mcdo-form-send/route.ts
//
// UIR -> McDo form sender, every minute (plan Task 9). One run under one lease: recovery, classify, AI pre-send,
// then one POST at a time (new lane first, backlog second). The work lives in lib/mcdo-form/sender.ts.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { mcdoFormSend } from '@/lib/cron-health/registry'
import { runSender } from '@/lib/mcdo-form/sender'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export const GET = withCronHealth(mcdoFormSend, async (sb) => {
  const report = await runSender({ nowIso: new Date().toISOString(), deps: { client: sb } })
  // A run that did nothing on purpose must not drag the duration baseline.
  const skipped = report.idle === true || report.reason === 'lease_busy' || report.reason === 'not_production' || report.reason === 'paused' || report.reason === 'backoff'
  const degraded = report.stepErrors.length > 0
  return {
    ...report,
    skipped,
    ...(degraded ? { degraded: true, degraded_detail: `A pre-send step failed: ${report.stepErrors.join(', ')}` } : {}),
  }
})
