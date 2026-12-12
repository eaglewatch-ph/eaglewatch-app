// Own module (no 'use server') so the client toast and the server action agree on the
// bulk-nudge cap and on the exact reason a cut id is reported back with.

/** Most cases one bulk nudge will process; the rest are reported as skipped, never dropped. */
export const NUDGE_BULK_CAP = 200

/** The `skipped[].reason` for an id past the cap — the client counts these to word its toast. */
export const NUDGE_OVER_CAP_REASON = `Not sent — at most ${NUDGE_BULK_CAP} cases are nudged at a time.`
