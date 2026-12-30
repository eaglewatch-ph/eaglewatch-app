// lib/notifications/supervisor-notify.ts
//
// NOT a 'use server' module, deliberately — same reason as its admin twin in
// admin-notify.ts. With the directive, `notifySupervisors` was a POST endpoint
// with no auth check, taking an arbitrary `detachmentId` unrelated to the
// caller plus an attacker-authored title/body, and fanning it out to every
// supervisor and covering-supervisor of that site (email included, where the
// registry configures that channel).
//
// `server-only` makes a client import a build error instead of a silent new
// endpoint. Every existing importer is a server module.
// Found by scripts/check-action-authz.mjs; see .github/workflows/README.md.
import 'server-only'
import { randomUUID } from 'node:crypto'

import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from './registry'
import { sendEmail, type SendEmailArgs, type SendEmailResult } from './email'
import { enqueueEmailRetryOutcome, recipientsAlreadyQueued } from './email-retry'
import { renderSupervisorEmailBody } from './supervisor-email-body'
import { detachmentSupervisorUserIds } from './resolve-audience'
import { collectSupervisorUserIds } from './collect-supervisor-ids'
import { readOptedOutUserIds } from './kind-opt-out'
import { fanoutCapExceeded, logCappedBlast } from './fanout-cap'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { summaryIsOn } from '@/lib/supervisor-summary/sections'
import { notificationIdempotencyKey } from './idempotency'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

export type SupervisorNotifyInput = {
  type: string
  priority: 'critical' | 'high' | 'medium' | 'low'
  detachmentId: string
  title: string
  body: string
  payload?: Record<string, unknown>
  /** Contextual audience input for registry-routed kinds whose audience
   *  includes {"t":"filer"} (e.g. movement_flagged). Resolved by
   *  resolveAudience via ctx — no DB lookup. Omit for detachment-audience
   *  kinds. */
  filerUserId?: string | null
  /** Optional subtractive channel restriction (e.g. ['in_app'] to suppress the
   *  email copy while keeping the in-app broadcast) — mirrors
   *  AdminNotifyInput.restrictChannels. Used by the digest cadence dial
   *  (PR4) to hold back a digest's email leg without touching who receives
   *  it or the in-app row. Omit ⇒ no restriction (today's behavior). */
  restrictChannels?: ('in_app' | 'email')[]
  /** Stable base (`<kind>:<window>:<detachment id>`) for a windowed digest whose caller may retry after giving its cadence slot back
   *  (#1953): each recipient's email carries the provider Idempotency-Key `<base>:<recipient id>:<payload hash>` (idempotency.ts), so an
   *  identical retry is delivered once and a changed one is never rejected. Omit for one-shot notices. Mirrors AdminNotifyInput. */
  idempotencyBase?: string
  /** REQUIRED: what happens when EVERY recipient's email send failed (#3107; owner decision 2026-12-07). 'queue' = a one-shot notice: each failed
   *  recipient is parked for the email-retry cron as in a partial success and the email leg counts as handled (emailSent true). 'caller-retries' =
   *  the caller re-sends the whole notice itself when emailSent is false (cadence slot released, cursor not advanced): nothing is queued, a queued
   *  copy as well would reach a recipient twice. Pick 'caller-retries' only after reading that the caller really re-sends; when unsure, 'queue'.
   *  Mirrors AdminNotifyInput.allFailed. */
  allFailed: 'queue' | 'caller-retries'
  /** Local epoch ms every recipient's email must end by (a cron route's limit minus a margin); passed to each sendEmail as `notAfter`.
   *  A send cut by it is an ordinary unsuccessful one, so `allFailed` decides what happens next. Omit for the default send bounds. */
  notAfter?: number
  /** STRICT filer routing for a notice that is meant for exactly one person (the filer): deliver ONLY when the registry resolved a recipient
   *  (dispatch mode 'registry'). When the dispatcher kill switch selects legacy routing, or the audience resolved to nobody and the dispatcher fell
   *  back to legacy, return a not-delivered result BEFORE the legacy fan-out and the `[no supervisors]` admin stand-in: the notice is never
   *  broadened to the detachment's supervisors or an admin. A failed registry or recipient lookup THROWS in this mode (it is not a "nobody to send to"
   *  answer), so the caller can retry. Default off: every existing caller is unchanged. */
  registryOnly?: boolean
  /** For a cron caller that stamps a dedup marker after a delivered result: resolve the registry audience STRICTLY, so a failed supervisor
   *  lookup (or registry read) is "not delivered, nothing sent" instead of the non-strict fail-open smaller audience, which would send to the
   *  others only and be stamped as done while the supervisors never heard (#2521). The result is the same one the legacy lookup-failure branch
   *  returns, so the caller retries next run. Ignored when `registryOnly` is set (that mode already resolves strictly and THROWS). Default off:
   *  every other caller keeps today's fail-open behavior. */
  strictLookup?: boolean
  /** Set ONLY by the cron senders whose subject the morning summary (`portal.daily_summary`, lib/supervisor-summary) already lists: the
   *  in-app rows of the site's supervisors are not written while that kind has a real, enabled and routed registry row. Everyone else in the audience,
   *  the email leg and the "[no supervisors]" stand-in are unchanged, and a folded row reads as delivered. */
  inboxVia?: 'daily-summary'
}

