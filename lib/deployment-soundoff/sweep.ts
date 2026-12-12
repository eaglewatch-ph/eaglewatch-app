// lib/deployment-soundoff/sweep.ts
//
// The Arrival Sound-off overdue + reminder sweep (PR5c). Driven by a Vercel
// cron route (app/api/cron/arrival-soundoff-sweep) every 15 minutes. Each run:
//
//   1. Load every open obligation across enabled detachments (getArrivalObligations
//      already enforces the kill-switch, the per-detachment flag, and the launch-date
//      backfill floor — so historical AOs never enter the sweep).
//   2. For each, classifyArrivalSweepAction decides whether to fire the overdue
//      alert, the supervisor escalation, the deployment escalation, and/or the
//      guard reminder this tick.
//   3. Fire + stamp the matching idempotency column so a re-run never double-sends.
//      Each rung is INDEPENDENT — a single tick can fire more than one.
//
// Idempotency lives in four timestamp columns (added in the 5a/escalation-v2
// migrations), surfaced by the reader as overdueNotifiedAt / officerEscalatedAt /
// escalatedNotifiedAt / reminderSentAt. Each row is wrapped in try/catch so one bad
// obligation can't abort the whole sweep (at-least-once alerting is the right
// default — fire THEN stamp).

import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import {
  isArrivalSoundoffGloballyEnabled,
  arrivalSweepLookbackDays,
} from '@/lib/deployment-soundoff/enabled'
import { classifyArrivalSweepAction } from '@/lib/deployment-soundoff/arrival-status'
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  fireArrivalOverdueNotification,
  fireArrivalReminderNotification,
  fireArrivalOfficerEscalationNotification,
  fireArrivalManagerEscalationNotification,
  flushArrivalEmails,
} from '@/lib/deployment-soundoff/notifications'
import type { ArrivalEmailItem } from '@/lib/deployment-soundoff/email-batch'

export type ArrivalSweepResult = {
  scanned: number
  overdueFired: number
  remindersFired: number
  officerEscalationsFired: number
  managerEscalationsFired: number
  errors: number
  /** The lower `effective_date` bound the scan was capped to (observability). */
  dateFrom?: string
  skipped?: string
}

/**
 * The lower `effective_date` bound for a sweep tick: the PHT day `lookbackDays`
 * days before the PHT day of `nowIso`. Pure (no clock) so the window math is
 * unit-testable; the sweep passes its own `now`.
 */
export function computeSweepDateFrom(nowIso: string, lookbackDays: number): string {
  const phtToday = new Date(new Date(nowIso).getTime() + 8 * 3600 * 1000)
    .toISOString()
    .slice(0, 10)
  return addDaysPHT(phtToday, -Math.max(0, lookbackDays))
}

