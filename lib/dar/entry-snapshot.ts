// lib/dar/entry-snapshot.ts
//
// The editable half of a dar_entries row, and the comparison that decides
// whether an optimistic-lock conflict actually destroyed anything.
//
// Client-safe on purpose: DARMobileCards imports it directly, and
// lib/dar/save-entry.ts builds its DarEntrySnapshot on top of it. The
// dependency runs that way round (server action → this module, never the
// reverse) so nothing here has to reach through a 'use server' boundary.

export type FieldSnapshot = {
  guardId: string | null
  statusCode: string
  timeIn: string | null
  timeOut: string | null
  unmannedReason: string | null
}

/**
 * A missing unmanned reason reaches us as `null` from the DB and as `''` from
 * an emptied text input, and the two mean the same thing. Normalise before
 * comparing or an untouched row reads as a conflict.
 */
function reason(v: string | null | undefined): string {
  return (v ?? '').trim()
}

/**
 * The same instant reaches us in three spellings and they all mean one time:
 * the card holds `2026-09-10T07:00:00+08:00` (a schedule pre-fill anchored by
 * `normalizeTimeForSave`) or `2026-09-09T23:00:00.000Z` (a picked time through
 * `phtLocalToIso`), while a conflict re-read hands back Postgres' own
 * `2026-09-09 23:00:00+00`. Comparing those as strings reports a change nobody
 * made, which on the recovery path means a conflict banner instead of a safe
 * replay. Compare the instant.
 */
function sameInstant(a: string | null, b: string | null): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  const ta = new Date(a.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).getTime()
  const tb = new Date(b.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).getTime()
  if (Number.isNaN(ta) || Number.isNaN(tb)) return false
  return ta === tb
}

/**
 * Do these two versions of the row say the same thing?
 *
 * This is the safety check behind the conflict-recovery replay: a 40001 only
 * tells us the row's `updated_at` moved, not that anyone changed anything —
 * a second tab belonging to the same supervisor, or a rewrite that set the
 * same values, both move it. When the CONTENT still matches what we last saw,
 * replaying our edit destroys nothing. When it differs, replaying would
 * silently overwrite another supervisor's work, which is the exact outcome
 * the optimistic lock exists to prevent, so the caller must stop and ask.
 */
export function sameFields(a: FieldSnapshot, b: FieldSnapshot): boolean {
  return (
    a.guardId === b.guardId &&
    a.statusCode === b.statusCode &&
    sameInstant(a.timeIn, b.timeIn) &&
    sameInstant(a.timeOut, b.timeOut) &&
    reason(a.unmannedReason) === reason(b.unmannedReason)
  )
}
