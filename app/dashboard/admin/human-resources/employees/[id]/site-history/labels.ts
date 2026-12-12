// Site history rows (#3061): turns employees_detachment_audit rows plus the names the caller can read into one line each.
// Pure (no Supabase, no clock) so the wording is unit-tested; queries.ts does the reads.
//
// The names are whatever the CALLER's session may read: stores (everyone), the merge record behind a store a merge deleted (admin tier only),
// and the person who moved the guard (profiles under their RLS). Anything a caller cannot resolve gets a neutral label, never a blank.

export const SITE_HISTORY_EMPTY_TEXT = 'No site changes recorded yet. Changes are recorded from 7 Dec 2026.'

export type SiteHistoryRaw = {
  id: number
  old_detachment_id: string | null
  new_detachment_id: string | null
  changed_at: string
  changed_by: string | null
  /** NOT NULL = the roster import's own move */
  import_run_id: number | null
  /** NOT NULL = the employee repoint of a store merge */
  merge_id: string | null
}

export type SiteHistoryMerge = { id: string; src_id: string; src_name: string | null }

export type SiteHistoryDirectory = {
  /** detachment id -> name, for the stores that still exist */
  stores: ReadonlyMap<string, string>
  /** merge records the caller can read (admin tier), keyed by merge id and found again by the deleted source store */
  merges: readonly SiteHistoryMerge[]
  /** profile id -> the name to show, for the accounts the caller can read */
  people: ReadonlyMap<string, string>
}

export type SiteHistoryRow = {
  id: number
  changedAt: string
  from: string
  to: string
  how: string
}

export const NO_STORE = 'No store'
export const MERGED_STORE = 'a merged store'
export const REMOVED_STORE = 'a removed store'
export const UNKNOWN_APP_USER = 'an app user'

function storeLabel(id: string | null, mergedAway: ReadonlySet<string>, dir: SiteHistoryDirectory): string {
  if (id === null) return NO_STORE
  const live = dir.stores.get(id)
  if (live) return live
  // The store has no row any more: a merge deleted it (the merge record, when the caller may read it, still holds its name).
  const merge = dir.merges.find((m) => m.src_id === id)
  if (merge?.src_name?.trim()) return merge.src_name.trim()
  // A visible merge row names this store as its old side: it is the same merged store on every row, not only the merge row itself.
  return mergedAway.has(id) ? MERGED_STORE : REMOVED_STORE
}

function howLabel(r: SiteHistoryRaw, dir: SiteHistoryDirectory): string {
  if (r.import_run_id !== null) return 'Roster import'
  if (r.merge_id !== null) return 'Store merge'
  if (r.changed_by !== null) return `Moved in the app by ${dir.people.get(r.changed_by)?.trim() || UNKNOWN_APP_USER}`
  return 'System change'
}

/** One line per change, in the order given (the reader sorts newest first). */
export function buildSiteHistoryRows(raw: readonly SiteHistoryRaw[], dir: SiteHistoryDirectory): SiteHistoryRow[] {
  const mergedAway = new Set<string>()
  for (const r of raw) if (r.merge_id !== null && r.old_detachment_id !== null) mergedAway.add(r.old_detachment_id)
  return raw.map((r) => ({
    id: r.id,
    changedAt: r.changed_at,
    from: storeLabel(r.old_detachment_id, mergedAway, dir),
    to: storeLabel(r.new_detachment_id, mergedAway, dir),
    how: howLabel(r, dir),
  }))
}
