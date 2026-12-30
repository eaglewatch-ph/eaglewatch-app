// lib/detachments/close-warning.ts
//
// The amber lines shown before a store is terminated: what is still happening there. Advice only — never blocks the termination.

import { formatShortDatePHT } from '@/lib/datetime/pht'

export type CloseStoreActivity = {
  /** Guards and supervisors on duty / borrowed whose detachment is one of the stores. */
  assigned: number
  /** Guards and supervisors with an assignment order to one of the stores who have not started yet. */
  incoming: number
  /** Guards with an open DTR entry, or a sound-off Start with no later End, there for today or yesterday (PHT). */
  onDutyNow: number
  /** Present DTR entries dated after the chosen last day, and the latest such date. */
  dutyAfter: number
  latestDutyAfter: string | null
}

export const CLOSE_STORE_CHECK_FAILED = "Couldn't check for guards still at this store."

const day = (d: string) => formatShortDatePHT(d, { year: true })

/** Nothing applies = no lines. */
export function closeStoreWarningLines(activity: CloseStoreActivity, endDate: string, storeCount: number): string[] {
  const { assigned, incoming, onDutyNow, dutyAfter, latestDutyAfter } = activity
  const where = storeCount > 1 ? 'these stores' : 'this store'
  const lines: string[] = []
  if (assigned > 0) lines.push(`${assigned} guard${assigned === 1 ? ' is' : 's are'} still assigned to ${where}.`)
  if (incoming > 0) lines.push(`${incoming} guard${incoming === 1 ? ' has' : 's have'} an assignment order to ${where} but ${incoming === 1 ? "hasn't" : "haven't"} started yet.`)
  if (onDutyNow > 0) lines.push(`${onDutyNow} guard${onDutyNow === 1 ? ' is' : 's are'} on duty at ${where} right now.`)
  if (dutyAfter > 0) {
    const latest = latestDutyAfter ? ` (latest ${day(latestDutyAfter)})` : ''
    lines.push(`${dutyAfter} duty record${dutyAfter === 1 ? ' is' : 's are'} dated after ${day(endDate)}${latest}. Those days are after the last day, so the DMC will not show them; consider a later termination date.`)
  }
  return lines
}
