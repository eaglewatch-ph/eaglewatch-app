// app/api/cron/discipline-notice-sweep/route.ts
//
// Every 15 minutes: deliver the discipline-case notices a filed Request Back To Duty still owes (#3416). The submit kicks the notice right after the save; this sweep
// covers a lost save reply or a stopped server. It delivers each owed row older than 2 minutes (claim, send, stamp: lib/movements/discipline-notice.ts) and gives up a notice
// owed for more than 24 h. A row whose delivery was unsuccessful stays owed and backs off (15 min, doubling, capped at 2 h) before it is retried, so a later run does not read it again at once:
// the run reports how many owed rows are waiting for a retry. An unsuccessful delivery, a row waiting for a retry or a given-up row marks the run degraded (non-paging amber), never a throw.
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
  if (r.failed > 0) detail.push(`${r.failed} discipline-case notice${r.failed === 1 ? '' : 's'} could not be delivered (retried after a wait)`)
  if (r.waitingUnknown) detail.push('the count of notices waiting for a retry could not be read')
  if (r.waiting > 0) detail.push(`${r.waiting} notice${r.waiting === 1 ? '' : 's'} waiting for a retry`)
  if (r.abandoned > 0) detail.push(`${r.abandoned} notice${r.abandoned === 1 ? '' : 's'} given up after 24 hours`)
  return {
    ...r,
    ...(r.scanned === 0 && r.abandoned === 0 && r.failed === 0 && r.waiting === 0 && !r.waitingUnknown ? { skipped: true } : {}),
    ...(detail.length > 0 ? { degraded: true, degraded_detail: detail.join('; ') } : {}),
  }
})
