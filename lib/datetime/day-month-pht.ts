// lib/datetime/day-month-pht.ts
// CLIENT-SAFE, no clock. "2 Oct": the PHT calendar day of an instant, day first. One formatter for every "requested 2 Oct" /
// "Declined 3 Oct" / "Fix requested 2 Oct" line, so the SA page and the admin chips read the same.
import { phtDateOf } from '@/lib/datetime/pht'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** "2 Oct" - the PHT calendar day of an instant; null when the instant is unreadable. */
export function dayMonthPht(iso: string | null | undefined): string | null {
  if (!iso || !Number.isFinite(Date.parse(iso))) return null
  const [, m, d] = phtDateOf(iso).split('-')
  const month = MONTHS[Number(m) - 1]
  return month ? `${Number(d)} ${month}` : null
}

/** "13 Nov 2026" - a YYYY-MM-DD date key as day, month, year (no clock, no time zone maths); null when it is not a date key. */
export function dayMonthYearYmd(ymd: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd ?? '')
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : null
}

/** "13 Nov" - a YYYY-MM-DD date key as day and month; null when it is not a date key. */
export function dayMonthYmd(ymd: string | null | undefined): string | null {
  const full = dayMonthYearYmd(ymd)
  return full ? full.slice(0, full.length - 5) : null
}
