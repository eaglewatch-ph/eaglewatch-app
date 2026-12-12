// A bounded date window for the raw CSV exports (DTR entries, guard sound-offs).
// These read every row in range, so an unbounded or absurd range is refused up
// front instead of timing out halfway through paging. Pure; no server imports.
import { diffDaysPHT } from '@/lib/datetime/pht'

/** Most calendar days (both ends counted) a raw export will serve. */
export const MAX_RAW_EXPORT_DAYS = 93

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function isRealDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export type RawWindow =
  | { ok: true; from: string; to: string }
  | { ok: false; error: string }

/** Validates a `YYYY-MM-DD` from/to pair: both present, real dates, ordered, ≤ 93 days. */
export function validateRawExportWindow(
  from: string | null | undefined,
  to: string | null | undefined,
): RawWindow {
  if (!from || !to) {
    return { ok: false, error: `Choose a From and To date (up to ${MAX_RAW_EXPORT_DAYS} days) to export.` }
  }
  if (!isRealDate(from) || !isRealDate(to)) {
    return { ok: false, error: 'Dates must be real calendar dates in YYYY-MM-DD form.' }
  }
  if (to < from) return { ok: false, error: 'The To date is before the From date.' }
  if (diffDaysPHT(from, to) + 1 > MAX_RAW_EXPORT_DAYS) {
    return { ok: false, error: `That range is longer than ${MAX_RAW_EXPORT_DAYS} days. Narrow the dates and try again.` }
  }
  return { ok: true, from, to }
}
