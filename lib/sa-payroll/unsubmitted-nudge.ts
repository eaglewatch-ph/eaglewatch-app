// lib/sa-payroll/unsubmitted-nudge.ts
//
// "You still owe a payroll DMC" reminder to the SA. Two callers, one sender:
//   - the admin queue's per-row Nudge button (manual, one period)
//   - the weekly digest cron (automatic, every period the SA still owes)
//
// Copy + gating live here as pure functions; `sendUnsubmittedNudge` is the one
// impure sender. Mirrors lib/sa-payroll/open-duty-nudge.ts: registry-routed
// dispatch, per-user opt-out honoured (mandatory=false), optional email riding
// the same dedup anchor as the in-app card — a target that produced no in-app
// insert (opted out / no login) must not get an email either, or the weekly run
// would email them forever with nothing to dedup against.
//
// WHICH CLIENT: `adminSb` MUST be the service-role client (the cron's client, or
// createAdminClient() in the queue actions). `notifications` and
// `user_notification_preferences` are own-row-only under RLS (own_notifications_read /
// own_prefs_all), so an admin's SESSION client reads back ONLY the admin's own rows:
// the dedupe below would never see the SA's earlier card (a second click, or a second
// admin, would re-send the same day) and every SA's opt-out would be invisible (an SA
// who turned the reminder off would still get the card and the email that rides on it).
// Callers keep their own authorization gate on the session client; the service role
// replaces only these notification reads/writes.
//
// Idempotency is stateless, same as the open-duty nudge: today's `notifications`
// rows for the kind are read back (through the service role — see above) and matched
// on payload.period_ids. The manual button therefore also refuses a second send on
// the same PHT day, which is what stops a double-click (or two admins looking at the
// same queue) from sending an SA two copies. The check is read-then-insert, so two
// truly concurrent clicks could both pass; the action is rate-limited, the same
// exposure the open-duty nudge accepts.

import { phtDayBoundsUtc, todayPHT } from '@/lib/datetime/pht'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { sendEmail } from '@/lib/notifications/email'
import { buildFooter } from '@/lib/notifications/templates'
import { fmtDate } from '@/lib/movements/format'
import { nudgeCardBody } from '@/lib/sa-payroll/nudge-card-body'

// Defined in ./unsubmitted-shared (clock-free; the Open duties page reads it) and re-exported here for existing importers.
import { UNSUBMITTED_NUDGE_KIND } from './unsubmitted-shared'
import { readFailed } from './read-failed'
export { UNSUBMITTED_NUDGE_KIND }

const SA_PAYROLL_PATH = '/dashboard/reports/securityassistant/payroll'

/** Same convention as lib/discipline/nudge-core.ts — the env var is not readable
 *  in every runtime, so the prod host is the documented fallback. */
export const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

export type NudgePeriod = {
  periodId: string
  periodCode: string
  startDate: string
  endDate: string
  deadline: string | null
  overdue: boolean
  /** Incomplete duties (a Start with no End, or an orphan End) currently
   *  blocking this period's Submit button. When > 0 the copy tells the SA to
   *  fix the sound-offs FIRST — "press Submit" alone is a dead end for them.
   *  Omitted when the caller didn't compute a ledger. */
  openDuties?: number
}

/** Stable dedup key for a set of periods — order-independent so two callers
 *  naming the same periods in a different order still collide. */
export function periodDedupKey(periods: NudgePeriod[]): string {
  return periods.map((p) => p.periodId).sort().join(',')
}

/** Pure: in-app card copy. Singular and plural read differently enough to be
 *  worth branching — "1 period" nudges are the common manual case. */
