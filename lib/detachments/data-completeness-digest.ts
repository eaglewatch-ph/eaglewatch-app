// Pure helpers for the weekly data-completeness digest cron. No DB / no server
// deps so the cron route and unit tests can both call them.
// Mirrors the shape of lib/dashboard/anomalies/drift-digest.ts.

export interface GapSite {
  detachmentId: string
  name: string
  missingCount: number
}

/** Order-independent fingerprint of the gap-site set — sorted, unique
 *  detachmentIds joined. Drives "fire only when the set changed since the
 *  last digest". */
export function dataCompletenessFingerprint(sites: GapSite[]): string {
  return [...new Set(sites.map((s) => s.detachmentId))].sort().join(',')
}

/** Active companies still missing a Client ID (owner extra). `null` where a function takes one = the read failed. */
export interface MissingClientIds { count: number; sample: string[] }

export const MISSING_CLIENT_IDS_HREF = '/dashboard/admin/clients/companies?missing=1'
// The email copy is plain text, so the Companies link is written out absolute (same base-URL pattern as admin-notify.ts;
// the repo has no shared helper for it) for mail clients to make it clickable.
export const DIGEST_APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

// Appended to the site fingerprint ONLY while the count is above 0, so with no missing IDs the fingerprint is
// byte-for-byte what it was before this line existed (a deploy never re-fires an existing cursor).
const CLIENT_ID_SUFFIX = /\|noclientid:\d+$/

function fingerprintWithClientIds(sites: GapSite[], missing: MissingClientIds | null | undefined, lastFingerprint: string): string {
  const base = dataCompletenessFingerprint(sites)
  if (missing === null) return base + (CLIENT_ID_SUFFIX.exec(lastFingerprint)?.[0] ?? '') // unknown: keep the last count
  return missing && missing.count > 0 ? `${base}|noclientid:${missing.count}` : base
}

export interface DigestDecision { fire: boolean; fingerprint: string; count: number; missingClientIds?: number }

/** Send the digest only when there ARE gaps (gap sites or companies without a Client ID) AND the picture changed
 *  since the last run. Fixing the same sites → no re-fire. A count of 0 adds nothing and never fires on its own;
 *  `missing = null` (read failed) leaves the line out and the stored count untouched. */
export function decideCompletenessDigest(
  sites: GapSite[],
  lastFingerprint: string,
  missing?: MissingClientIds | null,
): DigestDecision {
  const fingerprint = fingerprintWithClientIds(sites, missing, lastFingerprint)
  const count = sites.length
  const missingCount = missing?.count ?? 0
  return {
    fire: (count > 0 || missingCount > 0) && fingerprint !== lastFingerprint,
    fingerprint,
    count,
    ...(missingCount > 0 ? { missingClientIds: missingCount } : {}),
  }
}

/** Notification title + body. Lists up to 5 unique site names with their missing-field counts. The in-app click
 *  target comes from adminNotificationHref (the Companies "No Client ID" view when the only news is missing Client IDs);
 *  the Client ID line also carries that view as an absolute link, for the email copy. */
export function buildCompletenessDigestMessage(
  sites: GapSite[],
  missing?: MissingClientIds | null,
  appUrl: string = DIGEST_APP_URL,
): { title: string; body: string } {
  const clientIdLine = missing && missing.count > 0
    ? `Companies without a Client ID: ${missing.count} (e.g. ${missing.sample.join(', ')}) ${appUrl}${MISSING_CLIENT_IDS_HREF}`
    : null
  const n = sites.length
  if (n === 0 && missing && clientIdLine) {
    return { title: `${missing.count} ${missing.count === 1 ? 'company' : 'companies'} without a Client ID`, body: clientIdLine }
  }
  // Dedup by name before slicing — two entries can share a display name;
  // keeps the displayed list clean (mirrors drift-digest.ts pattern).
  const seen = new Set<string>()
  const unique = sites.filter((s) => {
    if (seen.has(s.name)) return false
    seen.add(s.name)
    return true
  })
  const shown = unique.slice(0, 5)
  const more = unique.length - shown.length
  const list =
    shown.map((s) => `${s.name} (${s.missingCount} missing)`).join(', ') +
    (more > 0 ? `, +${more} more` : '')
  return {
    title: `${n} site${n === 1 ? '' : 's'} with incomplete data`,
    body: `${n} site${n === 1 ? '' : 's'} have incomplete data: ${list}. Open the data remediation list to review and complete.${clientIdLine ? ` ${clientIdLine}` : ''}`,
  }
}