/** What notifySupervisors did. `emailSent` = the provider accepted at least one email in THIS call; false when nothing went out (kind
 *  skipped or without an email channel, restricted to in-app, 0 recipients, fan-out cap, every send failed under `allFailed: 'caller-retries'`; under 'queue' the failed sends are parked and this is true). A caller holding a
 *  once-per-window email slot (digest cadence) gives it back on false (releaseCadenceWhenNoEmail). Not set when it THROWS. */
export type SupervisorNotifyResult = {
  emailSent: boolean
  /** An in-app row was expected from THIS call: the in_app channel was not restricted away AND there was a row to write (kind not skipped, at
   *  least one recipient left after opt-outs, or the `[no supervisors]` stand-in). A caller that advances a cursor only on delivery (#2208)
   *  treats `inAppExpected && !inAppWritten` as "not delivered". */
  inAppExpected: boolean
  /** The expected in-app insert succeeded (false when none was expected, or the insert returned an error). */
  inAppWritten: boolean
  /** Set only when true: the email channel was in effect and its leg failed with nobody holding the email: the supervisor / recipient lookup failed, OR at
   *  least one send was attempted, none was accepted, at least one failed for real (not suppressed or held) and the email-retry queue holds no copy (a
   *  failed or skipped insert, quota, or `allFailed: 'caller-retries'`). "Nobody to email" (0 recipients, everyone opted out or without an address, the
   *  fan-out cap), a suppressed or held send (throttle, pause, daily reserve, the email feature flag switched off: dropped on purpose) and a skipped kind are NOT failures. A cursor-advancing
   *  caller whose notice is EMAIL-ONLY (no in-app row to check) reads it through supervisorNoticeDelivered (notice-delivered.ts). Mirrors AdminNotifyResult. */
  emailFailed?: boolean
}

/** What a queued supervisor email keeps so the email-retry cron can re-run notifySupervisors' own audience decision (stored on
 *  email_retry_queue.audience_context): the detachment, the filer context and the strict-filer-routing flag. */
export type SupervisorAudienceContext = { detachmentId: string; filerUserId?: string | null; registryOnly?: boolean }

/** Is `personId` among the people notifySupervisors would email NOW for a notice with this stored context? The same decision path: resolveDispatch
 *  (STRICT: kill switch, enabled, registry audience, the empty-audience floor), and for a legacy outcome the detachment's supervisors, except under
 *  `registryOnly` where legacy means "not delivered". Resolves false on a definite "no"; THROWS when a read fails so the cron keeps the row. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function supervisorEmailAudienceIncludes(admin: any, kind: string, stored: SupervisorAudienceContext, personId: string): Promise<boolean> {
  const dispatch = await resolveDispatch('supervisor', kind, { detachmentId: stored.detachmentId, filerUserId: stored.filerUserId ?? null }, 'supervisor', true)
  if (dispatch.mode === 'skip') return false
  if (dispatch.mode === 'registry') return dispatch.recipientIds.includes(personId)
  if (stored.registryOnly) return false
  return (await detachmentSupervisorUserIds(admin, stored.detachmentId, getRequestTodayPHT())).includes(personId)
}

const notDelivered: SupervisorNotifyResult = { emailSent: false, inAppExpected: false, inAppWritten: false }
/** The in-app leg is in effect unless the caller restricted it away (`restrictChannels` without 'in_app'). */
const inAppAllowed = (input: SupervisorNotifyInput): boolean => !input.restrictChannels || input.restrictChannels.includes('in_app')
/** The caller did not restrict the email leg away (the registry's own channels are not known on the lookup-failure paths). */
const emailAllowed = (input: SupervisorNotifyInput): boolean => !input.restrictChannels || input.restrictChannels.includes('email')

