// Pure helpers for the weekly Travel Grades flagged digest. No DB / server
// deps — the cron route and unit tests both call them. Fingerprint-cursor
// pattern mirrors lib/dashboard/anomalies/drift-digest.ts, with one twist:
// the fingerprint IS the sorted id list, so the diff (newly added / cleared)
// falls out of comparing the two strings — no second storage needed.

import { ADDRESS_FIX_CATEGORIES, type AddressFixCategory } from './address-fix'

export type DigestRow = {
  id: string
  guardName: string | null
  detachmentName: string | null
  verificationDetail: string
}

export interface TravelDigestDecision {
  fire: boolean
  fingerprint: string
  added: string[]
  cleared: number
}

/** Fire only when at least one NEW guard entered the flagged set. First run
 *  (empty cursor) seeds silently — no "37 newly flagged!" false alarm. */
export function decideTravelDigest(currentIds: string[], lastFingerprint: string): TravelDigestDecision {
  const sorted = [...new Set(currentIds)].sort()
  const fingerprint = sorted.join(',')
  const previous = new Set(lastFingerprint === '' ? [] : lastFingerprint.split(','))
  const added = lastFingerprint === '' ? [] : sorted.filter((id) => !previous.has(id))
  const cleared = [...previous].filter((id) => !sorted.includes(id)).length
  return { fire: added.length > 0, fingerprint, added, cleared }
}

const MAX_LISTED = 10

/** Progress snapshot for the address-fix worklist — the same numbers
 *  `TravelStats` already computes on every digest run (no extra query).
 *  Optional so existing callers / tests are unaffected when omitted. */
export interface AddressFixProgress {
  /** Homes with rooftop/range coords — the routable-today count. */
  routablePreciseCount: number
  /** Worklist sizes by category; sums to the still-blocked total. */
  addressFixCounts: Record<AddressFixCategory, number>
}

/** Two-line "Routable today" progress section, same free/needs-HR/dismissed
 *  split as the AddressFixBanner on the Travel grades tab — kept in sync so
 *  the digest and the UI never disagree about what "blocked" adds up to. */
function buildAddressFixLines({ routablePreciseCount, addressFixCounts }: AddressFixProgress): string[] {
  const blocked = ADDRESS_FIX_CATEGORIES.reduce((sum, c) => sum + addressFixCounts[c], 0)
  const free = addressFixCounts.never_geocoded
  const needsHr = addressFixCounts.no_city + addressFixCounts.province_as_city + addressFixCounts.unresolvable
  const dismissed = addressFixCounts.dismissed
  // free + needsHr + dismissed === blocked by construction (the 5 categories
  // partition the blocked set) — surface dismissed explicitly so the reader
  // can check the arithmetic themselves, same fix as the UI banner.
  return [
    `Routable today: ${routablePreciseCount.toLocaleString()} addresses. ${blocked.toLocaleString()} still blocked — ` +
      `${free.toLocaleString()} free (just geocode), ${needsHr.toLocaleString()} need an HR fix` +
      `${dismissed > 0 ? `, ${dismissed.toLocaleString()} marked can't-fix` : ''}.`,
    'Fix them on the address-fix worklist (Deployment → Accessibility → Travel grades → Fix addresses).',
  ]
}

/** Title + body for notifyAdmins. Body lines follow the admin-email-body
 *  conventions (plain paragraphs; the inbox deep-link is appended by the
 *  renderer, not inline). */
export function buildTravelDigestMessage(
  addedRows: DigestRow[], cleared: number, totalFlagged: number,
  addressFixProgress?: AddressFixProgress,
): { title: string; body: string } {
  const n = addedRows.length
  const shown = addedRows.slice(0, MAX_LISTED)
  const lines = shown.map((r) =>
    `${r.guardName ?? 'Unknown guard'} — ${r.detachmentName ?? 'no site'} (${r.verificationDetail})`)
  if (addedRows.length > MAX_LISTED) lines.push(`+${addedRows.length - MAX_LISTED} more`)
  const clearedLine = cleared > 0
    ? `${cleared} previous flag${cleared === 1 ? '' : 's'} cleared since last week.`
    : 'No previous flags cleared.'
  return {
    title: `Travel grades: ${n} newly flagged commute claim${n === 1 ? '' : 's'}`,
    body: [
      `${n} guard${n === 1 ? '' : 's'} newly flagged this week (claimed commute disagrees with the routed/estimated time by 2+ bands):`,
      ...lines,
      '',
      `${clearedLine} ${totalFlagged} flagged in total. Review them on the Travel grades tab (Deployment → Accessibility → Travel grades).`,
      ...(addressFixProgress ? ['', ...buildAddressFixLines(addressFixProgress)] : []),
    ].join('\n'),
  }
}
