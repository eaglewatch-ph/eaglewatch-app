// lib/post-inspections/rounds.ts
//
// Pure round-window math for Post Inspections filing (PR3). Client-safe.
// Round inference is done SERVER-SIDE at submit (integrity: server clock,
// not the phone's); the same functions power the client countdown UI.

import { addDaysPHT } from '@/lib/datetime/pht'
import { minutesOfDay, windowSegments } from './settings'
import type { InspectionRoundWindow, InspectionShift } from './types'

/** PHT minute-of-day (0..1439) for an epoch-ms instant. */
export function phtMinuteOfDay(ms: number): number {
  const pht = new Date(ms + 8 * 3600 * 1000)
  return pht.getUTCHours() * 60 + pht.getUTCMinutes()
}

/** PHT calendar date (YYYY-MM-DD) for an epoch-ms instant. */
export function phtDateOfMs(ms: number): string {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Fallback shift for "now" when no window matches: 06:00–17:59 = DS. */
export function defaultShiftForMinute(minute: number): InspectionShift {
  return minute >= 6 * 60 && minute < 18 * 60 ? 'DS' : 'NS'
}

/**
 * The inspection_date a filing belongs to. NS shifts run into the next
 * morning: an NS filing before noon PHT belongs to the PREVIOUS calendar
 * date (same day the shift started, same convention as the DAR work_date
 * the guard was rostered under). DS is always the current PHT date.
 */
export function inspectionDateForShift(shift: InspectionShift, nowMs: number): string {
  const date = phtDateOfMs(nowMs)
  if (shift === 'NS' && phtMinuteOfDay(nowMs) < 12 * 60) return addDaysPHT(date, -1)
  return date
}

/** Round whose window contains the PHT minute, or null (never blocks filing). */
export function inferRound(
  windows: InspectionRoundWindow[],
  shift: InspectionShift,
  minute: number,
): number | null {
  for (const w of windows) {
    if (w.shift !== shift) continue
    if (windowSegments(w).some(([s, e]) => minute >= s && minute < e)) return w.round_no
  }
  return null
}

export type RoundStatus = {
  total: number
  current: { roundNo: number; closesInMin: number } | null
  next: { roundNo: number; opensInMin: number } | null
}

/**
 * Countdown info for the home page: the round currently open (and minutes
 * until it closes) plus the next round to open (and minutes until it opens).
 * Midnight-crossing NS windows are handled by normalizing onto a per-shift
 * continuous timeline (NS pivots at noon) so ordering and durations hold
 * across midnight.
 */
export function roundStatus(
  windows: InspectionRoundWindow[],
  shift: InspectionShift,
  minute: number,
): RoundStatus {
  const ws = windows.filter((w) => w.shift === shift)
  const DAY = 24 * 60
  // Normalize into a per-shift continuous timeline so NS windows that cross
  // midnight order correctly (NS pivots at noon: 22:00→600, 02:00→840).
  const norm = (m: number) => (shift === 'NS' ? (m + DAY - 12 * 60) % DAY : m)
  const nm = norm(minute)
  let current: RoundStatus['current'] = null
  let next: RoundStatus['next'] = null
  for (const w of ws) {
    const s = norm(minutesOfDay(w.start_time))
    let e = norm(minutesOfDay(w.end_time))
    if (e <= s) e += DAY // still-crossing (or zero-length) in normalized space
    if (nm >= s && nm < e) {
      const closesInMin = e - nm
      if (!current || closesInMin < current.closesInMin) current = { roundNo: w.round_no, closesInMin }
    } else if (nm < s) {
      const opensInMin = s - nm
      if (!next || opensInMin < next.opensInMin) next = { roundNo: w.round_no, opensInMin }
    }
  }
  return { total: ws.length, current, next }
}