/** `sent`: the provider took at least one send, or the email-retry queue holds a copy (what `emailSent` reports). `failed`: nobody holds the email
 *  (see SupervisorNotifyResult.emailFailed); never true together with `sent`. */
type EmailLegResult = { sent: boolean; failed: boolean }
const NOT_EMAILED: EmailLegResult = { sent: false, failed: false }

/** Email the resolved supervisor recipients when the registry kind allows email
 *  and the recipient hasn't turned off email globally (channel_email). Reads via
 *  the service-role client so a headless cron can fan out. Best-effort. */
async function emailSupervisorRecipients(input: SupervisorNotifyInput, recipientIds: string[]): Promise<EmailLegResult> {
  const audienceContext: SupervisorAudienceContext = {
    detachmentId: input.detachmentId, filerUserId: input.filerUserId ?? null, ...(input.registryOnly ? { registryOnly: true } : {}),
  }
  if (recipientIds.length === 0) return NOT_EMAILED
  const meta = await getNotificationMeta('supervisor', input.type)
  if (!Array.isArray(meta.channels) || !meta.channels.includes('email')) return NOT_EMAILED
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: people, error: peopleErr } = await (admin as any).from('profiles').select('id, email').in('id', recipientIds)
  if (peopleErr) {
    console.error('[notifySupervisors] recipient email lookup failed', peopleErr)
    return { sent: false, failed: true }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: prefs } = await (admin as any).from('user_notification_preferences').select('user_id, channel_email').in('user_id', recipientIds)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prefByUser = new Map<string, boolean>((prefs ?? []).map((p: any) => [p.user_id, p.channel_email]))
  const inboxUrl = `${APP_URL}/dashboard/supervisors-portal/notifications`
  const html = renderSupervisorEmailBody(input, inboxUrl, { appUrl: APP_URL })
  const recipients = ((people ?? []) as any[])  // eslint-disable-line @typescript-eslint/no-explicit-any
    .filter((p) => p.email && (prefByUser.get(p.id) ?? true) !== false)
  if (fanoutCapExceeded(meta.email_fanout_cap, recipients.length)) {
    await logCappedBlast('supervisor', input.type, recipients.length, `[${input.priority.toUpperCase()}] ${input.title}`)
    return NOT_EMAILED
  }
  const subject = `[${input.priority.toUpperCase()}] ${input.title}`
  // A keyed notice whose rendered content drifted since an earlier attempt gets a different provider key, so a replay would double a copy that already
  // sits in the retry queue (pending or delivered): that recipient is handled by the queue (#3172). A failed read sends as before.
  const alreadyQueued = input.idempotencyBase ? await recipientsAlreadyQueued(input.idempotencyBase, recipients.map((p) => ({ id: p.id as string, email: p.email as string }))) : new Set<string>()
  const toSend = recipients.filter((p) => !alreadyQueued.has(p.id))
  const skippedQueued = recipients.length - toSend.length
  if (toSend.length === 0) return { sent: skippedQueued > 0, failed: false }
  const attempted: { args: SendEmailArgs; result: SendEmailResult }[] = []
  const results = await Promise.all(toSend.map(async (p) => {
    const args: SendEmailArgs = {
      to: p.email, subject, html,
      // Stable per (window, recipient, payload): a released-slot retry of the same window cannot double-send (#1995).
      // A one-shot notice (no base) still gets a random key so a queued retry cannot double-deliver (#2288).
      idempotencyKey: input.idempotencyBase ? notificationIdempotencyKey(input.idempotencyBase, p.id, subject, html, p.email) : `notice:${randomUUID()}`,
      log: { source: 'supervisor', kind: input.type, resourceType: 'detachments', resourceId: input.detachmentId },
      throttle: { source: 'supervisor', kind: input.type },
      ...(input.notAfter !== undefined ? { notAfter: input.notAfter } : {}),
    }
    try {
      const result = await sendEmail(args)
      attempted.push({ args, result })
      return result
    } catch (err) {
      console.error('[notifySupervisors] email failed', { recipientId: p.id, kind: input.type, error: err })
      const result = { ok: false as const, error: 'send failed' }
      attempted.push({ args, result })
      return result
    }
  }))
  const anyAccepted = results.some((r) => r.ok)
  // Partial success: the caller treats "any accepted" as the email leg done, so the recipients whose own send failed would never be mailed
  // again; park them for the email-retry cron (#2288). When EVERY send failed, only a 'queue' sender parks them (#3107): a 'caller-retries'
  // sender re-sends the whole notice itself (cadence slot released, cursor not advanced), and a queued copy as well would reach a recipient twice.
  // A held or suppressed send (throttle, pause, daily reserve) is never queued: enqueueEmailRetry skips it.
  if (anyAccepted) {
    await Promise.all(attempted.map((a) => enqueueEmailRetryOutcome(a.args, a.result, { audienceContext })))
    return { sent: true, failed: false }
  }
  const failedForReal = attempted.filter((a) => !a.result.ok && !a.result.suppressed)
  // The queue holds a skipped recipient's copy and nobody failed for real (the rest were suppressed): the queue owns that delivery, so a caller must not re-send.
  if (skippedQueued > 0 && failedForReal.length === 0) return { sent: true, failed: false }
  if (input.allFailed === 'queue' && failedForReal.length > 0) {
    const stored = await Promise.all(attempted.map((a) => enqueueEmailRetryOutcome(a.args, a.result, { audienceContext })))
    // The queue now owns delivery, as for the failed recipients of a partial success. Only a row that was really inserted counts: a deliberate skip
    // (channel off, quota, a suppressed recipient) or a failed insert leaves nobody holding the email, so report not sent.
    // One recipient's stored copy does not cover another's: EVERY recipient whose send failed for real needs its own stored row. A 'failed' insert or a
    // 'skipped' one (e.g. monthly quota has no retry plan) leaves that recipient with no copy anywhere, so the email-only caller must retain the notice.
    const queued = attempted.every((a, i) => a.result.ok || a.result.suppressed || stored[i] === 'queued')
    return { sent: queued, failed: !queued }
  }
  // 'caller-retries' (nothing queued) with a real failure: nobody holds the email. Everything suppressed or held is not a failure.
  return { sent: false, failed: failedForReal.length > 0 }
}

