// lib/deployment-soundoff/notifications.ts
//
// Arrival Sound-off notification fan-out (PR5c). Peer to
// lib/movements/notifications.ts: it reuses the shared registry
// (NOTIFICATION_KINDS / KIND_LABELS / OPTIONAL_NOTIFICATIONS in
// lib/guard-requests/types.ts) and the unified `notifications` inbox, but does
// its own recipient resolution + inserts.
//
// Called only from the overdue/reminder sweep (lib/deployment-soundoff/sweep.ts),
// which runs in a Vercel cron route with NO user session — so this module uses
// the service-role admin client throughout. Each function swallows its own
// errors (logs them) so one failed notification can't abort the whole sweep —
// EXCEPT a failed supervisor/coverage lookup (resolveDetachmentSupervisors):
// that throws, so the sweep's per-row catch skips the dedup stamp and the next
// run re-fires. Reading it as "no supervisor" would send the alert to the admin
// pool and stamp the row as notified.

import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { OPTIONAL_NOTIFICATIONS } from '@/lib/guard-requests/types'
import { sendEmail } from '@/lib/notifications/email'
import { buildFooter } from '@/lib/notifications/templates'
import type { ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { detachmentSupervisorUserIds } from '@/lib/notifications/resolve-audience'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import { todayPHT } from '@/lib/datetime/pht'
import {
  groupArrivalEmails,
  buildArrivalBatchEmail,
  countOthersOverdue,
  type ArrivalEmailItem,
} from './email-batch'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

// The fire functions below are called only by the sweep, which stamps a rung AFTER its fire fn returns and catches a throw per rung. So they
// resolve the registry audience STRICTLY (resolveDispatch's last argument): a failed supervisor lookup or registry read THROWS and the rung stays
// unstamped for the next run, instead of a registry mixed audience quietly shrinking to its non-supervisor recipients and being stamped (#2521).
const STRICT_LOOKUP = true

const OVERDUE_KIND = 'arrival_soundoff_overdue' as const
const REMINDER_KIND = 'arrival_soundoff_reminder' as const
// Two-tier escalation, split into distinct kinds (was one `arrival_soundoff_escalation`)
// so the registry can route + toggle each tier independently:
//   officer → deployment officers (broad admin pool), tier-1 (~120m after deadline);
//   manager → deployment manager (deployment-classified admins only), tier-2 (~24h).
const OFFICER_ESCALATION_KIND = 'arrival_soundoff_officer_escalation' as const
const MANAGER_ESCALATION_KIND = 'arrival_soundoff_manager_escalation' as const

// The payload carried on every arrival notification row — read by both the
// inbox card (NotificationCard.tsx) and the email templates (templates.ts).
// `related_guard` (joined in the inbox page) supplies the guard name in-app;
// `guard_full_name` here is the email-side + defensive fallback.
type ArrivalNotifPayload = {
  guard_full_name: string | null
  detachment_name: string | null
  shift: string | null
  effective_date: string
  deadline: string
}

function payloadFor(obligation: ArrivalObligationRow): ArrivalNotifPayload {
  return {
    guard_full_name: obligation.guardName || null,
    detachment_name: obligation.detachmentName,
    shift: obligation.shift,
    effective_date: obligation.effectiveDate,
    deadline: obligation.status.deadline,
  }
}

// ---------------------------------------------------------------------------
// Recipient resolution
// ---------------------------------------------------------------------------

/** Deployment officers = the admin pool (profiles.roles overlapping the admin
 *  tier, ADMIN_TIER_ROLES). No dedicated deployment-officer role exists yet
 *  (spec Part 7) — mirrors the movement + guard-request notifiers. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveAdminPool(admin: any): Promise<string[]> {
  const { data, error } = await admin
    .from('profiles')
    .select('id')
    .overlaps('roles', [...ADMIN_TIER_ROLES])
  if (error) {
    console.error('[arrival/notifications] admin lookup failed:', error)
    return []
  }
  return ((data ?? []) as { id: string }[]).map((r) => r.id)
}

/** Tier-2 escalation recipients = the DEPLOYMENT department's admins only
 *  (profiles.admin_classifications @> ['deployment']). Narrower than the broad
 *  admin pool — the "deployment manager only" escalation target. Returns [] on
 *  error or when no deployment-classified admin exists (caller logs a warning
 *  rather than falling back to the whole admin pool). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveDeploymentAdminPool(admin: any): Promise<string[]> {
  const { data, error } = await admin
    .from('profiles')
    .select('id')
    .contains('admin_classifications', ['deployment'])
  if (error) {
    console.error('[arrival/notifications] deployment-admin lookup failed:', error)
    return []
  }
  return ((data ?? []) as { id: string }[]).map((r) => r.id)
}

/** The detachment's notifiable supervisor user ids — primary assignments
 *  (detachment_supervisors) plus anyone with active DAR coverage today.
 *  Mirrors lib/notifications/supervisor-notify.ts resolution, but returns ids
 *  to insert into the unified `notifications` inbox (not supervisor_notifications). */
async function resolveDetachmentSupervisors(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  detachmentId: string | null,
): Promise<string[]> {
  if (!detachmentId) return []

  // PHT, not UTC (invariant #5): this sweep runs from a cron route scheduled in PHT, so the UTC reading was wrong for exactly the early
  // runs. The fold (permanent-out supervisors skipped) and the error check live in the shared helper. A failed read THROWS (never []):
  // the caller treats [] as "no supervisor assigned" and the sweep would then stamp the obligation as notified.
  return detachmentSupervisorUserIds(admin, detachmentId, todayPHT())
}

// ---------------------------------------------------------------------------
// Email channel — per-run batching (spec PR4 §5). The fire fns PUSH email
// intents into a per-run sink; the sweep calls flushArrivalEmails ONCE after
// its loop. One batched email per (recipient, rung) listing every guard that
// fired that rung this run, registry-gated per kind, capped per kind, and
// throttled per recipient inside sendEmail.
// ---------------------------------------------------------------------------

/** Flush the per-run email sink: one batched email per (recipient, rung),
 *  registry-gated per kind, capped per kind, throttled per recipient inside
 *  sendEmail (spec PR4 §5). Called ONCE by the sweep after its loop. */
export async function flushArrivalEmails(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  sink: ArrivalEmailItem[],
  scannedForHonesty: { movementId: string; state: string }[],
): Promise<void> {
  if (sink.length === 0) return
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true') return
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const inboxUrl = appUrl + '/dashboard/notifications'

  // Per-kind registry gate (enabled + channels ∋ email) — evaluated once.
  // Per-kind try/catch: one flaky registry lookup drops only that kind's
  // emails, not the whole flush.
  const kinds = [...new Set(sink.map(i => i.kind))]
  const emailableKinds = new Set<string>()
  const metaByKind = new Map<string, Awaited<ReturnType<typeof getNotificationMeta>>>()
  for (const k of kinds) {
    try {
      const meta = await getNotificationMeta('personal', k)
      metaByKind.set(k, meta)
      if (meta.enabled && meta.channels.includes('email')) emailableKinds.add(k)
    } catch (e) {
      console.error('[arrival/notifications] registry lookup failed — skipping its emails this run', { kind: k, error: e })
    }
  }
  const sendable = sink.filter(i => emailableKinds.has(i.kind))
  if (sendable.length === 0) return

  // Fan-out cap (spec §4.3): evaluated PER FIRE (per sink item), not unioned
  // across the whole run. Each item is one obligation's fire, carrying the
  // recipient list resolved for THAT fire alone — a run with 15 small fires
  // (1-2 recipients each, e.g. one overdue guard's on-site supervisors) must
  // not have those unioned into "17 distinct recipients this run" and
  // suppress the entire rung; the cap is a guardrail against a single
  // pathological audience resolution (one fire that alone resolves to a huge
  // pool), not a run-wide budget. One summary log row per kind per run for
  // the capped fires (not one per suppressed obligation), sized off the
  // largest capped fire in that kind.
  const cappedItemsByKind = new Map<string, ArrivalEmailItem[]>()
  const uncappedItems: ArrivalEmailItem[] = []
  for (const item of sendable) {
    const meta = metaByKind.get(item.kind)
    if (meta && fanoutCapExceeded(meta.email_fanout_cap, item.recipientIds.length)) {
      const arr = cappedItemsByKind.get(item.kind) ?? []
      arr.push(item)
      cappedItemsByKind.set(item.kind, arr)
    } else {
      uncappedItems.push(item)
    }
  }
  for (const [k, items] of cappedItemsByKind) {
    await logCappedBlast('personal', k, Math.max(...items.map(i => i.recipientIds.length)))
  }
  if (uncappedItems.length === 0) return

  const groups = groupArrivalEmails(uncappedItems)
  const toSend = groups

  // ONE profiles query for every recipient in the run.
  const allIds = [...new Set(toSend.map(g => g.recipientId))]
  // pii-read: service-role — the sweep passes createAdminClient()
  const { data: profs, error: profsError } = await admin.from('profiles').select('id, email').in('id', allIds)
  if (profsError || !profs) {
    console.error('[arrival/notifications] flush profiles lookup failed — no emails this run:', profsError)
  }
  const emailById = new Map<string, string | null>()
  for (const p of ((profs ?? []) as { id: string; email: string | null }[])) emailById.set(p.id, p.email)

  // AWAIT the sends (Promise.allSettled): the flush is the sweep's last act —
  // fire-and-forget here would race the serverless instance freeze and the
  // batched emails could silently never leave. The sweep wraps the flush in
  // try/catch, so awaiting cannot fail the sweep result.
  const results = await Promise.allSettled(toSend.map(async (g) => {
    const to = emailById.get(g.recipientId)
    if (!to) return
    // Org-wide honesty count is for ADMIN rungs only — the guard-facing
    // reminder must not leak how many other guards are overdue.
    const others = g.kind === REMINDER_KIND
      ? 0
      : countOthersOverdue(scannedForHonesty, g.items.map(i => i.movementId))
    const { subject, html } = buildArrivalBatchEmail(
      g.kind, g.items, others, inboxUrl, appUrl,
      // Shared with the rest of the notifications fan-out (templates.ts) —
      // optional kinds (the guard-facing reminder) get the one-click
      // unsubscribe pair; mandatory admin rungs get the "required
      // notification" prefs line with no unsubscribe. Arrival kinds are
      // members of NotificationKind, so this call is type-compatible as-is.
      buildFooter(g.kind, g.recipientId, appUrl),
    )
    // Throttle claim is taken BEFORE the send but released by sendEmail
    // itself if the send then fails (see lib/notifications/email-throttle.ts
    // header) — so a transient provider error doesn't permanently burn the
    // recipient's slot for this kind.
    return sendEmail({
      to, subject, html,
      log: { source: 'personal', kind: g.kind, resourceType: 'guard_movement', resourceId: g.items[0].movementId },
      throttle: { source: 'personal', kind: g.kind },
    })
  }))
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error('[arrival-sweep] send failed', toSend[i].kind, toSend[i].recipientId, r.reason)
    }
  })
}

