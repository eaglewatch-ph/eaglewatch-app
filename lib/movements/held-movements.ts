// Client-safe pieces of the super-admin "Held movements" screen (#212): the fixed texts and the note rule shared by the server action
// (guard-movement/held/actions.ts) and the list. A held movement (a row of gm_untrusted_movements with no cleared_at) refuses undo, delete
// and revert until a super admin clears it with a note (RPC gm_clear_untrusted_movement). Import nothing server-side here.

export const HELD_PATH = '/dashboard/admin/deployment/guard-movement/held'

export const HELD_NOTE_REQUIRED_MESSAGE = 'Add a note saying why this movement is safe to release.'
export const HELD_CLEAR_FAILED_MESSAGE = "Couldn't clear this held movement — nothing was changed. Reload the page and try again."
/** The database answered with something that does not prove nothing changed (a lost or empty reply): the clear may have landed, so the list is re-read. */
export const HELD_CLEAR_UNCERTAIN_MESSAGE = "Couldn't confirm that the hold was cleared. It may already be cleared; the list has been reloaded, so check it before trying again."
/** The movement was edited after the Held page was read (or its version could not be read): the reviewed facts may no longer hold, so nothing was cleared. */
export const HELD_MOVEMENT_CHANGED_MESSAGE =
  'This movement was changed after the page loaded. The list has been reloaded: check it again before clearing.'
/** The action call itself rejected (network drop, deploy): the clear may have gone through, so the list is re-read. */
export const HELD_CLEAR_REJECTED_MESSAGE = 'Clearing failed — check your connection and try again. It may already be cleared.'
export const HELD_CLEARED_MESSAGE = 'Hold cleared. The movement can be undone or deleted again.'
export const HELD_ALREADY_CLEARED_MESSAGE = 'That hold was already cleared.'

/** The note as the database will store it, or null when it is blank (the RPC refuses a blank note, so the action and the dialog check first). */
export function normalizeHeldNote(note: unknown): string | null {
  if (typeof note !== 'string') return null
  const trimmed = note.trim()
  return trimmed === '' ? null : trimmed
}

/** What a hold's stored reason code means for the reviewer: what was flagged and what to check. Unknown codes get the generic line (a code is never shown raw). */
const HELD_REASON_TEXT: Record<string, string> = {
  cutover_shape_new_guard:
    'A new-guard movement whose origin could not be verified when these checks started. Possible reasons: the guard has an earlier movement or an older employee record, the record trail is incomplete, or the movement was changed afterwards (for example a reviewer approved it). Check the guard\'s record to confirm this new guard really joined through this movement.',
  cutover_shape_relief_loan:
    'A relief loan whose origin could not be verified when these checks started. Check that the loan was really approved and that the guard really covered at the borrowing store.',
}
const HELD_REASON_FALLBACK = 'This movement was held so its record can be checked. Check the record before clearing it.'

export function heldReasonText(reason: string | null | undefined): string {
  return (reason && HELD_REASON_TEXT[reason]) || HELD_REASON_FALLBACK
}

/** The Held list honours the carried `det` (detachment id) filter: with none, every hold shows; with one, only movements of that store (a hold whose movement could not be read is not provably in it). */
export function heldInDetachment(movementDetachmentId: string | null | undefined, det: string | null | undefined): boolean {
  return !det || movementDetachmentId === det
}
