// Anomaly: guards are due AWOL notice letters this week but the weekly batch
// has not been approved, inside the reminder window (configured start day →
// Friday). Reuses the SAME pure decide as the awol-batch-reminder cron (R4) so
// the dashboard row and the inbox nudge can never drift. Passes
// lastNudgedOn=null deliberately: the cron's once-per-day dedup cursor must
// NOT hide the dashboard row — it stays visible all day while behind.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAwolSettings } from '@/lib/awol/settings'
import { getMondayOfWeek, computeWhoIsDue } from '@/lib/awol/batch-due'
import { getCurrentBatch, loadDueItems } from '@/lib/awol/batch-queries'
import { approvalDeadline } from '@/lib/awol/deadline'
import { decideBatchReminder, type BatchStatus } from '@/lib/awol/batch-reminder'
import { countQueuedRiders } from '@/lib/awol/returned-queue-server'

const DRILL_HREF = '/dashboard/admin/deployment/awol-notices/batch'

const EMPTY_OK: AnomalyResult = {
  key: 'awol-batch-behind',
  label: 'AWOL letter batch behind schedule',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const awolBatchBehindRule: AnomalyRule = {
  key: 'awol-batch-behind',
  label: 'AWOL letter batch behind schedule',
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    try {
      const today = ctx.today
      const settings = await getAwolSettings()

      // Cheap pre-check with sentinel data — outside the window (toggle off /
      // weekend / before start day) means no batch/due queries at all.
      const pre = decideBatchReminder({
        today,
        startDay: settings.batchReminderStartDay,
        enabled: settings.batchReminderEnabled,
        batchStatus: null,
        dueCount: 1,
        lastNudgedOn: null,
      })
      if (!pre.fire && pre.reason !== 'nothing_due' && pre.reason !== 'batch_handled') return EMPTY_OK

      const weekOf = getMondayOfWeek(today)
      const sb: any = createAdminClient()
      const [batch, dueInputs, queuedRiderCount] = await Promise.all([
        getCurrentBatch(weekOf), loadDueItems(weekOf), countQueuedRiders(sb),
      ])
      const batchStatus: BatchStatus = (batch?.status as BatchStatus) ?? null
      const due = computeWhoIsDue(dueInputs, weekOf)

      // dueCount is rider-inflated so a riders-only week still fires this
      // anomaly; the displayed item below still uses the actual due.length.
      const decision = decideBatchReminder({
        today,
        startDay: settings.batchReminderStartDay,
        enabled: settings.batchReminderEnabled,
        batchStatus,
        dueCount: due.length + queuedRiderCount,
        lastNudgedOn: null,
      })
      if (!decision.fire) return EMPTY_OK

      const deadline = approvalDeadline(weekOf)
      const severity = decision.priority === 'high' ? 'danger' : 'warn'
      // Riders-only weeks (due.length === 0 but riders queued) still fire — the
      // name must not read "0 guards due", and count must include riders so the
      // AnomaliesCard treats the rule as active (isActive = count > 0).
      const name = due.length === 0
        ? `Weekly batch — ${queuedRiderCount} re-mail${queuedRiderCount === 1 ? '' : 's'} to send, not approved`
        : queuedRiderCount > 0
          ? `Weekly batch — ${due.length} guard${due.length === 1 ? '' : 's'} due + ${queuedRiderCount} re-mail${queuedRiderCount === 1 ? '' : 's'}, not approved`
          : `Weekly batch — ${due.length} guard${due.length === 1 ? '' : 's'} due, not approved`
      const items: AnomalyItem[] = [
        {
          id: weekOf,
          name,
          subText: batchStatus === 'draft' ? 'Draft exists — needs approval' : 'No batch started',
          href: DRILL_HREF,
          severity,
        },
      ]
      return {
        ...EMPTY_OK,
        count: due.length + queuedRiderCount,
        severity,
        items,
        subtitle: decision.deadlineDay
          ? `Letters mail TODAY (${deadline})`
          : `Mail by Friday ${deadline}`,
      }
    } catch {
      // getAwolSettings / an unexpected throw — degrade like every other rule.
      return UNAVAILABLE
    }
  },
}