/** Registry-routed write: one notifications row per recipient. Shared by the
 *  arrival fire fns when a kind is activated. Email deferred (spec §3.7). */
async function writeArrivalRegistryRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any, kind: typeof OVERDUE_KIND | typeof REMINDER_KIND | typeof OFFICER_ESCALATION_KIND | typeof MANAGER_ESCALATION_KIND,
  recipientIds: string[], obligation: ArrivalObligationRow, payload: ArrivalNotifPayload,
): Promise<void> {
  const rows = recipientIds.map(uid => ({
    recipient_id: uid, kind,
    related_movement_id: obligation.movementId, related_guard_id: obligation.guardId,
    related_detachment_id: obligation.detachmentId, payload,
  }))
  const { error } = await admin.from('notifications').insert(rows)
  if (error) console.error('[arrival/notifications] registry insert failed:', error)
}

// ---------------------------------------------------------------------------
// Public fire functions (called by the sweep, AFTER its idempotency check)
// ---------------------------------------------------------------------------

/** Rung 1 — immediate overdue alert to the on-site supervisor(s); falls back
 *  to deployment officers (admin pool) when the detachment has no supervisor.
 *  Inserts one `notifications` row per recipient. */
export async function fireArrivalOverdueNotification(
  obligation: ArrivalObligationRow,
  emailSink: ArrivalEmailItem[],
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const dispatch = await resolveDispatch('personal', OVERDUE_KIND, { detachmentId: obligation.detachmentId }, 'arrival', STRICT_LOOKUP)
  if (dispatch.mode === 'skip') return
  if (dispatch.mode === 'registry') {
    const payload = payloadFor(obligation)
    await writeArrivalRegistryRows(admin, OVERDUE_KIND, dispatch.recipientIds, obligation, payload)
    emailSink.push({ kind: OVERDUE_KIND, recipientIds: dispatch.recipientIds, movementId: obligation.movementId, payload })
    return
  }
  // legacy path below (unchanged)

  // Rung 1: supervisor(s) first; fall back to officers if none assigned.
  const supervisorIds = await resolveDetachmentSupervisors(admin, obligation.detachmentId)
  const rawIds = supervisorIds.length > 0
    ? supervisorIds
    : await resolveAdminPool(admin)
  const recipientIds = Array.from(new Set(rawIds))
  if (recipientIds.length === 0) return

  const payload = payloadFor(obligation)
  const rows = recipientIds.map((uid) => ({
    recipient_id: uid,
    kind: OVERDUE_KIND,
    related_movement_id: obligation.movementId,
    related_guard_id: obligation.guardId,
    related_detachment_id: obligation.detachmentId,
    payload,
  }))

  const { error } = await admin.from('notifications').insert(rows)
  if (error) {
    console.error('[arrival/notifications] overdue insert failed:', error)
    return
  }

  emailSink.push({ kind: OVERDUE_KIND, recipientIds, movementId: obligation.movementId, payload })
}

