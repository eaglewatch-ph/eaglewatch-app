// lib/store-shifts/date-range.ts
//
// Start/end range for the store-shifts Dashboard (spec §6). Pure: "today" and
// the client's first snapshot date are always passed in — the server reads
// them via getRequestTodayPHT() / loadEarliestSnapshotDate(), and a client
// component receives them as props (never reads the clock).
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'

export const DEFAULT_RANGE_DAYS = 30
export type RangePreset = '7d' | '30d' | '90d' | 'all'
export const RANGE_PRESETS: { key: RangePreset; label: string; days: number | null }[] = [
  { key: '7d', label: '7d', days: 7 },
  { key: '30d', label: '30d', days: 30 },
  { key: '90d', label: '90d', days: 90 },
  { key: 'all', label: 'All', days: null },
]

export interface RangeBounds { earliest: string | null; today: string }
export interface NormalizedRange {
  from: string
  to: string
  /** a param the user supplied was invalid, swapped or clamped */
  adjusted: boolean
  /** `from` was pulled forward to the first snapshot date */
  clampedToEarliest: boolean
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/

export function isIsoDate(s: string | null | undefined): s is string {
  if (typeof s !== 'string' || !ISO_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export function defaultRange(today: string): { from: string; to: string } {
  return { from: addDaysPHT(today, -(DEFAULT_RANGE_DAYS - 1)), to: today }
}

const minDate = (a: string, b: string) => (a < b ? a : b)
const maxDate = (a: string, b: string) => (a > b ? a : b)

export function normalizeRange(
  rawFrom: string | null | undefined,
  rawTo: string | null | undefined,
  { earliest, today }: RangeBounds,
): NormalizedRange {
  const def = defaultRange(today)
  const fromGiven = rawFrom != null && rawFrom !== ''
  const toGiven = rawTo != null && rawTo !== ''
  // 1. invalid / missing endpoint → that endpoint's default
  let from = isIsoDate(rawFrom) ? rawFrom : def.from
  let to = isIsoDate(rawTo) ? rawTo : def.to
  // 2. swap an inverted request
  if (from > to) [from, to] = [to, from]
  // 5. no history at all → today only (live point)
  if (earliest === null) {
    return {
      from: today, to: today,
      adjusted: (fromGiven && rawFrom !== today) || (toGiven && rawTo !== today),
      clampedToEarliest: false,
    }
  }
  // 3. clamp BOTH ends into [earliest, today]
  const lo = minDate(earliest, today)
  const clampedFrom = minDate(maxDate(from, lo), today)
  const clampedTo = minDate(maxDate(to, lo), today)
  // 4. after clamping both, ordering holds (a future range → [today, today],
  //    a pre-history range → [earliest, earliest])
  const out = { from: clampedFrom, to: clampedTo }
  return {
    ...out,
    adjusted: (fromGiven && out.from !== rawFrom) || (toGiven && out.to !== rawTo),
    clampedToEarliest: from < lo && out.from === lo,
  }
}

export function presetRange(p: RangePreset, { earliest, today }: RangeBounds): { from: string; to: string } {
  const lo = earliest ?? today
  const preset = RANGE_PRESETS.find((x) => x.key === p)!
  const from = preset.days == null ? lo : maxDate(addDaysPHT(today, -(preset.days - 1)), lo)
  return { from: minDate(from, today), to: today }
}

export function matchingPreset(r: { from: string; to: string }, b: RangeBounds): RangePreset | null {
  // With a short history every preset clamps to the same window; the untouched
  // default view must keep reading as "30d", not the first-listed "7d".
  const eff = normalizeRange(undefined, undefined, b)
  if (r.from === eff.from && r.to === eff.to) return '30d'
  for (const p of RANGE_PRESETS) {
    const pr = presetRange(p.key, b)
    if (pr.from === r.from && pr.to === r.to) return p.key
  }
  return null
}

/** Write the range into a query. The effective default (last 30 days, clamped
 *  to the first snapshot) writes nothing. */
export function applyRangeParams(sp: URLSearchParams, r: { from: string; to: string }, b: RangeBounds): void {
  const def = normalizeRange(undefined, undefined, b)
  if (r.from === def.from && r.to === def.to) { sp.delete('from'); sp.delete('to'); return }
  sp.set('from', r.from)
  sp.set('to', r.to)
}

/** URL key for the "IDOF authorization as of" date — SERVER-READ (the loader recomputes the authorized figures for it). */
export const AS_OF_PARAM = 'asof'

export interface NormalizedAsOf {
  date: string
  isToday: boolean
  /** the param was invalid (or a repeated key) or in the future, and was replaced by today */
  adjusted: boolean
}

/** The "authorized as of" date. Missing → today; invalid / future → today (flagged); any past date is accepted —
 *  before a store's first IDOF entry its authorized figures are simply 0, so there is no lower bound. */
export function normalizeAsOf(raw: string | string[] | null | undefined, today: string): NormalizedAsOf {
  // A one-element array is a single value (URLSearchParams.getAll); two or more is a repeated key → invalid.
  const v = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : raw.length === 0 ? null : raw) : raw
  if (v == null || v === '') return { date: today, isToday: true, adjusted: false }
  if (Array.isArray(v) || !isIsoDate(v) || v > today) return { date: today, isToday: true, adjusted: true }
  return { date: v, isToday: v === today, adjusted: false }
}

/** The PDF routes' reading of ?asof — getAll, so a repeated key normalizes exactly as on the page. */
export function asOfFromSearchParams(sp: URLSearchParams, today: string): NormalizedAsOf {
  return normalizeAsOf(sp.getAll(AS_OF_PARAM), today)
}

export function enumerateDates(from: string, to: string): string[] {
  const n = diffDaysPHT(from, to)
  if (n < 0) return []
  return Array.from({ length: n + 1 }, (_, i) => addDaysPHT(from, i))
}

const fmt = (date: string, withYear: boolean) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'Asia/Manila',
  })

/** "Oct 4" — noon-anchored, so the calendar day is stable in any host zone. */
export function formatShortDatePHT(date: string): string {
  return fmt(date, false)
}

/** "Sep 5 – Oct 5, 2026"; both years when they differ. */
export function formatRangeLabel(from: string, to: string): string {
  if (from === to) return fmt(to, true)
  const sameYear = from.slice(0, 4) === to.slice(0, 4)
  return `${fmt(from, !sameYear)} – ${fmt(to, true)}`
}

/** "Sep 1, 2026" — a single as-of date in labels (the one source for that text). */
export function authDateLabel(asOf: string): string {
  return formatRangeLabel(asOf, asOf)
}
