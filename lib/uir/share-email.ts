// Pure builders for the "email this share link" action. Kept dependency-free
// (no server-only / node imports) so it is unit-testable and can be imported
// from the server action without bundle concerns.

import { isValidShareEmail } from '@/lib/sharing/share-email'
export { isValidShareEmail }

/** PHT (Asia/Manila) medium date, e.g. "Jun 29, 2026". */
function phtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' })
}

/** Subject + HTML body for a client share-link email. The link is the only
 *  call to action; expiry is stated so the recipient knows the window. */
export function buildShareEmailHtml(args: {
  uirRef: string | null
  url: string
  expiresAt: string
}): { subject: string; html: string } {
  const refLabel = args.uirRef ? `incident report ${args.uirRef}` : 'an incident report'
  const subject = args.uirRef
    ? `Eagle Watch — Incident report ${args.uirRef}`
    : 'Eagle Watch — incident report'
  const html = [
    `<p>Eagle Watch has shared ${refLabel} with you.</p>`,
    `<p><a href="${args.url}">View the incident report</a></p>`,
    `<p style="color:#6b7280;font-size:13px">This is a private, read-only link. It expires on ${phtDate(args.expiresAt)}.</p>`,
  ].join('')
  return { subject, html }
}
