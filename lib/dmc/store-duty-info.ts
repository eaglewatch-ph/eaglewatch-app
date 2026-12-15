// lib/dmc/store-duty-info.ts
//
// Pure: a store's duty windows and authorised manhours, for the McDonald's DTR page (the store-name label on the grid, and the
// "Store & compliance" section of a clicked cell). Everything comes from the existing duty helpers, nothing is re-derived here:
//   windows   expectedShiftWindows (explicit duty_*_start/end win, else shift_cutoff_time + IDOF hours). It fabricates a default
//             12 h window for a shift with no post, so every window shown is gated on a post (shiftHasPostForStore for the
//             store-wide label, an authorised count > 0 for a given date).
//   hours     where a permanent IDOF decides the store, the LEDGER's hours (authorizedHoursForDate: each line's own hours_per_day, so a
//             10h line under a 12h window is 10h) plus the temporary delta from computeTemporaryHoursByShift (each temporary line at
//             its own hours_per_day, clamp(perm+temp,0) - clamp(perm,0)), whatever the net headcount; a saved-count store has no rate, so its
//             saved baseline is priced at the window length, with its temporary lines still at their own hours_per_day.
//   counts    CLAUDE.md invariant #3: countLedgerForStore (permanent IDOF rows decide; else the saved counts) + the live temporary
//             delta, clamped per shift (authorizedGdsForDateWithTemp) - never a raw ds_count / ns_count.
// `idofs` must be ALL the store's IDOF rows (permanent + temporary).
import type { IdofEntry } from '@/types/master-lists'
import { computeTemporaryHoursByShift, type BilledIdofRow } from '@/lib/manhour/period-snapshot-pure'
import type { ShiftTimes } from '@/lib/dmc/shift-times-label'
import {
  authorizedGdsForDateWithTemp,
  authorizedHoursForDate,
  countLedgerForStore,
  expectedShiftWindows,
  fmtHrs,
  idofCoversStore,
  shiftHasPostForStore,
  type ShiftWindow,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'

/** The detachment columns the helpers read (the page's scope loader and the cell action both select these); a missing one is null. */
export type DutyDetachment = {
  id: string
  status?: string | null
  start_date?: string | null
  ds_count?: number | null
  ns_count?: number | null
  duty_ds_start?: string | null
  duty_ds_end?: string | null
  duty_ns_start?: string | null
  duty_ns_end?: string | null
  shift_cutoff_time?: string | null
}

type Shift = 'ds' | 'ns'

const statics = (det: DutyDetachment) => ({
  ds_count: det.ds_count ?? null,
  ns_count: det.ns_count ?? null,
  status: det.status ?? null,
  start_date: det.start_date ?? null,
})

const windowInput = (det: DutyDetachment) => ({
  duty_ds_start: det.duty_ds_start ?? null,
  duty_ds_end: det.duty_ds_end ?? null,
  duty_ns_start: det.duty_ns_start ?? null,
  duty_ns_end: det.duty_ns_end ?? null,
  shift_cutoff_time: det.shift_cutoff_time ?? null,
})

/** The shift's window when the store has a post on it (in the week of `date`), else null: never the fabricated default. */
export function shiftWindowIfPost(det: DutyDetachment, idofs: IdofEntry[], shift: Shift, date: string): ShiftWindow | null {
  if (!shiftHasPostForStore(idofs, shift, date, statics(det))) return null
  return expectedShiftWindows(windowInput(det), idofs, { date })[shift]
}

export type { ShiftTimes }

export function storeShiftTimes(det: DutyDetachment, idofs: IdofEntry[], refDate: string): ShiftTimes {
  const label = (shift: Shift) => shiftWindowIfPost(det, idofs, shift, refDate)?.rangeLabel ?? null
  return { ds: label('ds'), ns: label('ns') }
}

/** `hours` is the window length; `manhours` is the authorised total for the shift (ledger hours where an IDOF decides). */
export type DutyShiftOnDate = { range: string; hours: number; count: number; startH: number; manhours: number }

export type StoreDutyOnDate = {
  ds: DutyShiftOnDate | null
  ns: DutyShiftOnDate | null
  /** "2 DS × 12h + 1 NS × 12h = 36 manhours"; null when nothing is authorised on the date. */
  manhoursText: string | null
  manhoursTotal: number
}

/** The shifts authorised on `date` (effective count > 0) with their windows, and the day's authorised manhours. */
export function storeDutyOnDate(det: DutyDetachment, idofs: IdofEntry[], date: string): StoreDutyOnDate {
  const ledger = countLedgerForStore(
    idofs,
    { id: det.id, ds_count: det.ds_count ?? null, ns_count: det.ns_count ?? null, status: det.status ?? 'operational', start_date: det.start_date ?? null },
    idofCoversStore(idofs),
  )
  const windows = expectedShiftWindows(windowInput(det), idofs, { date })
  const covered = idofCoversStore(idofs)
  const temps = idofs.filter((i) => i.post_type === 'temporary') as unknown as BilledIdofRow[]
  // A covered store's permanent side is the ledger rows themselves. A saved-count store has no rate, so its saved baseline is priced at
  // the shift's window length: a one-row stand-in carrying that baseline as hours (hours_per_day 1) goes through the same
  // clamp(perm+temp,0) - clamp(perm,0) delta, so each temporary line still counts at its own hours_per_day.
  const baseHours = (shift: Shift) => authorizedGdsForDateWithTemp(ledger, date, shift === 'ds' ? 'day' : 'night').permanent * windows[shift].hours
  const permRows: BilledIdofRow[] = covered
    ? (idofs.filter((i) => i.post_type === 'permanent') as unknown as BilledIdofRow[])
    : [{
        request_type: 'increase', start_date: null, end_date: null, hours_per_day: 1,
        ...Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [[`${d}_ds_count`, baseHours('ds')], [`${d}_ns_count`, baseHours('ns')]])),
      }]
  const tempHours = computeTemporaryHoursByShift(permRows, temps, date, date)
  const one = (shift: Shift) => {
    const auth = authorizedGdsForDateWithTemp(ledger, date, shift === 'ds' ? 'day' : 'night')
    const count = auth.effective
    const w = windows[shift]
    // A zero net headcount can still carry ledger hours (a 12h increase and an 8h decrease = 4h): read them before deciding to skip.
    const baseline = covered ? authorizedHoursForDate(idofs, date, shift === 'ds' ? 'day' : 'night') : baseHours(shift)
    const manhours = Math.max(0, baseline + tempHours[shift])
    return { count, manhours, w }
  }
  const dsAuth = one('ds')
  const nsAuth = one('ns')
  const shiftOnDate = (a: ReturnType<typeof one>): DutyShiftOnDate | null =>
    a.count > 0 ? { range: a.w.rangeLabel, hours: a.w.hours, count: a.count, startH: a.w.startH, manhours: a.manhours } : null
  const ds = shiftOnDate(dsAuth)
  const ns = shiftOnDate(nsAuth)
  // A shift with no net guards but ledger hours still counts toward the total.
  const parts = [
    ...(dsAuth.count > 0 || dsAuth.manhours > 0 ? [{ label: 'DS', s: { count: dsAuth.count, hours: dsAuth.w.hours, manhours: dsAuth.manhours } }] : []),
    ...(nsAuth.count > 0 || nsAuth.manhours > 0 ? [{ label: 'NS', s: { count: nsAuth.count, hours: nsAuth.w.hours, manhours: nsAuth.manhours } }] : []),
  ]
  const total = parts.reduce((acc, p) => acc + p.s.manhours, 0)
  // "2 DS × 12h" when every guard works the window, else the ledger total "2 DS (20h)" (10h lines, mixed IDOF rates).
  const partText = (p: { label: string; s: { count: number; hours: number; manhours: number } }) =>
    p.s.manhours === p.s.count * p.s.hours
      ? `${p.s.count} ${p.label} × ${fmtHrs(p.s.hours)}h`
      : `${p.s.count} ${p.label} (${fmtHrs(p.s.manhours)}h)`
  const manhoursText = parts.length === 0
    ? null
    : `${parts.map(partText).join(' + ')} = ${fmtHrs(total)} manhours`
  return { ds, ns, manhoursText, manhoursTotal: total }
}
