// lib/movements/notifications.ts
//
// Peer to lib/guard-requests/notifications.ts. Handles movement-scoped
// notifications (currently just movement_discipline_case_filed; the pattern is
// extensible to future kinds like movement_acknowledged, etc.).
//
// Reuses NOTIFICATION_KINDS + KIND_LABELS + OPTIONAL_NOTIFICATIONS from
// lib/guard-requests/types.ts (shared registry), but does its own DB inserts.

import { createClient } from '@/lib/supabase/server'
import { OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'
import type { MovementStatus } from '@/lib/movements/transitions-data'
import { sendEmail } from '@/lib/notifications/email'
import { logEmailSend } from '@/lib/notifications/email-log'
import { fanoutCapExceeded, logCappedBlast } from '@/lib/notifications/fanout-cap'
import { buildEmailContent } from '@/lib/notifications/templates'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { createAdminClient } from '@/lib/supabase/admin'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { FLAG_SUPERVISOR_TITLE, buildFlagSupervisorBody } from '@/lib/movements/flag-notify-content'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { isAutoFiledResignation } from '@/lib/movements/system-filed'
import { ADMIN_TIER_ROLES, isAdminRole } from '@/lib/roles'

// ─────────────────────────────────────────────────────────────────────────────
// Filer notifications (PR4) — pure routing core.
//
// Peer pattern to lib/guard-requests/notifications.ts:recipientsForEvent, but
// the only movement audience is the FILER (submitted_by). Kept pure + exported
// so the routing is unit-testable without a DB.
// ─────────────────────────────────────────────────────────────────────────────

/** The four admin actions on a filed movement that notify the filer. */
export type MovementNotificationEvent =
  | 'acknowledged'
  | 'flagged'
  | 'approved_back_to_duty'
  | 'back_to_duty'

/** The only audience for movement filer notifications. */
export type MovementAudience = 'filer'

export const MOVEMENT_EVENT_TO_KIND: Record<MovementNotificationEvent, NotificationKind> = {
  acknowledged:          'movement_acknowledged',
  flagged:               'movement_flagged',
  approved_back_to_duty: 'movement_approved_back_to_duty',
  back_to_duty:          'movement_back_to_duty',
}

/** R9/F9: recipient is the filer — UNLESS the filer is themselves an admin
 *  (no self-notify on admin-direct actions). `event` is accepted to mirror
 *  recipientsForEvent's shape and give future per-event routing a home, even
 *  though today every event routes identically. */
export function recipientsForMovementEvent(
  _event: MovementNotificationEvent,
  ctx: { filerIsAdmin: boolean },
): Set<MovementAudience> {
  const out = new Set<MovementAudience>()
  if (ctx.filerIsAdmin) return out
  out.add('filer')
  return out
}

/** Which filer-notification event (if any) a transition edge produces.
 *  Forward edges only — reversals, undos, cancels, withdraws, and the
 *  system-set needs_review parking all return null (no kind defined). */
export function movementNotificationEventForEdge(
  from: MovementStatus,
  to: MovementStatus,
): MovementNotificationEvent | null {
  if (to === 'acknowledged' && from !== 'acknowledged') return 'acknowledged'
  if (to === 'flagged' && from !== 'flagged') return 'flagged'
  if (to === 'approved_back_to_duty' && (from === 'pending' || from === 'flagged')) {
    return 'approved_back_to_duty'
  }
  if (to === 'back_to_duty' && from === 'approved_back_to_duty') return 'back_to_duty'
  return null
}

/** Batch D: the flagged event ALSO writes a supervisor_notifications row so
 *  the filer sees the flag inside the supervisors-portal — its bell, tab
 *  badge, and inbox read ONLY supervisor_notifications, so the personal
 *  `notifications` row is invisible there. Pure + exported for unit tests.
 *  Fires only for the mandatory flagged event, only for non-admin filers
 *  (no self-notify), and only when the movement has a detachment (mirrors
 *  awol-notify's supervisor-notice guard). */
export function shouldNotifyFilerSupervisor(
  event: MovementNotificationEvent,
  ctx: { filerIsAdmin: boolean; detachmentId: string | null },
): boolean {
  return event === 'flagged' && !ctx.filerIsAdmin && !!ctx.detachmentId
}

/** PR2: filter a registry-resolved recipient list with the same guard the
 *  legacy path applies — an admin filer is not notified about their own
 *  action (self-notify suppression, applied per-recipient so a future
 *  widened audience keeps its other recipients). */
export function filterRegistryFilerRecipients(
  recipientIds: string[],
  ctx: { filerUserId: string; filerIsAdmin: boolean },
): string[] {
  if (!ctx.filerIsAdmin) return recipientIds
  return recipientIds.filter(uid => uid !== ctx.filerUserId)
}

type MovementContext = {
  movementId: string
  guardId: string
  detachmentId: string | null
  movementType: string
  actorUserId: string
  violationCount?: number
}

/** Fire a movement-scoped notification. Resolves admin pool (or other
 *  audience) and inserts into the notifications table for each recipient.
 *  Respects OPTIONAL_NOTIFICATIONS user prefs.
 *
 *  Resolves true when the notice is DONE: written, or nothing to write (the registry says skip, no recipient is left
 *  after the opt-outs). Resolves false when a read it depends on or the insert failed, so a caller that keeps an outbox
 *  (lib/movements/discipline-notice.ts) can retry. A throw is the caller's to catch. `opts.client` is the client for the
 *  reads (default: the request's session client); a caller with no request (the cron sweep) passes the admin client. */
export async function fireMovementNotification(
  kind: NotificationKind,
  ctx: MovementContext,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  opts: { client?: any } = {},
): Promise<boolean> {
  const supabase = opts.client ?? await createClient()

  const dispatch = await resolveDispatch(
    'personal', kind,
    { detachmentId: ctx.detachmentId ?? null, filerUserId: ctx.actorUserId },
    'movements',
    true,   // strict: a failed registry / recipient read throws (the outbox gives the claim back) instead of finishing for a smaller audience
  )
  if (dispatch.mode === 'skip') return true
  if (dispatch.mode === 'registry') {
    // movement_discipline_case_filed is OPTIONAL — honor opt-outs for
    // registry-resolved recipients too (same batch pattern as the legacy
    // path's step 2, using the session client to match).
    let recipientIds = dispatch.recipientIds
    if (OPTIONAL_NOTIFICATIONS.has(kind) && recipientIds.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: prefsRows, error: prefsErr } = await (supabase as any)
        .from('user_notification_preferences')
        .select('user_id, prefs')
        .in('user_id', recipientIds)
      if (prefsErr) { console.error('[movements/notifications] preference lookup failed:', prefsErr); return false }
      const prefsByUser = new Map<string, Record<string, boolean>>()
      for (const r of (prefsRows ?? []) as { user_id: string; prefs: Record<string, boolean> | null }[]) {
        prefsByUser.set(r.user_id, r.prefs ?? {})
      }
      recipientIds = recipientIds.filter(uid => prefsByUser.get(uid)?.[kind] !== false)
    }
    if (recipientIds.length === 0) return true
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: actorProfile } = await (admin as any).from('profiles').select('full_name').eq('id', ctx.actorUserId).maybeSingle()
    const actorFullName: string | null = actorProfile?.full_name ?? null
    const rows = recipientIds.map(uid => ({
      recipient_id: uid, kind,
      related_movement_id: ctx.movementId, related_guard_id: ctx.guardId, related_detachment_id: ctx.detachmentId,
      payload: {
        movement_type: ctx.movementType, actor_user_id: ctx.actorUserId, actor_full_name: actorFullName,
        ...(ctx.violationCount !== undefined && { violation_count: ctx.violationCount }),
      },
    }))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('notifications').insert(rows)
    if (error) { console.error('[movements/notifications] registry insert failed:', error); return false }
    return true
  }
  // legacy path below (admin pool = profiles.roles overlapping the admin tier, ADMIN_TIER_ROLES)

  // 1. Resolve recipients (admin pool). Don't read non-existent
  //    profiles.notification_prefs — prefs live in their own table.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: adminRows, error: adminErr } = await (supabase as any)
    .from('profiles')
    .select('id')
    .overlaps('roles', [...ADMIN_TIER_ROLES])

  if (adminErr) {
    console.error('[movements/notifications] admin lookup failed:', adminErr)
    return false
  }
  if (!adminRows || adminRows.length === 0) return true

  const recipientIds = (adminRows as { id: string }[]).map((r) => r.id)

  // 2. Filter out users who opted out (for OPTIONAL kinds only).
  //    Lookup via user_notification_preferences — same table the
  //    guard-requests notifications helper uses.
  const isOptional = OPTIONAL_NOTIFICATIONS.has(kind)
  let filtered = recipientIds
  if (isOptional && recipientIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prefsRows, error: prefsErr } = await (supabase as any)
      .from('user_notification_preferences')
      .select('user_id, prefs')
      .in('user_id', recipientIds)
    if (prefsErr) { console.error('[movements/notifications] preference lookup failed:', prefsErr); return false }

    const prefsByUser = new Map<string, Record<string, boolean>>()
    for (const r of (prefsRows ?? []) as { user_id: string; prefs: Record<string, boolean> | null }[]) {
      prefsByUser.set(r.user_id, r.prefs ?? {})
    }
    // Default opt-in unless explicitly false.
    filtered = recipientIds.filter((uid) => prefsByUser.get(uid)?.[kind] !== false)
  }

  if (filtered.length === 0) return true

  // 3. Resolve actor's display name for inbox copy (best-effort; falls back
  //    to null so the renderer can show "A supervisor" instead).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: actorProfile } = await (supabase as any)
    .from('profiles')
    .select('full_name')
    .eq('id', ctx.actorUserId)
    .maybeSingle()
  const actorFullName: string | null = actorProfile?.full_name ?? null

  // 4. Build insert rows using the actual column shape.
  const rows = filtered.map((uid) => ({
    recipient_id: uid,
    kind,
    related_movement_id: ctx.movementId,
    related_guard_id: ctx.guardId,
    related_detachment_id: ctx.detachmentId,
    payload: {
      movement_type: ctx.movementType,
      actor_user_id: ctx.actorUserId,
      actor_full_name: actorFullName,
      ...(ctx.violationCount !== undefined && { violation_count: ctx.violationCount }),
    },
  }))

  // Service-role insert: `notifications` admits no session-role INSERT (20261012100100). The reads above stay on the
  // caller's session client.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: insertError } = await (createAdminClient() as any)
    .from('notifications')
    .insert(rows)
  if (insertError) {
    console.error('[movements/notifications] insert failed:', insertError)
    return false
  }
  return true
}

