// lib/notifications/templates.ts
//
// Per-kind email subject + HTML body templates for the notifications
// fan-out. Kept separate from `email.ts` (which is the transport) so the
// matrix of {kind → copy} stays readable and testable independently.
//
// The body is intentionally minimal — black text on white, one CTA <a>
// styled inline (most email clients strip <style> blocks), no images.
// Anything richer belongs in the in-app inbox view, not the email.

import 'server-only'
import { KIND_LABELS, OPTIONAL_NOTIFICATIONS, REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import type { NotificationKind, RequestType, GuardRequestRow } from '@/lib/guard-requests/types'
import { signUnsubscribeToken, UNSUBSCRIBE_ALL } from './unsubscribe-tokens'
import { sevenDayNoticeCopy, sevenDayNoticeHref } from '@/lib/seven-day/notice-copy'

export type EmailTemplateRequest = Pick<
  GuardRequestRow,
  'id' | 'request_type' | 'start_date' | 'end_date' | 'status'
> & {
  guard_full_name?: string | null
  detachment_name?: string | null
  supervisor_full_name?: string | null
  admin_note?: string | null
}

export type EmailTemplatePayload = {
  /** The NotificationEvent that triggered this email. */
  event?: string
  /** Display name of the voter, when applicable (vote_cast / vote_cast_disagree). */
  voter_name?: string
  /** Display name of the actor when distinct from supervisor (cancel-by-admin etc.). */
  actor_name?: string
  /** Role of the actor — only used by request_cancelled to color the body. */
  actor_role?: 'supervisor' | 'admin' | 'cron'
  /**
   * Movement type set by the materialize_one_request RPC, e.g.
   * 'on_vacation_leave' / 'swap_day_off' / 'consecutive_day_off' /
   * 'assignment_order'. Only set on request_materialized.
   */
  movement_type?: string
  /**
   * Request type set by the cron auto-return path, e.g.
   * 'swap_day_off' / 'consecutive_day_off'. Only set on
   * request_auto_returned.
   */
  request_type?: string
  // Future fields land here without breaking the signature.
  [k: string]: unknown
}

// Friendly subject-line label per movement_type. Mirrors the values
// inserted by materialize_one_request (migration 20260518101600).
const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  on_vacation_leave:    'On Vacation Leave',
  swap_day_off:         'On Swap Day-off',
  consecutive_day_off:  'On Consecutive Day-off',
  assignment_order:     'On New Assignment',
}

export type EmailContent = { subject: string; html: string }

function formatDate(isoOrDate: string | null | undefined): string {
  if (!isoOrDate) return ''
  const s = isoOrDate.length === 10 ? `${isoOrDate}T12:00:00Z` : isoOrDate
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' })
}

function formatRange(req: EmailTemplateRequest): string {
  if (req.request_type === 'transfer') {
    return req.start_date ? `effective ${formatDate(req.start_date)}` : ''
  }
  if (!req.start_date) return ''
  if (!req.end_date || req.end_date === req.start_date) return formatDate(req.start_date)
  return `${formatDate(req.start_date)} – ${formatDate(req.end_date)}`
}

