// lib/sa-payroll/day-flag-notify.ts  (SERVER-ONLY: writes `notifications` rows with the service-role client)
//
// The SA notice for "an admin flagged a day on your payroll" (A2 day reviews, PR 2). Copies the send path of
// lib/sa-payroll/corrections/notify.ts#notifySaOfDecision (registry meta + resolveDispatch + the SA's own logins, primary AND linked
// aliases) minus the email leg. The note is free text typed by an admin: it goes ONLY into the SA's own notification payload. It is never
// logged here, and the caller never writes it to the audit log. May THROW a constant-message error (a lost read or a failed insert; never the raw error); the caller treats that as
// "flag saved, SA not notified" and must never undo the flag.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { readOptedOutUserIds } from '@/lib/notifications/kind-opt-out'
import { readFailed } from '@/lib/sa-payroll/read-failed'

export const DAY_FLAGGED_KIND = 'sa_payroll.day_flagged'

export type DayFlagNoticeInput = {
  saId: string; flagId: string; dmcId: string; workDate: string
  periodId: string; periodStart: string; periodEnd: string; note: string
}
export type DayFlagNoticeResult = { notified: number; skipped: 'registry_disabled' | 'no_account' | 'opted_out' | null }

/** Pure: the card copy. Dates are PHT calendar keys (noon-UTC anchored by formatShortDatePHT). */
export function dayFlaggedCopy(i: { workDate: string; periodStart: string; periodEnd: string; note: string }): { title: string; body: string } {
  const day = formatShortDatePHT(i.workDate, { year: true })
  const period = `${formatShortDatePHT(i.periodStart)} – ${formatShortDatePHT(i.periodEnd, { year: true })}`
  return {
    title: 'A day on your payroll was flagged',
    body: `An admin flagged ${day} on your ${period} payroll: ${i.note}`,
  }
}

/** Pure: the `notifications.payload` stored for the card (render-personal.ts reads title/body/note/period_id from it). */
export function dayFlaggedPayload(i: DayFlagNoticeInput): Record<string, unknown> {
  const copy = dayFlaggedCopy(i)
  return {
    flag_id: i.flagId,
    dmc_id: i.dmcId,
    work_date: i.workDate,
    period_id: i.periodId,
    note: i.note,
    title: copy.title,
    body: copy.body,
  }
}

/** `admin` is the SERVICE-ROLE client: `notifications` and `user_notification_preferences` are own-row-only under RLS. */
export async function notifySaOfDayFlag(admin: SupabaseClient, i: DayFlagNoticeInput): Promise<DayFlagNoticeResult> {
  const meta = await getNotificationMeta('personal', DAY_FLAGGED_KIND)
  if (!meta.enabled) return { notified: 0, skipped: 'registry_disabled' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp, error: empErr, status: empStatus } = await (admin as any).from('employees').select('user_id, linked_user_ids').eq('id', i.saId).maybeSingle()
  // A lost read (status 0) is not "this SA has no login": throw like an error.
  if (readFailed({ error: empErr, status: empStatus })) throw new Error('day flag notice employee read failed')
  // Multi-login SAs: primary user_id AND every linked alias, or the notice lands in an inbox they no longer sign into.
  const userIds = [...new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean))] as string[]

  const dispatch = await resolveDispatch('personal', DAY_FLAGGED_KIND, { subjectGuardUserIds: userIds }, 'sa-payroll')
  if (dispatch.mode === 'skip') return { notified: 0, skipped: 'registry_disabled' }
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds
  if (targetIds.length === 0) return { notified: 0, skipped: 'no_account' }

  // Optional kind: honour each login's switch. An UNKNOWN opt-out state delivers (the strict reader says known:false; this is an
  // informational heads-up and a lost preferences read must not swallow it).
  const optOut = await readOptedOutUserIds(admin, targetIds, DAY_FLAGGED_KIND)
  const recipients = optOut.known ? targetIds.filter((u) => !optOut.ids.has(u)) : targetIds
  if (recipients.length === 0) return { notified: 0, skipped: 'opted_out' }

  const payload = dayFlaggedPayload(i)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (admin as any).from('notifications').insert(
    recipients.map((uid) => ({ recipient_id: uid, kind: DAY_FLAGGED_KIND, related_guard_id: i.saId, payload })),
  )
  // Constant error, no cause: a PostgrestError's `details` can echo the inserted row, including the admin's free-text note.
  if (error) throw new Error('day flag notice insert failed')
  return { notified: recipients.length, skipped: null }
}
