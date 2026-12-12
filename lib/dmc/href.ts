// lib/dmc/href.ts
//
// Maps clients.name → URL segment for /dashboard/reports/securityassistant.
// Only clients with a DMC page get a route entry; everything else returns
// null and the caller renders the period code as plain text.
//
// To add a new client's DMC deep-link, add an entry to DMC_ROUTE.

// The shape of a payroll-period / DMC period code the app puts in URLs and in the client signing email (#3183). Period codes are created
// against it (admin payroll-periods form), and sendForDigitalSigning + the dmc_issue_sign_token function refuse anything outside it.
export const PERIOD_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/

const DMC_ROUTE: Record<string, string> = {
  'McDonalds': 'mcdonalds',
  'Planet Sports': 'planet-sports',
}

export function dmcHrefForPeriod(args: {
  clientName: string | null
  detachmentId: string | null
  periodStart: string
  periodEnd: string
}): string | null {
  if (!args.clientName || !args.detachmentId) return null
  const slug = DMC_ROUTE[args.clientName]
  if (!slug) return null
  const params = new URLSearchParams({
    periodStart: args.periodStart,
    periodEnd: args.periodEnd,
    detachment: args.detachmentId,
  })
  return `/dashboard/reports/securityassistant/${slug}/dtr/dmc?${params.toString()}`
}
