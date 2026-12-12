// Pure builders for the "email this CI share link" action. No server-only / node
// imports → unit-testable and importable from the server action without bundle concerns.
import { isValidShareEmail } from '@/lib/sharing/share-email'
export { isValidShareEmail }

/** PHT (Asia/Manila) medium date, e.g. "Jun 30, 2026". */
function phtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' })
}

/** Subject + HTML body for a client CI share-link email. */
export function buildCiShareEmailHtml(args: {
  incidentRef: string | null
  url: string
  expiresAt: string
}): { subject: string; html: string } {
  const refLabel = args.incidentRef ? `critical incident report ${args.incidentRef}` : 'a critical incident report'
  const subject = args.incidentRef
    ? `Eagle Watch — Critical incident report ${args.incidentRef}`
    : 'Eagle Watch — critical incident report'
  const html = [
    `<p>Eagle Watch has shared ${refLabel} with you.</p>`,
    `<p><a href="${args.url}">View the incident report</a></p>`,
    `<p style="color:#6b7280;font-size:13px">This is a private, read-only link. It expires on ${phtDate(args.expiresAt)}.</p>`,
  ].join('')
  return { subject, html }
}
