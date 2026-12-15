// Client-safe pieces of the super-admin "Held movements" screen (#212): the fixed texts and the note rule shared by the server action
// (guard-movement/held/actions.ts) and the list. A held movement (a row of gm_untrusted_movements with no cleared_at) refuses undo, delete
// and revert until a super admin clears it with a note (RPC gm_clear_untrusted_movement). Import nothing server-side here.

export const HELD_PATH = '/dashboard/admin/deployment/guard-movement/held'

export const HELD_NOTE_REQUIRED_MESSAGE = 'Add a note saying why this movement is safe to release.'
export const HELD_CLEAR_FAILED_MESSAGE = "Couldn't clear this held movement — nothing was changed. Reload the page and try again."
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