/** Rung 2 — escalate a still-overdue arrival to the deployment officers
 *  (admin pool), `tier1Minutes` after the deadline. Inserts one `notifications`
 *  row per recipient. */
export async function fireArrivalOfficerEscalationNotification(
  obligation: ArrivalObligationRow,
  emailSink: ArrivalEmailItem[],
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const dispatch = await resolveDispatch('personal', OFFICER_ESCALATION_KIND, { detachmentId: obligation.detachmentId }, 'arrival', STRICT_LOOKUP)
  if (dispatch.mode === 'skip') return
  if (dispatch.mode === 'registry') {
    const payload = payloadFor(obligation)
    await writeArrivalRegistryRows(admin, OFFICER_ESCALATION_KIND, dispatch.recipientIds, obligation, payload)
    emailSink.push({ kind: OFFICER_ESCALATION_KIND, recipientIds: dispatch.recipientIds, movementId: obligation.movementId, payload })
    return
  }
  // legacy path below (unchanged)

  const recipientIds = Array.from(new Set(await resolveAdminPool(admin)))
  if (recipientIds.length === 0) return

  const payload = payloadFor(obligation)
  const rows = recipientIds.map((uid) => ({
    recipient_id: uid,
    kind: OFFICER_ESCALATION_KIND,
    related_movement_id: obligation.movementId,
    related_guard_id: obligation.guardId,
    related_detachment_id: obligation.detachmentId,
    payload,
  }))

  const { error } = await admin.from('notifications').insert(rows)
  if (error) {
    console.error('[arrival/notifications] officer-escalation insert failed:', error)
    return
  }

  emailSink.push({ kind: OFFICER_ESCALATION_KIND, recipientIds, movementId: obligation.movementId, payload })
}

