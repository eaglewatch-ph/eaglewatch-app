// lib/post-inspections/dar-attribution.ts
// PURE. The ONE definition of "which DAR row attributes a missed_round
// finding". Three callers share it: suggestSubject (escalate-to-IAS), the
// missed-round sweep gate, and the backlog repair script.
//
// The draft_or_submitted filter is load-bearing: it is the PR4 fix
// (migration 20260707130000) that stops a never-confirmed draft DAR from
// blaming the drafted guard, and it must agree with get_inspection_compliance.
// If you change this, change it here and nowhere else.

/** DAR states that count as a real, signed entry. A draft never attributes. */
export const SUBMITTED_DAR_STATES = ['submitted', 'amended'] as const

export type DarAttributionKeys = {
  postId: string
  workDate: string
  shift: string
}

/**
 * Pull the three DAR join keys out of an inspection_findings.details blob.
 * Returns null when the blob can't attribute — the caller then treats the
 * finding as "Unattributed", which is a modelled state, not an error.
 *
 * Empty strings are rejected alongside missing keys. This preserves the falsy
 * check this helper was extracted from, and it matters most for the backlog
 * repair: there, an unattributable finding that slipped through as `''` would
 * match no DAR row and be read as "nobody was on duty" — auto-resolving a
 * finding on the strength of a malformed blob. Unattributable must mean null.
 */
export function darAttributionKeys(details: unknown): DarAttributionKeys | null {
  if (!details || typeof details !== 'object') return null
  const d = details as Record<string, unknown>
  const postId = d.supervisory_post_id
  const workDate = d.eff_date
  const shift = d.shift
  if (typeof postId !== 'string' || postId === '') return null
  if (typeof workDate !== 'string' || workDate === '') return null
  if (typeof shift !== 'string' || shift === '') return null
  return { postId, workDate, shift }
}
