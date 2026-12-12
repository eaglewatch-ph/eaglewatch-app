// lib/deviation/format-time-range.ts
//
// Pure helpers that turn (workDate, shift times, delta hours) into the
// human-readable time-range labels shown on the urgent-list rows of the
// Manpower Deviation dashboard. Examples:
//
//   Extension: "Time Extended: May 21, 2026 9:00PM - 11:00PM (1 Hr)"
//   Undertime: "Undertime: May 21, 2026 7:00PM - 9:00PM (2 Hrs)"
//   Unmanned:  "Unmanned: May 21, 2026 9:00AM - 9:00PM (12 Hrs)"
//
// Shift end times for NS that wrap past midnight are rendered on the
// *same* date as the work_date for display brevity — operationally this
// matches how SAs talk about a shift's ending (still "May 21's NS shift"
// even if technically ends at 06:00 on May 22).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-05-21" → "May 21, 2026". Pure; no Date math (Date parsing in TZ
 *  contexts is risky for date-only strings). */
export function formatDateLabel(yyyymmdd: string): string {
  const [y, m, d] = yyyymmdd.split('-')
  const mi = Number(m) - 1
  if (!MONTHS[mi]) return yyyymmdd
  return `${MONTHS[mi]} ${Number(d)}, ${y}`
}

/** Hours float (e.g. 9.5) → "9:30AM". Accepts 0..47.999 — values past 24
 *  wrap to AM/PM on a single rendered string ("25.5" → "1:30AM"). */
export function formatHourAmPm(hours: number): string {
  // Bring into [0, 24)
  const h24 = ((hours % 24) + 24) % 24
  const hourPart = Math.floor(h24)
  const minutePart = Math.round((h24 - hourPart) * 60)
  // Handle rounding edge: 9.9999 → 10:00
  const adjMin = minutePart === 60 ? 0 : minutePart
  const adjHour = minutePart === 60 ? hourPart + 1 : hourPart
  const am = adjHour < 12 || adjHour === 24
  const display = adjHour === 0 ? 12 : adjHour > 12 ? adjHour - 12 : adjHour
  const mm = adjMin.toString().padStart(2, '0')
  return `${display}:${mm}${am ? 'AM' : 'PM'}`
}

/** "HH:MM" or "HH:MM:SS" → hours as a float (e.g. 18 or 18.5). Returns
 *  null if the input is malformed. */
export function parseTimeToHours(s: string | null | undefined): number | null {
  if (!s) return null
  const parts = s.split(':')
  if (parts.length < 2) return null
  const h = Number(parts[0])
  const m = Number(parts[1])
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null
  return h + m / 60
}

/** Plural-safe duration label: 1 → "1 Hr", else → "X Hrs". */
function hrLabel(n: number): string {
  const rounded = Math.abs(n)
  const display = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return `${display} Hr${rounded === 1 ? '' : 's'}`
}

export type ExtensionTimeArgs = {
  workDate: string                      // yyyy-mm-dd
  shiftStartHours: number | null        // regular duty start, e.g. 7 for 7:00AM
  scheduledEndHours: number | null      // regular duty end, e.g. 19 for 7:00PM
  extensionHours: number                // positive
}

/**
 * Two-segment label for an extension:
 *   "Apr 21, 2026 7:00AM - 7:00PM · Variance: 7:00PM - 9:00PM (2 Hrs)"
 * The first segment is the regular duty window (for at-a-glance context);
 * the variance is the extra time worked past the scheduled end. Stream
 * name is omitted — the row badge already shows it.
 */
export function formatExtensionTimeRange(a: ExtensionTimeArgs): string {
  if (a.scheduledEndHours == null) return `+${hrLabel(a.extensionHours)}`
  const dutyStart = a.shiftStartHours
  const dutyEnd   = a.scheduledEndHours
  const varStart  = a.scheduledEndHours
  const varEnd    = a.scheduledEndHours + a.extensionHours
  const dutyPart = dutyStart != null
    ? `${formatDateLabel(a.workDate)} ${formatHourAmPm(dutyStart)} - ${formatHourAmPm(dutyEnd)}`
    : formatDateLabel(a.workDate)
  return `${dutyPart} → ${formatHourAmPm(varStart)} - ${formatHourAmPm(varEnd)} (${hrLabel(a.extensionHours)})`
}

export type UndertimeTimeArgs = {
  workDate: string
  shiftStartHours: number | null
  scheduledEndHours: number | null
  shortageHours: number
}

/**
 * Two-segment label for undertime:
 *   "Apr 27, 2026 7:00AM - 7:00PM · Variance: 5:00PM - 7:00PM (2 Hrs)"
 * The variance is the missed time before the scheduled end.
 */
export function formatUndertimeTimeRange(a: UndertimeTimeArgs): string {
  if (a.scheduledEndHours == null) return `-${hrLabel(a.shortageHours)}`
  const dutyStart = a.shiftStartHours
  const dutyEnd   = a.scheduledEndHours
  const varStart  = a.scheduledEndHours - a.shortageHours
  const varEnd    = a.scheduledEndHours
  const dutyPart = dutyStart != null
    ? `${formatDateLabel(a.workDate)} ${formatHourAmPm(dutyStart)} - ${formatHourAmPm(dutyEnd)}`
    : formatDateLabel(a.workDate)
  return `${dutyPart} → ${formatHourAmPm(varStart)} - ${formatHourAmPm(varEnd)} (${hrLabel(a.shortageHours)})`
}

export type UnmannedTimeArgs = {
  workDate: string
  shiftStartHours: number | null
  shiftEndHours: number | null
}

export function formatUnmannedTimeRange(a: UnmannedTimeArgs): string {
  if (a.shiftStartHours == null || a.shiftEndHours == null) {
    return `Shift time unknown`
  }
  let durationHours = a.shiftEndHours - a.shiftStartHours
  if (durationHours < 0) durationHours += 24   // NS crosses midnight
  return `${formatDateLabel(a.workDate)} ${formatHourAmPm(a.shiftStartHours)} - ${formatHourAmPm(a.shiftEndHours)} (${hrLabel(durationHours)})`
}