function escape(s: string | null | undefined): string {
  if (!s) return ''
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function ctaButton(href: string, label: string): string {
  // Inline-styled <a> rendered as a button. Gmail strips <style>, so all
  // visual props must live as inline `style` attributes.
  return `<a href="${escape(href)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;font-size:14px;font-family:Arial,Helvetica,sans-serif;">${escape(label)}</a>`
}

// Inline-styled separator + small grey footer text. Each email gets one
// of these; the contents differ by mandatory vs optional kind (see
// buildFooter below).
function footerHtml(inner: string): string {
  return (
    `<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0 12px 0;" />` +
    `<p style="font-size:11px;color:#6b7280;text-align:center;font-family:Arial,Helvetica,sans-serif;line-height:1.5;margin:0;">${inner}</p>`
  )
}

// Build the per-email unsubscribe footer. Optional kinds get a
// one-click "this kind" link plus an "all optional" link. Mandatory
// kinds get a brief explainer with a link to the preferences page so
// the recipient can still adjust adjacent settings, but no direct
// unsubscribe (these are operationally required notifications).
//
// `appUrl` is the absolute origin (no trailing slash). The page lives
// outside /dashboard so it works without auth — see
// app/notifications/unsubscribe/page.tsx.
// Exported so other server-only fan-outs that batch their own emails (e.g.
// lib/deployment-soundoff/notifications.ts's arrival sweep) can reuse this
// exact footer instead of hand-maintaining a near-verbatim copy that drifts.
export function buildFooter(
  kind: NotificationKind | string,
  recipientId: string | null,
  appUrl: string,
  /** Token signing time in ms (default now); see signUnsubscribeToken. */
  issuedAt?: number,
): string {
  if (!recipientId) {
    // No recipient id => can't sign a personalised token. Fall back to
    // a static "manage preferences" line; better than emitting a
    // broken link.
    return footerHtml(
      `You're receiving this from Eaglewatch. <a href="${escape(appUrl)}/dashboard/settings" style="color:#1d4ed8;">Manage preferences</a>.`,
    )
  }
  const label = KIND_LABELS[kind as NotificationKind] ?? kind
  if (OPTIONAL_NOTIFICATIONS.has(kind as NotificationKind)) {
    const tThis = signUnsubscribeToken(recipientId, kind as NotificationKind, issuedAt)
    const tAll  = signUnsubscribeToken(recipientId, UNSUBSCRIBE_ALL, issuedAt)
    const hrefThis = `${appUrl}/notifications/unsubscribe?t=${encodeURIComponent(tThis)}`
    const hrefAll  = `${appUrl}/notifications/unsubscribe?t=${encodeURIComponent(tAll)}`
    return footerHtml(
      `You opted in to <em>${escape(label)}</em>. ` +
        `<a href="${escape(hrefThis)}" style="color:#1d4ed8;">Unsubscribe from this kind</a> &middot; ` +
        `<a href="${escape(hrefAll)}" style="color:#1d4ed8;">Unsubscribe from all optional notifications</a>`,
    )
  }
  // Mandatory: still let the user reach prefs, but no direct unsub.
  return footerHtml(
    `This is a required Eaglewatch notification and cannot be turned off. ` +
      `<a href="${escape(appUrl)}/dashboard/settings" style="color:#1d4ed8;">View notification preferences</a>.`,
  )
}

function wrap(
  bodyParagraphs: string[],
  cta: { href: string; label: string },
  footer: string,
): string {
  const ps = bodyParagraphs
    .map((p) => `<p style="margin:0 0 12px 0;color:#111827;font-size:14px;line-height:1.5;">${p}</p>`)
    .join('')
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:520px;">${ps}<div style="margin-top:18px;">${ctaButton(cta.href, cta.label)}</div>${footer}</div>`
}

/**
 * Build the per-kind email content. Falls back to a generic copy if a kind
 * isn't covered yet — that keeps the path safe if a future kind is added
 * without a matching template (and surfaces a clear "[Eaglewatch] {label}"
 * in inboxes instead of crashing the fan-out).
 *
 * `recipientId` + `appUrl` are used to sign the per-email unsubscribe
 * footer. `recipientId` may be null in legacy call sites that haven't
 * been updated; the footer then degrades to a static "manage preferences"
 * link instead of a personalised one-click unsub. `appUrl` defaults to
 * the inbox URL's origin if omitted (best-effort parse).
 */
export function buildEmailContent(
  kind: NotificationKind,
  payload: EmailTemplatePayload,
  request: EmailTemplateRequest,
  inboxUrl: string,
  recipientId: string | null = null,
  appUrl?: string,
  /** Unsubscribe-token signing time in ms (default now): lets a re-send render the very same html as the first send. */
  issuedAt?: number,
): EmailContent {
  const guard = request.guard_full_name ?? '(unnamed guard)'
  const type  = REQUEST_TYPE_LABEL[request.request_type]
  const range = formatRange(request)
  const supervisor = request.supervisor_full_name ?? 'A supervisor'
  const detachment = request.detachment_name ?? 'their detachment'
  const cta = { href: inboxUrl, label: 'View in Inbox' }
  // Best-effort origin: prefer the explicit appUrl, else parse from
  // inboxUrl. If both fail, fall back to the production hostname.
  let origin = appUrl
  if (!origin) {
    try { origin = new URL(inboxUrl).origin } catch { origin = 'https://ewiapp.eaglewatch.ph' }
  }
  const footer = buildFooter(kind, recipientId, origin, issuedAt)

  switch (kind) {
    case 'vote_needed': {
      const subject = `Co-guard agreement requested for ${guard}'s ${type}`
      const body = [
        `${escape(supervisor)} requested your agreement for <strong>${escape(guard)}</strong>'s <strong>${escape(type)}</strong>${range ? ` on ${escape(range)}` : ''}.`,
        `Agree or disagree from your inbox.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'vote_cast': {
      const voter = payload.voter_name ?? 'A co-guard'
      const subject = `${voter} agreed to your request`
      const body = [
        `Your <strong>${escape(type)}</strong> request for <strong>${escape(guard)}</strong>${range ? ` on ${escape(range)}` : ''} was just agreed to by <strong>${escape(voter)}</strong>.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'vote_cast_disagree': {
      const subject = `Co-guard disagreed: ${guard}'s ${type}`
      const body = [
        `A co-guard at <strong>${escape(detachment)}</strong> disagreed with ${escape(supervisor)}'s <strong>${escape(type)}</strong> request for <strong>${escape(guard)}</strong>${range ? ` on ${escape(range)}` : ''}.`,
        `Review may be needed.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_new_in_queue': {
      const subject = `New ${type} request in queue: ${guard}`
      const body = [
        `${escape(supervisor)} filed a <strong>${escape(type)}</strong> request for <strong>${escape(guard)}</strong>${range ? ` on ${escape(range)}` : ''}.`,
        `Review in the admin queue.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_approved': {
      const subject = `Your ${type} request was approved`
      const body = [
        `Your <strong>${escape(type)}</strong> request for <strong>${escape(guard)}</strong>${range ? ` on ${escape(range)}` : ''} was approved by admin.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_flagged': {
      const reason = request.admin_note?.trim()
      const subject = `Your ${type} request needs revision`
      const body = [
        `Your <strong>${escape(type)}</strong> request for <strong>${escape(guard)}</strong>${range ? ` on ${escape(range)}` : ''} was flagged${reason ? `: ${escape(reason)}` : ''}.`,
        `Revise in your roster's Flagged section.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_cancelled': {
      const subject = `${type} request cancelled: ${guard}`
      const byActor = payload.actor_role ? ` by ${escape(payload.actor_role)}` : ''
      const body = [
        `The <strong>${escape(type)}</strong> request for <strong>${escape(guard)}</strong>${range ? ` on ${escape(range)}` : ''} was cancelled${byActor}.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_resubmitted': {
      const subject = `${supervisor} resubmitted a flagged request`
      const body = [
        `${escape(supervisor)} resubmitted the flagged <strong>${escape(type)}</strong> for <strong>${escape(guard)}</strong>${range ? ` (${escape(range)})` : ''}.`,
        `Re-review in admin queue.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_materialized': {
      // The cron RPC (and the on-demand materialize_one_request helper)
      // sets payload.movement_type — not new_status. Map it to a
      // friendly status label; fall back to deriving from request_type
      // if the payload is missing (e.g. an older row replayed).
      const movementType =
        typeof payload.movement_type === 'string' ? payload.movement_type : null
      const fallbackByRequestType: Record<RequestType, string> = {
        vacation_leave:      'on_vacation_leave',
        swap_day_off:        'swap_day_off',
        consecutive_day_off: 'consecutive_day_off',
        transfer:            'assignment_order',
      }
      const resolvedMovementType =
        movementType ?? fallbackByRequestType[request.request_type] ?? ''
      const newStatusLabel = MOVEMENT_TYPE_LABELS[resolvedMovementType] ?? 'updated'
      const subject = `Your ${type} starts today`
      const until = request.end_date ? ` until ${escape(formatDate(request.end_date))}` : ''
      const body = [
        `Your <strong>${escape(type)}</strong> starts today.`,
        `Status is now <strong>${escape(newStatusLabel)}</strong>${until}.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_materialization_blocked': {
      // Only the stuck-transfer notice (block_reason 'still_busy', sent by the cron route) has its own copy; the other block reasons keep
      // the generic fallback below, exactly as before.
      if (payload.block_reason !== 'still_busy') break
      const nights = typeof payload.nights === 'number' && Number.isFinite(payload.nights) ? payload.nights : 7
      const first = typeof payload.first_night === 'string' ? formatDate(payload.first_night) : ''
      const subject = `${type} request for ${guard} has not started yet`
      const body = [
        `<strong>${escape(guard)}</strong>'s <strong>${escape(type)}</strong> was not applied on ${nights} nightly runs${first ? ` since ${escape(first)}` : ''} (a guard or store record was busy, or the request changed).`,
        `It keeps retrying; ask an admin to check, or cancel the request.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'request_auto_returned': {
      // Cron auto-return path sets payload.request_type. Prefer it for
      // the body copy so the email tells the guard what they were
      // returning from. Falls back to the joined request_type when
      // the payload is missing.
      const fromType =
        typeof payload.request_type === 'string'
          ? REQUEST_TYPE_LABEL[payload.request_type as RequestType] ?? type
          : type
      const subject = `Your status returned to On Duty`
      const body = [
        `Your status has been restored to <strong>On Duty</strong> after your <strong>${escape(fromType)}</strong>.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'movement_acknowledged': {
      const g = escape(request.guard_full_name ?? '(unnamed guard)')
      const subject = `Your filed movement for ${request.guard_full_name ?? 'a guard'} was acknowledged`
      const body = [
        `The guard movement you filed for <strong>${g}</strong> was <strong>acknowledged</strong> by admin.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'movement_flagged': {
      const g = escape(request.guard_full_name ?? '(unnamed guard)')
      const note = request.admin_note?.trim()
      const subject = `Your filed movement for ${request.guard_full_name ?? 'a guard'} was flagged`
      const body = [
        `The guard movement you filed for <strong>${g}</strong> was <strong>flagged</strong> by admin${note ? `: ${escape(note)}` : ''}.`,
        `Open it from your inbox to see the details.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'movement_approved_back_to_duty': {
      const g = escape(request.guard_full_name ?? '(unnamed guard)')
      const subject = `Back-to-duty approved for ${request.guard_full_name ?? 'a guard'}`
      const body = [
        `The back-to-duty return you filed for <strong>${g}</strong> was <strong>approved</strong>. An Assignment Order is still needed to put the guard back on duty.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'movement_back_to_duty': {
      const g = escape(request.guard_full_name ?? '(unnamed guard)')
      const subject = `${request.guard_full_name ?? 'A guard'} is back to duty`
      const body = [
        `<strong>${g}</strong> — whose back-to-duty return you filed — is now <strong>back on duty</strong> (Assignment Order filed).`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'arrival_soundoff_overdue': {
      const g = escape(request.guard_full_name ?? 'A guard')
      const det = escape(request.detachment_name ?? 'their new post')
      const shift = typeof payload.shift === 'string' ? ` (${escape(payload.shift)})` : ''
      const subject = `Arrival overdue: ${request.guard_full_name ?? 'a guard'} at ${request.detachment_name ?? 'post'}`
      const body = [
        `<strong>${g}</strong> has not sounded off arrival at <strong>${det}</strong>${shift}.`,
        `Follow up to confirm the guard reported to post.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'arrival_soundoff_officer_escalation': {
      const g = escape(request.guard_full_name ?? 'A guard')
      const det = escape(request.detachment_name ?? 'their new post')
      const shift = typeof payload.shift === 'string' ? ` (${escape(payload.shift)})` : ''
      const subject = `STILL overdue — escalated: ${request.guard_full_name ?? 'a guard'} at ${request.detachment_name ?? 'post'}`
      const body = [
        `<strong>${g}</strong> is STILL not sounded off arrival at <strong>${det}</strong>${shift}.`,
        `This has been escalated to deployment officers — dispatch a reliever or follow up now.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'arrival_soundoff_manager_escalation': {
      const g = escape(request.guard_full_name ?? 'A guard')
      const det = escape(request.detachment_name ?? 'their new post')
      const shift = typeof payload.shift === 'string' ? ` (${escape(payload.shift)})` : ''
      const subject = `STILL overdue — manager escalation: ${request.guard_full_name ?? 'a guard'} at ${request.detachment_name ?? 'post'}`
      const body = [
        `<strong>${g}</strong> is STILL not sounded off arrival at <strong>${det}</strong>${shift}.`,
        `This no-show is unresolved past the escalation window and has been escalated to the deployment manager — immediate action needed.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'arrival_soundoff_reminder': {
      const det = escape(request.detachment_name ?? 'your new post')
      const subject = `Confirm your arrival at ${request.detachment_name ?? 'your post'}`
      const body = [
        `Please confirm you've arrived at <strong>${det}</strong> by sounding off in the app.`,
      ]
      return { subject, html: wrap(body, cta, footer) }
    }

    case 'accessibility_overdue_nudge': {
      // The nudge core passes inboxUrl = `${appUrl}/accessibility/new`, so the
      // CTA lands the (locked-out) guard straight on the re-confirmation form.
      const days = typeof payload.days_overdue === 'number' ? payload.days_overdue : null
      const localCta = { href: inboxUrl, label: 'Update my profile' }
      const subject = 'Your profile update is overdue'
      const body = [
        days !== null
          ? `Your 15-day profile confirmation is <strong>${days} day${days === 1 ? '' : 's'} overdue</strong>.`
          : `You have not yet submitted your profile confirmation.`,
        `Please log in and confirm your contact number, address, and travel details. You'll be taken straight to the form.`,
      ]
      return { subject, html: wrap(body, localCta, footer) }
    }
  }

  // Defensive fallback — keeps a future-added kind from breaking sends.
  const subject = `[Eaglewatch] ${KIND_LABELS[kind] ?? kind}`
  const body = [
    `${escape(KIND_LABELS[kind] ?? kind)}`,
    `Request ID: ${escape(request.id)}`,
  ]
  return { subject, html: wrap(body, cta, footer) }
}

/** Per-case stalled-IAS nudge email. Mandatory kind → mandatory footer. */
export function buildDisciplineNudgeEmail(
  p: { guardName: string | null; blotter: string | null; detachmentName?: string | null; actorName: string; iasId: string },
  opts: { appUrl: string; recipientId: string | null },
): EmailContent {
  const guard = p.guardName ?? 'a guard'
  const subject = `Stalled IAS case needs action${p.blotter ? ` — ${p.blotter}` : ''}`
  const cta = { href: `${opts.appUrl}/dashboard/admin/discipline-cases?case=${encodeURIComponent(p.iasId)}`, label: 'Open the case' }
  const footer = buildFooter('discipline.stalled_case_nudge', opts.recipientId, opts.appUrl)
  const body = [
    `<strong>${escape(p.actorName)}</strong> flagged the IAS case for <strong>${escape(guard)}</strong> as stalled — no action recorded for over 2 days.`,
    `Please review and record an action.`,
  ]
  return { subject, html: wrap(body, cta, footer) }
}

/** "Nudge owner" email for an unresolved critical incident. Mandatory kind → mandatory footer. */
export function buildCiNudgeEmail(
  p: { ref: string | null; type: string | null; site: string | null; actorName: string; incidentId: string },
  opts: { appUrl: string; recipientId: string | null },
): EmailContent {
  const label = p.ref ?? 'A critical incident'
  const subject = `${label} still needs your attention`
  const cta = { href: `${opts.appUrl}/dashboard/reports/securityassistant/critical-incident/${encodeURIComponent(p.incidentId)}`, label: 'Open the case' }
  const footer = buildFooter('critical_incident.nudge', opts.recipientId, opts.appUrl)
  const detail = [p.type, p.site].filter(Boolean).join(' · ')
  const body = [
    `<strong>${escape(p.actorName)}</strong> reminded you that critical incident <strong>${escape(label)}</strong>${detail ? ` (${escape(detail)})` : ''} is still unresolved.`,
    `Please open the case, review it and resolve it.`,
  ]
  return { subject, html: wrap(body, cta, footer) }
}

/** Digest of N stalled IAS cases — ONE email per recipient for bulk / nudge-all. */
export function buildDisciplineNudgeDigestEmail(
  cases: { guardName: string | null; blotter: string | null }[],
  opts: { appUrl: string; recipientId: string | null; actorName: string },
): EmailContent {
  const n = cases.length
  const subject = `${n} stalled IAS case${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} action`
  const cta = { href: `${opts.appUrl}/dashboard/admin/discipline-cases?status=stalled`, label: 'Review stalled cases' }
  const footer = buildFooter('discipline.stalled_case_nudge', opts.recipientId, opts.appUrl)
  const shown = cases.slice(0, 15)
  const items = shown
    .map((c) => `<li style="margin:0 0 4px 0;">${escape(c.blotter ?? 'IAS')} &middot; ${escape(c.guardName ?? 'a guard')}</li>`)
    .join('')
  const more = n > shown.length
    ? `<p style="margin:8px 0 0 0;color:#6b7280;font-size:13px;font-family:Arial,Helvetica,sans-serif;">+${n - shown.length} more</p>`
    : ''
  // Hand-composed container (wrap() forces each item into <p>; a <ul> needs its own block).
  const lead = `<p style="margin:0 0 12px 0;color:#111827;font-size:14px;line-height:1.5;font-family:Arial,Helvetica,sans-serif;"><strong>${escape(opts.actorName)}</strong> flagged ${n} stalled IAS case${n === 1 ? '' : 's'} for review.</p>`
  const list = `<ul style="margin:0 0 4px 18px;padding:0;color:#111827;font-size:14px;line-height:1.5;font-family:Arial,Helvetica,sans-serif;">${items}</ul>${more}`
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:520px;">${lead}${list}<div style="margin-top:18px;">${ctaButton(cta.href, cta.label)}</div>${footer}</div>`
  return { subject, html }
}

/** Digest of N auto-nudged-but-still-stalled IAS cases escalated to the
 *  department manager — ONE email per recipient. Mandatory kind → mandatory footer. */
export function buildDisciplineEscalationDigestEmail(
  cases: { guardName: string | null; blotter: string | null }[],
  opts: { appUrl: string; recipientId: string | null },
): EmailContent {
  const n = cases.length
  const subject = `Escalated: ${n} stalled IAS case${n === 1 ? '' : 's'} still unactioned`
  const cta = { href: `${opts.appUrl}/dashboard/admin/discipline-cases?status=stalled`, label: 'Review stalled cases' }
  const footer = buildFooter('discipline.stalled_case_escalation', opts.recipientId, opts.appUrl)
  const shown = cases.slice(0, 15)
  const items = shown
    .map((c) => `<li style="margin:0 0 4px 0;">${escape(c.blotter ?? 'IAS')} &middot; ${escape(c.guardName ?? 'a guard')}</li>`)
    .join('')
  const more = n > shown.length
    ? `<p style="margin:8px 0 0 0;color:#6b7280;font-size:13px;font-family:Arial,Helvetica,sans-serif;">+${n - shown.length} more</p>`
    : ''
  const verb = n === 1 ? 'was' : 'were'
  const has = n === 1 ? 'has' : 'have'
  const lead = `<p style="margin:0 0 12px 0;color:#111827;font-size:14px;line-height:1.5;font-family:Arial,Helvetica,sans-serif;">${n} stalled IAS case${n === 1 ? '' : 's'} ${verb} auto-nudged and still ${has} no action recorded. Escalating to the department manager.</p>`
  const list = `<ul style="margin:0 0 4px 18px;padding:0;color:#111827;font-size:14px;line-height:1.5;font-family:Arial,Helvetica,sans-serif;">${items}</ul>${more}`
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:520px;">${lead}${list}<div style="margin-top:18px;">${ctaButton(cta.href, cta.label)}</div>${footer}</div>`
  return { subject, html }
}

/** 7th-Day Duty notice email (only sent when an admin turned email on for the kind in Settings): the same title and body as the in-app card, plus its deep link.
 *  Mandatory kind → mandatory footer. */
export function buildSevenDayNoticeEmail(
  n: { kind: string; payload: Record<string, unknown> | null },
  opts: { appUrl: string; recipientId: string | null },
): EmailContent {
  const { title, body } = sevenDayNoticeCopy(n.kind, n.payload)
  const href = sevenDayNoticeHref(n.kind, n.payload)
  const cta = { href: opts.appUrl + (href ?? '/dashboard/notifications'), label: href ? 'Open' : 'View in Inbox' }
  const footer = buildFooter(n.kind, opts.recipientId, opts.appUrl)
  return { subject: title, html: wrap([escape(body)], cta, footer) }
}
