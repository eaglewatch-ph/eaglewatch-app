// Clock maths for the Beyond 12 / Unmanned Post report. Pure and client-safe: every instant is an ISO string, every wall clock is
// Philippine time (lib/datetime), nothing reads the clock. Dates here are SUGGESTIONS for the form (the user can change every date);
// what the user submits is stored exactly (phtLocalToIso), and the database checks the real dependencies.

import { addDaysPHT, phtDateOf, phtLocalToIso } from '@/lib/datetime/pht'

const HOUR_MS = 3600_000
const HM = /^([01]\d|2[0-3]):([0-5]\d)$/
const YMD = /^\d{4}-\d{2}-\d{2}$/

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

/** The instant of `timeHm` ("HH:mm", PHT) on `dateYmd` (PHT), or null when either is malformed. */
function instantOn(dateYmd: string, timeHm: string): string | null {
  if (!YMD.test(dateYmd) || !HM.test(timeHm)) return null
  return phtLocalToIso(`${dateYmd}T${timeHm}`)
}

/**
 * `timeHm` on `dateYmd` as an ISO instant (PHT), moved to the NEXT PHT day when that instant would be earlier than
 * `previousIso`. Null for a malformed date/time. An equal instant is not earlier.
 */
export function rollForward(dateYmd: string, timeHm: string, previousIso: string | null): string | null {
  const same = instantOn(dateYmd, timeHm)
  if (!same) return null
  const prev = ms(previousIso)
  if (prev !== null && Date.parse(same) < prev) return instantOn(addDaysPHT(dateYmd, 1), timeHm)
  return same
}

/** The recalled guard's default duty end: the extending guard's regular end + 12 hours (editable in the form). */
export function defaultRecalledDutyEnd(regularEndIso: string): string {
  return new Date(Date.parse(regularEndIso) + 12 * HOUR_MS).toISOString()
}

/** "34 min", "1 hr", "11 hrs 26 min". Null if either end is missing or malformed, or the span is negative. */
export function durationLabel(fromIso: string | null, toIso: string | null): string | null {
  const from = ms(fromIso)
  const to = ms(toIso)
  if (from === null || to === null || to < from) return null
  const total = Math.floor((to - from) / 60_000)
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h === 0) return `${m} min`
  const hours = `${h} ${h === 1 ? 'hr' : 'hrs'}`
  return m === 0 ? hours : `${hours} ${m} min`
}

/** The PHT 24-hour clock of an instant as the guide prints it: "0734H". Null for a missing / malformed instant. */
export function hhmmH(iso: string | null): string | null {
  const t = ms(iso)
  if (t === null) return null
  const d = new Date(t + 8 * HOUR_MS)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}H`
}

export type ClockField =
  | 'regular_end'
  | 'recalled_at'
  | 'time_out'
  | 'recalled_time_in'
  | 'recalled_duty_end'
  | 'unmanned_from'

export type SuggestContext = {
  reportType: 'beyond_12_hours' | 'unmanned_post'
  /** PHT YYYY-MM-DD. */
  incidentDate: string
  shift: 'day' | 'night' | null
  regularEndAt?: string | null
  recalledAt?: string | null
  recalledTimeInAt?: string | null
  unmannedFromAt?: string | null
}

/** The date for the regular end (and the fallback while a predecessor is not filled in): the incident date, +1 for a night shift ending before noon. */
function anchorDate(timeHm: string, ctx: SuggestContext): string {
  return ctx.shift === 'night' && timeHm < '12:00' ? addDaysPHT(ctx.incidentDate, 1) : ctx.incidentDate
}

/** The earliest date at which `timeHm` is at or after `predecessorIso`. */
function earliestAtOrAfter(timeHm: string, predecessorIso: string): string {
  const prevDate = phtDateOf(predecessorIso)
  const same = instantOn(prevDate, timeHm)
  return same !== null && Date.parse(same) >= Date.parse(predecessorIso) ? prevDate : addDaysPHT(prevDate, 1)
}

/**
 * The date to pre-fill beside a clock time. Rules (spec R2-4):
 *  - regular_end: the incident date, +1 day when the shift is night and the time is before 12:00.
 *  - recalled_at: the date that puts it NEAREST to the regular end (a recall may come before it; a tie takes the later date).
 *  - time_out, recalled_time_in, recalled_duty_end: the EARLIEST instant at or after the previous moment
 *    (regular end / recalled at, or unmanned from for an Unmanned covering time / recalled time in).
 *  - unmanned_from: the incident date.
 * While the previous moment is blank the regular-end rule applies. Null for a malformed time or incident date.
 */
export function suggestDate(field: ClockField, timeHm: string, ctx: SuggestContext): string | null {
  if (!HM.test(timeHm) || !YMD.test(ctx.incidentDate)) return null

  if (field === 'unmanned_from') return ctx.incidentDate
  if (field === 'regular_end') return anchorDate(timeHm, ctx)

  if (field === 'recalled_at') {
    const anchor = ms(ctx.regularEndAt)
    if (anchor === null) return anchorDate(timeHm, ctx)
    const base = phtDateOf(ctx.regularEndAt as string)
    let best: { date: string; gap: number } | null = null
    for (const d of [addDaysPHT(base, -1), base, addDaysPHT(base, 1)]) {
      const at = instantOn(d, timeHm)
      if (at === null) continue
      const gap = Math.abs(Date.parse(at) - anchor)
      // iterating in date order, <= lets the later date win a tie
      if (best === null || gap <= best.gap) best = { date: d, gap }
    }
    return best?.date ?? null
  }

  const predecessor =
    field === 'time_out'
      ? ctx.regularEndAt
      : field === 'recalled_time_in'
        ? ctx.reportType === 'unmanned_post'
          ? (ctx.unmannedFromAt ?? ctx.recalledAt)
          : (ctx.recalledAt ?? ctx.unmannedFromAt)
        : ctx.recalledTimeInAt
  if (ms(predecessor) === null) return anchorDate(timeHm, ctx)
  return earliestAtOrAfter(timeHm, predecessor as string)
}