export function unsubmittedNudgeCopy(periods: NudgePeriod[]): { title: string; body: string } {
  const overdue = periods.filter((p) => p.overdue).length
  const fixNote = (p: NudgePeriod) =>
    (p.openDuties ?? 0) > 0
      ? ` — fix ${p.openDuties} incomplete ${p.openDuties === 1 ? 'duty' : 'duties'} first`
      : ''
  if (periods.length === 1) {
    const p = periods[0]
    const late = p.overdue && p.deadline
      ? ` The submission date was ${fmtDate(p.deadline)}.`
      : ''
    const blocked = (p.openDuties ?? 0) > 0
      ? ` ${p.openDuties} incomplete ${p.openDuties === 1 ? 'duty needs' : 'duties need'} both a Start and an End sound-off before Submit unlocks — fix those first.`
      : ''
    return {
      title: overdue > 0
        ? `⚠ Payroll DMC ${p.periodCode} is overdue`
        : `Payroll DMC ${p.periodCode} not submitted`,
      body: `Your Weekly Accomplishment DMC for ${p.periodCode} (${fmtDate(p.startDate)} → ${fmtDate(p.endDate)}) has not been submitted.${late}${blocked} Open SA Payroll, check the grid, and press Submit for approval.`,
    }
  }
  const lines = periods.map((p) => {
    const late = p.overdue && p.deadline ? ` — overdue since ${fmtDate(p.deadline)}` : ''
    return `• ${p.periodCode} (${fmtDate(p.startDate)} → ${fmtDate(p.endDate)})${late}${fixNote(p)}`
  })
  return {
    title: overdue > 0
      ? `⚠ ${periods.length} payroll DMCs unsubmitted (${overdue} overdue)`
      : `${periods.length} payroll DMCs not submitted`,
    body: `You have ${periods.length} Weekly Accomplishment DMCs still unsubmitted:\n${lines.join('\n')}\n\nOpen SA Payroll, pick each period, and press Submit for approval. Unsubmitted periods are not paid.`,
  }
}

/** Pure: the `notifications.payload` JSON stored for the in-app card.
 *
 *  The card has no other source for its copy (renderPersonalNotif reads this
 *  payload), so a COMPACT `body` (nudgeCardBody — one line, the same helper the
 *  renderer uses for legacy rows) is stored next to the `title`. The long
 *  multi-line digest (unsubmittedNudgeCopy.body) is email-only: the card clamps
 *  to two lines and does not honour line breaks. `open_duties`
 *  maps periodId → incomplete-duty count for ONLY the blocked periods (n > 0) —
 *  small, and absent when nothing is blocked. period_ids / period_codes stay
 *  oldest-first as passed; the dedup read-back and the card href rely on them. */
export function unsubmittedNudgePayload(
  periods: NudgePeriod[],
  copy: { title: string } = unsubmittedNudgeCopy(periods),
): Record<string, unknown> {
  const openDuties: Record<string, number> = {}
  for (const p of periods) {
    if ((p.openDuties ?? 0) > 0) openDuties[p.periodId] = p.openDuties as number
  }
  return {
    period_ids: periods.map((p) => p.periodId),
    period_codes: periods.map((p) => p.periodCode),
    overdue_count: periods.filter((p) => p.overdue).length,
    title: copy.title,
    body: nudgeCardBody({
      codes: periods.map((p) => p.periodCode),
      ids: periods.map((p) => p.periodId),
      openDuties,
    }),
    ...(Object.keys(openDuties).length > 0 ? { open_duties: openDuties } : {}),
  }
}

