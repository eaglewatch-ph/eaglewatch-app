import type { DmcEntry, DmcGuardRow, DmcShift, BeyondTwelveCase, DmcAggregate } from './types'
import { dtrEntryHours, isNonWorkingStatus } from '../dtr/hours'

function mi(m: string | null): string {
  return m ? m.trim().charAt(0).toUpperCase() : ''
}

/** The duty record's shift, else the guard's; null when neither is recorded. */
function rowShift(e: DmcEntry): DmcShift | null {
  const shift = e.shift ?? e.employees.shift
  if (shift == null) return null
  return shift === 'NS' ? 'NS' : 'DS'
}

const round2 = (n: number): number => Math.round(n * 100) / 100

/** Apply the PH 8/12 rule to ONE day's rendered hours. */
export function dailySplit(r: number): { reg: number; ot: number; beyond: number } {
  if (r <= 8) return { reg: r, ot: 0, beyond: 0 }
  if (r <= 12) return { reg: 8, ot: r - 8, beyond: 0 }
  return { reg: 8, ot: 4, beyond: r - 12 }
}

/**
 * Pure aggregation. Applies the daily REG/OT/beyond rule per (guard, day),
 * then sums into per-guard period totals. `dates` is the inclusive period range
 * (from datesInRange) — used for dailyTotals and stable column ordering.
 */
export function aggregateDmc(entries: DmcEntry[], dates: string[]): DmcAggregate {
  const byGuard = new Map<string, DmcGuardRow>()
  const beyond: BeyondTwelveCase[] = []
  const knownShifts = new Map<string, Set<DmcShift>>() // per guard, every recorded shift of a worked row
  const recordedShifts: DmcAggregate['recordedShifts'] = {}
  const dailyTotals: Record<string, number> = {}
  for (const d of dates) dailyTotals[d] = 0

  for (const e of entries) {
    let g = byGuard.get(e.guard_id)
    if (!g) {
      g = {
        guardId: e.guard_id,
        guardCode: e.employees.guard_code ?? '',
        last: e.employees.last_name ?? '',
        first: e.employees.first_name ?? '',
        mi: mi(e.employees.middle_name),
        shift: rowShift(e) ?? 'DS',
        byDate: {},
        shiftByDate: {},
        reg: 0, ot: 0, total: 0,
      }
      byGuard.set(e.guard_id, g)
    }
    if (isNonWorkingStatus(e.status)) {
      // Day-off / absent / leave render as a blank cell and bill nothing, even
      // if the row kept a stale hours_worked. See lib/dtr/hours.ts.
      if (!(e.work_date in g.byDate)) g.byDate[e.work_date] = null
      continue
    }
    const hrs = dtrEntryHours(e)
    if (hrs === 0) continue
    g.byDate[e.work_date] = (g.byDate[e.work_date] ?? 0) + hrs
    const shift = rowShift(e)
    if (shift) knownShifts.set(e.guard_id, (knownShifts.get(e.guard_id) ?? new Set()).add(shift))
    // One unrecorded row makes the whole date unknown, so its hours are never counted under Day or Night.
    g.shiftByDate![e.work_date] = g.shiftByDate![e.work_date] === null ? null : shift
    const recorded = (recordedShifts[e.guard_id] ??= {})
    recorded[e.work_date] = e.shift == null || recorded[e.work_date] === null ? null : shift
    if (e.work_date in dailyTotals) dailyTotals[e.work_date] += hrs
  }

  for (const g of byGuard.values()) {
    // The known shift(s) worked; a guard with none keeps the first row's.
    const worked = knownShifts.get(g.guardId)
    if (worked) g.shift = worked.size > 1 ? 'DS/NS' : [...worked][0]
    for (const [date, v] of Object.entries(g.byDate)) {
      if (v == null) continue
      const { reg, ot, beyond: b } = dailySplit(v)
      g.reg += reg
      g.ot += ot
      g.total += v
      if (b > 0) {
        beyond.push({
          guardId: g.guardId, guardCode: g.guardCode,
          name: `${g.last}, ${g.first}`.trim(), workDate: date, rendered: v, excess: b,
        })
      }
    }
  }

  const guards = [...byGuard.values()].sort((a, b) => a.last.localeCompare(b.last))
  return { guards, beyond, dailyTotals, recordedShifts }
}

export type DmcSectionRow = {
  guard: DmcGuardRow
  shift: DmcGuardRow['shift']
  byDate: Record<string, number | null>
  reg: number
  ot: number
  total: number
}

export type DmcSection = {
  shift: DmcShift | null       // null = the chart prints as one list
  rows: DmcSectionRow[]
  dailyTotals: Record<string, number>
  reg: number
  ot: number
  total: number
}

const SHIFTS: readonly DmcShift[] = ['DS', 'NS']

/**
 * The printed sections: Day then Night when hours were worked on both shifts, else one section holding every guard. A chart saved
 * without `shiftByDate` is always one section, so it prints as it was saved; so is one with hours whose shift is not recorded.
 * A guard who worked both gets a row in each, with that shift's hours only; day-offs print in every row.
 */
export function dmcShiftSections(guards: DmcGuardRow[], dates: string[]): DmcSection[] {
  const split = guards.every((g) => g.shiftByDate && !Object.values(g.shiftByDate).includes(null))
    && SHIFTS.every((shift) => guards.some((g) => Object.values(g.shiftByDate!).includes(shift)))

  return (split ? SHIFTS : [null]).map((shift) => {
    const rows = guards.flatMap((g): DmcSectionRow[] => {
      if (shift === null) return [{ guard: g, shift: g.shift, byDate: g.byDate, reg: g.reg, ot: g.ot, total: g.total }]
      const worked = Object.values(g.shiftByDate!)
      if (worked.length > 0 ? !worked.includes(shift) : g.shift !== shift) return []
      const byDate = Object.fromEntries(
        Object.entries(g.byDate).filter(([date, v]) => v == null || g.shiftByDate![date] === shift),
      )
      let reg = 0, ot = 0, total = 0
      for (const v of Object.values(byDate)) {
        if (v == null) continue
        const day = dailySplit(v)
        reg += day.reg
        ot += day.ot
        total += v
      }
      return [{ guard: g, shift, byDate, reg: round2(reg), ot: round2(ot), total: round2(total) }]
    })
    const sum = (pick: (r: DmcSectionRow) => number) => round2(rows.reduce((acc, r) => acc + pick(r), 0))
    return {
      shift,
      rows,
      dailyTotals: Object.fromEntries(dates.map((d) => [d, sum((r) => r.byDate[d] ?? 0)])),
      reg: sum((r) => r.reg),
      ot: sum((r) => r.ot),
      total: sum((r) => r.total),
    }
  })
}
