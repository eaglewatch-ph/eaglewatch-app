// Client-safe pieces of the commit / filing error mapping: the fixed texts a refused or rolled-back write shows, and the two pure
// predicates that decide which reply proves what. They live here, not in status-transitions.ts (which imports lib/supabase/server and
// next/cache), so a 'use client' view can reach them through file-movement.ts / return-borrowed.ts without pulling server code into
// the browser bundle (Turbopack answers that with HTTP 500). status-transitions.ts re-exports every name, so its importers are unchanged.
// A vitest (lib/movements/__tests__/borrowed-view-client-graph.test.ts) pins the client graph. Import nothing server-side here.

/** gm_commit_transition raised P0002: the employees patch hit no row (missing guard or an RLS refusal). Nothing was committed. */
export const GUARD_RECORD_NOT_UPDATED_MESSAGE = "Could not update the guard's record — nothing was changed."
/** gm_commit_transition refused the payload (22023: a key outside its allowlists). Nothing was committed. */
export const COMMIT_REFUSED_MESSAGE = 'Could not save this change — nothing was changed.'

/** gm_review_movement refused the edge with 22023 `use_revert`: the movement is already applied, so only an undo (a revert) may take it
 *  out of that state. Nothing was committed. */
export const REVIEW_USE_REVERT_MESSAGE =
  'This movement has already been applied, so it has to be undone as a reversal — nothing was changed. Reload and try again.'
/** 22023 `already_applied`: the movement was applied by someone else a moment ago. Nothing was committed. */
export const REVIEW_ALREADY_APPLIED_MESSAGE =
  'This movement has already been applied — nothing was changed. Reload to see its current state.'
/** 22023 `bad_link`: the back-to-duty request and the Assignment Order do not match (another guard, already linked, or not applied). Nothing was committed. */
export const REVIEW_BAD_LINK_MESSAGE =
  'The back-to-duty request could not be linked to this Assignment Order (it may already be closed, or belong to another guard) — nothing was changed.'
/** 22023 `blocking_tag`: the guard has an unresolved non-conforming tag that blocks Assignment Orders (the same sentence as the funnel's own pre-read). Nothing was committed. */
export const REVIEW_BLOCKING_TAG_MESSAGE =
  'Cannot issue Assignment Order: this guard has unresolved blocking non-conforming tag(s). Resolve the tag first.'
/** 22023 `duplicate_exists`: an older identical report exists, so this one has to be parked as its duplicate, not acknowledged. Nothing was committed. */
export const REVIEW_DUPLICATE_EXISTS_MESSAGE =
  'An older identical report already exists — nothing was changed. Reload and acknowledge again: this one will be parked as its duplicate.'
/** 22023 `has_duplicates`: other reports are already parked behind this one, so it cannot be parked itself. Nothing was committed. */
export const REVIEW_HAS_DUPLICATES_MESSAGE =
  'Other reports are already parked as duplicates of this one, so it cannot be parked itself — nothing was changed. Reload and review the oldest report instead.'
/** 22023 `twin_applied`: an identical live report for this guard is already applied (in either review order), so this one cannot be applied too; parking cannot help. Nothing was committed. */
export const REVIEW_TWIN_APPLIED_MESSAGE =
  'An identical report for this guard has already been applied — nothing was changed. Cancel this one instead.'

/** gm_revert_movement 22023 `use_review`: the report is not applied (or the edge is not a revert), so the review entry point owns it. Nothing was committed. */
export const REVERT_USE_REVIEW_MESSAGE =
  'This report is not in a state that can be reversed — nothing was changed. Reload and try again.'
/** Where a super admin lifts a hold (the Held movements screen); appended to every refusal that says a report is held. */
export const HELD_CLEAR_HINT = 'A super admin can clear it under Guard Movement → Held movements.'
/** 22023 `provenance_unverified`: the report is held for a super-admin check. Nothing was committed. */
export const REVERT_PROVENANCE_MESSAGE =
  `This report is held for a super-admin check and cannot be reversed yet — nothing was changed. ${HELD_CLEAR_HINT}`
/** 22023 `prior_store_missing`: the store this guard came from can no longer be proven. Nothing was committed. */
export const REVERT_PRIOR_STORE_MESSAGE =
  'The store this guard came from can no longer be confirmed, so the guard was not moved back — nothing was changed. Reassign the guard instead.'