export async function runArrivalSweep(opts?: {
  now?: string
  reminderWindowMinutes?: number
  /** Override the look-back window (PHT days). Defaults to arrivalSweepLookbackDays(). */
  lookbackDays?: number
}): Promise<ArrivalSweepResult> {
  // Redundant with the reader's own kill-switch check, but explicit: a disabled
  // feature does no DB work at all and reports clearly.
  if (!isArrivalSoundoffGloballyEnabled()) {
    return { scanned: 0, overdueFired: 0, remindersFired: 0, officerEscalationsFired: 0, managerEscalationsFired: 0, errors: 0, skipped: 'kill-switch off' }
  }

  const now = opts?.now ?? new Date().toISOString()

  // BOUNDED SCAN (backlog small-item #5): only obligations whose effective_date
  // is within the look-back window — not every obligation since launch each tick.
  // An obligation's actionable life (reminder → just-overdue) is under a day, so
  // a few-day floor keeps the scan O(recent) while still catching cron downtime
  // and a freshly-enabled detachment's recent backlog.
  const dateFrom = computeSweepDateFrom(now, opts?.lookbackDays ?? arrivalSweepLookbackDays())

  // null detachment scope = all enabled detachments. No status filter / no
  // pagination — the sweep classifies every open obligation itself.
  const { rows } = await getArrivalObligations({ detachmentIds: null, dateFrom })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  let overdueFired = 0
  let remindersFired = 0
  let officerEscalationsFired = 0
  let managerEscalationsFired = 0
  let errors = 0

  // Per-run email sink: fire fns push email intents here; ONE flush after the
  // loop sends one batched email per (recipient, rung) — spec PR4 §5.
  const emailSink: ArrivalEmailItem[] = []

  for (const row of rows) {
    try {
      const action = classifyArrivalSweepAction({
        status: row.status,
        now,
        reminderWindowMinutes: opts?.reminderWindowMinutes ?? row.reminderMinutes,
        tier1Minutes: row.escalationTier1Minutes,
        tier2Minutes: row.escalationTier2Minutes,
        overdueAlreadyNotified: row.overdueNotifiedAt != null,
        officerEscalationAlreadySent: row.officerEscalatedAt != null,
        managerEscalationAlreadySent: row.escalatedNotifiedAt != null,
        reminderAlreadySent: row.reminderSentAt != null,
        guardHasAccount: row.guardUserId != null,
      })

      // Each rung has its own try/catch: a rung that fails (e.g. the supervisor lookup behind the overdue rung) is left unstamped and
      // counted, and the remaining rungs still run — the officer/manager escalations need no supervisor lookup.
      if (action.fireOverdue) {
        try {
          await fireArrivalOverdueNotification(row, emailSink)
          // Stamp AFTER firing (at-least-once): if the stamp fails the next run
          // re-fires — acceptable for an alert, far better than silently dropping it.
          const { error } = await admin
            .from('guard_movement_reports')
            .update({ arrival_overdue_notified_at: now })
            .eq('id', row.movementId)
          if (error) throw error
          overdueFired++
        } catch (e) {
          errors++
          console.error('[arrival-sweep] overdue rung failed', { movementId: row.movementId, error: e })
        }
      }

      if (action.fireOfficerEscalation) {
        try {
          await fireArrivalOfficerEscalationNotification(row, emailSink)
          const { error } = await admin
            .from('guard_movement_reports')
            .update({ arrival_escalation_supervisor_at: now })
            .eq('id', row.movementId)
          if (error) throw error
          officerEscalationsFired++
        } catch (e) {
          errors++
          console.error('[arrival-sweep] officer escalation rung failed', { movementId: row.movementId, error: e })
        }
      }

      if (action.fireManagerEscalation) {
        try {
          await fireArrivalManagerEscalationNotification(row, emailSink)
          const { error } = await admin
            .from('guard_movement_reports')
            .update({ arrival_escalated_notified_at: now })
            .eq('id', row.movementId)
          if (error) throw error
          managerEscalationsFired++
        } catch (e) {
          errors++
          console.error('[arrival-sweep] manager escalation rung failed', { movementId: row.movementId, error: e })
        }
      }

      if (action.fireReminder) {
        try {
          await fireArrivalReminderNotification(row, emailSink)
          const { error } = await admin
            .from('guard_movement_reports')
            .update({ arrival_reminder_sent_at: now })
            .eq('id', row.movementId)
          if (error) throw error
          remindersFired++
        } catch (e) {
          errors++
          console.error('[arrival-sweep] reminder rung failed', { movementId: row.movementId, error: e })
        }
      }
    } catch (e) {
      errors++
      console.error('[arrival-sweep] obligation failed', { movementId: row.movementId, error: e })
    }
  }

  // Flush all emails for this run — one batched email per recipient per rung
  // (spec PR4 §5). Wrapped so an email failure can't fail the sweep result.
  //
  // Ordering tradeoff (accepted, not restructured): the per-obligation stamps
  // above are written in the loop, BEFORE this flush runs — so a flush throw
  // or timeout here loses every email this run was supposed to send, and the
  // stamps already written mean those obligations never re-fire. Batching
  // fundamentally requires collect-then-flush (one email per recipient
  // listing every guard that fired this run), so there's no stamp-per-email
  // ordering that avoids this. The `errors` counter below at least makes a
  // lost flush visible to cron-health instead of silently reporting errors:0
  // on a run that actually dropped every notification email. The in-app
  // `notifications` rows (written per-obligation, before the stamp) remain
  // the complete record regardless of what the email flush does.
  try {
    await flushArrivalEmails(
      admin, emailSink,
      rows.map(r => ({ movementId: r.movementId, state: r.status.state })),
    )
  } catch (e) {
    console.error('[arrival-sweep] email flush failed', e)
    errors++
  }

  return { scanned: rows.length, overdueFired, remindersFired, officerEscalationsFired, managerEscalationsFired, errors, dateFrom }
}