/** Impure half of the Batch D supervisor copy: loads the guard's name/code,
 *  builds the copy, and writes the supervisor_notifications row via
 *  notifySupervisors. Kicked off fire-and-forget so it never delays the
 *  personal `notifications` row; errors are logged, never thrown. */
async function fireFilerSupervisorFlagNotice(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  movementId: string
  guardId: string
  detachmentId: string
  movementType: string
  reviewerNotes: string | null
  filerUserId: string
  actorUserId: string | null
  actorFullName: string | null
}): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guardRow } = await (args.supabase as any)
    .from('employees').select('full_name, guard_code').eq('id', args.guardId).maybeSingle()
  await notifySupervisors({
    allFailed: 'queue',
    type: 'movement_flagged',
    priority: 'high',
    detachmentId: args.detachmentId,
    filerUserId: args.filerUserId,
    title: FLAG_SUPERVISOR_TITLE,
    body: buildFlagSupervisorBody({
      actorName: args.actorFullName,
      guardName: guardRow?.full_name ?? null,
      guardCode: guardRow?.guard_code ?? null,
      movementLabel: MOVEMENT_LABEL[args.movementType] ?? String(args.movementType).replace(/_/g, ' '),
      reason: args.reviewerNotes,
    }),
    payload: {
      movement_id: args.movementId,
      guard_id: args.guardId,
      movement_type: args.movementType,
      reason: args.reviewerNotes,
      actor_user_id: args.actorUserId,
    },
  })
}

