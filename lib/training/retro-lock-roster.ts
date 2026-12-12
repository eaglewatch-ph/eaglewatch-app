// lib/training/retro-lock-roster.ts
//
// PURE filter + sort for the "Preview who locks" roster on the Training
// Compliance lens (RetroEnforcementSettingsCard → RetroLockPreviewPanel).
//
// Why this exists: the roster is the dry-run an admin reads BEFORE flipping
// retro enforcement to hard, i.e. before restricting real guards out of the
// app. Today it is short only because no curriculum is enforced yet (0 as of
// 2026-08-18); the moment the default onboarding curriculum is enforced it
// covers the active workforce, and an unsorted, unsearchable list is not
// something you can actually check a decision against.
//
// No `server-only`: the whole roster is already in the card's props, so this
// runs client-side over an in-memory array — same shape as refresher-sort.ts.

/** The subset of a locked-guard evaluation this roster renders. Declared
 *  structurally rather than importing `RetroGuardEval`, because the Compliance
 *  card passes a narrowed view of it (no `locked` / `withinGrace` — every row
 *  in this list is locked by definition) and the helper needs nothing more.
 *  `RetroGuardEval` stays assignable to this. */
export interface RetroLockRow {
  employeeId: string
  fullName: string
  guardCode: string | null
  detachmentName: string | null
  reason: string | null
  curriculumName: string | null
  graceEndsAt: string | null
}

export type RetroLockSortKey = 'graceEndsAt' | 'fullName' | 'detachmentName' | 'curriculumName'

export const RETRO_LOCK_SORTS: { key: RetroLockSortKey; label: string }[] = [
  // Soonest grace expiry first is the default: it is the order you work the
  // list in — whoever locks next is whoever you chase next.
  { key: 'graceEndsAt', label: 'Grace ends (soonest first)' },
  { key: 'fullName', label: 'Guard (A–Z)' },
  { key: 'detachmentName', label: 'Detachment (A–Z)' },
  { key: 'curriculumName', label: 'Curriculum (A–Z)' },
]

export interface RetroLockFilters {
  /** Substring match over guard name, guard code and detachment. */
  q: string
  /** Exact curriculum name, or null for all. */
  curriculumName: string | null
  /** 'incomplete' = never finished the enrolment; 'overdue' = refresher lapsed. */
  reason: 'incomplete' | 'overdue' | null
}

export const EMPTY_RETRO_LOCK_FILTERS: RetroLockFilters = { q: '', curriculumName: null, reason: null }

/** Apply the search + curriculum + reason filters. Returns the input array
 *  untouched when nothing is active, so a no-filter render does no work. */
export function filterLockRoster(rows: RetroLockRow[], f: RetroLockFilters): RetroLockRow[] {
  const needle = f.q.trim().toLowerCase()
  if (!needle && !f.curriculumName && !f.reason) return rows
  return rows.filter((r) => {
    if (f.curriculumName && r.curriculumName !== f.curriculumName) return false
    if (f.reason && r.reason !== f.reason) return false
    if (!needle) return true
    return r.fullName.toLowerCase().includes(needle)
      || (r.guardCode ?? '').toLowerCase().includes(needle)
      || (r.detachmentName ?? '').toLowerCase().includes(needle)
  })
}

/** Comparable scalar for one row + key. `null` = missing, always sorts LAST. */
function valueFor(row: RetroLockRow, key: RetroLockSortKey): string | number | null {
  if (key === 'graceEndsAt') {
    if (!row.graceEndsAt) return null
    const t = Date.parse(row.graceEndsAt)
    return Number.isNaN(t) ? null : t
  }
  const v = row[key]
  return typeof v === 'string' && v.trim() !== '' ? v.toLowerCase() : null
}

/**
 * Return a NEW array sorted by `key`. Ties break on `employeeId` — the roster
 * is one row per guard, so ids are unique and the order is total. Without it
 * two guards at the same site would shuffle between renders, which on a
 * dry-run list reads as the data having changed.
 *
 * A missing value sinks to the bottom in BOTH directions. That matters most
 * for `graceEndsAt`: a guard already past grace has no future expiry, and
 * floating them to the top of "soonest first" would bury the guards you still
 * have time to act on.
 */
export function sortLockRoster(
  rows: RetroLockRow[],
  key: RetroLockSortKey,
  dir: 'asc' | 'desc' = 'asc',
): RetroLockRow[] {
  const mult = dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const av = valueFor(a, key)
    const bv = valueFor(b, key)
    if (av === null && bv === null) return tiebreak(a, b)
    if (av === null) return 1
    if (bv === null) return -1
    let cmp: number
    if (typeof av === 'string' && typeof bv === 'string') cmp = av.localeCompare(bv)
    else cmp = (av as number) < (bv as number) ? -1 : (av as number) > (bv as number) ? 1 : 0
    return cmp !== 0 ? cmp * mult : tiebreak(a, b)
  })
}

function tiebreak(a: RetroLockRow, b: RetroLockRow): number {
  return a.employeeId < b.employeeId ? -1 : a.employeeId > b.employeeId ? 1 : 0
}

/** Distinct curriculum names present in the roster, sorted for the filter
 *  dropdown. Derived from the FULL roster (not the filtered set) so choosing
 *  one never empties the control that chose it. */
export function lockRosterCurricula(rows: RetroLockRow[]): string[] {
  return [...new Set(rows.map((r) => r.curriculumName).filter((n): n is string => !!n))]
    .sort((a, b) => a.localeCompare(b))
}
