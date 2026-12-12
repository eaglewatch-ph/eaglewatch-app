// Fan-out for one AWOL (Unverified) auto-flip: the supervisor notice (the
// reliable backbone) + a best-effort guard notice (in-app when the guard has a
// login, email-fallback otherwise, nothing when neither — surfaced to the
// supervisor as "phone them"). Mirrors the arrival-soundoff guard-notify pattern
// (lib/deployment-soundoff/notifications.ts): a direct unified-`notifications`
// insert + gated sendEmail; no fanOutNotifications.
//
// Pure message builders live in ./awol-notify-content.ts (unit-tested there).

import { createAdminClient } from '@/lib/supabase/admin'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { sendEmail } from '@/lib/notifications/email'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import {
  type GuardChannel,
  AWOL_SUPERVISOR_TITLE,
  AWOL_GUARD_EMAIL_SUBJECT,
  buildAwolSupervisorBody,
  buildAwolGuardBody,
  buildAwolGuardEmailHtml,
} from './awol-notify-content'

export type NotifyAwolFlipInput = {
  guard: {
    id: string
    user_id: string | null
    email: string | null
    full_name: string | null
    guard_code: string | null
  }
  /** The lapsed leave's movement_type (e.g. on_emergency_leave). */
  leave: string
  start?: string | null
  end?: string | null
  /** Null only for the (unusual) detachment-less guard — the supervisor notice
   *  is then skipped (no detachment → no detachment supervisor to resolve). */
  detachmentId: string | null
}

/**
 * Notify the supervisor + the guard about an auto-flip. Returns which channel
 * reached the guard so the sweep can report the "could-not-notify" cohort.
 * Never throws — a notification failure must not roll back a committed flip.
 */
export async function notifyAwolFlip(input: NotifyAwolFlipInput): Promise<{ guardChannel: GuardChannel }> {
  const leaveLabel = MOVEMENT_LABEL[input.leave] ?? input.leave.replace(/_/g, ' ')
  const name = input.guard.full_name ?? '(unnamed guard)'
  const code = input.guard.guard_code ?? '—'

  // Resolve the guard's channel first so the supervisor notice can flag "phone
  // them" when the guard is unreachable (in-app needs a login; email needs the
  // EMAIL_NOTIFICATIONS_ENABLED flag + an address on file).
  const emailOn = process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true'
  const guardChannel: GuardChannel = input.guard.user_id
    ? 'in_app'
    : input.guard.email && emailOn
      ? 'email'
      : 'none'

  // 1. Supervisor notice — the reliable backbone. Routed via the registry
  //    (route_via_registry=true) so notifySupervisors resolves recipients with
  //    the service-role client (the sweep has no user session); a
  //    supervisor-less detachment still hits the [no supervisors] admin floor.
  if (input.detachmentId) {
    try {
      await notifySupervisors({
        allFailed: 'queue',
        type: 'awol_unverified_flip',
        priority: 'high',
        detachmentId: input.detachmentId,
        title: AWOL_SUPERVISOR_TITLE,
        body: buildAwolSupervisorBody({ name, code, leaveLabel, start: input.start, end: input.end, guardChannel }),
        payload: { guard_id: input.guard.id, leave: input.leave, start: input.start, end: input.end, guard_channel: guardChannel },
      })
    } catch (e) {
      console.error('[awol-notify] supervisor notice failed', { guardId: input.guard.id, error: e })
    }
  } else {
    console.warn('[awol-notify] guard has no detachment — skipping supervisor notice', { guardId: input.guard.id })
  }

  // 2. Guard notice — best-effort.
  try {
    if (guardChannel === 'in_app' && input.guard.user_id) {
      const admin = createAdminClient()
      // PR2: consult the registry before inserting — the in-app leg now honors
      // the Settings toggle, closing the documented cosmetic-flag gap (this
      // insert previously never called resolveDispatch; see the
      // personal:awol_unverified_flip comment in
      // 20260606210500_seed_awol_unverified_flip_registry.sql).
      const dispatch = await resolveDispatch(
        'personal', 'awol_unverified_flip',
        { subjectGuardUserId: input.guard.user_id, detachmentId: input.detachmentId ?? null },
        'movements',
      )
      if (dispatch.mode === 'skip') {
        // Globally muted in Settings — do NOT insert.
      } else if (dispatch.mode === 'registry') {
        const rows = dispatch.recipientIds.map(uid => ({
          recipient_id: uid,
          kind: 'awol_unverified_flip',
          related_guard_id: input.guard.id,
          related_detachment_id: input.detachmentId,
          payload: { guard_id: input.guard.id, leave: input.leave, start: input.start, end: input.end },
        }))
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error } = await (admin as any).from('notifications').insert(rows)
        if (error) console.error('[awol-notify] guard in-app registry insert failed', { guardId: input.guard.id, code: error.code, error })
      } else {
        // legacy path — unchanged single-recipient insert.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error } = await (admin as any).from('notifications').insert({
          recipient_id: input.guard.user_id,
          kind: 'awol_unverified_flip',
          related_guard_id: input.guard.id,
          related_detachment_id: input.detachmentId,
          payload: { guard_id: input.guard.id, leave: input.leave, start: input.start, end: input.end },
        })
        if (error) console.error('[awol-notify] guard in-app insert failed', { guardId: input.guard.id, code: error.code, error })
      }
    } else if (guardChannel === 'email' && input.guard.email) {
      const meta = await getNotificationMeta('personal', 'awol_unverified_flip')
      if (meta.enabled && meta.channels.includes('email')) {
        await sendEmail({
          to: input.guard.email,
          subject: AWOL_GUARD_EMAIL_SUBJECT,
          html: buildAwolGuardEmailHtml({ name, leaveLabel, start: input.start, end: input.end }),
          log: { source: 'personal', kind: 'awol_unverified_flip', resourceType: 'employees', resourceId: input.guard.id },
          throttle: { source: 'personal', kind: 'awol_unverified_flip' },
        })
      }
    }
  } catch (e) {
    console.error('[awol-notify] guard notice failed', { guardId: input.guard.id, error: e })
  }

  return { guardChannel }
}