/** Shared email leg for filer notifications — used by BOTH the legacy
 *  single-recipient path (recipientIds=[mv.submitted_by]) and the PR2
 *  registry branch (recipientIds=dispatch.recipientIds, already filtered for
 *  self-notify + opt-outs by the caller). Gated on
 *  EMAIL_NOTIFICATIONS_ENABLED + the registry's own enabled/channels; resolves
 *  each recipient's address + the guard's name, builds the same synthetic
 *  request-shaped payload buildEmailContent expects, and fires sendEmail
 *  fire-and-forget. A recipient with no address on file gets a suppressed
 *  logEmailSend entry instead of a silent drop. */
async function emailFilerRecipients(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  kind: NotificationKind,
  event: MovementNotificationEvent,
  recipientIds: string[],
  mv: { movement_type: string; guard_id: string; reviewer_notes?: string | null },
  movementId: string,
): Promise<void> {
  const emailMeta = await getNotificationMeta('personal', kind)
  if (
    !(
      process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' &&
      emailMeta.enabled && emailMeta.channels.includes('email')
    )
  ) return
  if (recipientIds.length === 0) return
  if (fanoutCapExceeded(emailMeta.email_fanout_cap, recipientIds.length)) {
    void logCappedBlast('personal', kind, recipientIds.length)
    return
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const inboxUrl = appUrl + '/dashboard/notifications'
  // Addresses are read by the server; the recipients come from the dispatch or the movement's filer. A read that errored, got no reply
  // or rejected is logged here and sends nothing: callers swallow errors, and an unread address is not a missing one (no_address).
  let profileRows: { id: string; email: string | null }[]
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error, status } = await (createAdminClient() as any).from('profiles').select('id, email').in('id', recipientIds)
    if (error || status === 0) {
      console.error('[movements/notifications] recipient address read failed', { movementId, error })
      return
    }
    profileRows = data ?? []
  } catch (error) {
    console.error('[movements/notifications] recipient address read failed', { movementId, error })
    return
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guardRow } = await (supabase as any).from('employees').select('full_name').eq('id', mv.guard_id).maybeSingle()
  const emailById = new Map<string, string | null>()
  for (const p of profileRows) {
    emailById.set(p.id, p.email)
  }

  for (const uid of recipientIds) {
    const to: string | null = emailById.get(uid) ?? null
    if (!to) {
      void logEmailSend({ to: `(user ${uid})`, source: 'personal', kind, resourceType: 'guard_movement', resourceId: movementId, status: 'suppressed', reason: 'no_address' })
      continue
    }
    const { subject, html } = buildEmailContent(
      kind,
      { event, movement_type: mv.movement_type },
      // Synthetic request shape — movement arms only read guard_full_name + admin_note.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      {
        id: movementId,
        request_type: 'vacation_leave',
        start_date: '',
        end_date: null,
        status: '',
        guard_full_name: guardRow?.full_name ?? null,
        admin_note: mv.reviewer_notes ?? null,
      } as any,
      inboxUrl,
      uid,
      appUrl,
    )
    void sendEmail({ to, subject, html, log: { source: 'personal', kind, resourceType: 'guard_movement', resourceId: movementId }, throttle: { source: 'personal', kind } }).catch(() => {})
  }
}