/** Pure: email copy. One deep link per period so the SA lands on the right one. */
export function unsubmittedNudgeEmail(
  saName: string,
  periods: NudgePeriod[],
  appUrl: string = APP_URL,
): { subject: string; html: string } {
  const copy = unsubmittedNudgeCopy(periods)
  const items = periods.map((p) => {
    const late = p.overdue && p.deadline
      ? ` <span style="color:#b91c1c">(overdue since ${fmtDate(p.deadline)})</span>`
      : ''
    const blocked = (p.openDuties ?? 0) > 0
      ? ` <span style="color:#b45309">— fix ${p.openDuties} incomplete ${p.openDuties === 1 ? 'duty' : 'duties'} first</span>`
      : ''
    return `<li><a href="${appUrl}${SA_PAYROLL_PATH}?period=${p.periodId}">${p.periodCode}</a> — ${fmtDate(p.startDate)} → ${fmtDate(p.endDate)}${late}${blocked}</li>`
  })
  return {
    // Strip the leading emoji/space so the subject line reads plainly in a client.
    subject: `[Eagle Watch] ${copy.title.replace(/^[^\w]+\s*/, '')}`,
    html: [
      `<p>Hi ${saName},</p>`,
      `<p>${periods.length === 1 ? 'This payroll period' : 'These payroll periods'} ${periods.length === 1 ? 'has' : 'have'} no submitted Weekly Accomplishment DMC:</p>`,
      `<ul>${items.join('')}</ul>`,
      `<p>Open the period, check the grid against your sound-offs, then press <strong>Submit for approval</strong>. An unsubmitted period has no computed hours.</p>`,
      `<p style="color:#6b7280;font-size:12px">Automated reminder — sent at most once per day.</p>`,
    ].join('\n'),
  }
}

/**
 * Pure: is the EMAIL channel open for this nudge (as well as the in-app card)?
 *
 * Extracted from the sender so the property the owner actually cares about is
 * assertable instead of only inspectable. Both conditions must hold:
 *   - the registry row lists the `email` channel — this is the owner's switch
 *     (Notification Settings → Email, which does the same `channels` edit as
 *     migration 20260818160000). As of 2026-08-17 it is OFF for this kind: the
 *     backlog was 49 overdue SA-periods, so the first weekly run would have
 *     emailed nearly every SA at once. In-app still fires.
 *   - the global env flag is on;
 *
 * The "do we even have an address" check stays at the call site, where it also
 * narrows the type for sendEmail.
 *
 * Deliberately NOT checking `meta.enabled` — the caller has already returned on
 * a disabled kind, and duplicating that here would invite the two checks to
 * drift.
 */
export function nudgeEmailChannelOpen(channels: readonly string[]): boolean {
  return channels.includes('email') && process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true'
}

/**
 * Pure: has this login switched EMAIL off globally (Notification Settings -> channel_email)? Only an explicit false counts; a missing
 * row or column is the default (on), the same reading as lib/notifications/admin-notify.ts and email-recipients.ts. Shared by every SA
 * email sender (this nudge and the correction-decision notice) so the saved choice is honoured in one place.
 */