/** Drop the recipients who switched this OPTIONAL kind off (one strict chunked prefs read). Mandatory registry kinds and kinds outside
 *  OPTIONAL_NOTIFICATIONS pass through untouched. If the preferences cannot be read the answer is UNKNOWN and we DELIVER to everyone: an
 *  opt-out only ever applies to an optional kind, so the worst case is one extra optional notice, whereas skipping would silently drop a notice
 *  from supervisors who never opted out (same direction as admin-notify's failed-prefs branch). Constant log text only (h14). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function keepOptedIn(admin: any, ids: string[], kind: string, isMandatory: boolean): Promise<string[]> {
  if (isMandatory || ids.length === 0) return ids
  const read = await readOptedOutUserIds(admin, ids, kind)
  if (!read.known) {
    console.error('[notifySupervisors] opt-out read failed; delivering to every resolved recipient')
    return ids
  }
  return read.ids.size === 0 ? ids : ids.filter((id) => !read.ids.has(id))
}

/** Insert the in-app rows and INSPECT the result (h19): supabase-js resolves with { error } instead of throwing, so an unchecked insert silently
 *  drops the notice. Same convention as admin-notify's insertNotificationRow: log a constant message with the error object and carry on (the email leg
 *  and the audit row still run; a notifier must not fail the action that triggered it). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function insertSupervisorRows(admin: any, rows: unknown[]): Promise<boolean> {
  if (rows.length === 0) return true
  const { error } = await admin.from('supervisor_notifications').insert(rows)
  if (error) console.error('[notifySupervisors] insert failed', error)
  return !error
}

/** Kinds whose summary section follows a page that lists only a supervisor's OWN sites (expiring files, roster, training):
 *  the summary counts them over own sites only, so a coverer keeps the row. */
const OWN_SITES_ONLY = new Set([
  'document.expiry_digest', 'doc201.expired_backlog_digest', 'accessibility.overdue_digest', 'training.refresher_due',
  'training.guard_stuck', 'guard.fatigue_digest',
])

