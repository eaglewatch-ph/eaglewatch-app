// lib/sa-payroll/corrections/notify.ts  (SERVER-ONLY: fans out through notifyAdmins / the personal-notification helpers)
//
// Notifications of the SA correction-request flow. A notification failure NEVER rolls back or hides what it reports: every
// sender here is best effort, swallows its own errors (logged, never returned) and tells the caller whether it got through.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { escapeHtml } from '@/lib/notifications/email-body-lines'
import { sendEmail } from '@/lib/notifications/email'
import { buildFooter } from '@/lib/notifications/templates'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { APP_URL, loginEmailOff, nudgeEmailChannelOpen } from '@/lib/sa-payroll/unsubmitted-nudge'
import { periodIdForInstant } from './decided-period'
import { formatReviewerChange } from './reviewer-change'
import type { CorrectionKind } from './types'

export const CORRECTION_REQUESTED_KIND = 'sa_payroll.correction_requested'
export const CORRECTION_DECIDED_KIND = 'sa_payroll.correction_decided'

const CORRECTIONS_TABLE = 'sa_soundoff_corrections'

/**
 * The bell row is a broadcast to every admin, including admins who are denied reports-admin, so it carries NO reason, time or
 * fix kind: those live on the gated Corrections page. The SA's name is the only request detail in it.
 */
export function correctionRequestedCopy(i: { saName: string }): { title: string; body: string } {
  return {
    title: 'SA correction requested',
    body: `${i.saName} asked for a payroll correction — review it on SA Payroll → Corrections.`,
  }
}

/** Tells the reviewers a request is waiting. Best effort: never throws; false = the notification did not go out. */
export async function notifyReviewersOfRequest(i: {
  correctionId: string; saId: string; saName: string; soundoffId: string; kind: CorrectionKind
}): Promise<boolean> {
  try {
    const copy = correctionRequestedCopy({ saName: i.saName })
    await notifyAdmins({
      allFailed: 'queue',
      type: CORRECTION_REQUESTED_KIND,
      priority: 'medium',
      resourceType: CORRECTIONS_TABLE,
      resourceId: i.correctionId,
      title: copy.title,
      body: copy.body,
      payload: { correctionId: i.correctionId, saId: i.saId, soundoffId: i.soundoffId, kind: i.kind },
    })
    return true
  } catch (error) {
    console.error('[sa-payroll/corrections] reviewer notification failed', { correctionId: i.correctionId, error })
    return false
  }
}

// ---- the SA half: the reviewer's decision, sent to the SA's own logins -------------------------------------------------------

/** What the SA is told about, per fix. Fixed wording (never the reason the SA typed). */
const FIX_NOUN: Record<CorrectionKind, string> = {
  add_end: 'missing End of Duty',
  add_start: 'missing Start of Duty',
  correct_time: 'sound-off time correction',
  mark_day_off: 'day-off correction',
  trash: 'sound-off removal',
}

const SA_PAYROLL_PATH = '/dashboard/reports/securityassistant/payroll'

type DecidedCopyInput = { decision: 'approved' | 'rejected'; kind: CorrectionKind; targetAt: string; proposedAt: string | null; note: string | null; reviewerProposedAt?: string | null }

/**
 * Pure: the card + email copy. The day is the sound-off's own time in PHT. A rejection carries the reviewer's note verbatim, because
 * "why" is the whole point of telling the SA; callers escape it wherever it is placed into HTML.
 */
export function correctionDecidedCopy(i: DecidedCopyInput): { title: string; body: string } {
  const what = `Your ${FIX_NOUN[i.kind]} request for ${formatPhtDateTime(i.targetAt, 'medium')}`
  const note = i.note?.trim() ? i.note.trim() : null
  if (i.decision === 'approved') {
    const change = formatReviewerChange({ proposedAt: i.proposedAt, reviewerProposedAt: i.reviewerProposedAt ?? null })   // null-safe: untimed kinds have proposedAt null
    return {
      title: 'Correction approved',
      body: `${what} was approved.${change ? ` ${change}.` : ''} Your payroll now counts it.${note ? ` Reviewer's note: ${note}` : ''}`,
    }
  }
  return {
    title: 'Correction not approved',
    body: `${what} was not approved.${note ? ` Reviewer's note: ${note}` : ''} If you still need it fixed, contact your reviewer.`,
  }
}

/** Pure: the `notifications.payload` stored for the card (renderPersonalNotif reads title/body/decision/note from it). */
export function correctionDecidedPayload(i: DecidedCopyInput & {
  correctionId: string; soundoffId: string; periodId: string | null
}): Record<string, unknown> {
  const copy = correctionDecidedCopy(i)
  return {
    correction_id: i.correctionId,
    soundoff_id: i.soundoffId,
    decision: i.decision,
    kind: i.kind,
    title: copy.title,
    body: copy.body,
    note: i.note?.trim() ? i.note.trim() : null,
    period_id: i.periodId,
  }
}

export type SaDecisionResult = {
  notified: number
  emailed: number
  skipped: 'registry_disabled' | 'no_account' | 'opted_out' | null
}

/**
 * Tells the SA's logins (primary + every linked alias) what the reviewer decided. `admin` is the SERVICE-ROLE client: `notifications`
 * and `user_notification_preferences` are own-row-only under RLS, so a session client would never see the SA's opt-out. Call only AFTER
 * the decision committed and the caller's gate passed. May THROW (a failed insert); the caller treats that as "decision saved, SA not
 * notified" and must never undo the decision. The email leg mirrors sendUnsubmittedNudge (registry channel + env flag + an address on
 * file) but every interpolated string is HTML-escaped: the note is free text typed by a reviewer.
 */
