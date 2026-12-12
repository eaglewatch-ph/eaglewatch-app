// lib/guard-guide/changes.ts
//
// When the "What changed" note on the guide home is still shown. Pure and client-safe. `today` is the SERVER's
// PHT day (getRequestTodayPHT), passed in: the note never reads the clock itself and nothing is stored per reader.
import { diffDaysPHT } from '@/lib/datetime/pht'

/** The note shows for this many days after the version date; afterwards only the plain date remains. */
export const CHANGES_WINDOW_DAYS = 14

/** True while `today` is at most CHANGES_WINDOW_DAYS after `version` (both "YYYY-MM-DD"). A future version counts as recent. */
export function isWithinChangesWindow(version: string, today: string): boolean {
  return diffDaysPHT(version, today) <= CHANGES_WINDOW_DAYS
}
