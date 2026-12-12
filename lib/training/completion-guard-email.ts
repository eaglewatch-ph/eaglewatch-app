// PURE, edge-safe email copy for the guard-personal onboarding-completed notice. Used as the
// EMAIL FALLBACK in lib/training/completion.ts for guards with no app login (mirrors
// lib/training/recert-guard-email.ts). In-app guards get the unified `notifications` row
// rendered by render-personal.ts instead — this is email-only.
//
// The "certificate is issued by the office" line is deliberate: guards cannot view or print
// their own certificate (the /dashboard/training/certificate route is admin-gated), so the
// notice has to tell them where a copy actually comes from. Keep the two copies in sync —
// render-personal.ts carries the same sentence.

export interface GuardCompletionEmailInput {
  guardName: string
  curriculumName: string
}

export function buildGuardCompletionEmailSubject(o: GuardCompletionEmailInput): string {
  return `You've completed ${o.curriculumName}`
}

export function buildGuardCompletionEmailHtml(o: GuardCompletionEmailInput): string {
  return (
    `<p>Hi ${escapeHtml(o.guardName)},</p>` +
    `<p>You've finished every required module in <strong>${escapeHtml(o.curriculumName)}</strong>. ` +
    `Well done — your training record is now marked complete.</p>` +
    `<p><strong>Certificate available — ask HR.</strong> Your certificate is issued by the office; ` +
    `contact HR if you need a printed copy.</p>` +
    `<p>Watch for refresher reminders — some modules need to be retaken periodically to keep your ` +
    `certification current.</p>`
  )
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
