// app/api/cron/discipline-notice-sweep/route.ts
//
// Every 15 minutes: deliver the discipline-case notices a filed Request Back To Duty still owes (#3416). The submit kicks the notice right after the save; this sweep
// covers a lost save reply or a stopped server. It delivers each owed row older than 2 minutes (claim, send, stamp: lib/movements/discipline-notice.ts) and gives up a notice
// owed for more than 24 h. A row that failed this run stays owed and is retried; a failed or given-up row marks the run degraded (non-paging amber), never a throw.
// Only an unreadable outbox throws (a failed run). Bearer auth, admin-client guard, heartbeat and outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { disciplineNoticeSweep } from '@/lib/cron-health/registry'
import { sweepDisciplineNotices } from '@/lib/movements/discipline-notice'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const ROW_START_BUDGET_MS = 40_000   // a row is STARTED only inside this budget; the rest stays owed for the next run

export const GET = withCronHealth(disciplineNoticeSweep, async (sb) => {
  const startMs = Date.now()
  const r = await sweepDisciplineNotices(sb, { startRowsUntil: startMs + ROW_START_BUDGET_MS })
  const detail: string[] = []
  if (r.failed > 0) detail.push(`${r.failed} discipline-case notice${r.failed === 1 ? '' : 's'} could not be delivered (retried next run)`)
  if (r.abandoned > 0) detail.push(`${r.abandoned} notice${r.abandoned === 1 ? '' : 's'} given up after 24 hours`)
  return {
    ...r,
    ...(r.scanned === 0 && r.abandoned === 0 && r.failed === 0 ? { skipped: true } : {}),
    ...(detail.length > 0 ? { degraded: true, degraded_detail: detail.join('; ') } : {}),
  }
})
