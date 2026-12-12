// components/admin/queue-page/optimistic-sections.ts
//
// Pure derivation of *display* sections from server sections + a list of
// in-flight optimistic moves (spec §4.2). Presentation-only: the returned
// sections are for rendering; server sections remain the source of truth for
// the shell's `latest`-ref maps (rowIdToStatus / rowIdToRow), which MUST keep
// being built from the raw server sections (safety invariant §5.2).

import type { SectionPayload } from './types'

/** A single in-flight move. `to: null` means remove the row (e.g. Delete). */
export type OptimisticMove = { rowId: string; to: string | null }

/** Alias kept for readability at call sites; identical to the shell's SectionPayload. */
export type DerivableSection<TRow> = SectionPayload<TRow>

export type ApplyOptimisticResult<TRow> = {
  sections: DerivableSection<TRow>[]
  /** Ids of rows that have been optimistically placed into a VISIBLE target
   *  section — these get the syncing (dimmed/inert) treatment. Rows that were
   *  only removed (null/off-view target) are not in here (they are gone). */
  syncingRowIds: Set<string>
}

/**
 * Apply optimistic moves to a copy of the server sections.
 *
 * For each move (in order, so later moves override earlier placement for the
 * same row):
 *  - find the row by id in the (working) sections and remove it from its
 *    current section (`totalRows` -1, floored at 0);
 *  - if the target section id (`sectionFor(row, to)`, else `to`) matches a
 *    visible section's taxonomy id, prepend the row — patched via
 *    `applyStatus(row, to)`, which always receives the STATUS — to that section (`totalRows` +1) and
 *    mark it syncing;
 *  - if `to` is null or no visible section matches, removal only.
 *
 * A move whose rowId is absent from every section is a no-op (defensive).
 * Input arrays/rows are never mutated.
 */
export function applyOptimisticMoves<TRow>(
  sections: DerivableSection<TRow>[],
  moves: OptimisticMove[],
  getRowId: (row: TRow) => string,
  applyStatus: (row: TRow, to: string) => TRow,
  sectionFor?: (row: TRow, to: string) => string,
): ApplyOptimisticResult<TRow> {
  if (moves.length === 0) {
    return { sections, syncingRowIds: new Set() }
  }

  // Shallow-clone each section's rows so we never mutate the inputs.
  const working: DerivableSection<TRow>[] = sections.map((s) => ({
    ...s,
    rows: [...s.rows],
  }))
  const syncingRowIds = new Set<string>()

  for (const move of moves) {
    // Locate and pull the row out of whichever section currently holds it.
    let pulled: TRow | null = null
    for (const s of working) {
      const idx = s.rows.findIndex((r) => getRowId(r) === move.rowId)
      if (idx !== -1) {
        pulled = s.rows[idx]
        s.rows.splice(idx, 1)
        s.totalRows = Math.max(0, s.totalRows - 1)
        break
      }
    }
    // Row not present in any visible section → nothing to do.
    if (!pulled) {
      // A previously-placed syncing row may be moved again; keep it consistent.
      syncingRowIds.delete(move.rowId)
      continue
    }

    // Removal-only: null target, or target has no visible section.
    if (move.to === null) {
      syncingRowIds.delete(move.rowId)
      continue
    }
    const targetId = sectionFor ? sectionFor(pulled, move.to) : move.to
    const target = working.find((s) => s.taxonomy.id === targetId)
    if (!target) {
      syncingRowIds.delete(move.rowId)
      continue
    }

    // Relocate: patch status, prepend, count +1, mark syncing.
    const patched = applyStatus(pulled, move.to)
    target.rows = [patched, ...target.rows]
    target.totalRows = target.totalRows + 1
    syncingRowIds.add(move.rowId)
  }

  return { sections: working, syncingRowIds }
}
