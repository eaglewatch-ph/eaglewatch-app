// lib/doc201/pdf/format.ts
//
// Shared formatting helper for the 201-file PDF routes. Extracted because
// it's a pure, zero-behavioural-difference function that was duplicated
// verbatim between the admin single-detachment route
// (admin/deployment/expiring-files/detachment/[id]/pdf/route.tsx) and the
// portal chase-list route (supervisors-portal/expiring-files/chase-list/pdf/
// route.tsx) — unlike the rest of those route bodies, which have legitimate
// reasons to diverge (different gates, different identifier source, different
// filename prefix) and are NOT shared.

/** Formats a YYYY-MM-DD date string as "Mon D, YYYY" in Asia/Manila. Used for
 *  the "last 201 import" label on the letterhead PDF. Noon-anchored — same
 *  calendar day in any zone (tz rule). */
export function fileDateLabel(d: string): string {
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
}
