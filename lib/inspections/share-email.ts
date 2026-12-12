// Pure builders for the "email this inspection share link" action. No server-only / node
// imports → unit-testable and importable from the server action without bundle concerns.
import { isValidShareEmail } from '@/lib/sharing/share-email'
export { isValidShareEmail }

/** PHT (Asia/Manila) medium date, e.g. "Jun 30, 2026". */
function phtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' })
}

/** Subject + HTML body for a client inspection share-link email. */
export function buildInspectionShareEmailHtml(args: {
  inspectionRef: string | null
  url: string
  expiresAt: string
}): { subject: string; html: string } {
  const refLabel = args.inspectionRef ? `inspection report ${args.inspectionRef}` : 'an inspection report'
  const subject = (`Eagle Watch — Inspection Report ${args.inspectionRef ?? ''}`).trim()
  const html = [
    `<p>Eagle Watch has shared ${refLabel} with you.</p>`,
    `<p><a href="${args.url}">View the inspection report</a></p>`,
    `<p style="color:#6b7280;font-size:13px">This is a private, read-only link. It expires on ${phtDate(args.expiresAt)}.</p>`,
  ].join('')
  return { subject, html }
}
