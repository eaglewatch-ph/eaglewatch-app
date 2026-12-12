import type { DmcEntry, DmcGuardRow, BeyondTwelveCase, DmcAggregate } from './types'
import { dtrEntryHours, isNonWorkingStatus } from '../dtr/hours'

function mi(m: string | null): string {
  return m ? m.trim().charAt(0).toUpperCase() : ''
}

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
        shift: ((e.shift ?? e.employees.shift ?? 'DS') as 'DS' | 'NS'),
        byDate: {},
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
    if (e.work_date in dailyTotals) dailyTotals[e.work_date] += hrs
  }

  for (const g of byGuard.values()) {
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
  return { guards, beyond, dailyTotals }
}
