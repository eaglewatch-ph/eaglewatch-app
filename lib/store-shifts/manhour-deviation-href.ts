// Link from the Dashboard into Manhour Deviation with that page's REAL params:
// periodStart / periodEnd (ISO, inclusive), det (detachment id), shift 'DS' | 'NS'
// (uppercase — ManhoursDeviationView's select values). The Dashboard's trend range
// is the period. Pure + client-safe.
export type MhdClientSlug = 'mcdonalds' | 'planet-sports'

export function manhourDeviationHref(
  client: MhdClientSlug,
  p: { periodStart: string; periodEnd: string; det?: string; shift?: 'day' | 'night' },
): string {
  const sp = new URLSearchParams({ periodStart: p.periodStart, periodEnd: p.periodEnd })
  if (p.det) sp.set('det', p.det)
  if (p.shift) sp.set('shift', p.shift === 'day' ? 'DS' : 'NS')
  return `/dashboard/reports/securityassistant/${client}/manhour-deviation?${sp.toString()}`
}

/** The Dashboard's links all share the selected trend range — bind it once per page. */
export function manhourDeviationLinker(client: MhdClientSlug, range: { from: string; to: string }) {
  return (extra?: { det?: string; shift?: 'day' | 'night' }): string =>
    manhourDeviationHref(client, { periodStart: range.from, periodEnd: range.to, ...extra })
}
