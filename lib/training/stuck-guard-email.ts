// PURE, edge-safe email copy for the guard-personal "you have training waiting" notice.
// Used as the EMAIL FALLBACK in lib/training/stuck-sweep.ts for people with no app login
// (mirrors lib/training/recert-guard-email.ts). Guards with a login get the unified
// `notifications` row rendered by render-personal.ts instead — this is email-only.
//
// Two shapes, because they are genuinely different asks:
//   never started — the common case for a newly-targeted track (e.g. the supervisor
//                   curriculum, which targets roster positions): the person may not know a
//                   course was assigned to them at all, so the copy INTRODUCES it.
//   stalled       — they started and stopped, so the copy points back to where they left off.

export interface GuardStuckEmailInput {
  guardName: string
  /** Track the enrollment belongs to, e.g. "EWI Supervisor Training". */
  curriculumName: string
  /** Whole days since last activity, or since assignment when never started. */
  daysStuck: number
  /** True when there has been no activity at all on this enrollment. */
  neverStarted: boolean
  /** Absolute URL of the training portal, when the app URL is known. */
  portalUrl: string | null
}

export function buildGuardStuckEmailSubject(o: GuardStuckEmailInput): string {
  return o.neverStarted
    ? `You have training waiting: ${o.curriculumName}`
    : `Continue your training: ${o.curriculumName}`
}

export function buildGuardStuckEmailHtml(o: GuardStuckEmailInput): string {
  const lead = o.neverStarted
    ? `${o.curriculumName} has been assigned to you and you haven't started it yet.`
    : `You started ${o.curriculumName} but haven't made progress in ${o.daysStuck} days.`
  const action = o.neverStarted
    ? 'Open "My Training" in the app to begin. You can do it from your phone.'
    : 'Open "My Training" in the app to pick up where you left off.'
  return (
    `<p>Hi ${escapeHtml(o.guardName)},</p>` +
    `<p>${escapeHtml(lead)} ${escapeHtml(action)}</p>` +
    (o.portalUrl
      ? `<p><a href="${escapeHtml(o.portalUrl)}" style="display:inline-block;padding:10px 16px;` +
        `background:#4F46E5;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">` +
        `Open my training</a></p>`
      : '') +
    `<p style="color:#475569;font-size:13px">If you think this was assigned to you by mistake, tell your supervisor or the office.</p>`
  )
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