/** Rung 3 — escalate to the deployment manager (deployment-classified admins)
 *  only, `tier2Minutes` after the deadline. Deliberately excludes the broad admin
 *  pool: a still-unanswered no-show escalates up to whoever owns deployment, not
 *  everyone. Inserts one `notifications` row per recipient. */
export async function fireArrivalManagerEscalationNotification(
  obligation: ArrivalObligationRow,
  emailSink: ArrivalEmailItem[],
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const dispatch = await resolveDispatch('personal', MANAGER_ESCALATION_KIND, { detachmentId: obligation.detachmentId }, 'arrival', STRICT_LOOKUP)
  if (dispatch.mode === 'skip') return
  if (dispatch.mode === 'registry') {
    const payload = payloadFor(obligation)
    await writeArrivalRegistryRows(admin, MANAGER_ESCALATION_KIND, dispatch.recipientIds, obligation, payload)
    emailSink.push({ kind: MANAGER_ESCALATION_KIND, recipientIds: dispatch.recipientIds, movementId: obligation.movementId, payload })
    return
  }
  // legacy path below (unchanged)

  // Deployment-classified admins ONLY (admin_classifications @> {deployment}).
  const recipientIds = Array.from(new Set(await resolveDeploymentAdminPool(admin)))
  if (recipientIds.length === 0) {
    // Honor "deployment manager only" without silently dropping a no-show: an
    // empty deployment-admin pool is a config gap worth surfacing in the logs,
    // not a reason to fall back to blasting the whole admin pool.
    console.warn(
      '[arrival/notifications] manager escalation: no deployment-classified admin recipient (profiles.admin_classifications @> {deployment}) — escalation not sent.',
      { movementId: obligation.movementId },
    )
    return
  }

  const payload = payloadFor(obligation)
  const rows = recipientIds.map((uid) => ({
    recipient_id: uid,
    kind: MANAGER_ESCALATION_KIND,
    related_movement_id: obligation.movementId,
    related_guard_id: obligation.guardId,
    related_detachment_id: obligation.detachmentId,
    payload,
  }))

  const { error } = await admin.from('notifications').insert(rows)
  if (error) {
    console.error('[arrival/notifications] manager-escalation insert failed:', error)
    return
  }

  emailSink.push({ kind: MANAGER_ESCALATION_KIND, recipientIds, movementId: obligation.movementId, payload })
}

