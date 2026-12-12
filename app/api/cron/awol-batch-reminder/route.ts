// app/api/cron/awol-batch-reminder/route.ts
// Weekday (09:00 PHT) Vercel cron: nudge deployment admins when guards are due
// AWOL notice letters this week and the weekly batch has not been approved.
// Escalates from the configured start day (default Wednesday) to the Friday
// mail deadline; at most one nudge per day; self-silences on approval. Bearer
// auth, admin-client guard, heartbeat, and run-outcome recording live in
// withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { awolBatchReminder } from '@/lib/cron-health/registry'
import { todayPHT } from '@/lib/datetime/pht'
import { getMondayOfWeek, computeWhoIsDue } from '@/lib/awol/batch-due'
import { getCurrentBatch, loadDueItems } from '@/lib/awol/batch-queries'
import { approvalDeadline } from '@/lib/awol/deadline'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { countQueuedRiders, countReturnedQueue } from '@/lib/awol/returned-queue-server'
import {
  BATCH_REMINDER_KIND,
  BATCH_REMINDER_ENABLED_KEY,
  BATCH_REMINDER_START_DAY_KEY,
  BATCH_REMINDER_CURSOR_KEY,
  decideBatchReminder,
  buildReminderMessage,
  parseBatchReminderEnabled,
  parseBatchReminderStartDay,
  type BatchStatus,
} from '@/lib/awol/batch-reminder'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const GET = withCronHealth(awolBatchReminder, async (sb) => {
  // Registry kill-switch — mirrors mcdo-import-reminder: a disabled kind is a
  // healthy skip (any stale failCount resets; duration not folded).
  const { data: reg } = await sb
    .from('notification_registry')
    .select('enabled')
    .eq('source', 'admin')
    .eq('key', BATCH_REMINDER_KIND)
    .maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'registry_disabled' }

  const today = todayPHT()
  const { data: settings } = await sb
    .from('app_settings')
    .select('key, value')
    .in('key', [BATCH_REMINDER_ENABLED_KEY, BATCH_REMINDER_START_DAY_KEY, BATCH_REMINDER_CURSOR_KEY])
  const cfg = new Map<string, string>(
    ((settings ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]),
  )
  const enabled = parseBatchReminderEnabled(cfg.get(BATCH_REMINDER_ENABLED_KEY))
  const startDay = parseBatchReminderStartDay(cfg.get(BATCH_REMINDER_START_DAY_KEY))
  const lastNudgedOn = (cfg.get(BATCH_REMINDER_CURSOR_KEY) ?? '').trim() || null

  // Phase 1 — pre-query gates only (R3). Sentinel data (dueCount=1,
  // batchStatus=null) cannot trigger the two data-dependent skip reasons, so a
  // skip here means no batch/due queries ran → cheap no-op, don't fold duration.
  const phase1 = decideBatchReminder({ today, startDay, enabled, batchStatus: null, dueCount: 1, lastNudgedOn })
  if (!phase1.fire && phase1.reason !== 'nothing_due' && phase1.reason !== 'batch_handled') {
    return { skipped: true, reason: phase1.reason }
  }

  // Phase 2 — real data. These runs cost the same whether or not they fire, so
  // they record as normal ok and fold into the duration baseline.
  const weekOf = getMondayOfWeek(today)
  const [batch, dueInputs, queuedRiderCount, unresolvedReturnedCount] = await Promise.all([
    getCurrentBatch(weekOf), loadDueItems(weekOf), countQueuedRiders(sb), countReturnedQueue(sb),
  ])
  const batchStatus: BatchStatus = (batch?.status as BatchStatus) ?? null
  const due = computeWhoIsDue(dueInputs, weekOf)
  // dueCount is rider-inflated so a riders-only week still fires (and never
  // hits nothing_due); the message below reports the ACTUAL due count.
  const decision = decideBatchReminder({
    today, startDay, enabled, batchStatus, dueCount: due.length + queuedRiderCount, lastNudgedOn,
  })

  if (!decision.fire) {
    return { fired: false, reason: decision.reason, week_of: weekOf, due_count: due.length, batch_status: batchStatus }
  }

  const deadline = approvalDeadline(weekOf)
  const { title, body } = buildReminderMessage({
    dueCount: due.length,
    weekOf,
    deadline,
    daysLeft: decision.daysLeft,
    deadlineDay: decision.deadlineDay,
    batchStatus,
    riderCount: queuedRiderCount,
    unresolvedReturnedCount,
  })
  await notifyAdmins({
    allFailed: 'queue',
    type: BATCH_REMINDER_KIND,
    priority: decision.priority,
    title,
    body,
    payload: {
      week_of: weekOf, due_count: due.length, batch_status: batchStatus, deadline, days_left: decision.daysLeft,
      rider_count: queuedRiderCount, unresolved_returned_count: unresolvedReturnedCount,
    },
  })
  // Cursor AFTER the notify resolves — at most one nudge per PHT day.
  await sb
    .from('app_settings')
    .upsert({ key: BATCH_REMINDER_CURSOR_KEY, value: today }, { onConflict: 'key' })

  return {
    fired: true, week_of: weekOf, due_count: due.length, batch_status: batchStatus, days_left: decision.daysLeft,
    rider_count: queuedRiderCount, unresolved_returned_count: unresolvedReturnedCount,
  }
})
