// The DTR pivot page's search box and status chips ("Unconfirmed", "Extensions", ...), as ONE
// predicate shared by the on-screen grid (components/reports/dmc/DtrPivotTable)
// and the raw-entries CSV export — so the file can never disagree with the
// screen about which guards a chip or a search keeps. Pure + client-safe (no server imports).

export type DtrStatusFilterCell = {
  confirmed: boolean
  isExtension: boolean
  flagType: string | null
  edited: boolean
  status: string
  /** A no-post Day-Off shown read-only under its home store's site: it can never be confirmed, flagged or edited from the grid, so only "All" and "Day-off" keep it. */
  readOnly?: boolean
  /** A DAR-owned cell whose DAR and sound-offs disagree. The raw-entries export fills it from the same facts (openDarConflictKeys). */
  darConflict?: { open: boolean } | null
}

/**
 * "Needs attention" = a flag other than a plain extension, OR an open DAR/sound-off
 * conflict. The page's count, the queue, the per-SA aggregates and the chip filter all
 * use this ONE rule, so the number on the card always equals what the chip keeps.
 */
export function dtrCellNeedsAttention(
  cell: Pick<DtrStatusFilterCell, 'flagType' | 'darConflict'> | null | undefined,
): boolean {
  return !!cell && ((!!cell.flagType && cell.flagType !== 'extension') || !!cell.darConflict?.open)
}

/** True when `cell` satisfies the chip `filter` ('' = "All", unknown = keep). */
export function dtrCellMatchesStatusFilter(
  cell: DtrStatusFilterCell | null,
  filter: string,
): boolean {
  if (!filter) return true
  if (!cell) return false
  switch (filter) {
    case 'unconfirmed': return !cell.confirmed && !cell.readOnly
    case 'extension':   return cell.isExtension
    case 'flagged':     return !cell.readOnly && dtrCellNeedsAttention(cell)
    case 'edited':      return cell.edited && !cell.readOnly
    case 'day_off':     return cell.status === 'day_off'
    default: return true
  }
}

/**
 * The pivot's search box, for one guard row. `q` is the already-lowercased text; a row
 * is kept when it is empty or matches the BRANCH name, the branch's GROUP label
 * ("Group 22 · Iloilo" — so "iloilo" or "group 22" finds every store in it), or the
 * GUARD name. Case-insensitive substring, except that a group NUMBER matches exactly:
 * "group 3" keeps Group 3 but not Group 30–39, and "3" does not keep Group 13.
 */
export function dtrRowMatchesSearch(
  q: string,
  row: { detachmentName: string; groupLabel?: string | null; guardName: string },
): boolean {
  if (!q) return true
  return row.detachmentName.toLowerCase().includes(q)
    || includesWholeNumbers((row.groupLabel ?? '').toLowerCase(), q)
    || row.guardName.toLowerCase().includes(q)
}

const isDigit = (ch: string | undefined) => ch !== undefined && ch >= '0' && ch <= '9'

/** Substring match where a digit at either end of `q` may not run on into more digits. */
function includesWholeNumbers(text: string, q: string): boolean {
  for (let at = text.indexOf(q); at !== -1; at = text.indexOf(q, at + 1)) {
    if (isDigit(q[0]) && isDigit(text[at - 1])) continue
    if (isDigit(q[q.length - 1]) && isDigit(text[at + q.length])) continue
    return true
  }
  return false
}
