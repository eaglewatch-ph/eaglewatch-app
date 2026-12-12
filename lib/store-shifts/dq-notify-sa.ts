// lib/store-shifts/dq-notify-sa.ts
//
// "Ask SA" on the store-shifts Data-quality Fix dialog (single store) and the bulk
// "Ask SAs" action: send the pre-written SA note (buildSaNote) to the store's Security
// Assistant(s) as an in-app personal notification. Admin-clicked, so it is the closest
// sibling of the SA-payroll unsubmitted nudge (lib/sa-payroll/unsubmitted-nudge.ts) and the
// open-duty cron (lib/sa-payroll/open-duty-nudge.ts): registry-routed dispatch, per-user
// opt-out (registry mandatory=false) and an optional email gated on the registry's `email`
// channel AND EMAIL_NOTIFICATIONS_ENABLED.
//
// Copy + recipient + window rules are PURE functions here; `sendDqConfirmPost` (the single
// button) and `sendDqConfirmPostDigest` (the bulk action) are the two impure senders. Their
// callers in app/dashboard/admin/master-lists/stores/dq-fix-actions.ts (notifyOne for the
// single button, notifySaAboutDqBulk for the bulk one; both resolve the store through
// lookupStoreSas) re-derive the store name, the message and the SA logins on the server —
// nothing here is ever taken from the client.
//
// DEDUPE IS THE DATABASE'S JOB (spec §6, migration 20261010090100_dq_notify_claims.sql). The
// message is inserted ONLY through the SECURITY DEFINER RPC send_dq_confirm_post, which claims
// (store, shift) in dq_notify_claims and inserts every card in ONE transaction: two admins
// clicking at once, or a single and a bulk send overlapping, cannot both get through, and
// a direct insert of this kind is refused by a trigger (42501). So there is no read-then-insert
// here any more and no code path may insert this kind directly. An RPC error means NOTHING was
// sent (all-or-nothing). Email and any other fan-out run only after status 'sent', and only to
// the recipient ids the RPC returned.
//
// BULK = DIGEST (migration 20261012100200_dq_confirm_post_digest.sql). The bulk "Ask SAs" action sends through
// sendDqConfirmPostDigest instead: ONE card (and one email) per SA login listing every store that login is asked
// about, claimed in one RPC call (send_dq_confirm_post_digest). Same kind, same registry entry, same claim table and
// the same guarantees; the single button above is unchanged.
//
// WHICH CLIENT: `sb` MUST be the service-role client: the RPC's EXECUTE is service_role only,
// and `user_notification_preferences` is own-row-only under RLS (own_prefs_all), so a session
// client would see ONLY the admin's own row and every SA's opt-out would be invisible.

import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { sendEmail } from '@/lib/notifications/email'
import { escapeHtml } from '@/lib/notifications/email-body-lines'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { buildSaNote } from './dq-fix-suggest'
import { compareDigestStores, dqDigestEmail, sortDigestStores, type DigestStore } from './dq-digest-copy'
import { runBoundedWithDeadline } from './ask-sa-eligibility'
import type { EvShift } from './dq-evidence'

export const DQ_CONFIRM_POST_KIND = 'store_shifts.dq_confirm_post'
/** A store+shift that was notified within this many days is not notified again (enforced by the claim RPC). */
export const DQ_NOTIFY_DEDUPE_DAYS = 7

/** Pure: in-app card copy. The body is the SAME text the dialog shows for "Copy note for SA". */
export function dqConfirmPostCopy(store: string, shift: EvShift): { title: string; body: string } {
  return { title: `Please confirm a store post · ${store}`, body: buildSaNote(store, shift) }
}

/** Pure: email copy. No deep link — there is no SA page that answers the question.
 *  The SA name and the store name are master data, so both are escaped into the HTML;
 *  the subject is plain text and keeps them raw. */
export function dqConfirmPostEmail(saName: string, store: string, shift: EvShift): { subject: string; html: string } {
  const copy = dqConfirmPostCopy(store, shift)
  return {
    subject: `[Eagle Watch] ${copy.title}`,
    html: [
      `<p>Hi ${escapeHtml(saName)},</p>`,
      `<p>${escapeHtml(copy.body)}</p>`,
      `<p>Please reply to the office with the answer.</p>`,
      `<p style="color:#6b7280;font-size:12px">Sent by an Eagle Watch admin from the store-shifts data-quality review — at most once per store and shift per week.</p>`,
    ].join('\n'),
  }
}