/** The recipients who still get their own inbox row. Any doubt (no registry row, a failed read) keeps every row. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function inboxRecipients(admin: any, input: SupervisorNotifyInput, ids: string[]): Promise<string[]> {
  if (input.inboxVia !== 'daily-summary' || ids.length === 0) return ids
  try {
    const { data, error } = await admin.from('notification_registry').select('enabled, route_via_registry')
      .eq('source', 'supervisor').eq('key', 'portal.daily_summary').maybeSingle()
    if (error || !summaryIsOn(data)) return ids
    let covered: string[]
    if (OWN_SITES_ONLY.has(input.type)) {
      const sups = await admin.from('detachment_supervisors').select('employees!employee_id(user_id, linked_user_ids, status)')
        .eq('detachment_id', input.detachmentId)
      if (sups.error) return ids
      covered = collectSupervisorUserIds(sups.data, [])
    } else {
      covered = await detachmentSupervisorUserIds(admin, input.detachmentId, getRequestTodayPHT())
    }
    const skip = new Set(covered)
    return ids.filter((id) => !skip.has(id))
  } catch (e) {
    console.error('[notifySupervisors] daily-summary fold check failed; writing every row', e)
    return ids
  }
}

/** Write the in-app rows left after the daily-summary fold. A row carried by the summary counts as written. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function writeInbox(admin: any, input: SupervisorNotifyInput, rows: { recipient_user_id: string }[]): Promise<{ inAppExpected: boolean; inAppWritten: boolean }> {
  const inAppExpected = inAppAllowed(input) && rows.length > 0
  if (!inAppExpected) return { inAppExpected, inAppWritten: false }
  const own = new Set(await inboxRecipients(admin, input, rows.map((r) => r.recipient_user_id)))
  return { inAppExpected, inAppWritten: await insertSupervisorRows(admin, rows.filter((r) => own.has(r.recipient_user_id))) }
}

/**
 * Sends a notification targeting all supervisors of a detachment.
 *
 * PR 3 (Task 11): writes to the new `supervisor_notifications` table with RLS
 * `recipient_user_id = auth.uid()` so supervisors can actually read their
 * own messages. The PR 2 stop-gap used `admin_notifications` with a payload
 * `target_supervisor_user_ids` field — but RLS on that table is admin-only-
 * SELECT, so every supervisor message was invisible to its recipient.
 *
 * Active coverage supervisors (dar_supervisor_coverage row covering today)
 * are also included in the recipient set.
 *
 * Gracefully falls back when the detachment has zero supervisors/coverage
 * — writes a stand-in admin_notifications row with `[no supervisors]`
 * prefix so the action isn't silently dropped. A FAILED supervisor/coverage
 * read is not "zero supervisors": it writes no stand-in and returns
 * not-delivered, so a cursor-advancing caller retries (#2266).
 */
