// Pure helpers for the daily slot-link re-match digest cron. No DB / no server
// deps so the cron route and unit tests can both call them.
//
// The unlinked-names panel recomputes matches every time it opens, but nothing
// prompted anyone to LOOK once the leftover rows were all "needs review" — a
// row with no match today becomes a strong one-click later (the guard's record
// gets registered, their phone gets filled in). Same cursor shape as the
// guard-code digest: fire ONLY when a NEW row enters the strong set; a row
// leaving the set (linked or cleared) never re-nudges.

export interface StrongRowLite {
  rowId: string
  /** What the encoder typed — name, or bare phone for the nameless rows. */
  typedLabel: string
  storeName: string
  /** The strong candidate the panel will one-click link. */
  candidateName: string
}

/** Order-independent fingerprint of the current strong set: sorted, unique
 *  row ids joined by ','. Doubles as the persisted cursor value. */
export function strongSetFingerprint(rows: StrongRowLite[]): string {
  return [...new Set(rows.map((r) => r.rowId))].sort().join(',')
}

export interface RematchDigestDecision {
  fire: boolean
  fingerprint: string
  addedRowIds: string[]
  count: number
}

/** Fire only when the strong set GAINED at least one row since last run. */
export function decideRematchDigest(rows: StrongRowLite[], lastFingerprint: string): RematchDigestDecision {
  const prev = new Set(lastFingerprint.split(',').filter(Boolean))
  const currentIds = [...new Set(rows.map((r) => r.rowId))]
  const addedRowIds = currentIds.filter((id) => !prev.has(id))
  return {
    fire: addedRowIds.length > 0,
    fingerprint: strongSetFingerprint(rows),
    addedRowIds,
    count: rows.length,
  }
}

/** Notification title + body. Names up to 5 of the NEWLY-strong rows. */
export function buildRematchDigestMessage(
  rows: StrongRowLite[],
  addedRowIds: string[],
): { title: string; body: string } {
  const added = new Set(addedRowIds)
  const fresh = rows.filter((r) => added.has(r.rowId))
  const shown = fresh.slice(0, 5).map((r) => `${r.typedLabel || '(no name)'} @ ${r.storeName} → ${r.candidateName}`)
  const more = fresh.length - shown.length
  const list = shown.join('; ') + (more > 0 ? `; +${more} more` : '')
  const nNew = addedRowIds.length
  return {
    title: `Unlinked manpower names: ${nNew} new confirmed match${nNew === 1 ? '' : 'es'}`,
    body: `${nNew} typed slot${nNew === 1 ? '' : 's'} that had no confident match now ${nNew === 1 ? 'has' : 'have'} one (${list}). ${rows.length} strong match${rows.length === 1 ? '' : 'es'} total are one click away in the stores masterlist review panel.`,
  }
}
