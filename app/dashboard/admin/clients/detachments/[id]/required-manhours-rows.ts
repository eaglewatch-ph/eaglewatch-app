// The "Required Manhours per Day according to IDOF" rows of the detachment page: one row per PHT calendar day of the
// selected payroll period. Days are YYYY-MM-DD strings walked with the PHT helpers and the weekday is read from the
// noon-anchored UTC date, so the result is the same on any host zone (a local getDay()/setDate() shifts the weekday
// west of UTC). Billing view: stays per detachment (not pooled).
import type { IdofEntry } from '@/types/master-lists'
import { eachDayPHT } from '@/lib/datetime/pht'

export type DayKey = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'
export const DAY_KEYS: DayKey[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

export function dsCountFor(e: IdofEntry, d: DayKey): number {
  return (e as unknown as Record<string, number>)[`${d}_ds_count`] ?? 0
}
export function nsCountFor(e: IdofEntry, d: DayKey): number {
  return (e as unknown as Record<string, number>)[`${d}_ns_count`] ?? 0
}

export type RequiredManhoursRow = {
  date: string   // PHT calendar day, YYYY-MM-DD
  dow: DayKey
  dayGuards: number; nightGuards: number
  hoursDay: number; hoursNight: number
}

export function requiredManhoursRows(idofs: readonly IdofEntry[], startDate: string, endDate: string): RequiredManhoursRow[] {
  return eachDayPHT(startDate, endDate).map((date) => {
    const dow = DAY_KEYS[new Date(date + 'T12:00:00Z').getUTCDay()]
    let dayGuards = 0, nightGuards = 0
    let hoursDay = 12, hoursNight = 12
    for (const e of idofs) {
      if (e.start_date && date < e.start_date) continue
      if (e.end_date && date > e.end_date) continue
      const sign = e.request_type === 'increase' ? 1 : -1
      const ds = dsCountFor(e, dow)
      const ns = nsCountFor(e, dow)
      if (ds !== 0) { dayGuards += sign * ds; hoursDay = Number(e.hours_per_day) || 12 }
      if (ns !== 0) { nightGuards += sign * ns; hoursNight = Number(e.hours_per_day) || 12 }
    }
    return { date, dow, dayGuards, nightGuards, hoursDay, hoursNight }
  })
}
