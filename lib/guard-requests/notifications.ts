// lib/guard-requests/notifications.ts
//
// Notification routing matrix per the spec §Notifications. The pure
// recipientsForEvent function is unit-tested. fanOutNotifications wraps
// the DB writes (admin pool resolved via `profiles.roles && ADMIN_TIER_ROLES`
// since this codebase identifies admins via the profiles table — see
// lib/auth.ts requireAdmin).

import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/notifications/email'
import { logEmailSend } from '@/lib/notifications/email-log'
import { buildEmailContent } from '@/lib/notifications/templates'
import { resolveDispatch, isKindDisabled, type DispatchEmailPolicy } from '@/lib/notifications/dispatch'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import { notificationIdempotencyKey } from '@/lib/notifications/idempotency'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { OPTIONAL_NOTIFICATIONS } from './types'
import type { NotificationKind, RequestType, GuardRequestRow } from './types'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

// Coguards who are permanently gone (terminal set) or in any AWOL stage do
// not receive coguard notifications. Leave / suspended coguards still do —
// unchanged, deliberate. Built from the shared terminal set so it can't
// drift again (the old hand-rolled list was missing backout + awol_permanent).
// The co-guard VOTE ROWS are seeded by a database trigger with the same list (c_excluded in 20261216100000); the parity test
// (__tests__/coguard-excluded-parity.test.ts) keeps the two equal, so change both together.
export const COGUARD_EXCLUDED_STATUSES: readonly string[] =
  [...EMPLOYEE_INACTIVE_STATUSES, 'awol_unverified', 'awol_confirmed', 'awol_notice_sent']
export const COGUARD_EXCLUDED_STATUS_IN_LIST = `(${COGUARD_EXCLUDED_STATUSES.join(',')})`

export type NotificationEvent =
  | 'filed'           // Pending
  | 'voted'           // co-guard voted
  | 'voted_disagree'  // co-guard voted Disagree (separate to route to admin only)
  | 'approved'
  | 'flagged'
  | 'cancelled'
  | 'resubmitted'
  | 'materialized'
  | 'auto_returned'
  | 'materialization_blocked' // approved request could not fire — subject guard is permanently out, or (block_reason 'store_closed') a transfer's target store closed

export type Audience = 'coguards' | 'subject_guard' | 'supervisor' | 'admin_pool'

export function recipientsForEvent(
  event: NotificationEvent,
  ctx: { requestType: RequestType; actorRole?: 'supervisor' | 'admin'; datesChanged?: boolean }
): Set<Audience> {
  const out = new Set<Audience>()
  const swapOrConsec = ctx.requestType === 'swap_day_off' || ctx.requestType === 'consecutive_day_off'

  switch (event) {
    case 'filed':
      if (swapOrConsec) out.add('coguards')
      out.add('admin_pool')
      return out
    case 'voted':
      out.add('supervisor')
      return out
    case 'voted_disagree':
      out.add('supervisor')
      out.add('admin_pool')
      return out
    case 'approved':
      out.add('subject_guard')
      out.add('supervisor')
      return out
    case 'flagged':
      out.add('subject_guard')
      out.add('supervisor')
      return out
    case 'cancelled':
      out.add('subject_guard')
      if (ctx.actorRole === 'supervisor') out.add('admin_pool')
      if (ctx.actorRole === 'admin')      out.add('supervisor')
      return out
    case 'resubmitted':
      out.add('admin_pool')
      if (swapOrConsec && ctx.datesChanged) out.add('coguards')
      return out
    case 'materialized':
    case 'auto_returned':
      out.add('subject_guard')
      return out
    case 'materialization_blocked':
      // The request stays approved but can never fire; the filing supervisor
      // has to act (cancel / correct). Mirrors the pg_cron-era SQL insert
      // that targeted filing_supervisor_id directly.
      out.add('supervisor')
      return out
  }
}

