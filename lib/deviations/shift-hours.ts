// The per-store hours math shared by the SA / admin Manhour Deviation loader and the supervisor twin (compute-blocks.ts).
// Pure. Authorized and actual hours are compared per store, DATE and SHIFT, over finished days only.
import { addDaysPHT, eachDayPHT } from '@/lib/datetime/pht'

export const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
export const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

/** Where one shift's hours differ from its authorization. extra − short − noRecord = actual − (billed + temporary). */
export type ShiftGap = {
  /** Authorized, and nothing at all was filed for the shift. */
  noRecordHrs: number
  /** Filed, but less than authorized. */
  shortHrs: number
  /** The part of shortHrs on shifts where a duty is still open (present, timed in, no time out and no hours: no end
   *  report). It is the shortfall of the whole shift, not of that one guard. Already inside shortHrs. */
  noEndReportHrs: number
  /** Worked above the authorization. */
  extraHrs: number
}

export type CountedDate = { date: string; dow: number }

/** An idof_entries line: the request sign, effective window, hours_per_day and the weekday counts. */
export type IdofLine = {
  request_type?: string | null
  start_date?: string | null
  end_date?: string | null
  hours_per_day?: number | string | null
  [column: string]: unknown
}

/** A dtr_entries row of one store. */
export type DutyRow = {
  work_date: string
  shift: string | null
  status: string | null
  time_in: string | null
  time_out: string | null
  hours_rendered: number | string | null
}

export type StoreShiftHours = {
  dsAuthHrs: number
  nsAuthHrs: number
  dsTempHrs: number
  nsTempHrs: number
  dsActualHrs: number
  nsActualHrs: number
  dsGap: ShiftGap
  nsGap: ShiftGap
  /** The IDOF authorizes hours on a counted date the store was not served; they are left out. */
  hasUnservedAuth: boolean
}

/** The last finished day of the period: its end or yesterday, whichever is earlier. null = nothing has finished yet. */
export function countedThrough(periodStart: string, periodEnd: string, today: string): string | null {
  const yesterday = addDaysPHT(today, -1)
  const last = periodEnd < yesterday ? periodEnd : yesterday
  return last < periodStart ? null : last
}

export function countedDates(periodStart: string, through: string | null): CountedDate[] {
  if (!through) return []
  return eachDayPHT(periodStart, through).map((date) => ({ date, dow: new Date(date + 'T12:00:00Z').getUTCDay() }))
}

/** Signed [DS, NS] hours of the lines in effect on a date, each weighted by its own hours_per_day (not hardcoded × 8). */
function signedHours(lines: readonly IdofLine[], { date, dow }: CountedDate): [number, number] {
  let ds = 0, ns = 0
  for (const r of lines) {
    if (r.start_date && date < r.start_date) continue
    if (r.end_date   && date > r.end_date)   continue
    const sign = r.request_type === 'increase' ? 1 : -1
    const hpd  = Number(r.hours_per_day ?? 8)
    ds += sign * Number(r[DS_DOW_KEYS[dow]] ?? 0) * hpd
    ns += sign * Number(r[NS_DOW_KEYS[dow]] ?? 0) * hpd
  }
  return [ds, ns]
}

type Cell = { hrs: number; open: boolean }

/** Without `dutyRows` only the authorization is computed: actual hours and gaps stay 0. */
export function storeShiftHours(
  permanent: readonly IdofLine[],
  temporary: readonly IdofLine[],
  dates: readonly CountedDate[],
  isServed: (date: string) => boolean,
  dutyRows?: readonly DutyRow[],
): StoreShiftHours {
  const cells = new Map<string, Cell>()
  for (const r of dutyRows ?? []) {
    const s = (r.shift ?? '').toLowerCase()
    const shift = s === 'ds' || s === 'day' ? 0 : s === 'ns' || s === 'night' ? 1 : null
    if (shift === null) continue
    const key = `${r.work_date}|${shift}`
    const cell = cells.get(key) ?? { hrs: 0, open: false }
    // Absence / leave / day-off rows and some ended duties have no hours either: only a present guard who timed in and
    // has no time out still owes an end report.
    if (r.hours_rendered != null) cell.hrs += Number(r.hours_rendered)
    else if (r.status === 'present' && r.time_in && !r.time_out) cell.open = true
    cells.set(key, cell)
  }

  const totals = () => ({ auth: 0, temp: 0, actual: 0, gap: { noRecordHrs: 0, shortHrs: 0, noEndReportHrs: 0, extraHrs: 0 } })
  const shifts = [totals(), totals()] as const // [DS, NS]
  let hasUnservedAuth = false

  for (const day of dates) {
    const served = isServed(day.date)
    const perm = signedHours(permanent, day)
    const temp = signedHours(temporary, day)
    for (const i of [0, 1] as const) {
      const t = shifts[i]
      // Permanent (billed) and SIGNED temporary stay separate (owner decision 2026-09-24). Per shift per date:
      // clamp(perm+temp,0) − clamp(perm,0), so a temporary reduction never pushes effective authorization below zero.
      // Mirrors computeTemporaryHoursByShift in lib/manhour/period-snapshot-pure.ts.
      let billed = Math.max(0, perm[i])
      let eff = Math.max(0, perm[i] + temp[i])
      if (!served) {
        if (billed > 0 || eff > 0) hasUnservedAuth = true
        billed = 0
        eff = 0
      }
      t.auth += billed
      t.temp += eff - billed
      if (!dutyRows) continue
      const cell = cells.get(`${day.date}|${i}`)
      if (!cell) {
        t.gap.noRecordHrs += eff
        continue
      }
      t.actual += cell.hrs
      if (cell.hrs < eff) {
        t.gap.shortHrs += eff - cell.hrs
        if (cell.open) t.gap.noEndReportHrs += eff - cell.hrs
      } else {
        t.gap.extraHrs += cell.hrs - eff
      }
    }
  }

  const [ds, ns] = shifts
  return {
    dsAuthHrs: ds.auth,
    nsAuthHrs: ns.auth,
    // Unrounded, like the figures the gaps are measured against: rounding belongs to whoever displays them.
    dsTempHrs: ds.temp,
    nsTempHrs: ns.temp,
    dsActualHrs: ds.actual,
    nsActualHrs: ns.actual,
    dsGap: ds.gap,
    nsGap: ns.gap,
    hasUnservedAuth,
  }
}
