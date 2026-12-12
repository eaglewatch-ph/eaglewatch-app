// PURE, edge-safe email copy for the guard-personal refresher-due notice. Used as the
// EMAIL FALLBACK in lib/training/recert-sweep.ts for guards with no app login (mirrors the
// awol guard email-fallback in lib/movements/awol-notify-content.ts). In-app guards get the
// unified `notifications` row rendered by render-personal.ts instead — this is email-only.

export interface GuardRefresherEmailInput {
  guardName: string
  moduleTitle: string
  overdue: boolean
  /** Preformatted PHT due date (e.g. "Jul 15, 2026"); only shown for the due-soon copy. */
  dueDay: string | null
}

export function buildGuardRefresherEmailSubject(o: GuardRefresherEmailInput): string {
  return o.overdue
    ? `Your "${o.moduleTitle}" training refresher is overdue`
    : `Your "${o.moduleTitle}" training refresher is due soon`
}

export function buildGuardRefresherEmailHtml(o: GuardRefresherEmailInput): string {
  const line = o.overdue
    ? `Your "${o.moduleTitle}" refresher is overdue.`
    : `Your "${o.moduleTitle}" refresher is due${o.dueDay ? ` ${o.dueDay}` : ' soon'}.`
  return (
    `<p>Hi ${escapeHtml(o.guardName)},</p>` +
    `<p>${escapeHtml(line)} Please retake it in the training portal to keep your certification current.</p>` +
    (o.overdue
      ? `<p style="color:#9a3412;font-weight:600">This is overdue — please act on it as soon as you can.</p>`
      : '')
  )
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
