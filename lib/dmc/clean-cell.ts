// lib/dmc/clean-cell.ts
//
// Which duty entries the supervisors' portal may confirm in one step (#535). Pure and client-safe: the grid (its counts) and
// confirmCleanDtrEntries (its writes) decide with this one rule.
import type { DmcDayCell, DmcGuardRow } from '@/lib/dmc/cell-types'
import type { DisplayedDtrScope } from '@/lib/dtr-actions'

/** The most entries one press sends; the action refuses more. */
export const MAX_CLEAN_CONFIRM = 400

export type CleanCheckInput = {
  workDate: string
  status: string
  /** Counted hours: hours_rendered, else hours_worked. */
  hours: number | null
  confirmed: boolean
  flagType: string | null
  isExtension: boolean
  /** Corrected or added by hand (it has a manual edit stamp). */
  handEdited: boolean
  /** A DAR cell with more time on duty than is counted (hasUncountedTime). */
  uncountedTime: boolean
  /** An open DAR / sound-off disagreement. */
  darConflict: boolean
  readOnly: boolean
}

/** Nothing to look at: a past, unconfirmed entry nobody typed by hand, with no flag, no extension, no missing hours and no open disagreement. */
export function isCleanDtrCell(c: CleanCheckInput, today: string): boolean {
  return !c.confirmed && !c.readOnly && c.workDate < today && !c.flagType && !c.isExtension && !c.handEdited
    && !(c.status === 'present' && !(Number(c.hours) > 0))
    && !c.uncountedTime && !c.darConflict
}

/** An unedited DAR cell whose time on duty (hours_worked) is 0.05 h or more over what is counted (hours_rendered). */
export function hasUncountedTime(e: {
  source: string | null; manually_edited_at: string | null
  hours_worked: number | string | null; hours_rendered: number | string | null
}): boolean {
  if (e.source !== 'dar' || e.manually_edited_at || e.hours_worked == null || e.hours_rendered == null) return false
  // Compared in hundredths, the columns' precision: 4.05 - 4 is 0.04999… in floating point.
  return Math.round((Number(e.hours_worked) - Number(e.hours_rendered)) * 100) >= 5
}

/** A grid cell as the rule reads it. */
export function cellCleanInput(c: NonNullable<DmcDayCell>, workDate: string): CleanCheckInput {
  return {
    workDate, status: c.status, hours: c.hours, confirmed: c.confirmed, flagType: c.flagType, isExtension: c.isExtension,
    handEdited: !!c.editedAt, uncountedTime: !!c.hasUncountedTime, darConflict: !!c.darConflict?.open, readOnly: !!c.readOnly,
  }
}

/** An entry to confirm, with the facts its cell showed: the action confirms it only while the row still says the same. */
export type CleanEntry = { id: string; date: string } & DisplayedDtrScope

/**
 * One site's unconfirmed entries, split into the clean ones (in date order) and the dates of those that stay as they are. Pass ALL
 * the site's guards, never the ones a search or filter kept. `skip` drops the viewer's own record, which they may not confirm.
 */
export function siteCleanEntries(
  site: { detachmentId: string; guards: readonly DmcGuardRow[] }, dates: readonly string[], today: string, skip: (guardId: string) => boolean,
): { clean: CleanEntry[]; otherDates: string[] } {
  const mine = site.guards.filter((g) => !skip(g.guardId))
  const clean: CleanEntry[] = []
  const otherDates: string[] = []
  for (const date of dates) {
    for (const g of mine) {
      const c = g.days[date]
      if (!c || c.confirmed || c.readOnly) continue
      if (isCleanDtrCell(cellCleanInput(c, date), today)) {
        clean.push({
          id: c.entryId, date, detachmentId: site.detachmentId, storeId: c.storeId, status: c.status,
          timeIn: c.timeIn, timeOut: c.timeOut, hours: c.hours, editedAt: c.editedAt, rev: c.rev,
        })
      }
      else otherDates.push(date)
    }
  }
  return { clean, otherDates }
}