/** Registry-flip parity guard for 'request_cancelled' (same pattern as
 *  lib/movements/notifications.ts filterRegistryFilerRecipients): the legacy
 *  audience is conditional on WHO cancelled, which the static registry
 *  audience can't express. The registry row carries the UNION
 *  (subject_guard + filing_supervisor + all_admins) so every leg is editable
 *  in Settings; this filter then re-applies the legacy conditional per
 *  recipient — subtractive, so a future widened/narrowed audience keeps its
 *  other recipients:
 *   - supervisor cancelled their own request → the filing supervisor (the
 *     actor) is dropped (no self-notify); admins + subject guard remain.
 *   - admin cancelled → admin-pool members are dropped (legacy notified only
 *     subject guard + filing supervisor) — except a subject guard or filing
 *     supervisor who happens to hold the admin role, whom legacy notified
 *     via their contextual leg regardless.
 *   - no actor context (defensive; the only caller always passes it) →
 *     legacy notified the subject guard alone. */
export function filterCancelledRegistryRecipients(
  recipientIds: string[],
  ctx: {
    actorRole?: 'supervisor' | 'admin'
    filingSupervisorId: string | null
    subjectGuardUserId: string | null
    adminUserIds: string[]
  },
): string[] {
  if (ctx.actorRole === 'supervisor') {
    return recipientIds.filter((uid) => uid !== ctx.filingSupervisorId)
  }
  if (ctx.actorRole === 'admin') {
    const admins = new Set(ctx.adminUserIds)
    return recipientIds.filter(
      (uid) => uid === ctx.subjectGuardUserId || uid === ctx.filingSupervisorId || !admins.has(uid),
    )
  }
  return recipientIds.filter((uid) => uid === ctx.subjectGuardUserId)
}

export const EVENT_TO_KIND: Record<NotificationEvent, NotificationKind> = {
  filed:          'request_new_in_queue',     // for admin pool; co-guards get 'vote_needed' below
  voted:          'vote_cast',
  voted_disagree: 'vote_cast_disagree',
  approved:       'request_approved',
  flagged:        'request_flagged',
  cancelled:      'request_cancelled',
  resubmitted:    'request_resubmitted',
  materialized:   'request_materialized',
  auto_returned:  'request_auto_returned',
  materialization_blocked: 'request_materialization_blocked',
}

type NotificationRow = {
  recipient_id: string
  kind: NotificationKind
  related_request_id: string
  /** Set for materialization_blocked only — parity with the pg_cron-era SQL
   *  insert, which stamped the subject guard on the supervisor's row. */
  related_guard_id?: string
  payload: Record<string, unknown>
}

/** What a fan-out did. `inserted: 0` with a reason is a GENUINE nothing-to-send (no recipient resolved, the kind is disabled, every
 *  recipient opted out, or `already_sent`: this keyed event was delivered by an earlier run); a failed lookup or insert never resolves,
 *  it throws (see fanOutNotifications). */
export type FanOutResult = {
  inserted: number
  reason: 'sent' | 'no_recipients' | 'disabled' | 'opted_out' | 'already_sent'
}

/** The base of a keyed event's provider Idempotency-Key for one kind; also stored on the inbox row (payload.email_key_base) for the email worker. */
const emailKeyBase = (eventKey: string, kind: string): string => `guard_request:${eventKey}:${kind}`

/** A fan-out step failed: a constant message, and the SQLSTATE only in the log (h14, h19) - never the database text. */
function failFanOut(step: string, error: { code?: unknown } | null | undefined): never {
  console.error('[guard-requests] notification fan-out step failed', { step, code: typeof error?.code === 'string' ? error.code : undefined })
  throw new Error('guard request notification lookup failed')
}

/**
 * Writes the in-app notifications for a request event (and the best-effort email). THROWS when a lookup (co-guards, subject guard, admin
 * pool, preferences, recipient profiles), the registry dispatch or the notifications INSERT fails, so a caller (the cron route counts them)
 * never mistakes a failure for "nothing to send"; the action callers are fire-and-forget (`void ...catch(() => {})`) and ignore the result.
 * Only the genuine nothing-to-send cases resolve with `inserted: 0`.
 */
