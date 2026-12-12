// Which detachment's supervisor to call about a tracker row. The row's site (name, link, coverage, edit
// payloads) stays on the filed report's detachment, but the guard may have been reassigned since: the
// contact follows the guard's CURRENT detachment (employees.detachment_id), falling back to the report's.
// Client-safe (no server imports): the row cards use `supervisorNowAt` for the "now at <site>" note.

type SiteRow = {
  detachment_id: string
  current_detachment_id?: string | null
  current_detachment_name?: string | null
}

export function contactDetachmentId(row: SiteRow): string | null {
  return row.current_detachment_id || row.detachment_id || null
}

/** The current site's name (or "another site" when it has no name in the lookup, e.g. terminated) when the contact belongs to a different site than the row shows, else null. */
export function supervisorNowAt(row: SiteRow): string | null {
  if (!row.current_detachment_id || row.current_detachment_id === row.detachment_id) return null
  return row.current_detachment_name || 'another site'
}