export type SaEmployeeRow = {
  id: string
  full_name: string | null
  user_id: string | null
  linked_user_ids: string[] | null
  status?: string | null
}
export type SaRecipient = { userId: string; employeeId: string; name: string }

/** Pure: the distinct logins to notify. Per SA the union of `user_id` and
 *  `linked_user_ids` (a multi-login SA must reach whichever account they sign into),
 *  nulls dropped, and a login that appears under two SAs is notified ONCE.
 *  Permanently-out employees (resigned etc.) are ignored — same rule as the store's
 *  Supervisors tab. `saCount` is the number of live SAs considered; `withoutLogin`
 *  names those that have no account at all. */
export function collectSaRecipients(rows: SaEmployeeRow[]): { recipients: SaRecipient[]; saCount: number; withoutLogin: string[] } {
  const recipients: SaRecipient[] = []
  const seen = new Set<string>()
  const withoutLogin: string[] = []
  let saCount = 0
  for (const r of rows) {
    if (isPermanentOutStatus(r.status)) continue
    saCount++
    const name = r.full_name?.trim() || 'the SA'
    const ids = [r.user_id, ...(r.linked_user_ids ?? [])].filter((x): x is string => typeof x === 'string' && x.length > 0)
    for (const userId of ids) {
      if (seen.has(userId)) continue
      seen.add(userId)
      recipients.push({ userId, employeeId: r.id, name })
    }
    if (ids.length === 0) withoutLogin.push(name)
  }
  return { recipients, saCount, withoutLogin }
}

/** Pure: start of the dedupe window (the RPC's `p_since`) — PHT midnight DQ_NOTIFY_DEDUPE_DAYS days before `today`. */
export function dedupeSinceUtc(today: string): string {
  return phtDayBoundsUtc(addDaysPHT(today, -DQ_NOTIFY_DEDUPE_DAYS)).gteUtc
}

export type DqNotifySkip = 'registry_disabled' | 'already_sent' | 'opted_out' | 'failed'
  /** digest only: every login of the pair is stale (not a real account), so the pair was not claimed */
  | 'no_recipient'
