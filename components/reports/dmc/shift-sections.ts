// components/reports/dmc/shift-sections.ts
//
// Splits one site's DMC guard rows into Day shift / Night shift sections. A guard who worked both shifts gets a row in each, and
// every duty cell's hours are counted once, in its own section, so the sections add up to the site's total. Pure and client-safe.

import type { DmcGuardRow } from '@/lib/dmc/cell-types'
import { dtrEntryHours, isNonWorkingStatus } from '@/lib/dtr/hours'

/** `none`: duty with a blank shift, or no DS / NS duty at all (only day-offs, or no days yet). */
export type ShiftSectionKey = 'DS' | 'NS' | 'none'

export type ShiftSectionRow = {
  guard: DmcGuardRow
  /** Dates the guard worked under another section: the cell shows a marker here and adds no hours. */
  otherShift: Record<string, ShiftSectionKey>
  totalHours: number
}

export type ShiftSection = {
  key: ShiftSectionKey
  rows: ShiftSectionRow[]
  dailyHours: Record<string, number>
  totalHours: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** Always the three sections, in order DS, NS, none; rows keep the incoming guard order. */
export function splitGuardsByShift(guards: DmcGuardRow[], dates: string[]): ShiftSection[] {
  const sections: ShiftSection[] = (['DS', 'NS', 'none'] as const).map((key) => ({
    key, rows: [], dailyHours: Object.fromEntries(dates.map((d) => [d, 0])), totalHours: 0,
  }))

  for (const guard of guards) {
    const duty = dates.flatMap((date) => {
      const cell = guard.days[date]
      if (!cell || isNonWorkingStatus(cell.status)) return []
      const key: ShiftSectionKey = cell.shift === 'DS' || cell.shift === 'NS' ? cell.shift : 'none'
      return [{ date, key, hours: dtrEntryHours({ status: cell.status, hours_rendered: cell.hours, hours_worked: null }) }]
    })
    const worked = new Set(duty.map((x) => x.key))
    if (!worked.has('DS') && !worked.has('NS')) worked.add('none')

    for (const section of sections) {
      if (!worked.has(section.key)) continue
      const otherShift: ShiftSectionRow['otherShift'] = {}
      let total = 0
      for (const x of duty) {
        if (x.key !== section.key) { otherShift[x.date] = x.key; continue }
        total += x.hours
        section.dailyHours[x.date] = round2(section.dailyHours[x.date] + x.hours)
      }
      section.rows.push({ guard, otherShift, totalHours: round2(total) })
    }
  }

  for (const section of sections) section.totalHours = round2(section.rows.reduce((acc, r) => acc + r.totalHours, 0))
  return sections
}

/** The Grand Total row's figure per date: the sum of every site's section totals for that date. */
export function grandDayTotals(blocks: { guards: DmcGuardRow[] }[], dates: string[]): Record<string, number> {
  const totals: Record<string, number> = Object.fromEntries(dates.map((d) => [d, 0]))
  for (const block of blocks) {
    for (const section of splitGuardsByShift(block.guards, dates)) {
      for (const d of dates) totals[d] = round2(totals[d] + section.dailyHours[d])
    }
  }
  return totals
}