export async function notifySupervisors(input: SupervisorNotifyInput): Promise<SupervisorNotifyResult> {
  const strictLookup = input.strictLookup === true && input.registryOnly !== true
  let dispatch: Awaited<ReturnType<typeof resolveDispatch>>
  try {
    dispatch = await resolveDispatch(
      'supervisor', input.type,
      { detachmentId: input.detachmentId, filerUserId: input.filerUserId ?? null },
      'supervisor',
      input.registryOnly === true || strictLookup,
    )
  } catch (e) {
    if (!strictLookup) throw e
    // A failed read is NOT "zero recipients" and not a smaller audience: nothing goes to anyone, and not delivered so the cron retries.
    console.error('[notifySupervisors] strict recipient lookup failed; not delivered', e)
    return { emailSent: false, inAppExpected: inAppAllowed(input), inAppWritten: false, ...(emailAllowed(input) ? { emailFailed: true } : {}) }
  }
  if (dispatch.mode === 'skip') return notDelivered
  // Strict mode (see registryOnly): anything but a registry-resolved audience ends here, before any legacy fan-out or stand-in.
  if (input.registryOnly && dispatch.mode !== 'registry') return notDelivered

  // Registry row is the source of truth for `mandatory` (React-cache()'d,
  // so this is not an extra DB hit — emailSupervisorRecipients re-reads the
  // same cached row below).
  const meta = await getNotificationMeta('supervisor', input.type)
  const isMandatory = meta.mandatory

  if (dispatch.mode === 'registry') {
    const admin = createAdminClient()
    const recipientIds = await keepOptedIn(admin, dispatch.recipientIds, input.type, isMandatory)
    const rows = recipientIds.map(uid => ({
      recipient_user_id: uid, kind: input.type, priority: input.priority,
      detachment_id: input.detachmentId, title: input.title, body: input.body,
      payload: { ...(input.payload ?? {}), detachment_id: input.detachmentId, mandatory: isMandatory },
    }))
    // A retry that already emailed passes restrictChannels ['in_app'] (emailed-notice.ts); one that must not repeat the inbox rows passes ['email'].
    const { inAppExpected, inAppWritten } = await writeInbox(admin, input, rows)
    let leg = NOT_EMAILED
    if (recipientIds.length > 0 && emailAllowed(input)) {
      leg = await emailSupervisorRecipients(input, recipientIds)
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.admin_notification.create, resourceType: 'detachments', resourceId: input.detachmentId,
      metadata: { type: input.type, priority: input.priority, target_supervisor_count: recipientIds.length, via: 'registry' },
    }).catch(() => {})
    return { emailSent: leg.sent, inAppExpected, inAppWritten, ...(leg.failed ? { emailFailed: true } : {}) }
  }
  // dispatch.mode === 'legacy' → supervisor + coverage resolution +
  // [no supervisors] admin fallback below — also the empty floor.

  // Service-role client: this runs from crons with no user session, where a cookie-session read is `anon` and 42501s (#2266).
  const admin = createAdminClient()
  // PHT, not UTC (invariant #5): a bare toISOString() is still yesterday from 00:00-08:00 PHT, which silently drops a stand-in whose
  // coverage window starts today.
  const today = getRequestTodayPHT()

  // Resolve recipient user IDs: primary supervisors + active covering supervisors (shared fold: permanent-out supervisors skipped, deduped).
  let userIds: string[]
  try {
    userIds = await detachmentSupervisorUserIds(admin, input.detachmentId, today)
  } catch (e) {
    // A failed read is NOT "zero supervisors": no [no supervisors] stand-in, and not delivered so a cursor-advancing caller retries.
    console.error('[notifySupervisors] supervisor lookup failed; not delivered', e)
    return { emailSent: false, inAppExpected: inAppAllowed(input), inAppWritten: false, ...(emailAllowed(input) ? { emailFailed: true } : {}) }
  }

  if (userIds.length === 0) {
    // Restricted away from in-app (a retry that only owes the email): no stand-in either.
    if (!inAppAllowed(input)) return notDelivered
    // Stand-in admin notification so the failed fan-out isn't silently dropped.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: standInErr } = await (admin as any).from('admin_notifications').insert({
      type: input.type,
      priority: input.priority,
      detachment_id: input.detachmentId,
      resource_type: 'detachments',
      resource_id: input.detachmentId,
      title: `[no supervisors] ${input.title}`,
      body: input.body,
      payload: input.payload ?? {},
    })
    if (standInErr) console.error('[notifySupervisors] stand-in insert failed', standInErr)
    // The stand-in insert counts as the in-app write.
    return { emailSent: false, inAppExpected: true, inAppWritten: !standInErr }
  }

  // After the stand-in decision above: a fully opted-out list must not create a "[no supervisors]" admin row.
  const recipients = await keepOptedIn(admin, userIds, input.type, isMandatory)
  const rows = recipients.map((uid) => ({
    recipient_user_id: uid,
    kind: input.type,
    priority: input.priority,
    detachment_id: input.detachmentId,
    title: input.title,
    body: input.body,
    payload: {
      ...(input.payload ?? {}),
      detachment_id: input.detachmentId,
      mandatory: isMandatory,
    },
  }))
  // Use admin client to bypass the user's RLS — service-role insert is fine
  // because we're targeting specific recipients via recipient_user_id.
  const { inAppExpected, inAppWritten } = await writeInbox(admin, input, rows)
  let leg = NOT_EMAILED
  if (recipients.length > 0 && emailAllowed(input)) {
    leg = await emailSupervisorRecipients(input, recipients)
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.admin_notification.create,
    resourceType: 'detachments',
    resourceId: input.detachmentId,
    metadata: {
      type: input.type,
      priority: input.priority,
      target_supervisor_count: recipients.length,
    },
  }).catch(() => {})
  return { emailSent: leg.sent, inAppExpected, inAppWritten, ...(leg.failed ? { emailFailed: true } : {}) }
}