export type DqNotifyResult = {
  /** in-app notification rows inserted */
  notified: number
  emailed: number
  /** logins in a send that failed — the RPC is all-or-nothing, so this is the whole batch or 0 */
  failed: number
  /** SA names that received an in-app card, in recipient order, distinct */
  notifiedNames: string[]
  /** Set when nothing was sent, with the reason a caller can surface. */
  skipped: DqNotifySkip | null
  /** already_sent only: ISO time of the earlier send. */
  sentAt?: string
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * IMPURE: notify one store's SA logins. `sb` is the SERVICE-ROLE client (see header).
 * `today` is the request's PHT day (getRequestTodayPHT) so the dedupe window follows
 * the same clock as the rest of the request. `loadEmails` is only called when the email
 * channel is actually open, so the PII read never happens for an in-app-only kind.
 */
export async function sendDqConfirmPost(
  sb: any,
  input: {
    detId: string
    store: string
    shift: EvShift
    sentBy: string
    today: string
    recipients: SaRecipient[]
    loadEmails?: (employeeIds: string[]) => Promise<Record<string, string | null>>
  },
): Promise<DqNotifyResult> {
  const { detId, store, shift, sentBy, today, recipients, loadEmails } = input
  const none = (skipped: DqNotifySkip, extra: Partial<DqNotifyResult> = {}): DqNotifyResult =>
    ({ notified: 0, emailed: 0, failed: 0, notifiedNames: [], skipped, ...extra })

  const meta = await getNotificationMeta('personal', DQ_CONFIRM_POST_KIND)
  if (!meta.enabled) return none('registry_disabled')

  const userIds = recipients.map((r) => r.userId)
  const dispatch = await resolveDispatch('personal', DQ_CONFIRM_POST_KIND, { subjectGuardUserIds: userIds }, 'store-shifts')
  if (dispatch.mode === 'skip') return none('registry_disabled')
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds
  const byUser = new Map(recipients.map((r) => [r.userId, r]))

  const copy = dqConfirmPostCopy(store, shift)
  const rows: { recipient_id: string; related_guard_id: string | null; payload: Record<string, unknown> }[] = []
  for (const uid of targetIds) {
    // Registry mandatory=false → honour the per-user opt-out. A failed read must not pass for
    // "not opted out": the user could have switched this off.
    const { data: pref, error: prefErr } = await sb.from('user_notification_preferences').select('prefs').eq('user_id', uid).maybeSingle()
    if (prefErr) {
      console.error('[dq-notify-sa] prefs read failed', { detachmentId: detId, error: prefErr })
      return none('failed', { failed: targetIds.length })
    }
    if (((pref?.prefs ?? {}) as Record<string, boolean>)[DQ_CONFIRM_POST_KIND] === false) continue
    rows.push({
      recipient_id: uid,
      related_guard_id: byUser.get(uid)?.employeeId ?? null,
      // The RPC adds detachment_id + shift itself (they key the claim), so they are not sent here.
      payload: { store, note: copy.body, title: copy.title, source: 'admin', sent_by: sentBy },
    })
  }
  // Everyone opted out: nothing to claim — the RPC is not called, so no claim is burned.
  if (rows.length === 0) return none('opted_out')

  const { data, error } = await sb.rpc('send_dq_confirm_post', {
    p_det: detId, p_shift: shift, p_since: dedupeSinceUtc(today), p_by: sentBy, p_rows: rows,
  })
  if (error) {
    console.error('[dq-notify-sa] send RPC failed', { detachmentId: detId, error })
    return none('failed', { failed: rows.length })
  }
  if (data?.status === 'already_sent') return none('already_sent', { sentAt: data.sent_at ?? undefined })
  if (data?.status !== 'sent') {
    // No error and no recognised status: never report a send we cannot confirm.
    console.error('[dq-notify-sa] send RPC returned an unexpected reply', { detachmentId: detId })
    return none('failed', { failed: rows.length })
  }
  const sentIds: string[] = Array.isArray(data.recipient_ids) ? (data.recipient_ids as string[]) : []
  const insertedByEmployee = new Set<string>()
  const names: string[] = []
  for (const uid of sentIds) {
    const rec = byUser.get(uid)
    if (!rec) continue
    insertedByEmployee.add(rec.employeeId)
    if (!names.includes(rec.name)) names.push(rec.name)
  }
  const notified = typeof data.inserted === 'number' ? data.inserted : sentIds.length

  // Optional email copy — registry channel toggle + global env gate. It rides the in-app
  // insert: an SA with no inserted card (opted out / failed) gets no email either.
  let emailed = 0
  if (loadEmails && meta.channels.includes('email') && process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true') {
    const employeeIds = [...insertedByEmployee]
    const emails = await loadEmails(employeeIds)
    for (const employeeId of employeeIds) {
      const to = emails[employeeId]
      if (!to || !insertedByEmployee.has(employeeId)) continue
      const name = recipients.find((r) => r.employeeId === employeeId)?.name ?? 'there'
      const mail = dqConfirmPostEmail(name, store, shift)
      const res = await sendEmail({
        to, subject: mail.subject, html: mail.html,
        log: { source: 'personal', kind: DQ_CONFIRM_POST_KIND, resourceType: 'detachments', resourceId: detId },
        throttle: { source: 'personal', kind: DQ_CONFIRM_POST_KIND },
      })
      if (res.ok) emailed++
    }
  }
  return { notified, emailed, failed: 0, notifiedNames: names, skipped: null }
}

// ── digest (bulk Ask SAs) ───────────────────────────────────────────────────────────────────────────────────────────────

/** One (store, shift) the bulk action wants to ask about, with the logins already resolved for its store. */
export type DigestPairInput = { detId: string; store: string; shift: EvShift; recipients: SaRecipient[] }

export type DigestPairOutcome = { detId: string; shift: EvShift } & (
  | {
      status: 'sent'
      /** SA names that received a card listing this pair, in first-seen order, distinct */
      notifiedNames: string[]
      /** cards (logins) that list this pair */
      notified: number
      /** SAs emailed about a digest that includes this pair */
      emailed: number
    }
  | { status: 'skipped'; skipped: DqNotifySkip; sentAt?: string }
)
export type DigestSendResult = { pairs: DigestPairOutcome[] }

/** Case-insensitive on the id: the RPC validates ids case-insensitively and echoes them lowercased. */
const keyOf = (detId: string, shift: string) => `${detId.toLowerCase()}:${shift}`

/**
 * IMPURE: the bulk "Ask SAs" send. `sb` is the SERVICE-ROLE client (see header). `pairs` are the eligible
 * (store, shift) targets with their store's SA logins already resolved (the caller owns the time-bounded lookups); the
 * result has ONE outcome per input pair, in input order:
 *   - registry off / every login of the pair opted out / the RPC says already_sent / the call failed -> skipped
 *   - claimed and delivered -> sent
 * Steps: registry gate -> one audience resolution for all logins -> ONE opt-out read (a read error fails every pair, as
 * the single sender does) -> group pairs by recipient login -> ONE send_dq_confirm_post_digest call -> optional email,
 * one per SA listing the stores whose card was inserted. Nothing is claimed for a pair without a deliverable login.
 *
 * Audience: dispatch is resolved over the union of all store logins (the active filter for each pair's own logins),
 * and once more with NO store logins to find the configured watchers (specific users / roles). In registry mode a
 * pair's targets are its own logins that the audience kept plus every configured watcher, EVEN one who is also a store
 * SA: watchers receive every claimed pair, as each per-store send would have reached them. Deduped per login.
 * `emailDeadlineAt` (epoch ms) stops NEW emails from starting once the action's time budget is spent.
 */
export async function sendDqConfirmPostDigest(
  sb: any,
  input: {
    pairs: DigestPairInput[]
    sentBy: string
    today: string
    loadEmails?: (employeeIds: string[]) => Promise<Record<string, string | null>>
    emailDeadlineAt?: number
    now?: () => number
  },
): Promise<DigestSendResult> {
  const { sentBy, today, loadEmails } = input
  const skipAll = (skipped: DqNotifySkip): DigestSendResult =>
    ({ pairs: input.pairs.map((p) => ({ detId: p.detId, shift: p.shift, status: 'skipped' as const, skipped })) })
  if (input.pairs.length === 0) return { pairs: [] }

  const meta = await getNotificationMeta('personal', DQ_CONFIRM_POST_KIND)
  if (!meta.enabled) return skipAll('registry_disabled')

  const subjectIds = [...new Set(input.pairs.flatMap((p) => p.recipients.map((r) => r.userId)))]
  const dispatch = await resolveDispatch('personal', DQ_CONFIRM_POST_KIND, { subjectGuardUserIds: subjectIds }, 'store-shifts')
  if (dispatch.mode === 'skip') return skipAll('registry_disabled')
  const kept = dispatch.mode === 'registry' ? new Set(dispatch.recipientIds) : null
  // Configured watchers (a specific user or a role in the audience) are added by the audience whatever the subjects are, and
  // the per-store sender reaches them for EVERY store. They are resolved on their own, with NO store logins, so a watcher
  // who is also the SA of one selected store is still a watcher for all of them (subtracting the store logins from the
  // first result would demote that SA to her own store). An empty audience falls back to legacy: no watchers.
  const watcherDispatch = dispatch.mode === 'registry'
    ? await resolveDispatch('personal', DQ_CONFIRM_POST_KIND, { subjectGuardUserIds: [] }, 'store-shifts')
    : null
  const extras = watcherDispatch?.mode === 'registry' ? watcherDispatch.recipientIds : []

  // Per pair: the logins that may be messaged (own logins the audience kept, then the extras), de-duplicated.
  const targetsOf = input.pairs.map((p) => {
    const own = p.recipients.map((r) => r.userId).filter((id) => !kept || kept.has(id))
    return [...new Set([...own, ...extras])]
  })

  // ONE opt-out read for every login in play. A failed read must not pass for "not opted out".
  const allTargets = [...new Set(targetsOf.flat())]
  const optedOut = new Set<string>()
  try {
    const reads = await Promise.all(chunkIds(allTargets).map((chunk) =>
      sb.from('user_notification_preferences').select('user_id, prefs').in('user_id', chunk)))
    for (const r of reads) {
      if (r.error) throw r.error
      for (const row of (r.data ?? []) as { user_id: string; prefs: Record<string, boolean> | null }[]) {
        if ((row.prefs ?? {})[DQ_CONFIRM_POST_KIND] === false) optedOut.add(row.user_id)
      }
    }
  } catch (e) {
    console.error('[dq-notify-sa] digest prefs read failed', { error: e })
    return skipAll('failed')
  }

  const outcomes: (DigestPairOutcome | null)[] = input.pairs.map(() => null)
  // The pairs that can be claimed, in DISPLAY order (store name, day before night): the RPC lists a card's stores in
  // the order of its row's pair indexes, so sorting once here orders every card.
  const live: { ix: number; pair: DigestPairInput; logins: string[] }[] = []
  input.pairs.forEach((pair, ix) => {
    const logins = targetsOf[ix].filter((id) => !optedOut.has(id))
    if (logins.length === 0) outcomes[ix] = { detId: pair.detId, shift: pair.shift, status: 'skipped', skipped: 'opted_out' }
    else live.push({ ix, pair, logins })
  })
  const fill = (skipped: DqNotifySkip, sentAt?: string) => (p: { ix: number; pair: DigestPairInput }) => {
    outcomes[p.ix] = { detId: p.pair.detId, shift: p.pair.shift, status: 'skipped', skipped, ...(sentAt ? { sentAt } : {}) }
  }
  const finish = (): DigestSendResult => ({ pairs: outcomes.map((o, i) => o ?? { detId: input.pairs[i].detId, shift: input.pairs[i].shift, status: 'skipped' as const, skipped: 'failed' as const }) })
  if (live.length === 0) return finish()

  live.sort((a, b) => compareDigestStores({ store: a.pair.store, shift: a.pair.shift }, { store: b.pair.store, shift: b.pair.shift }))
  const rpcPairs = live.map((l) => ({ detachment_id: l.pair.detId, shift: l.pair.shift, store: l.pair.store }))

  // Group by login: one row per login, its pair indexes ascending. related_guard_id = the SA employee behind the login.
  const employeeOf = new Map<string, SaRecipient>()
  for (const l of live) for (const r of l.pair.recipients) if (!employeeOf.has(r.userId)) employeeOf.set(r.userId, r)
  const rowsByLogin = new Map<string, number[]>()
  live.forEach((l, i) => { for (const id of l.logins) rowsByLogin.set(id, [...(rowsByLogin.get(id) ?? []), i]) })
  const rows = [...rowsByLogin].map(([userId, ixs]) => ({
    recipient_id: userId,
    related_guard_id: employeeOf.get(userId)?.employeeId ?? null,
    payload: { source: 'admin', sent_by: sentBy },
    pairs: ixs,
  }))

  const { data, error } = await sb.rpc('send_dq_confirm_post_digest', {
    p_pairs: rpcPairs, p_since: dedupeSinceUtc(today), p_by: sentBy, p_rows: rows,
  })
  if (error) {
    console.error('[dq-notify-sa] digest RPC failed', { error })
    live.forEach(fill('failed'))
    return finish()
  }
  const replyPairs: { detachment_id: string; shift: string; status: string; sent_at?: string | null }[] | null =
    Array.isArray(data?.pairs) && data.pairs.length === live.length && Array.isArray(data?.recipients)
    && data.pairs.every((p: { detachment_id?: string; shift?: string }, i: number) =>
      String(p.detachment_id).toLowerCase() === live[i].pair.detId.toLowerCase() && p.shift === live[i].pair.shift)
      ? data.pairs : null
  if (!replyPairs) {
    // No error and no recognisable reply: never report a send we cannot confirm.
    console.error('[dq-notify-sa] digest RPC returned an unexpected reply')
    live.forEach(fill('failed'))
    return finish()
  }

  // Everything below is bookkeeping AFTER the RPC committed: the claims are consumed and the cards are in. If any of it
  // throws, the pairs must still be reported as what the RPC said (sent / already_sent / no_recipient), never as an error.
  const fromReply = () => {
    live.forEach((l, i) => {
      const r = replyPairs[i]
      if (r.status === 'sent') outcomes[l.ix] = { detId: l.pair.detId, shift: l.pair.shift, status: 'sent', notifiedNames: [], notified: 0, emailed: 0 }
      else if (r.status === 'already_sent') fill('already_sent', r.sent_at ?? undefined)(l)
      else if (r.status === 'no_recipient') fill('no_recipient')(l)
      else fill('failed')(l)
    })
  }
  try {
    // Who actually got a card listing which pair (the RPC's own account of what it inserted).
    const livePos = new Map(live.map((l, i) => [keyOf(l.pair.detId, l.pair.shift), i]))
    const gotCard = live.map(() => [] as string[])
    type EmployeeDigest = { name: string; stores: Map<string, DigestStore>; detIds: string[]; pairIx: number[] }
    const storesByEmployee = new Map<string, EmployeeDigest>()
    for (const rec of data.recipients as { recipient_id: string; stores: { detachment_id: string; shift: string }[] }[]) {
      const who = employeeOf.get(rec.recipient_id)
      for (const st of rec.stores ?? []) {
        const i = livePos.get(keyOf(st.detachment_id, st.shift))
        if (i === undefined) continue
        gotCard[i].push(rec.recipient_id)
        if (!who) continue
        const e: EmployeeDigest = storesByEmployee.get(who.employeeId) ?? { name: who.name, stores: new Map(), detIds: [], pairIx: [] }
        e.stores.set(keyOf(live[i].pair.detId, live[i].pair.shift), { store: live[i].pair.store, shift: live[i].pair.shift })
        if (!e.pairIx.includes(i)) { e.pairIx.push(i); e.detIds.push(live[i].pair.detId) }
        storesByEmployee.set(who.employeeId, e)
      }
    }

    // Optional email copy — registry channel toggle + global env gate. ONE email per SA listing the stores whose card was
    // inserted (an SA with no inserted card gets none), sent after the cards, never part of the claim. Bounded by
    // `emailDeadlineAt`: the address read and every send race it (a wait past the deadline is abandoned and a late
    // rejection swallowed), so a slow mailer can never push the action past the page limit.
    const emailedPairs = live.map(() => 0)
    if (loadEmails && meta.channels.includes('email') && process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' && storesByEmployee.size > 0) {
      const employeeIds = [...storesByEmployee.keys()]
      const now = input.now ?? Date.now
      const deadlineAt = input.emailDeadlineAt ?? Number.POSITIVE_INFINITY
      let skipped = 0
      let emails: Record<string, string | null> | null = null
      try {
        const [read] = await runBoundedWithDeadline([0], () => loadEmails(employeeIds), { concurrency: 1, now, deadlineAt })
        if (read.started) emails = read.value
      } catch (err) {
        // The cards are already delivered and claimed: an unreadable address book must not turn that into a failure.
        console.error('[dq-notify-sa] digest email addresses failed', { error: err })
        emails = {}
      }
      if (emails === null) {
        skipped = employeeIds.length // the address read itself ran out of time
      } else {
        const book = emails
        const sends = await runBoundedWithDeadline(employeeIds, async (employeeId) => {
          const to = book[employeeId]
          const e = storesByEmployee.get(employeeId)
          if (!to || !e) return 'no_address' as const
          try {
            const mail = dqDigestEmail(e.name, sortDigestStores([...e.stores.values()]))
            const res = await sendEmail({
              to, subject: mail.subject, html: mail.html,
              log: { source: 'personal', kind: DQ_CONFIRM_POST_KIND, resourceType: 'detachments', resourceId: e.detIds[0] },
              throttle: { source: 'personal', kind: DQ_CONFIRM_POST_KIND },
            })
            if (res.ok) for (const i of e.pairIx) emailedPairs[i]++
          } catch (err) {
            console.error('[dq-notify-sa] digest email failed', { error: err })
          }
          return 'done' as const
        }, { concurrency: 4, now, deadlineAt })
        // An SA with an address whose send never started or was abandoned at the deadline is skipped (a send abandoned
        // mid-flight may still complete later; it is not counted as emailed).
        sends.forEach((r, k) => { if (!r.started && book[employeeIds[k]]) skipped++ })
      }
      if (skipped > 0) console.warn('[dq-notify] digest emails cut off at deadline', { count: skipped })
    }

    live.forEach((l, i) => {
      const r = replyPairs[i]
      if (r.status === 'sent') {
        const names: string[] = []
        for (const uid of gotCard[i]) {
          const n = employeeOf.get(uid)?.name
          if (n && !names.includes(n)) names.push(n)
        }
        outcomes[l.ix] = { detId: l.pair.detId, shift: l.pair.shift, status: 'sent', notifiedNames: names, notified: gotCard[i].length, emailed: emailedPairs[i] }
      } else if (r.status === 'already_sent') {
        fill('already_sent', r.sent_at ?? undefined)(l)
      } else if (r.status === 'no_recipient') {
        fill('no_recipient')(l)
      } else {
        fill('failed')(l)
      }
    })
  } catch (err) {
    console.error('[dq-notify-sa] digest post-send processing failed', { error: err })
    fromReply()
  }
  return finish()
}
