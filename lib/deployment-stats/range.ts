// lib/deployment-stats/range.ts
// Pure URL-param -> date-range resolver for the Deployment Statistics page.
// Client-safe (no supabase, no next) — the page passes `getRequestTodayPHT()`
// in from the call site so this stays pure/testable (never read the clock here).
//
// D9: every range ends YESTERDAY. Today is still being counted — late filings
// and the day's own roll-up make it look like a drop — so presets stop at
// yesterday and a custom `to` of today (or later) is pulled back to it.
import type { Granularity } from './types'
import { addDaysPHT } from '@/lib/datetime/pht'

export type RangePreset = 'month' | '30d' | '90d' | 'ytd' | 'custom'

export type ResolvedRange = {
  preset: RangePreset
  from: string // inclusive 'YYYY-MM-DD'
  to: string   // inclusive
  granularity: Granularity
  /** What the granularity resolves to when `g` is absent — the span-based
   *  default. The filter bar needs it to keep URLs clean: dropping `g` must
   *  mean "the default", so it can only be dropped when the user's pick
   *  matches THIS, not a hardcoded 'day'. */
  defaultGranularity: Granularity
  /** Same-length window immediately before [from, to] — for KPI deltas. Measured
   *  AFTER any clamp, so the two windows always have equal length. */
  prevFrom: string
  prevTo: string
  /** The server's PHT today the range was resolved against — handed to client
   *  components so none of them reads the clock. */
  today: string
  /** today − 1: the last day any range can end on. */
  yesterday: string
  /** True when a custom `to` of today or later was pulled back to `yesterday`
   *  (and `from` with it if it would have passed `to`). The page shows ONE note:
   *  "Today is still being counted — showing up to <to>". Presets never set it —
   *  ending yesterday is simply what they mean. */
  todayClamped: boolean
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function addDays(day: string, n: number): string {
  return addDaysPHT(day, n)
}

/** True for a real calendar date, not just a regex-shaped string. `Date`
 *  silently normalizes out-of-range fields (`2026-02-30` -> `2026-03-02`),
 *  so a shape-only check would accept it; round-tripping and comparing
 *  catches that. Some regex-shaped-but-nonsense strings (e.g. month 13)
 *  parse to `Invalid Date` outright — guard the NaN case first, since
 *  `.toISOString()` on an Invalid Date throws rather than returning a
 *  string to compare. */
function isValidDay(s: string): boolean {
  if (!DATE_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  if (Number.isNaN(d.getTime())) return false
  return d.toISOString().slice(0, 10) === s
}

/**
 * The granularity a range defaults to when the URL carries no explicit `g`,
 * tiered on the span so wide ranges stay readable: a YTD table at day
 * granularity is 200+ columns — it trips the Daily Report's 120-column clamp
 * (silently hiding the start of the year) and is unusable to scroll even
 * where it fits. Tiers: ≤100 days day, ≤180 week, wider month. The day tier
 * is deliberately above 90 so the 90d preset keeps the daily default it has
 * always had (it never trips the clamp) — only ranges that genuinely can't
 * render day-by-day get moved. An explicit `g` param always wins — this is
 * only the fallback.
 */
export function defaultGranularityForSpan(spanDays: number): Granularity {
  if (spanDays <= 100) return 'day'
  if (spanDays <= 180) return 'week'
  return 'month'
}

/** Resolve the page's URL params against `today` (getRequestTodayPHT() at the
 *  call site — passed in so this stays pure/testable). Invalid/missing params
 *  fall back: preset '30d', granularity from the span
 *  (`defaultGranularityForSpan`). Every range ends yesterday: 'month' is
 *  yesterday's calendar month (the whole previous month on the 1st), 'ytd' is
 *  yesterday's year (the whole previous year on 1 January), '30d'/'90d' are the
 *  N days ending yesterday. A custom `to` of today or later is clamped to
 *  yesterday (`todayClamped`), and `from` with it when the clamp would invert
 *  the range; custom ranges given with from > to fall back to '30d'. */
export function resolveStatsRange(
  params: { range?: string; from?: string; to?: string; g?: string },
  today: string,
): ResolvedRange {
  let preset: RangePreset =
    params.range === 'month' || params.range === '90d' || params.range === 'ytd' ||
    params.range === 'custom' ? params.range : '30d'

  const yesterday = addDays(today, -1)
  let from: string
  let to: string = yesterday
  let todayClamped = false
  if (preset === 'custom') {
    const f = params.from && isValidDay(params.from) ? params.from : null
    const t = params.to && isValidDay(params.to) ? params.to : null
    if (f && t && f <= t) {
      from = f
      if (t > yesterday) {
        to = yesterday
        todayClamped = true
        // The clamp can leave `from` past `to` (from = today, or a range wholly
        // in the future) — pull it back too rather than invert the range.
        if (from > to) from = to
      } else {
        to = t
      }
    } else {
      preset = '30d'
      from = addDays(yesterday, -29)
    }
  } else if (preset === 'month') {
    from = `${yesterday.slice(0, 7)}-01`
  } else if (preset === 'ytd') {
    from = `${yesterday.slice(0, 4)}-01-01`
  } else if (preset === '90d') {
    from = addDays(yesterday, -89)
  } else {
    from = addDays(yesterday, -29)
  }

  const spanDays =
    Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1
  const defaultGranularity = defaultGranularityForSpan(spanDays)
  const granularity: Granularity =
    params.g === 'day' || params.g === 'week' || params.g === 'month'
      ? params.g
      : defaultGranularity
  return {
    preset, from, to, granularity, defaultGranularity,
    prevTo: addDays(from, -1),
    prevFrom: addDays(from, -spanDays),
    today, yesterday, todayClamped,
  }
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const PRESET_SUMMARY: Record<Exclude<RangePreset, 'custom'>, string> = {
  month: 'This month',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  ytd: 'Year to date',
}

/** "1 Oct" (or "1 Oct 2025" with `year`) from a 'YYYY-MM-DD' key — day first, sliced not parsed, so
 *  there is no clock, no locale and no `Date` in it. */
function dayMonthLabel(day: string, year: boolean): string {
  const month = SHORT_MONTHS[Number(day.slice(5, 7)) - 1]
  if (!month) return day
  return `${Number(day.slice(8, 10))} ${month}${year ? ` ${day.slice(0, 4)}` : ''}`
}

/** The one-line summary the phone filter bar shows while its controls are collapsed (U10):
 *  "Last 30 days · Day", "This month · Day", "1 Oct – 3 Nov · Week". A custom range prints its
 *  (clamped) dates day-first; the year is added only when the range is not wholly in the
 *  server-resolved current year (`range.today`), so the common label stays short and an old or
 *  year-straddling range is never ambiguous. A string context, so plain text — the on-screen
 *  caption beside the date inputs is the `PhtDate` one. */
export function rangeSummaryLabel(
  range: Pick<ResolvedRange, 'preset' | 'from' | 'to' | 'granularity' | 'today'>,
): string {
  const granularity = range.granularity.charAt(0).toUpperCase() + range.granularity.slice(1)
  let span: string
  if (range.preset !== 'custom') {
    span = PRESET_SUMMARY[range.preset]
  } else {
    const fromYear = range.from.slice(0, 4)
    const toYear = range.to.slice(0, 4)
    const straddles = fromYear !== toYear
    const inCurrentYear = !straddles && toYear === range.today.slice(0, 4)
    if (range.from === range.to) {
      span = dayMonthLabel(range.to, !inCurrentYear)
    } else if (straddles) {
      span = `${dayMonthLabel(range.from, true)} – ${dayMonthLabel(range.to, true)}`
    } else {
      span = `${dayMonthLabel(range.from, false)} – ${dayMonthLabel(range.to, !inCurrentYear)}`
    }
  }
  return `${span} · ${granularity}`
}
