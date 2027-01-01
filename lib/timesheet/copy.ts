// lib/timesheet/copy.ts
//
// The text for the McDonald's sheet and its print. Pure, server side: the text reaches the browser only through takeCopy, after the store
// was read again. One row per guard line; per day the sheet's columns, of which only the hours are filled.
import { createHash } from 'node:crypto'
import { SHEET_COLUMNS } from './config'
import type { DayState } from './day-state'
import type { Line, StoreState } from './store-state'

/** One guard line with the dates its days stand for. */
export type LineState = Pick<Line, 'guardId' | 'days'> & { dates: string[] }

export const linesOf = (s: StoreState): LineState[] => s.lines.map((l) => ({ guardId: l.guardId, days: l.days, dates: s.dates }))

function hoursCell(day: DayState): string {
  switch (day.mark) {
    case 'count': return String(day.hours)
    case 'off':
    case 'elsewhere': return 'x'
    // Only a store that is not checked has one, for "Changed since copied": the saved number stands until somebody decides.
    case 'look_again': return day.saved.hours === null ? 'x' : String(day.saved.hours)
    // Outside the guard's stay.
    default: return ''
  }
}

/** Tab separated, in the sheet's own column order. */
export const copyLine = (line: LineState): string =>
  line.days.flatMap((day) => SHEET_COLUMNS.map((column) => (column === 'hours' ? hoursCell(day) : ''))).join('\t')

const textOf = (lines: LineState[]): string => lines.map(copyLine).join('\n')

/** Only of a checked store: anything open would paste an empty hour over one somebody typed. */
export function copyStore(s: StoreState): string {
  if (s.status !== 'checked') throw new Error('only a checked store is copied')
  return textOf(linesOf(s))
}

/** The guards in line order, their dates and the text: one line or all of them. */
export const copyPrint = (lines: LineState[], text: string): string =>
  createHash('md5').update(JSON.stringify([lines.map((l) => [l.guardId, l.dates]), text])).digest('hex')

/** Whether the store would paste something else than what was marked as copied. */
export const changedSinceCopy = (s: StoreState, copied: string): boolean => {
  const lines = linesOf(s)
  return copyPrint(lines, textOf(lines)) !== copied
}