/** Optional pre-deadline reminder → the guard (if they have a linked account
 *  and haven't opted out). The sweep only calls this when `guardUserId` is set. */
export async function fireArrivalReminderNotification(
  obligation: ArrivalObligationRow,
  emailSink: ArrivalEmailItem[],
): Promise<void> {
  const recipientId = obligation.guardUserId
  if (!recipientId) return // no inbox to send to

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const dispatch = await resolveDispatch(
    'personal', REMINDER_KIND,
    { detachmentId: obligation.detachmentId, subjectGuardUserId: recipientId },
    'arrival', STRICT_LOOKUP,
  )
  if (dispatch.mode === 'skip') return
  if (dispatch.mode === 'registry') {
    // Optional kind → honor opt-outs for registry-resolved recipients too.
    let ids = dispatch.recipientIds
    if (OPTIONAL_NOTIFICATIONS.has(REMINDER_KIND) && ids.length > 0) {
      const { data: prefsRows } = await admin
        .from('user_notification_preferences')
        .select('user_id, prefs')
        .in('user_id', ids)
      const prefsByUser = new Map<string, Record<string, boolean>>(
        ((prefsRows ?? []) as { user_id: string; prefs: Record<string, boolean> | null }[])
          .map(r => [r.user_id, r.prefs ?? {}]))
      ids = ids.filter(uid => prefsByUser.get(uid)?.[REMINDER_KIND] !== false)
    }
    if (ids.length === 0) return
    const payload = payloadFor(obligation)
    await writeArrivalRegistryRows(admin, REMINDER_KIND, ids, obligation, payload)
    emailSink.push({ kind: REMINDER_KIND, recipientIds: ids, movementId: obligation.movementId, payload })
    return
  }
  // legacy path below (unchanged)

  // Optional kind → respect the guard's opt-out (default opt-in).
  if (OPTIONAL_NOTIFICATIONS.has(REMINDER_KIND)) {
    const { data: pref } = await admin
      .from('user_notification_preferences')
      .select('prefs')
      .eq('user_id', recipientId)
      .maybeSingle()
    const prefs = (pref?.prefs ?? {}) as Record<string, boolean>
    if (prefs[REMINDER_KIND] === false) return
  }

  const payload = payloadFor(obligation)
  const { error } = await admin.from('notifications').insert({
    recipient_id: recipientId,
    kind: REMINDER_KIND,
    related_movement_id: obligation.movementId,
    related_guard_id: obligation.guardId,
    related_detachment_id: obligation.detachmentId,
    payload,
  })
  if (error) {
    console.error('[arrival/notifications] reminder insert failed:', error)
    return
  }

  emailSink.push({ kind: REMINDER_KIND, recipientIds: [recipientId], movementId: obligation.movementId, payload })
}