export async function notifySaOfDecision(admin: SupabaseClient, i: {
  saId: string; correctionId: string; soundoffId: string; decision: 'approved' | 'rejected'; kind: CorrectionKind
  targetAt: string; proposedAt: string | null; note: string | null; reviewerProposedAt?: string | null
}): Promise<SaDecisionResult> {
  const meta = await getNotificationMeta('personal', CORRECTION_DECIDED_KIND)
  if (!meta.enabled) return { notified: 0, emailed: 0, skipped: 'registry_disabled' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp, error: empErr, status: empStatus } = await (admin as any).from('employees').select('full_name, user_id, linked_user_ids').eq('id', i.saId).maybeSingle()
  // A lost read (status 0) is not "this SA has no login" (that would skip the notice as no_account): throw like an error.
  if (readFailed({ error: empErr, status: empStatus })) throw empErr ?? new Error('employee read never reached the server')
  // Multi-login SAs: match on user_id OR any linked account, or the notice lands in an inbox they no longer sign into.
  const userIds = [...new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean))] as string[]

  const dispatch = await resolveDispatch('personal', CORRECTION_DECIDED_KIND, { subjectGuardUserIds: userIds }, 'sa-payroll')
  if (dispatch.mode === 'skip') return { notified: 0, emailed: 0, skipped: 'registry_disabled' }
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds
  if (targetIds.length === 0) return { notified: 0, emailed: 0, skipped: 'no_account' }

  // The period the fix belongs to, so the card opens ITS grid (?period=). Best effort: an unreadable period list sends the card without one.
  const payload = correctionDecidedPayload({ ...i, periodId: await decidedPeriodId(admin, i.targetAt) })
  let notified = 0
  // The email goes to the SA's one address, so a notified login of THEIRS (primary or linked alias) that turned email off blocks it.
  // Registry routing can add other recipients (an admin): they get the in-app card but never block the email or sign its footer.
  let emailOff = false
  // Same single-address reasoning for an opt-out of this kind; the footer is signed for the SA's first own login that got the card.
  let kindOff = false
  let footerUserId: string | null = null
  const ownLogins = new Set(userIds)
  for (const uid of targetIds) {
    const own = ownLogins.has(uid)
    // Registry mandatory=false -> honour the per-user opt-out.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: pref, error: prefErr, status: prefStatus } = await (admin as any).from('user_notification_preferences').select('prefs, channel_email').eq('user_id', uid).maybeSingle()
    // Unknown opt-out is not "has not opted out": throw (the caller reports "decision saved, couldn't notify").
    if (readFailed({ error: prefErr, status: prefStatus })) throw prefErr ?? new Error('preference read never reached the server')
    if (((pref?.prefs ?? {}) as Record<string, boolean>)[CORRECTION_DECIDED_KIND] === false) { if (own) kindOff = true; continue }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('notifications').insert({
      recipient_id: uid, kind: CORRECTION_DECIDED_KIND, related_guard_id: i.saId, payload,
    })
    if (error) throw error
    notified++
    if (own) {
      footerUserId ??= uid
      if (loginEmailOff(pref)) emailOff = true
    }
  }
  if (notified === 0) return { notified: 0, emailed: 0, skipped: 'opted_out' }

  // The in-app rows are committed: nothing the email leg throws (PII lookup, send) may turn this into "not notified".
  let emailed = 0
  if (!emailOff && !kindOff && nudgeEmailChannelOpen(meta.channels)) {
    try {
      emailed = await emailDecision(i, emp?.full_name, footerUserId)
    } catch (error) {
      console.error('[sa-payroll/corrections] decision email failed', { correctionId: i.correctionId, error })
    }
  }
  return { notified, emailed, skipped: null }
}

async function decidedPeriodId(admin: SupabaseClient, targetAt: string): Promise<string | null> {
  try {
    const r = await readSaPeriods(admin)
    return r.ok ? periodIdForInstant(r.periods, targetAt) : null
  } catch (error) {
    console.error('[sa-payroll/corrections] decided period lookup failed', { error })
    return null
  }
}

/** The email leg: 1 when sent, 0 when the SA has no address or the send failed. May throw (the caller isolates it). */
async function emailDecision(i: {
  saId: string; correctionId: string; decision: 'approved' | 'rejected'; kind: CorrectionKind
  targetAt: string; proposedAt: string | null; note: string | null; reviewerProposedAt?: string | null
}, fullName: unknown, footerUserId: string | null): Promise<number> {
  // email is closed to `authenticated` by the employees column grant: read with the service role, behind the caller's reviewer gate.
  const pii = await loadOneEmployeePii(i.saId, ['email'], 'requireCorrector in correction-review-actions.ts (decision notification, after the reviewer gate)')
  const to = pii?.email
  if (to) {
    const copy = correctionDecidedCopy(i)
    const saName = typeof fullName === 'string' && fullName.trim() ? fullName : 'there'
    const res = await sendEmail({
      to,
      subject: `[Eagle Watch] ${copy.title}`,
      html: [
        `<p>Hi ${escapeHtml(saName)},</p>`,
        `<p>${escapeHtml(copy.body)}</p>`,
        `<p><a href="${APP_URL}${SA_PAYROLL_PATH}">Open SA Payroll</a></p>`,
      ].join('\n') + buildFooter(CORRECTION_DECIDED_KIND, footerUserId, APP_URL),
      log: { source: 'personal', kind: CORRECTION_DECIDED_KIND, resourceType: CORRECTIONS_TABLE, resourceId: i.correctionId },
    })
    if (res.ok) return 1
  }
  return 0
}
