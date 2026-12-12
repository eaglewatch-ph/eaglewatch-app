// Pure — derive a "Month Year" quarter label from an org-chart filename.
// McDo files are named like "Consolidated Org Chart as of May.xlsx" (underscores count as spaces).
// Limitation: a month glued directly to a year ("may2026.xlsx", no
// separator) isn't detected as a month token — the field falls back to the
// current month and the admin edits it. McDo's space-separated "as of
// <Month>" naming makes this case unlikely.

import { phtDateOf } from '@/lib/datetime/pht'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const

// month name (full or 3-letter) → 0-based index
const MONTH_INDEX: Record<string, number> = (() => {
  const m: Record<string, number> = {}
  MONTHS.forEach((name, i) => {
    m[name.toLowerCase()] = i
    m[name.slice(0, 3).toLowerCase()] = i
  })
  return m
})()

const MONTH_RE =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/

/** Month name or abbreviation ("sept" too) → 0-based index: every name starts with its three-letter form. */
const monthIndexOf = (token: string): number => MONTH_INDEX[token.slice(0, 3)]

/** PHT calendar month (0-based) and year of an instant (never the runtime's local getters: the client's zone may not be PHT). */
function phtMonthYear(now: Date): { month: number; year: number } {
  const [y, m] = phtDateOf(now.toISOString()).split('-')
  return { month: Number(m) - 1, year: Number(y) }
}

/**
 * Derive a "Month Year" quarter label from a filename.
 * - Finds the first month name (full or 3-letter abbrev, case-insensitive).
 * - Year: an explicit 4-digit 20xx in the filename wins; otherwise infer from
 *   `now` (its PHT month and year) — a month later than the current month rolls back a year (so a
 *   "December" file uploaded in January resolves to last December).
 * - No month found → current month + year from `now`.
 */
export function deriveQuarterFromFilename(filename: string, now: Date): string {
  // `\b` treats `_` as a word character, so "Org_Chart_as_of_May_2026" needs its underscores turned into spaces first.
  const lower = (filename ?? '').toLowerCase().replace(/_+/g, ' ')
  const cur = phtMonthYear(now)
  const match = lower.match(MONTH_RE)
  if (!match) return `${MONTHS[cur.month]} ${cur.year}`

  const monthIndex = monthIndexOf(match[1])
  const explicitYear = lower.match(/\b(20\d\d)\b/)
  const year = explicitYear
    ? Number(explicitYear[1])
    : monthIndex > cur.month ? cur.year - 1 : cur.year
  return `${MONTHS[monthIndex]} ${year}`
}
