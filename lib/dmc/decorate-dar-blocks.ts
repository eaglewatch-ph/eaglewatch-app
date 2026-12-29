// lib/dmc/decorate-dar-blocks.ts
//
// Shared by the three DMC loaders (supervisor DMC, McDonald's DTR, Planet Sports DTR):
// stamps DAR ownership, conflicts, suggestions and the "no DAR entry" warning onto the
// blocks the page already built. Pure apart from writing onto the blocks and cells it is
// handed (they are page-local objects, built a few lines earlier).
import type { DmcDetachmentBlock } from '@/lib/dmc/cell-types'
import type { DarContext } from '@/lib/dmc/dar-context'
import { buildDarBlock, type CellFacts } from '@/lib/dmc/dar-source'

/** The slice of a dtr_entries row the conflict check needs. */
export type DarCellRow = {
  source: string | null
  manually_edited_at: string | null
  status: string
  time_in: string | null
  time_out: string | null
  hours_rendered: number | null
  hours_worked: number | null
  updated_at: string | null
}

/** guard-by-date cells per detachment: detachment_id -> guard_id -> work_date -> row. */
export type DarEntriesByDet = Map<string, Map<string, Map<string, DarCellRow>>>

/**
 * A DAR-owned store whose guards have sound-offs must keep its block even with no cells and no
 * hand-added guards: the "no DAR entry" warning hangs on it.
 */
export function hasDarSessions(darCtx: Pick<DarContext, 'sessionsByDet'>, detachmentId: string): boolean {
  return (darCtx.sessionsByDet.get(detachmentId)?.length ?? 0) > 0
}

/** One plain-text notice from whichever DAR loads failed (null when none did). */
export function joinDarNotices(...errors: Array<string | null | undefined>): string | null {
  const parts = errors.filter((e): e is string => !!e)
  return parts.length ? parts.join(' ') : null
}

/**
 * One dtr_entries row as the conflict check sees it. Shared by the grid and the raw-entries export. An unedited DAR cell is compared by its time
 * on duty (hours_worked): hours_rendered is capped at the schedule. resolve_dtr_conflict snapshots the same figure.
 */
export function darCellFacts(e: DarCellRow): CellFacts {
  const clock = e.source === 'dar' && !e.manually_edited_at
  return {
    source: e.source, edited: !!e.manually_edited_at, status: e.status,
    timeIn: e.time_in, timeOut: e.time_out, hours: clock ? (e.hours_worked ?? e.hours_rendered) : (e.hours_rendered ?? e.hours_worked), updatedAt: e.updated_at,
  }
}

/**
 * Every OPEN DAR/sound-off conflict in `entriesByDet`, as `${detachmentId}|${guardId}|${workDate}` keys — the
 * same `buildDarBlock` rules the DMC grid stamps onto its cells, for callers with no grid to stamp (the
 * raw-entries export's "flagged" chip). A guard-day only counts when an entry exists for it, like a grid cell.
 */
export function openDarConflictKeys(
  darCtx: Pick<DarContext, 'ownedByDet' | 'ownsFromByDet' | 'sessionsByDet' | 'resolutionsByKey'>,
  entriesByDet: DarEntriesByDet,
): Set<string> {
  const open = new Set<string>()
  for (const [detachmentId, ownedDates] of darCtx.ownedByDet) {
    const byGuard = entriesByDet.get(detachmentId)
    if (!byGuard) continue
    const cells = new Map<string, Map<string, CellFacts>>()
    for (const [guardId, byDate] of byGuard) {
      cells.set(guardId, new Map([...byDate].map(([date, e]) => [date, darCellFacts(e)])))
    }
    // Ownership dates were loaded for the same window as the entries, so they ARE the period's dates here.
    // No amendable dates / today: those only shape the block's "open date", never a conflict.
    const { conflicts } = buildDarBlock({
      detachmentId, ownsFrom: darCtx.ownsFromByDet.get(detachmentId) ?? null, ownedDates,
      amendableDates: new Set<string>(), dates: [...ownedDates], today: '', cells,
      sessions: darCtx.sessionsByDet.get(detachmentId) ?? [], resolutions: darCtx.resolutionsByKey,
    })
    for (const [key, c] of conflicts) if (c.open) open.add(`${detachmentId}|${key}`)
  }
  return open
}

export function decorateDarBlocks(input: {
  blocks: DmcDetachmentBlock[]
  darCtx: DarContext
  /** From darAmendableDates().byDetachment. */
  amendable: Map<string, Set<string>>
  entriesByDet: DarEntriesByDet
  dates: string[]
  today: string
}): { blocks: DmcDetachmentBlock[]; /** Open conflicts on cells NOT already counted by the page's flag count. */ darConflictCount: number } {
  const { blocks, darCtx, amendable, entriesByDet, dates, today } = input
  let darConflictCount = 0
  for (const block of blocks) {
    const ownedDates = darCtx.ownedByDet.get(block.detachmentId)
    if (!ownedDates) continue
    const byGuard = entriesByDet.get(block.detachmentId) ?? new Map<string, Map<string, DarCellRow>>()
    const cells = new Map<string, Map<string, CellFacts>>()
    for (const g of block.guards) {
      const m = new Map<string, CellFacts>()
      for (const [date, e] of byGuard.get(g.guardId) ?? new Map<string, DarCellRow>()) {
        m.set(date, darCellFacts(e))
      }
      cells.set(g.guardId, m)
    }
    const { block: dar, conflicts } = buildDarBlock({
      detachmentId: block.detachmentId, ownsFrom: darCtx.ownsFromByDet.get(block.detachmentId) ?? null,
      ownedDates, amendableDates: amendable.get(block.detachmentId) ?? new Set<string>(), dates, today, cells,
      sessions: darCtx.sessionsByDet.get(block.detachmentId) ?? [], resolutions: darCtx.resolutionsByKey,
    })
    block.dar = dar
    for (const g of block.guards) {
      for (const [d, c] of Object.entries(g.days)) {
        if (!c) continue
        c.darConflict = conflicts.get(`${g.guardId}|${d}`) ?? null
        // The pages already count flagged cells (flag_type other than 'extension'); a flagged cell that
        // is also in open conflict is ONE attention item, so only count the not-yet-counted ones.
        if (c.darConflict?.open && (!c.flagType || c.flagType === 'extension')) darConflictCount++
      }
    }
  }
  return { blocks, darConflictCount }
}
