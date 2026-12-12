// Half-month payroll period helpers. Eaglewatch payroll runs 1st–15th
// and 16th–end-of-month, so a "valid" custom range is exactly one of
// those two halves. The DMC date picker uses these to auto-fill the To
// date when the user picks a From — saves them having to remember
// whether February runs to 28 or 29 this year.

// Last calendar day of the given (year, monthIndex) — monthIndex is
// 0-based to match Date semantics. day 0 of month+1 returns the last
// day of month (handles Feb 28/29 leap years).
function lastDayOfMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

// Pad helpers — local (no Date timezone roundtrip) so YYYY-MM-DD stays
// stable regardless of the runtime's timezone.
function ymd(year: number, monthIndex: number, day: number): string {
  const m = String(monthIndex + 1).padStart(2, '0')
  const d = String(day).padStart(2, '0')
  return `${year}-${m}-${d}`
}

// Given any YYYY-MM-DD, return the half-month-aligned start (1st or 16th).
// A from-date in [1..15] snaps to day 1; [16..end-of-month] snaps to day 16.
export function snapHalfMonthStart(from: string): string {
  const [y, mo, d] = from.split('-').map(Number)
  const startDay = d <= 15 ? 1 : 16
  return ymd(y, mo - 1, startDay)
}

// Given a half-month-aligned start (day===1 or day===16), return the matching
// end (15th or last-of-month). If from isn't aligned, snap it first.
export function nextHalfMonthEnd(from: string): string {
  const [y, mo] = from.split('-').map(Number)
  const startDay = Number(snapHalfMonthStart(from).slice(-2))
  const endDay = startDay === 1 ? 15 : lastDayOfMonth(y, mo - 1)
  return ymd(y, mo - 1, endDay)
}

// One-shot: given any YYYY-MM-DD, return the half-month range that contains
// (or starts after) the given date. Used by the DMC date picker — when the
// user picks any "From", we snap From to the boundary and fill To to match.
export function snapHalfMonthRange(from: string): { from: string; to: string } {
  const snappedFrom = snapHalfMonthStart(from)
  return { from: snappedFrom, to: nextHalfMonthEnd(snappedFrom) }
}

// Add n days to a YYYY-MM-DD string. UTC math so the output stays a pure
// calendar offset regardless of the runtime timezone.
export function addDays(ymdStr: string, n: number): string {
  const [y, mo, d] = ymdStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, mo - 1, d + n))
  return dt.toISOString().slice(0, 10)
}