/** 22023 `record_only_refused`: the real revert is possible (or no prior state is on file), so the record-only answer is not offered. Nothing was committed. */
export const REVERT_RECORD_ONLY_MESSAGE =
  'The guard can still be put back, so the record cannot be changed on its own — nothing was changed. Reload and try again.'

/** The fixed sentence for a gm_review_movement 22023 whose message is one of its seven named refusals, else null (a refused key and any
 *  other 22023 keep COMMIT_REFUSED_MESSAGE). Matches on the token only: the database's own text is never shown. */
export function reviewMovementRefusal(error: { message?: string } | null | undefined): string | null {
  const text = typeof error?.message === 'string' ? error.message : ''
  if (/\buse_revert\b/.test(text)) return REVIEW_USE_REVERT_MESSAGE
  if (/\buse_review\b/.test(text)) return REVERT_USE_REVIEW_MESSAGE
  if (/\bprovenance_unverified\b/.test(text)) return REVERT_PROVENANCE_MESSAGE
  if (/\bprior_store_missing\b/.test(text)) return REVERT_PRIOR_STORE_MESSAGE
  if (/\brecord_only_refused\b/.test(text)) return REVERT_RECORD_ONLY_MESSAGE
  if (/\balready_applied\b/.test(text)) return REVIEW_ALREADY_APPLIED_MESSAGE
  if (/\bbad_link\b/.test(text)) return REVIEW_BAD_LINK_MESSAGE
  if (/\bblocking_tag\b/.test(text)) return REVIEW_BLOCKING_TAG_MESSAGE
  if (/\bduplicate_exists\b/.test(text)) return REVIEW_DUPLICATE_EXISTS_MESSAGE
  if (/\bhas_duplicates\b/.test(text)) return REVIEW_HAS_DUPLICATES_MESSAGE
  if (/\btwin_applied\b/.test(text)) return REVIEW_TWIN_APPLIED_MESSAGE
  return null
}

/** A filing / transition found the guard's status changed since the caller read it (owner-confirmed 2026-11-06). Nothing was saved.
 *  Re-exported by status-transitions.ts and file-movement.ts. */
export const GUARD_STATUS_CHANGED_MESSAGE =
  "The guard's status changed while you were filing — nothing was saved. Check the guard and file again."
/** The guard's row lock could not be taken in time (a roster import, another filing); the transaction rolled back (owner-confirmed
 *  2026-11-06). Re-exported by status-transitions.ts and file-movement.ts. */
export const GUARD_RECORD_BUSY_MESSAGE =
  "This guard's record is being updated (for example by the roster import) — nothing was saved. Try again in a minute."
/** The target store's row lock could not be taken in time (a store termination or another change to that store; materialize_one_request
 *  raises EWT04); the transaction rolled back (owner-approved wording, 2026-11-15). */
export const STORE_RECORD_BUSY_MESSAGE =
  "This store's record is being updated by another change — nothing was saved. Try again in a minute."

/**
 * True only for a reply that PROVES the database rejected the write: an HTTP 4xx
 * whose error body carries a PostgREST / Postgres `code` (`PGRST…`, a SQLSTATE
 * such as 23505 / 42501). Everything else is unknown: supabase-js RESOLVES a
 * lost network response as `{ error, status: 0 }`, and a 502/504 from a gateway
 * can arrive after the database committed (it returns those with their raw
 * body), as can a 4xx that carries no database code.
 */
export function isDefiniteDbRejection(
  error: { code?: unknown } | null | undefined,
  status: number | null | undefined,
): boolean {
  if (typeof status !== 'number' || status < 400 || status > 499) return false
  return typeof error?.code === 'string' && error.code.length > 0
}

/** SQLSTATEs that prove the request's transaction ABORTED, so nothing was written: lock_timeout (55P03), deadlock (40P01),
 *  serialization failure (40001) and statement_timeout / cancel (57014). */
const ROLLED_BACK_DB_CODES: ReadonlySet<string> = new Set(['55P03', '40P01', '40001', '57014'])

