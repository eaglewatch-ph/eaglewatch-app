// lib/duty-history/period-summary.ts
//
// Pay-period rollups for the Duty History tab. Eaglewatch uses 24 pay
// periods per year (PPYY codes), each 14 or 15 days:
//   - Period 1: Jan 1–15
//   - Period 2: Jan 16–end of month
//   - … alternating
// Tinting rules (from brainstorm §3d, V1+N2):
//   - Excess Day-off  (> 5 days off in the period) → slate tint
//   - Lacking Day-off (< 2 days off in the period) → red tint
//   - Otherwise normal
//
// `status` keys and where each one comes from:
//   - 'on_time' / 'undertime' = the `present` rows, split by is_undertime
//   - 'day_off'               = literal day_off rows
//   - 'unfiled_off'           = no row at all, between two duty days 1-6 blank days apart, once the next duty's site
//                               was filing (per-day.ts). Counts as a day off.
//   - 'absent'                = literal absent rows. Reachable from the DMC edit
//                               modal, and what upsert_dtr_from_dar writes for
//                               AWOL / SUSP / UI / RTB.
//   - 'leave'                 = the guard_movement_reports overlay applied by
//                               lib/duty-history/per-day.ts. Real leave has no
//                               dtr_entries row 97.4% of the time, so most of
//                               these days are manufactured, not fetched.
// The period summary counts leave toward days-off, as it always said it would
// — it just never received a leave day until the overlay existed. Note
// `daysInPeriod` counts only days that HAVE a status (not the calendar
// length), so a manufactured leave day raises daysInPeriod and daysOff
// together and leaves `daysOfDuty` untouched. It does move the tint: a period
// spent on leave now reads as Excess Day-off rather than as an empty period.
//
// THREE buckets, not two. `absent` is neither duty nor rest, so it gets its
// own count and `daysOfDuty` is what is LEFT after both are removed:
//   daysOfDuty + daysOff + daysAbsent === daysInPeriod
// Deriving duty as `daysInPeriod - daysOff` credited every absence as a day
// of duty — the same "absence absolves you" direction PR #1066 closed in the
// streak rule, where `duty_streak_is_bounded()` likewise refuses to treat
// `absent` as rest and `NON_WORKING_DTR_STATUSES` forces its hours to 0. The
// guard's own "Hours this period" card counts the same three buckets
// (lib/dashboard/role-home/fetchers/guard/hours.ts).
//
// The tint stays keyed on `daysOff` ALONE, so absences can neither create an
// Excess Day-off period nor clear a Lacking one — being absent is not resting.

import { eachDayPHT } from '@/lib/datetime/pht'

export type DtrDayStatus = 'on_time' | 'undertime' | 'day_off' | 'unfiled_off' | 'leave' | 'absent'

export type DtrPerDay = {
  date: string       // YYYY-MM-DD
  status: DtrDayStatus
}

/** Detachment metadata captured per worked day, used to resolve the
 *  DMC deep-link for the period. clientName is null when the detachment
 *  has no client FK set (rare). */
export type DetMeta = {
  id: string
  name: string
  clientName: string | null
}

export type PeriodSummary = {
  periodCode: string          // e.g., "PP01-2025"
  year: number
  half: 1 | 2
  monthIdx0: number
  startIso: string
  endIso: string
  /** Days in the period that carry a status at all — NOT the calendar length. */
  daysInPeriod: number
  /** What is left after rest and absence are removed: on_time + undertime. */
  daysOfDuty: number
  /** Rest: day_off + unfiled_off + leave. */
  daysOff: number
  /** Neither duty nor rest: absent. */
  daysAbsent: number
  tint: 'excess' | 'lacking' | 'normal'
  detachmentName: string | null
  /** Single detachment id when the guard worked at exactly one detachment
   *  in the period. Null on multi-detachment periods (mid-period transfer)
   *  or zero-day periods. */
  detachmentId: string | null
  /** Client name of the single detachment (e.g. "McDonalds"). Null on
   *  multi-detachment / no-detachment / unknown-client periods. */
  clientName: string | null
}

export function periodCodeFor(year: number, monthIdx0: number, half: 1 | 2): string {
  const ord = monthIdx0 * 2 + half        // 1..24
  return `PP${String(ord).padStart(2, '0')}-${year}`
}

export function buildPeriodsForYear(year: number): {
  periodCode: string; year: number; half: 1 | 2; monthIdx0: number; startIso: string; endIso: string
}[] {
  const out = []
  for (let m = 0; m < 12; m++) {
    const lastDay = new Date(Date.UTC(year, m + 1, 0)).getUTCDate()
    const mm = String(m + 1).padStart(2, '0')
    out.push({ periodCode: periodCodeFor(year, m, 1), year, half: 1 as const, monthIdx0: m,
               startIso: `${year}-${mm}-01`, endIso: `${year}-${mm}-15` })
    out.push({ periodCode: periodCodeFor(year, m, 2), year, half: 2 as const, monthIdx0: m,
               startIso: `${year}-${mm}-16`, endIso: `${year}-${mm}-${String(lastDay).padStart(2, '0')}` })
  }
  return out
}

export function summarizePeriods(
  year: number,
  perDay: DtrPerDay[],
  detByDay: Record<string, DetMeta | null>,
): PeriodSummary[] {
  const byDay = new Map(perDay.map((d) => [d.date, d]))
  return buildPeriodsForYear(year).map((p) => {
    const days: DtrPerDay[] = []
    const detsInPeriod = new Map<string, DetMeta>()
    for (const iso of eachDayPHT(p.startIso, p.endIso)) {
      const row = byDay.get(iso)
      if (row) days.push(row)
      const det = detByDay[iso]
      if (det) detsInPeriod.set(det.id, det)
    }
    const daysInPeriod = days.length
    const daysOff = days.filter((d) => d.status === 'day_off' || d.status === 'unfiled_off' || d.status === 'leave').length
    const daysAbsent = days.filter((d) => d.status === 'absent').length
    const daysOfDuty = daysInPeriod - daysOff - daysAbsent
    // Keyed on daysOff alone: an absence can neither create an Excess Day-off
    // period nor clear a Lacking one.
    const tint: PeriodSummary['tint'] = daysOff > 5 ? 'excess' : daysOff < 2 && daysInPeriod > 0 ? 'lacking' : 'normal'

    let detachmentName: string | null = null
    let detachmentId: string | null = null
    let clientName: string | null = null
    if (detsInPeriod.size === 1) {
      const only = Array.from(detsInPeriod.values())[0]!
      detachmentName = only.name
      detachmentId = only.id
      clientName = only.clientName
    } else if (detsInPeriod.size > 1) {
      detachmentName = Array.from(detsInPeriod.values()).map((d) => d.name).join(' / ')
      // detachmentId + clientName left null — link suppressed for multi-detachment periods
    }

    return { ...p, daysInPeriod, daysOfDuty, daysOff, daysAbsent, tint, detachmentName, detachmentId, clientName }
  })
}
