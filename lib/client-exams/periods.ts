// Quarter keys for the client exam summary.
//
// A period key is `YYYY-Qn` (matching the DB CHECK on client_exam_scores.period).
// Everything here is pure + PHT-anchored: quarters are calendar quarters in
// Asia/Manila, and the ISO instant bounds carry the explicit +08:00 offset so a
// `submitted_at` timestamptz filter lands on the right side of a quarter
// boundary regardless of where the code runs (invariant #5).

export const PERIOD_KEY_RE = /^(\d{4})-Q([1-4])$/

export interface QuarterRange {
  /** First PHT calendar day of the quarter, `YYYY-MM-DD` (inclusive). */
  start: string
  /** Last PHT calendar day of the quarter, `YYYY-MM-DD` (inclusive). */
  end: string
  /** Instant bounds for filtering a timestamptz column, PHT-offset. */
  startIso: string
  endIso: string
}

export function isValidPeriodKey(key: string): boolean {
  return PERIOD_KEY_RE.test(key)
}

/** Parse `2026-Q3` → `{ year: 2026, quarter: 3 }`; null when malformed. */
export function parsePeriodKey(key: string): { year: number; quarter: number } | null {
  const m = PERIOD_KEY_RE.exec(key)
  if (!m) return null
  return { year: Number(m[1]), quarter: Number(m[2]) }
}

/** Quarter key for a PHT calendar date string (`YYYY-MM-DD`). */
export function quarterKeyForDate(date: string): string {
  const year = Number(date.slice(0, 4))
  const month = Number(date.slice(5, 7))
  return `${year}-Q${Math.floor((month - 1) / 3) + 1}`
}

/** Quarter key containing "now" in PHT. `nowMs` is REQUIRED — this module is
 *  client-reachable (ExamSummaryClient.tsx imports sibling exports from it),
 *  and a clock-reading default is exactly what `npm run lint:clock-render`
 *  blocks. Callers pass a value they already have. */
export function currentQuarterKey(nowMs: number): string {
  return quarterKeyForDate(new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10))
}

export function quarterRange(key: string): QuarterRange {
  const parsed = parsePeriodKey(key)
  if (!parsed) throw new Error(`Invalid period key: ${key}`)
  const { year, quarter } = parsed
  const startMonth = (quarter - 1) * 3 + 1
  const endMonth = startMonth + 2
  const start = `${year}-${String(startMonth).padStart(2, '0')}-01`
  // Day 0 of the following month = last day of `endMonth`, noon-anchored so the
  // month arithmetic is host-timezone independent.
  const lastDay = new Date(Date.UTC(year, endMonth, 0, 12)).getUTCDate()
  const end = `${year}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
  return {
    start,
    end,
    startIso: `${start}T00:00:00.000+08:00`,
    endIso: `${end}T23:59:59.999+08:00`,
  }
}

const ORDINALS = ['', '1st', '2nd', '3rd', '4th']

/** `2026-Q3` → `3rd QTR 2026` — the label GADC's own sheet uses. */
export function quarterLabel(key: string): string {
  const parsed = parsePeriodKey(key)
  if (!parsed) return key
  return `${ORDINALS[parsed.quarter]} QTR ${parsed.year}`
}

/** Short label for tight spots (chips, the "passed Q4 '25" hint). */
export function quarterShortLabel(key: string): string {
  const parsed = parsePeriodKey(key)
  if (!parsed) return key
  return `Q${parsed.quarter} '${String(parsed.year).slice(2)}`
}

export function previousQuarterKey(key: string): string {
  const parsed = parsePeriodKey(key)
  if (!parsed) throw new Error(`Invalid period key: ${key}`)
  const { year, quarter } = parsed
  return quarter === 1 ? `${year - 1}-Q4` : `${year}-Q${quarter - 1}`
}

export function nextQuarterKey(key: string): string {
  const parsed = parsePeriodKey(key)
  if (!parsed) throw new Error(`Invalid period key: ${key}`)
  const { year, quarter } = parsed
  return quarter === 4 ? `${year + 1}-Q1` : `${year}-Q${quarter + 1}`
}

/**
 * The quarters offered when `client_exam_periods` says nothing — an empty
 * table, a failed read, or a client that has never had a quarter opened.
 *
 * Deliberately not a rolling window around the current quarter: GADC has only
 * ever encoded 2nd QTR 2026, so every other tab was a dead end. The live list
 * is data (see `lib/client-exams/open-periods.ts`); this only exists so the
 * page can never render zero quarters.
 */
export const FALLBACK_PERIOD_KEYS: readonly string[] = ['2026-Q2']

/** Open quarters, oldest → newest, with the fallback applied. */
export function openPeriodKeys(fromDb: readonly string[] | null | undefined): string[] {
  const keys = (fromDb ?? []).filter(isValidPeriodKey)
  return (keys.length > 0 ? keys : [...FALLBACK_PERIOD_KEYS]).slice().sort()
}

/** The quarter the page opens on when none is requested — the newest open one. */
export function defaultPeriodKey(open: readonly string[]): string {
  return open[open.length - 1] ?? FALLBACK_PERIOD_KEYS[FALLBACK_PERIOD_KEYS.length - 1]
}

export interface ResolvedPeriod {
  /** The quarter to render. */
  periodKey: string
  /**
   * Set when a well-formed quarter was asked for but is not open — the page
   * shows this instead of silently swapping the period out from under the link.
   */
  closedRequest: string | null
}

/**
 * The period to open the page on: the requested one when it is open, otherwise
 * the newest open quarter. A link to a closed quarter lands on the default and
 * carries `closedRequest` so the page can say why.
 */
export function resolvePeriod(
  requested: string | undefined,
  open: readonly string[],
): ResolvedPeriod {
  if (requested && open.includes(requested)) return { periodKey: requested, closedRequest: null }
  return {
    periodKey: defaultPeriodKey(open),
    // Only a well-formed key is worth explaining. Junk (`?period=lol`) is
    // treated as "no quarter asked for" and opens the default silently.
    closedRequest: requested && isValidPeriodKey(requested) ? requested : null,
  }
}

/** Convenience for callers that only need the key (the CSV export route). */
export function resolvePeriodKey(requested: string | undefined, open: readonly string[]): string {
  return resolvePeriod(requested, open).periodKey
}

/**
 * Quarters an admin may open, oldest → newest: a year of history, the current
 * quarter, and the next one (GADC encodes ahead of the calendar when a batch
 * sits exams early). Already-open quarters outside that window are folded in so
 * the manager never hides a quarter it cannot show again.
 */
export function manageableQuarterKeys(open: readonly string[], nowMs: number): string[] {
  const current = currentQuarterKey(nowMs)
  const keys = new Set(open.filter(isValidPeriodKey))
  let cursor = current
  for (let i = 0; i < 4; i++) cursor = previousQuarterKey(cursor)
  for (let i = 0; i < 6; i++) {
    keys.add(cursor)
    cursor = nextQuarterKey(cursor)
  }
  return [...keys].sort()
}