/** R9/F9: notify the FILER (submitted_by) when an admin acts on their filed
 *  movement. Skips entirely when the filer is an admin (no self-notify).
 *  Optional kinds respect user prefs; movement_flagged always fires.
 *
 *  Self-contained: loads the movement row (submitted_by + context) and the
 *  filer's role itself, so callers in the transition funnel pass only ids.
 *  Fire-and-forget at the call site (same policy as the audit log). */
export async function fireFilerMovementNotification(
  event: MovementNotificationEvent,
  args: { movementId: string; actorUserId: string | null },
): Promise<void> {
  const supabase = await createClient()
  const kind = MOVEMENT_EVENT_TO_KIND[event]

  // 1. Load the movement to find the filer + inbox-card context.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: mv } = await (supabase as any)
    .from('guard_movement_reports')
    .select('submitted_by, guard_id, detachment_id, movement_type, reviewer_notes, notes')
    .eq('id', args.movementId)
    .maybeSingle()
  if (!mv?.submitted_by) return
  // A Resignation the nightly run filed (#2607, decision 7): the filer is the system account, which has no inbox, and a flag must not reach
  // supervisors as "your filing". The staff who act on it were told when the run filed it.
  if (isAutoFiledResignation(mv)) return

  // F9 — read the filer's roles from the row's submitted_by (NOT the actor).
  // Hoisted above the dispatch branches: used by BOTH the supervisor-portal
  // copy below and the legacy personal branch.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: filerProfile } = await (supabase as any)
    .from('profiles')
    // profile-roles-ok: the filer's stored role only picks notification wording; it grants nothing (kept on purpose, #2230)
    .select('roles')
    .eq('id', mv.submitted_by)
    .maybeSingle()
  const filerRoles: string[] = (filerProfile?.roles ?? []) as string[]
  const filerIsAdmin = isAdminRole(filerRoles)

  // Actor display name — loaded ONCE, reused by the supervisor copy and both
  // personal branches (best-effort; null lets renderers show "An admin").
  let actorFullName: string | null = null
  if (args.actorUserId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: actorProfile } = await (supabase as any)
      .from('profiles')
      .select('full_name')
      .eq('id', args.actorUserId)
      .maybeSingle()
    actorFullName = actorProfile?.full_name ?? null
  }

  // Supervisor-portal copy of the flag notice (GM Batch D) — kicked off
  // concurrently so it never delays the personal row below. Targeted at the
  // FILER via the registry `filer` audience (supervisor:movement_flagged,
  // route_via_registry=true → resolveAudience reads ctx.filerUserId; the
  // empty-audience floor / kill-switch degrade to all detachment
  // supervisors, a superset that includes the filer). Independent of the
  // personal dispatch — each registry row has its own enabled/kill gates.
  if (shouldNotifyFilerSupervisor(event, { filerIsAdmin, detachmentId: mv.detachment_id ?? null })) {
    void fireFilerSupervisorFlagNotice({
      supabase,
      movementId: args.movementId,
      guardId: mv.guard_id,
      detachmentId: mv.detachment_id,
      movementType: mv.movement_type,
      reviewerNotes: mv.reviewer_notes ?? null,
      filerUserId: mv.submitted_by,
      actorUserId: args.actorUserId,
      actorFullName,
    }).catch((e) => {
      console.error('[movements/notifications] supervisor flag notice failed:', e)
    })
  }

  const dispatch = await resolveDispatch(
    'personal', kind,
    { detachmentId: mv.detachment_id ?? null, filerUserId: mv.submitted_by },
    'movements',
  )
  if (dispatch.mode === 'skip') return

  if (dispatch.mode === 'registry') {
    // Registry-routed: same guards as legacy — self-notify suppression +
    // optional-kind pref filter — then one notifications row per recipient.
    let recipientIds = filterRegistryFilerRecipients(dispatch.recipientIds, {
      filerUserId: mv.submitted_by, filerIsAdmin,
    })
    if (OPTIONAL_NOTIFICATIONS.has(kind) && recipientIds.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: prefsRows } = await (supabase as any)
        .from('user_notification_preferences')
        .select('user_id, prefs')
        .in('user_id', recipientIds)
      const prefsByUser = new Map<string, Record<string, boolean>>()
      for (const r of (prefsRows ?? []) as { user_id: string; prefs: Record<string, boolean> | null }[]) {
        prefsByUser.set(r.user_id, r.prefs ?? {})
      }
      recipientIds = recipientIds.filter(uid => prefsByUser.get(uid)?.[kind] !== false)
    }
    if (recipientIds.length === 0) return
    const admin = createAdminClient()
    const rows = recipientIds.map(uid => ({
      recipient_id: uid, kind,
      related_movement_id: args.movementId, related_guard_id: mv.guard_id, related_detachment_id: mv.detachment_id,
      payload: {
        movement_type: mv.movement_type, actor_user_id: args.actorUserId, actor_full_name: actorFullName,
        ...(event === 'flagged' && mv.reviewer_notes ? { reason: mv.reviewer_notes } : {}),
      },
    }))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('notifications').insert(rows)
    if (error) { console.error('[movements/notifications] registry insert failed:', error); return }
    await emailFilerRecipients(supabase, kind, event, recipientIds, mv, args.movementId)
    return
  }
  // dispatch.mode === 'legacy' → existing behavior below (unchanged)

  // 2. F9 — skip self-notify when the filer is an admin (roles hoisted above).
  const recipients = recipientsForMovementEvent(event, { filerIsAdmin })
  if (!recipients.has('filer')) return

  // 3. Optional-kind pref filter (movement_flagged is mandatory — not in the set).
  if (OPTIONAL_NOTIFICATIONS.has(kind)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: pref } = await (supabase as any)
      .from('user_notification_preferences')
      .select('prefs')
      .eq('user_id', mv.submitted_by)
      .maybeSingle()
    const prefs = (pref?.prefs ?? {}) as Record<string, boolean>
    if (prefs[kind] === false) return
  }

  // 4. (actor display name hoisted above — actorFullName already resolved)

  // 5. Insert one in-app notification for the filer. For the (mandatory)
  //    flagged kind, carry the admin's flag reason (reviewer_notes) in the
  //    payload so the inbox card can surface it — mirrors request_flagged,
  //    which renders payload.reason.
  // Service-role insert (see fireMovementNotification): no session role may INSERT into `notifications`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: insErr } = await (createAdminClient() as any)
    .from('notifications')
    .insert({
      recipient_id: mv.submitted_by,
      kind,
      related_movement_id: args.movementId,
      related_guard_id: mv.guard_id,
      related_detachment_id: mv.detachment_id,
      payload: {
        movement_type: mv.movement_type,
        actor_user_id: args.actorUserId,
        actor_full_name: actorFullName,
        ...(event === 'flagged' && mv.reviewer_notes ? { reason: mv.reviewer_notes } : {}),
      },
    })
  if (insErr) {
    console.error('[movements/notifications] filer notify insert failed:', insErr)
    return
  }

  // 6. Email channel — fire-and-forget, self-gated on EMAIL_NOTIFICATIONS_ENABLED
  //    + RESEND_API_KEY inside sendEmail. No-op in prod today. Movement emails
  //    are sent INLINE here (unlike request_materialized / request_auto_returned,
  //    which the notification-email cron processes), so there is no email_sent_at
  //    stamp to manage. For flagged, the reviewer_notes flow through as the
  //    admin_note. Shared with the registry branch above — see emailFilerRecipients.
  await emailFilerRecipients(supabase, kind, event, [mv.submitted_by], mv, args.movementId)
}
