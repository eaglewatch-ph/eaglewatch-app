// lib/timesheet/half-month.ts
//
// Half months of the timesheet: 1-15 and 16-end, each named by its first day ('YYYY-MM-01' or 'YYYY-MM-16'). Pure; PHT calendar dates.
import { addDaysPHT, eachDayPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { halfMonthEnd, halfMonthKey, halfMonthStart } from '@/lib/manhour/crosscheck-trend'

/** The first day of the half month `date` lies in. */
export function halfOf(date: string): string {
  return halfMonthStart(halfMonthKey(date))
}

export function halfEndOf(halfStart: string): string {
  return halfMonthEnd(halfMonthKey(halfStart))
}

export function halfDates(halfStart: string): string[] {
  return eachDayPHT(halfStart, halfEndOf(halfStart))
}

/** "Dec 16 to 31". */
export function halfLabel(halfStart: string): string {
  return `${formatShortDatePHT(halfStart)} to ${Number(halfEndOf(halfStart).slice(8))}`
}

export function prevHalf(halfStart: string): string {
  return halfOf(addDaysPHT(halfStart, -1))
}

export function nextHalf(halfStart: string): string {
  return addDaysPHT(halfEndOf(halfStart), 1)
}