export async function fanOutNotifications(
  request: Pick<
    GuardRequestRow,
    'id' | 'request_type' | 'subject_guard_id' | 'filing_supervisor_id' |
    'detachment_id' | 'start_date' | 'end_date' | 'status'
  > & {
    /** Optional admin note for the body of `request_flagged` emails. */
    admin_note?: string | null
  },
  event: NotificationEvent,
  ctx: {
    actorRole?: 'supervisor' | 'admin'
    datesChanged?: boolean
    /** Display name of the voter — surfaced in `vote_cast` subjects. */
    voterName?: string
    /** Status the request transitioned to (used by `materialized` body). */
    newStatus?: string
    /** Extra keys merged into the stored row payload AND the email payload —
     *  used by the cron route to keep the pg_cron-era payload shapes exact
     *  (materialized: movement_type; auto_returned: request_type; blocked:
     *  guard_status + request_type). */
    extraPayload?: Record<string, unknown>
    /** A caller that STAMPS delivery on the result (the stuck-transfer cron leg): a failed registry or recipient read THROWS (resolveDispatch strict) instead of
     *  resolving to a smaller or legacy audience that would read as "delivered", so its stamp stays NULL and the next run retries (#2322). */
    strictAudience?: boolean
    /** A stable id of THIS event instance (request id + event + the episode value that identifies it). When set, each (recipient, kind) notice is
     *  claimed once in guard_request_notice_claims: a repeat of the same event writes no second inbox row and sends no second email, and the
     *  provider email carries a stable Idempotency-Key. It must CHANGE whenever a legitimately new notice is due; omit it when no stable instance
     *  id is at hand (behaviour unchanged). */
    eventKey?: string
  } = {},
): Promise<FanOutResult> {
  // Recipient resolution + the notification writes run as a SYSTEM operation,
  // not as the actor. Two reasons this must use the service-role client:
  //  1. Reads — the actor (a supervisor on `filed`, an admin on approve/flag/
  //     cancel) may not be able to SELECT every recipient after the RLS#1
  //     status-gating sweep (e.g. a supervisor reading the admin pool /
  //     other-detachment coguards). A fan-out must see ALL recipients.
  //  2. Writes — `INSERT ... RETURNING` re-applies the `own_notifications_read`
  //     SELECT policy (auth.uid() = recipient_id) to the new rows. When we
  //     insert FOR OTHER users that fails (42501) and rolls the whole insert
  //     back, silently dropping the notification. Service-role bypasses RLS so
  //     the insert + RETURNING + the email_sent_at stamp all succeed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = createAdminClient()
  const audiences = recipientsForEvent(event, { requestType: request.request_type, ...ctx })

  const needCoguards = audiences.has('coguards')
  // Always fetch the subject guard's user_id (one cheap .single()) so
  // ctx.subjectGuardUserId is populated for any kind whose audience an
  // owner later edits to include subject_guard, even if today's audience
  // for this event doesn't include it.
  const needSubject  = true
  // Admin ids are also needed on every 'cancelled' event: registry-routed
  // 'request_cancelled' applies filterCancelledRegistryRecipients, whose
  // admin-cancel branch subtracts the admin pool from the resolved audience
  // (legacy `audiences` has no admin_pool in that branch, so the fetch
  // wouldn't otherwise happen).
  const needAdmins   = audiences.has('admin_pool') || event === 'cancelled'

  // Run all DB lookups in parallel — audiences are determined before any
  // query, so there's no dependency between the three.
  const [coguardsRes, subjectRes, adminsRes] = await Promise.all([
    needCoguards
      ? sb.from('employees')
          .select('user_id')
          .eq('detachment_id', request.detachment_id)
          .neq('id', request.subject_guard_id)
          .not('status', 'in', COGUARD_EXCLUDED_STATUS_IN_LIST)
      : Promise.resolve({ data: null, error: null }),
    needSubject
      ? sb.from('employees').select('user_id').eq('id', request.subject_guard_id).single()
      : Promise.resolve({ data: null, error: null }),
    needAdmins
      // Admins live in `profiles.roles` (text[]) — `profiles.id` IS the
      // auth.users.id, so no further join needed.
      ? sb.from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES])
      : Promise.resolve({ data: null, error: null }),
  ])
  if (coguardsRes.error) failFanOut('coguards', coguardsRes.error)
  // PGRST116 = no employee row for the subject: "no subject user" (as before), not a failed read.
  if (subjectRes.error && subjectRes.error.code !== 'PGRST116') failFanOut('subject', subjectRes.error)
  if (adminsRes.error) failFanOut('admins', adminsRes.error)

  const coguards: { user_id: string | null }[] = coguardsRes.data ?? []
  const guard:    { user_id: string | null } | null = subjectRes.data ?? null
  const admins:   { id: string | null }[] = adminsRes.data ?? []

  // ── Phase 2b/PR2: per-KIND registry consult. An event can emit two kinds
  // (coguards → 'vote_needed'; every other audience → EVENT_TO_KIND[event]),
  // so each kind gets its own dispatch decision. skip drops only that kind;
  // legacy falls back to that kind's original audience blocks.
  const dispatchCtx = {
    detachmentId: request.detachment_id ?? null,
    filingSupervisorId: request.filing_supervisor_id ?? null,
    subjectGuardUserId: guard?.user_id ?? null,
    coguardUserIds: coguards.map(c => c.user_id).filter((x): x is string => !!x),
  }
  const mainKind = EVENT_TO_KIND[event]
  const [mainDispatch, voteDispatch] = await Promise.all([
    resolveDispatch('personal', mainKind, dispatchCtx, 'guard-requests', ctx.strictAudience === true),
    audiences.has('coguards')
      ? resolveDispatch('personal', 'vote_needed', dispatchCtx, 'guard-requests', ctx.strictAudience === true)
      : Promise.resolve(null),
  ])

  // Build rows; dedupe by recipient_id (e.g. a user who is both filing
  // supervisor AND an admin shouldn't get two notifications).
  const rowPayload: Record<string, unknown> = { event, ...ctx.extraPayload }
  const byRecipient = new Map<string, NotificationRow>()
  const push = (row: NotificationRow) => {
    if (!byRecipient.has(row.recipient_id)) byRecipient.set(row.recipient_id, row)
  }

  // coguards leg (kind 'vote_needed') — pushed first, matching legacy order.
  if (voteDispatch && voteDispatch.mode !== 'skip') {
    if (voteDispatch.mode === 'registry') {
      for (const uid of voteDispatch.recipientIds) {
        push({ recipient_id: uid, kind: 'vote_needed', related_request_id: request.id, payload: rowPayload })
      }
    } else {
      for (const c of coguards) {
        if (!c.user_id) continue
        push({ recipient_id: c.user_id, kind: 'vote_needed', related_request_id: request.id, payload: rowPayload })
      }
    }
  }

  // main kind leg (subject_guard / supervisor / admin_pool audiences).
  if (mainDispatch.mode === 'registry') {
    let registryRecipients = mainDispatch.recipientIds
    if (mainKind === 'request_cancelled') {
      registryRecipients = filterCancelledRegistryRecipients(registryRecipients, {
        actorRole: ctx.actorRole,
        filingSupervisorId: request.filing_supervisor_id ?? null,
        subjectGuardUserId: guard?.user_id ?? null,
        adminUserIds: admins.map((a) => a.id).filter((x): x is string => !!x),
      })
    }
    for (const uid of registryRecipients) {
      push({ recipient_id: uid, kind: mainKind, related_request_id: request.id, payload: rowPayload })
    }
  } else if (mainDispatch.mode === 'legacy') {
    if (audiences.has('subject_guard') && guard?.user_id) {
      push({ recipient_id: guard.user_id, kind: mainKind, related_request_id: request.id, payload: rowPayload })
    }
    if (audiences.has('supervisor') && request.filing_supervisor_id) {
      push({ recipient_id: request.filing_supervisor_id, kind: mainKind, related_request_id: request.id, payload: rowPayload })
    }
    if (audiences.has('admin_pool')) {
      for (const a of admins) {
        if (!a.id) continue
        push({ recipient_id: a.id, kind: mainKind, related_request_id: request.id, payload: rowPayload })
      }
    }
  }
  // mainDispatch.mode === 'skip' → that kind is globally disabled; drop it.

  let rows = [...byRecipient.values()]
  if (event === 'materialization_blocked') {
    rows = rows.map((r) => ({ ...r, related_guard_id: request.subject_guard_id }))
  }
  // Nothing resolved: every audience was empty, or the kind(s) were skipped (disabled) by the registry.
  if (rows.length === 0) {
    const allSkipped = mainDispatch.mode === 'skip' && (!voteDispatch || voteDispatch.mode === 'skip')
    return { inserted: 0, reason: allSkipped ? 'disabled' : 'no_recipients' }
  }

  // Two batched lookups in parallel:
  //   1. Per-user prefs — to filter optional kinds the recipient has
  //      toggled off (defaults to ON when row/key missing).
  //   2. Per-user email — for the email channel post-insert. Pulled
  //      from `profiles.email` (the codebase's existing user-facing
  //      email column; cf. Sidebar).
  const recipientIds = [...new Set(rows.map((r) => r.recipient_id))]
  const [prefsRes, profilesRes] = await Promise.all([
    sb.from('user_notification_preferences').select('user_id, prefs').in('user_id', recipientIds),
    sb.from('profiles').select('id, email').in('id', recipientIds),
  ])
  if (prefsRes.error) failFanOut('preferences', prefsRes.error)
  if (profilesRes.error) failFanOut('profiles', profilesRes.error)
  const prefsByUser = new Map<string, Record<string, boolean>>()
  for (const r of (prefsRes.data ?? []) as { user_id: string; prefs: Record<string, boolean> | null }[]) {
    prefsByUser.set(r.user_id, r.prefs ?? {})
  }
  const emailByUser = new Map<string, string | null>()
  for (const r of (profilesRes.data ?? []) as { id: string; email: string | null }[]) {
    emailByUser.set(r.id, r.email)
  }

  const filtered = rows.filter((row) => {
    if (!OPTIONAL_NOTIFICATIONS.has(row.kind)) return true
    const p = prefsByUser.get(row.recipient_id)
    // Explicit false = off; anything else (true, missing key, missing row) = on.
    return p?.[row.kind] !== false
  })

  if (filtered.length === 0) return { inserted: 0, reason: 'opted_out' }

  // Phase 2b: drop kinds an admin has globally disabled in the registry.
  const distinctKinds = [...new Set(filtered.map(r => r.kind))]
  const disabledKinds = new Set<string>()
  for (const k of distinctKinds) if (await isKindDisabled('personal', k)) disabledKinds.add(k)
  let enabledRows = disabledKinds.size ? filtered.filter(r => !disabledKinds.has(r.kind)) : filtered
  if (enabledRows.length === 0) return { inserted: 0, reason: 'disabled' }

  // Insert + return ids so we can stamp email_sent_at on rows whose send succeeds (or whose recipient has no email). This keeps the
  // cron-triggered processor from re-sending what we've already covered inline.
  // Once-only per event (#2375): with an eventKey the claim and the inbox insert are ONE database call (guard_request_claim_notices), so a claim
  // never outlives a missing inbox row; only the rows whose claim this call newly took are written, returned and emailed.
  const signedAtIso = new Date().toISOString()
  let inserted: { id: string; recipient_id: string; kind: string }[] | null = null
  let insertError: { code?: unknown } | null = null
  let guarded = false
  if (ctx.eventKey) {
    // Each row remembers the base of its inline email's provider key, so the cron email worker can re-send an unstamped row (the inline response was
    // lost, or its email_sent_at stamp was refused) under the SAME key and let the provider collapse the copy (#140).
    // email_signed_at is the one time both sends sign the unsubscribe tokens with, so the re-sent html is identical and the provider (which rejects a
    // reused key with a different body) collapses it instead of refusing it.
    enabledRows = enabledRows.map((r) => ({ ...r, payload: { ...r.payload, email_key_base: emailKeyBase(ctx.eventKey as string, r.kind), email_signed_at: signedAtIso } }))
    const claimRows = enabledRows.map((r) => ({ ...r, claim_key: `${ctx.eventKey}|${r.kind}|${r.recipient_id}` }))
    const { data, error } = await sb.rpc('guard_request_claim_notices', { p_request_id: request.id, p_rows: claimRows })
    if (error) {
      // The migration may land after the code deploys: a missing function or table keeps today's behaviour (no once-only guard); anything else throws.
      if (error.code === '42883' || error.code === 'PGRST202' || error.code === '42P01' || error.code === 'PGRST205') {
        console.error('[guard-requests] notice claims table is missing; sending without the once-only guard')
      } else insertError = error
    } else {
      guarded = true
      inserted = (data ?? []) as { id: string; recipient_id: string; kind: string }[]
      const won = new Set(inserted.map((r) => `${r.recipient_id}|${r.kind}`))
      enabledRows = enabledRows.filter((r) => won.has(`${r.recipient_id}|${r.kind}`))
      if (enabledRows.length === 0) return { inserted: 0, reason: 'already_sent' }
    }
  }
  if (!guarded && !insertError) {
    const res = await sb.from('notifications').insert(enabledRows).select('id, recipient_id, kind')
    inserted = res.data
    insertError = res.error
  }
  if (insertError) {
    // The rows were NOT written: say so (callers count a throw), instead of resolving as if the notice had gone out.
    console.error('[guard-requests] notification insert failed', { code: typeof insertError.code === 'string' ? insertError.code : undefined })
    throw new Error('guard request notification insert failed')
  }

  type InsertedRow = { id: string; recipient_id: string; kind: NotificationKind }
  const insertedRows = (inserted ?? []) as InsertedRow[]
  const result: FanOutResult = { inserted: insertedRows.length, reason: 'sent' }

  // Email channel — fire-and-forget per row. The sendEmail helper
  // self-gates on EMAIL_NOTIFICATIONS_ENABLED + RESEND_API_KEY, so
  // when either is missing this is effectively a no-op (with a dev
  // log line) and doesn't block the response. We never await the
  // outer promise here; same pattern as the audit/storage fire-and-
  // forget calls elsewhere in this module.
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true') {
    // Channel gate (registry): a kind only emails when its registry row's
    // channels include 'email'. resolveDispatch surfaced each kind's policy
    // above, so this costs no extra meta read — and it applies in 'legacy'
    // mode too (legacy reverts recipient resolution, not the Settings
    // channel toggle). Per KIND, not per fan-out: one event can emit two
    // kinds with different channel settings.
    const policyByKind = new Map<string, DispatchEmailPolicy>()
    if (mainDispatch.mode !== 'skip') policyByKind.set(mainKind, mainDispatch)
    if (voteDispatch && voteDispatch.mode !== 'skip') policyByKind.set('vote_needed', voteDispatch)

    const emailableKinds = new Set<string>()
    for (const [kind, policy] of policyByKind) {
      if (!policy.channels.includes('email')) continue
      const blast = enabledRows.filter((r) => r.kind === kind).length
      if (fanoutCapExceeded(policy.emailFanoutCap, blast)) {
        void logCappedBlast('personal', kind, blast)
        continue
      }
      emailableKinds.add(kind)
    }

    // Stamp channel-suppressed rows as deliberately dropped — same doctrine
    // as the outbox worker: suppression must not leave unstamped rows that
    // flood on a later re-enable.
    const suppressed = insertedRows.filter((r) => !emailableKinds.has(r.kind))
    if (suppressed.length > 0) {
      void sb.from('notifications')
        .update({ email_sent_at: new Date().toISOString() })
        .in('id', suppressed.map((r) => r.id))
        .then(() => {}, () => {})
    }
    if (emailableKinds.size === 0) return result

    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
    const inboxUrl = appUrl + '/dashboard/notifications'

    // One extra parallel batch to pull the human-readable bits the
    // templates need (guard name, detachment name, supervisor name).
    // These were intentionally NOT joined into the original request
    // payload because not every caller needs them; we resolve them
    // here once and reuse across all recipients.
    const [guardNameRes, detachmentNameRes, supervisorNameRes] = await Promise.all([
      sb.from('employees').select('full_name').eq('id', request.subject_guard_id).maybeSingle(),
      sb.from('detachments').select('name').eq('id', request.detachment_id).maybeSingle(),
      request.filing_supervisor_id
        ? sb.from('profiles').select('full_name').eq('id', request.filing_supervisor_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    const templateRequest = {
      id:                    request.id,
      request_type:          request.request_type,
      start_date:            request.start_date,
      end_date:              request.end_date,
      status:                request.status,
      admin_note:            request.admin_note ?? null,
      guard_full_name:       (guardNameRes.data as { full_name?: string | null } | null)?.full_name ?? null,
      detachment_name:       (detachmentNameRes.data as { name?: string | null } | null)?.name ?? null,
      supervisor_full_name:  (supervisorNameRes.data as { full_name?: string | null } | null)?.full_name ?? null,
    }

    const payload = {
      event,
      voter_name: ctx.voterName,
      actor_role: ctx.actorRole,
      new_status: ctx.newStatus,
      ...ctx.extraPayload,
    }

    // Map recipient_id+kind -> inserted notification id so we can stamp
    // email_sent_at after each successful send. The (recipient_id, kind)
    // tuple is unique within a single fan-out because byRecipient dedupes
    // and each recipient gets at most one kind per call.
    const idByRecipient = new Map<string, string>()
    for (const r of insertedRows) idByRecipient.set(`${r.recipient_id}|${r.kind}`, r.id)

    for (const row of enabledRows) {
      if (!emailableKinds.has(row.kind)) continue  // channel-suppressed; stamped above
      const to = emailByUser.get(row.recipient_id)
      const notifId = idByRecipient.get(`${row.recipient_id}|${row.kind}`)
      if (!to) {
        void logEmailSend({ to: `(user ${row.recipient_id})`, source: 'personal', kind: row.kind, status: 'suppressed', reason: 'no_address' })
        // No email on file — stamp anyway so the cron processor doesn't
        // pick it up later (same policy as the worker route).
        if (notifId) {
          void sb.from('notifications')
            .update({ email_sent_at: new Date().toISOString() })
            .eq('id', notifId)
            .then(() => {}, () => {})
        }
        continue
      }
      const { subject, html } = buildEmailContent(
        row.kind,
        payload,
        templateRequest,
        inboxUrl,
        row.recipient_id,
        appUrl,
        ctx.eventKey ? Date.parse(signedAtIso) : undefined,
      )
      void sendEmail({
        to, subject, html,
        log: { source: 'personal', kind: row.kind },
        throttle: { source: 'personal', kind: row.kind },
        // A keyed event's provider key is stable across a repeat of the same event (the claim above already stops the repeat itself).
        ...(ctx.eventKey ? { idempotencyKey: notificationIdempotencyKey(emailKeyBase(ctx.eventKey, row.kind), row.recipient_id, subject, html, to) } : {}),
      })
        .then((res) => {
          if (res.ok && notifId) {
            void sb.from('notifications')
              .update({ email_sent_at: new Date().toISOString() })
              .eq('id', notifId)
              .then(() => {}, () => {})
          }
        })
        .catch(() => {})
    }
  }
  return result
}
