// Default McDo "STATUS OF INCIDENT" (spec D5, D8; plan Task 5). Computed at payload build
// time with today's PHT date, never frozen at classify time.
import { diffDaysPHT } from '@/lib/datetime/pht'
import type { McdoStatus } from './types'

export type DefaultStatusInput = {
  /** PHT incident day, "YYYY-MM-DD". */
  incidentDay: string
  /** Today's PHT day, "YYYY-MM-DD" (passed in; this module never reads the clock). */
  todayPht: string
  /** The McDo type is an ongoing-equipment type (repeat chains apply). */
  ongoing: boolean
  /** The admin ticked "send as CASE CLOSED" for this type: CASE CLOSED even inside the 30 days (an open ongoing chain still wins). */
  caseClosed: boolean
  /** This send is a weekly update inside an open chain (not the chain's first send). */
  isUpdate: boolean
  /** Last chain member's incident day + 7, "YYYY-MM-DD"; null when not in a chain. */
  chainOpenUntil: string | null
}

/** Incidents older than this many days default to CASE CLOSED. */
export const CASE_CLOSED_AFTER_DAYS = 30

export function defaultStatus(input: DefaultStatusInput): McdoStatus {
  const { incidentDay, todayPht, ongoing, caseClosed, isUpdate, chainOpenUntil } = input
  if (ongoing && chainOpenUntil !== null && chainOpenUntil >= todayPht) {
    return isUpdate ? 'PROGRESS REPORT TO FOLLOW' : 'FOR FOLLOW-UP'
  }
  if (caseClosed) return 'CASE CLOSED'
  return diffDaysPHT(incidentDay, todayPht) > CASE_CLOSED_AFTER_DAYS ? 'CASE CLOSED' : 'FOR FOLLOW-UP'
}