/**
 * True when the error carries one of the rolled-back SQLSTATEs above. Decided by the CODE, whatever the HTTP status:
 * PostgREST maps classes 40 / 55 / 57 to 5xx (which `isDefiniteDbRejection`, 4xx only, calls unknown), but a Postgres code in
 * the body is relayed only after the transaction aborted, and a gateway-made 502 / 504 never carries one. Callers must rule out a
 * transport failure (`status === 0`) first. `isDefiniteDbRejection` is unchanged.
 */
export function isRolledBackDbError(error: { code?: unknown } | null | undefined): boolean {
  return typeof error?.code === 'string' && ROLLED_BACK_DB_CODES.has(error.code)
}

// ---------------------------------------------------------------------------
// The single cancel checks the guard first (#1752). Fixed copy only: the guard's name, the two status labels and the store name are
// the caller's words, never the database's text. `storeName` is null when the guard has no store.
// ---------------------------------------------------------------------------

/** The admin's own action in words (R1-B11): a withdrawal or a move back to pending is not "cancelling". Any other target reads as the cancel. */
export function revertingPhrase(toStatus?: string | null): string {
  return toStatus === 'withdrawn' ? 'Withdrawing' : toStatus === 'pending' ? 'Moving it back to pending' : 'Cancelling'
}

/** The guard is no longer where this movement put them (or where cancelling would put them): nothing was changed. */
export function guardMovedOnMessage(name: string | null, statusLabel: string, storeName: string | null, restoreLabel: string, toStatus?: string | null): string {
  return `${name ?? 'The guard'} has moved on since this movement (now ${statusLabel} at ${storeName ?? 'no store'}) — nothing was changed. ${revertingPhrase(toStatus)} would have put them back to ${restoreLabel}.`
}

/** The movement was edited after it was applied, so its fields no longer prove where it put the guard (A1): nothing was changed. */
export function recordEditedMessage(name: string | null, statusLabel: string, storeName: string | null): string {
  return `This movement was edited after it was applied, so it no longer shows where it put ${name ?? 'the guard'} (now ${statusLabel} at ${storeName ?? 'no store'}) — nothing was changed.`
}

/** A newer live movement of the same guard has changed them since (A6): nothing was changed. `dateLabel` is the newer movement's date; the guard's
 *  current status and store are named because "cancel the record only" is bound to them (R1-S1). */
export function newerMovementMessage(
  name: string | null, typeLabel: string, dateLabel: string, restoreLabel: string, statusLabel: string, storeName: string | null, toStatus?: string | null,
): string {
  return `A newer movement (${typeLabel}, ${dateLabel}) has changed ${name ?? 'the guard'} since (now ${statusLabel} at ${storeName ?? 'no store'}) — nothing was changed. ${revertingPhrase(toStatus)} would have put them back to ${restoreLabel}.`
}

/** The movement's history (or the guard's newer movements) could not be read, so a revert cannot be judged (A1 `unknown`): nothing was changed. */
export const HISTORY_CHECK_FAILED_MESSAGE = "Could not check this movement's history — nothing was changed. Try again."

/** A "cancel the record only" request that is not valid (wrong actor, batch, target or shape): nothing was changed. */
export const RECORD_ONLY_REFUSED_MESSAGE = 'Could not cancel the record only — nothing was changed. Refresh and try again.'

/** A "cancel the record only" request for a guard who is still where the movement put them: a normal cancel is correct. Nothing was changed. */
export const RECORD_ONLY_NOT_NEEDED_MESSAGE = 'The guard is still where this movement put them, so cancel it normally — nothing was changed. Refresh and try again.'

/** Success text when the guard was NOT moved: `already_there` = the revert found them where it would put them; `record_only` = the admin chose
 *  "cancel the record only". The record changed, the guard did not. */
export function leftAsIsFollowUp(reason: 'already_there' | 'record_only', name: string | null, statusLabel: string, storeName: string | null, toStatus?: string | null): string {
  const who = name ?? 'The guard'
  return reason === 'already_there'
    ? `${who} was already ${statusLabel}, so nothing needed putting back.`
    : `Record ${toStatus === 'withdrawn' ? 'withdrawn' : 'cancelled'}; ${who} was left as they are (${statusLabel} at ${storeName ?? 'no store'}).`
}