export function loginEmailOff(pref: { channel_email?: boolean | null } | null | undefined): boolean {
  return pref?.channel_email === false
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Which (sa, periodKey) pairs were already nudged today. Shared by the manual
 *  button and the cron so they can't double up on each other. `adminSb` must be the
 *  service-role client: a session client only sees the caller's own notifications. */
export async function loadTodaysNudgeKeys(adminSb: any, today?: string): Promise<Set<string>> {
  const { gteUtc } = phtDayBoundsUtc(today ?? todayPHT())
  const { data, error, status } = await adminSb
    .from('notifications')
    .select('related_guard_id, payload')
    .eq('kind', UNSUBMITTED_NUDGE_KIND)
    .gte('created_at', gteUtc)
  // status 0 (a network failure that resolves with no error) would read as "nobody nudged today" and double-send.
  if (readFailed({ error, status })) throw new Error(error ? `nudge dedup fetch failed: ${error.message}` : 'nudge dedup fetch failed: request never reached the server')
  const out = new Set<string>()
  for (const r of (data ?? []) as Array<{ related_guard_id: string | null; payload: Record<string, unknown> | null }>) {
    const ids = (r.payload?.period_ids as string[] | undefined) ?? []
    if (!r.related_guard_id) continue
    // Index BOTH the exact set and each individual period, so a manual
    // single-period nudge and a multi-period digest recognise each other.
    out.add(`${r.related_guard_id}|${[...ids].sort().join(',')}`)
    for (const id of ids) out.add(`${r.related_guard_id}|${id}`)
  }
  return out
}

export type NudgeSendResult = {
  /** in-app notification rows inserted */
  notified: number
  emailed: number
  /** Set when nothing was sent, with the reason a caller can surface verbatim. */
  skipped: 'registry_disabled' | 'already_nudged_today' | 'no_account' | 'opted_out' | null
}

/**
 * IMPURE: nudge ONE SA about the periods they owe.
 *
 * `adminSb` is the SERVICE-ROLE client (see WHICH CLIENT in the file header).
 * `alreadyNudged` is the set from `loadTodaysNudgeKeys` — passed in rather than
 * re-read per SA so the weekly cron does one dedup query for the whole run.
 */
export async function sendUnsubmittedNudge(
  adminSb: any,
  input: {
    saId: string
    saName: string
    saEmail: string | null
    userIds: string[]
    periods: NudgePeriod[]
    alreadyNudged: Set<string>
    appUrl?: string
  },
): Promise<NudgeSendResult> {
  const { saId, saName, saEmail, userIds, periods, alreadyNudged, appUrl = APP_URL } = input
  if (periods.length === 0) return { notified: 0, emailed: 0, skipped: null }

  const meta = await getNotificationMeta('personal', UNSUBMITTED_NUDGE_KIND)
  if (!meta.enabled) return { notified: 0, emailed: 0, skipped: 'registry_disabled' }

  const key = `${saId}|${periodDedupKey(periods)}`
  if (alreadyNudged.has(key)) return { notified: 0, emailed: 0, skipped: 'already_nudged_today' }

  const dispatch = await resolveDispatch(
    'personal', UNSUBMITTED_NUDGE_KIND, { subjectGuardUserIds: userIds }, 'sa-payroll',
  )
  if (dispatch.mode === 'skip') return { notified: 0, emailed: 0, skipped: 'registry_disabled' }
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds
  if (targetIds.length === 0) return { notified: 0, emailed: 0, skipped: 'no_account' }

  const copy = unsubmittedNudgeCopy(periods)
  const periodIds = periods.map((p) => p.periodId)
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
    // Registry mandatory=false → honour the per-user opt-out.
    const { data: pref, error: prefErr, status: prefStatus } = await adminSb
      .from('user_notification_preferences').select('prefs, channel_email').eq('user_id', uid).maybeSingle()
    // Unknown opt-out is not "has not opted out": send nothing (the caller already treats a failed insert as a throw).
    if (readFailed({ error: prefErr, status: prefStatus })) throw new Error('notification preference read failed')
    if (((pref?.prefs ?? {}) as Record<string, boolean>)[UNSUBMITTED_NUDGE_KIND] === false) { if (own) kindOff = true; continue }
    const { error } = await adminSb.from('notifications').insert({
      recipient_id: uid,
      kind: UNSUBMITTED_NUDGE_KIND,
      related_guard_id: saId,
      payload: unsubmittedNudgePayload(periods, copy),
    })
    if (error) throw error
    notified++
    if (own) {
      footerUserId ??= uid
      if (loginEmailOff(pref)) emailOff = true
    }
  }
  if (notified === 0) return { notified: 0, emailed: 0, skipped: 'opted_out' }

  let emailed = 0
  // saEmail is checked FIRST so TypeScript narrows it for the sendEmail call below;
  // an SA with no address on file (or who turned email off) simply gets the in-app card.
  if (saEmail && !emailOff && !kindOff && nudgeEmailChannelOpen(meta.channels)) {
    const mail = unsubmittedNudgeEmail(saName, periods, appUrl)
    const res = await sendEmail({
      to: saEmail,
      subject: mail.subject,
      html: mail.html + buildFooter(UNSUBMITTED_NUDGE_KIND, footerUserId, appUrl),
      log: {
        source: 'personal',
        kind: UNSUBMITTED_NUDGE_KIND,
        resourceType: 'payroll_periods',
        resourceId: periodIds[0],
      },
    })
    if (res.ok) emailed = 1
  }

  return { notified, emailed, skipped: null }
}
