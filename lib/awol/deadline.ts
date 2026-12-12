import { addDaysPHT } from '@/lib/datetime/pht'

/**
 * Approval deadline helper for AWOL weekly batches.
 *
 * The batch letter cycle runs Monday→Friday. Given a Monday (`week_of` date)
 * returns the Friday of that same week as 'YYYY-MM-DD'.
 *
 * Uses noon-UTC anchoring (12:00Z) so the calculation is stable regardless of
 * the caller's local timezone and is not affected by DST.
 */
export function approvalDeadline(weekOf: string): string {
  // addDaysPHT anchors at noon UTC — same calendar day in both UTC and PHT (UTC+8)
  return addDaysPHT(weekOf, 4) // Monday + 4 = Friday
}
