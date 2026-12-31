// The per-store hours math shared by the SA / admin Manhour Deviation loader and the supervisor twin (compute-blocks.ts).
// Pure. Authorized and actual hours are compared per store, DATE and SHIFT, over finished shifts only.
import { addDaysPHT, eachDayPHT, phtLocalToIso } from '@/lib/datetime/pht'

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

export type Shift = 'DS' | 'NS'

/** One store, date and shift of duty, as manhour_shift_cells returns it: hours = the filed hours (0 when none); open = a
 *  present guard timed in with no time out and no hours, so an end report is still owed. */
export type ShiftCell = [date: string, shift: Shift, hours: number, open: boolean]

/** A store's duty window (detachments columns): PHT "HH:MM:SS" or null. */
export type DutyWindow = {
  duty_ds_start?: string | null
  duty_ds_end?: string | null
  duty_ns_start?: string | null
  duty_ns_end?: string | null
}

// How long after a shift ends it is judged: on December 2026 data 88% of night end reports arrive within 2 hours of the
// window's end.
const END_REPORT_GRACE_MS = 2 * 60 * 60 * 1000

const phtInstant = (date: string, hhmm: string): number => Date.parse(phtLocalToIso(`${date}T${hhmm}`)!)

/** Whether the shift of a work date has ended (plus the grace) at `nowMs`. */
export function shiftFinished(window: DutyWindow, date: string, shift: Shift, nowMs: number): boolean {
  const start = (shift === 'DS' ? window.duty_ds_start : window.duty_ns_start)?.slice(0, 5)
  const end = (shift === 'DS' ? window.duty_ds_end : window.duty_ns_end)?.slice(0, 5)
  // A day shift with no end time: finished once its date is over.
  if (!end && shift === 'DS') return nowMs >= phtInstant(addDaysPHT(date, 1), '00:00')
  // A night shift with no end time is taken to end at 08:00 the next day. An end at or before the start crosses midnight;
  // so does a 00:00 end, and a night end with no start.
  const nextDay = !end || end === '00:00' || (start ? end <= start : shift === 'NS')
  return nowMs >= phtInstant(nextDay ? addDaysPHT(date, 1) : date, end ?? '08:00') + END_REPORT_GRACE_MS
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
  /** A day / night shift with authorized or worked hours is not counted yet (it has not finished). */
  dsPending: boolean
  nsPending: boolean
  /** A counted date and shift has a duty cell, even one with 0 hours or a duty still open. */
  hasRecords: boolean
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

/** A shift `isCounted` rejects is left out entirely: authorization, actual hours and gaps alike. */
export function storeShiftHours(
  permanent: readonly IdofLine[],
  temporary: readonly IdofLine[],
  dates: readonly CountedDate[],
  isServed: (date: string) => boolean,
  isCounted: (date: string, shift: Shift) => boolean,
  duty: readonly ShiftCell[],
): StoreShiftHours {
  const cells = new Map(duty.map(([date, shift, hrs, open]) => [`${date}|${shift}`, { hrs: Number(hrs), open }]))

  const totals = () => ({ auth: 0, temp: 0, actual: 0, gap: { noRecordHrs: 0, shortHrs: 0, noEndReportHrs: 0, extraHrs: 0 } })
  const shifts = [totals(), totals()] as const // [DS, NS]
  let hasUnservedAuth = false
  let hasRecords = false
  const pending: [boolean, boolean] = [false, false] // [DS, NS]

  for (const day of dates) {
    const served = isServed(day.date)
    const perm = signedHours(permanent, day)
    const temp = signedHours(temporary, day)
    for (const i of [0, 1] as const) {
      const t = shifts[i]
      const shift: Shift = i === 0 ? 'DS' : 'NS'
      const cell = cells.get(`${day.date}|${shift}`)
      // Permanent (billed) and SIGNED temporary stay separate (owner decision 2026-09-24). Per shift per date:
      // clamp(perm+temp,0) − clamp(perm,0), so a temporary reduction never pushes effective authorization below zero.
      // Mirrors computeTemporaryHoursByShift in lib/manhour/period-snapshot-pure.ts.
      let billed = Math.max(0, perm[i])
      let eff = Math.max(0, perm[i] + temp[i])
      if (!isCounted(day.date, shift)) {
        if ((served && (billed > 0 || eff > 0)) || (cell && (cell.hrs > 0 || cell.open))) pending[i] = true
        continue
      }
      if (cell) hasRecords = true
      if (!served) {
        if (billed > 0 || eff > 0) hasUnservedAuth = true
        billed = 0
        eff = 0
      }
      t.auth += billed
      t.temp += eff - billed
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
    dsPending: pending[0],
    nsPending: pending[1],
    hasRecords,
  }
}
