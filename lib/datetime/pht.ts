// PHT-correct date helpers. Eaglewatch is Asia/Manila (UTC+8, no DST).
// All "today" / date arithmetic in app code should use these — calling
// `new Date()` directly returns UTC and trips off-by-one bugs near midnight
// PHT.

import { formatPhtDateTime, parsePhtInstant } from './pht-datetime'

export function todayPHT(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** PHT calendar date (YYYY-MM-DD) of an instant given as an ISO timestamp.
 *  Adds the fixed +8h offset then slices — tz-safe regardless of host zone. */
export function phtDateOf(iso: string): string {
  return new Date(new Date(iso).getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/**
 * Noon UTC of a "YYYY-MM-DD" calendar date, the same instant on every engine. `new Date(`${date}T12:00:00Z`)`
 * is not: for a day the month lacks (2026-02-30, 2025-02-29, 2026-04-31) V8 (Node — the server render — and
 * Chrome) rolls over to the next month, while JavaScriptCore (every iPhone) returns Invalid Date, whose
 * toISOString() throws RangeError. This keeps V8's answer everywhere — what the server already computes, so
 * no server output changes and an iPhone stops crashing: a strict YYYY-MM-DD with month 01–12 and day 01–31
 * is built from its parts (setUTCFullYear, not Date.UTC, which maps years 0–99 to 1900–1999). Anything else
 * (month 13, day 00 or 32, another shape) returns null and the caller parses it exactly as before.
 * (Display is the other way round: formatDatePHT & co. print "Invalid Date" for such a day on every engine —
 * see parsePhtInstant — because there the iPhone's answer was the one already on screen.)
 */
const STRICT_YMD = /^(\d{4})-(\d{2})-(\d{2})$/
function strictYmdNoonUtc(date: string): Date | null {
  const m = STRICT_YMD.exec(date)
  if (!m) return null
  const mo = Number(m[2]), d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const t = new Date(0)
  t.setUTCFullYear(Number(m[1]), mo - 1, d)
  t.setUTCHours(12, 0, 0, 0)
  return t
}
const ymdNoonUtc = (date: string): Date => strictYmdNoonUtc(date) ?? new Date(`${date}T12:00:00Z`)

export function addDaysPHT(date: string, n: number): string {
  if (!date) return ''
  // Pin to noon UTC so DOW + month are stable regardless of host TZ.
  const dt = ymdNoonUtc(date)
  dt.setUTCDate(dt.getUTCDate() + n)
  return dt.toISOString().slice(0, 10)
}

/** Shift a PHT calendar date ("YYYY-MM-DD") by whole calendar months. A day
 *  the target month lacks overflows forward (Aug 31 − 6 → Mar 3; Date#setUTCMonth
 *  semantics). Noon-UTC anchored (invariant #5) — never host-zone setMonth(). */
export function addMonthsPHT(date: string, n: number): string {
  if (!date) return ''
  const dt = ymdNoonUtc(date)
  dt.setUTCMonth(dt.getUTCMonth() + n)
  return dt.toISOString().slice(0, 10)
}

/** Shift a PHT calendar date ("YYYY-MM-DD") by whole calendar years. Feb 29
 *  rolls to Mar 1 in a non-leap target year (Date#setUTCFullYear semantics).
 *  Noon-UTC anchored (invariant #5). */
export function addYearsPHT(date: string, n: number): string {
  if (!date) return ''
  const dt = ymdNoonUtc(date)
  dt.setUTCFullYear(dt.getUTCFullYear() + n)
  return dt.toISOString().slice(0, 10)
}

/** Whole-day difference between two PHT calendar dates ("YYYY-MM-DD"),
 *  computed as `to - from`. Both operands are noon-UTC anchored so the diff
 *  is stable regardless of host timezone (invariant #5). A later `to` yields
 *  a positive result; an earlier `to` a negative one. */
export function diffDaysPHT(from: string, to: string): number {
  const a = ymdNoonUtc(from).getTime()
  const b = ymdNoonUtc(to).getTime()
  return Math.round((b - a) / 86400000)
}

/** Day of week of a PHT calendar date ("YYYY-MM-DD"): 0 = Sunday .. 6 = Saturday. Noon-UTC anchored, so it is
 *  host-zone-proof and an impossible day (2026-02-30) rolls over exactly as addDaysPHT does. */
export function dayOfWeekPHT(date: string): number {
  return ymdNoonUtc(date).getUTCDay()
}

/** Monday of the ISO (Monday-anchored) week containing a PHT calendar date. A Sunday belongs to the week that
 *  started the Monday 6 days earlier. */
export function mondayOfWeekPHT(date: string): string {
  const dow = dayOfWeekPHT(date)
  return addDaysPHT(date, dow === 0 ? -6 : 1 - dow)
}

/** Widest range eachDayPHT will build (≈10 years). A wider one throws rather than allocating millions of strings. */
export const MAX_EACH_DAY_SPAN = 3660

/** Every PHT calendar date from `from` to `to`, both inclusive; `[]` when `from` > `to`. Both endpoints are
 *  normalised through addDaysPHT(x, 0) first, so an impossible end day (2026-02-30 → 2026-03-02) bounds the
 *  range the way V8's old Date comparison did. An endpoint that is not a real date (garbage, month 13, a year
 *  past 9999 — whose "+010000-…" string sorts before "9999-…" and would loop forever) gives `[]`, as the old
 *  Invalid-Date comparison did. A span over MAX_EACH_DAY_SPAN days throws a RangeError — never truncated. */
export function eachDayPHT(from: string, to: string): string[] {
  if (!from || !to) return []
  let start: string, end: string
  try { start = addDaysPHT(from, 0); end = addDaysPHT(to, 0) } catch { return [] }
  if (!STRICT_YMD.test(start) || !STRICT_YMD.test(end) || start > end) return []
  const span = diffDaysPHT(start, end)
  if (span > MAX_EACH_DAY_SPAN) throw new RangeError(`eachDayPHT: range exceeds ${MAX_EACH_DAY_SPAN} days`)
  // Counted, not string-compared: stepping past 9999-12-31 yields "+010000-…", which sorts before "9999-…".
  const out: string[] = []
  for (let i = 0; i <= span; i++) out.push(addDaysPHT(start, i))
  return out
}

/** A period pair that came from a URL / form param, or null. Both must be strict YYYY-MM-DD real dates (an
 *  impossible day such as 2026-02-30 is rejected), start <= end, and the span at most `maxDays` days apart. The
 *  caller falls back to its default period exactly as if the params were absent. */
export function validPeriodParams(
  start: string | null | undefined,
  end: string | null | undefined,
  maxDays = 366,
): { start: string; end: string } | null {
  if (!start || !end || !STRICT_YMD.test(start) || !STRICT_YMD.test(end)) return null
  try {
    if (addDaysPHT(start, 0) !== start || addDaysPHT(end, 0) !== end) return null // 2026-02-30 and the like
  } catch { return null } // month 13 and the like: toISOString throws on an Invalid Date
  const span = diffDaysPHT(start, end)
  if (!(span >= 0 && span <= maxDays)) return null
  return { start, end }
}

/** Calendar-month bounds for a "YYYY-MM" key: `from` = first day (inclusive),
 *  `to` = first day of the NEXT month (exclusive) — the gte/lt pair for
 *  filtering a date column by month. Noon-UTC anchored (invariant #5). */
export function monthBoundsPHT(month: string): { from: string; to: string } {
  const dt = ymdNoonUtc(`${month}-01`)
  const from = dt.toISOString().slice(0, 10)
  dt.setUTCMonth(dt.getUTCMonth() + 1)
  return { from, to: dt.toISOString().slice(0, 10) }
}

/**
 * Convert a PHT calendar date ("YYYY-MM-DD") to the UTC ISO timestamps for
 * its start (00:00:00 PHT) and end (23:59:59.999 PHT). Use these as the
 * `gte` / `lte` bounds when filtering a `timestamptz` column by a PHT day.
 *
 * The naive `${date}T00:00:00Z` shape treats the PHT date as if it were a
 * UTC date, which slices off the first 8 hours of the PHT day and bleeds
 * 8 hours of the previous PHT day into the bucket.
 */
export function phtDayBoundsUtc(date: string): { gteUtc: string; lteUtc: string } {
  // +08:00 offset puts PHT midnight at UTC 16:00 the prior day, which is
  // exactly what we want for the gte bound.
  // Noon UTC is 20:00 PHT, so PHT midnight is 20 h before it (a 2026-02-30 day rolls over in every engine, as
  // in addDaysPHT). Any other shape keeps its old parse (month 13 still throws RangeError, as it always has).
  const noon = strictYmdNoonUtc(date)
  if (!noon) {
    return {
      gteUtc: new Date(`${date}T00:00:00.000+08:00`).toISOString(),
      lteUtc: new Date(`${date}T23:59:59.999+08:00`).toISOString(),
    }
  }
  const gteMs = noon.getTime() - 20 * 3600 * 1000
  return { gteUtc: new Date(gteMs).toISOString(), lteUtc: new Date(gteMs + 86400000 - 1).toISOString() }
}

// ---------------------------------------------------------------------------
// PHT wall-clock ⇄ instant. The canonical pair for <input type="datetime-local">.
// ---------------------------------------------------------------------------

/** A bare wall-clock with no zone: "YYYY-MM-DDTHH:mm" (seconds/millis optional). */
const PHT_LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/
/** A timestamp that already names its zone — trailing `Z` or `±HH[:mm]`. */
const PHT_ZONED_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)$/i

/**
 * Coerce a zone-bearing timestamp into a shape `new Date()` accepts: Postgres
 * renders a `timestamptz` as `2026-05-06 12:40:00+00` — a space separator and a
 * two-digit offset, neither of which is valid ISO 8601 for the Date parser.
 */
function normalizeZoned(s: string): string {
  return s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
}

/**
 * Convert a datetime-local wall-clock string ("YYYY-MM-DDTHH:mm"), interpreted
 * as PHT (Asia/Manila, UTC+8, no DST), to a UTC ISO instant. **This is the
 * canonical way to store a date+time the user typed into a form.**
 *
 * Do NOT use `new Date(local)` — that interprets the string in the *runtime*
 * zone (UTC on the server during a server action, PHT in the browser), which
 * offsets the recorded instant by 8h on the server. Do NOT post the bare
 * `YYYY-MM-DDTHH:mm` to Postgres either: a `timestamptz` column reads an
 * unlabelled value as UTC, so 8:40 PM PHT lands as 4:40 AM the next day.
 * Anchoring an explicit "+08:00" makes the conversion correct and identical
 * everywhere. The Philippines has had a fixed +08:00 offset since 1945, so a
 * literal offset is safe.
 *
 * **Idempotent.** A value that already names its zone (a `Z`/`±HH:mm` suffix —
 * i.e. a stored `timestamptz`, or a value this helper already converted) is
 * passed through as the same instant rather than shifted again, so applying
 * the conversion twice is a no-op.
 *
 * Returns null for an empty / malformed input so callers can validate.
 */
export function phtLocalToIso(local: string | null | undefined): string | null {
  if (!local) return null
  const s = String(local).trim()
  if (PHT_ZONED_RE.test(s)) {
    const d = new Date(normalizeZoned(s))
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  if (!PHT_LOCAL_RE.test(s)) return null
  // Take HH:mm precision (a datetime-local has no seconds by default).
  const d = new Date(`${s.slice(0, 16)}:00+08:00`)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

/**
 * The inverse of {@link phtLocalToIso}: render a stored instant as the
 * "YYYY-MM-DDTHH:mm" PHT wall-clock an `<input type="datetime-local">` expects.
 *
 * Use this for every edit-form `defaultValue`. Slicing the raw stored string
 * (`iso.slice(0, 16)`) shows the UTC digits, which is 8h off in PHT — and is
 * exactly how a view screen and its edit screen come to disagree.
 *
 * A value that is already a bare wall-clock is returned at minute precision,
 * so the conversion is idempotent. Returns '' for null/malformed input so JSX
 * can render it directly.
 */
export function isoToPhtLocal(iso: string | null | undefined): string {
  if (!iso) return ''
  const s = String(iso).trim()
  if (PHT_LOCAL_RE.test(s)) return s.slice(0, 16)
  const ms = new Date(normalizeZoned(s)).getTime()
  if (Number.isNaN(ms)) return ''
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 16)
}

/**
 * PHT wall-clock as a "YYYY-MM-DDTHH:mm" string suitable for seeding an
 * `<input type="datetime-local">` value: shift the epoch by +8h, render as UTC,
 * slice. The runtime zone is irrelevant because the shifted instant is read via
 * toISOString (always UTC).
 *
 * `nowMs` is REQUIRED (no `= Date.now()` default) — this is client-reachable
 * (imported by dozens of 'use client' modules), and a default that reads the
 * clock is exactly the shape the clock-render guard (`npm run
 * lint:clock-render`) blocks a NEW one of. Callers pass a value they already
 * have: a server-computed prop, a value seeded in an effect (post-mount, so a
 * fresh Date.now() there is fine), or an event-handler Date.now().
 */
export function phtNowLocal(nowMs: number): string {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 16)
}

/**
 * True when an ISO timestamp lands exactly on noon PHT (12:00:00.000) — the
 * synthetic date-anchor the codebase stamps on timestamps that have no real
 * wall-clock time (e.g. an SA-backfilled sound-off: `${workDate}T12:00:00+08:00`,
 * see invariant #5). A genuine filing time from `now()` carries sub-second
 * precision, so it never lands exactly on noon; use this to tell a synthetic
 * date-anchor apart from a real instant (e.g. before doing elapsed-time math
 * that only makes sense on a real filing time).
 */
export function isNoonPhtAnchor(iso: string): boolean {
  const ms = new Date(iso).getTime()
  if (Number.isNaN(ms)) return false
  const timeOfDayMs = (((ms + 8 * 3600 * 1000) % 86400000) + 86400000) % 86400000
  return timeOfDayMs === 12 * 3600 * 1000
}

/**
 * Format an epoch-ms timestamp as PHT time-only (HH:MM).
 * Default 12-hour format; pass hour12=false for 24h.
 */
export function formatPhtTimeMs(ms: number, hour12: boolean = true): string {
  const phtMs = ms + 8 * 3600 * 1000
  return new Date(phtMs).toLocaleTimeString('en-PH', {
    hour: '2-digit', minute: '2-digit', hour12, timeZone: 'UTC',
  })
}

/**
 * Format an ISO timestamp string as PHT time-only (HH:MM).
 * Default 12-hour format.
 */
export function formatPhtTimeIso(iso: string, hour12: boolean = true): string {
  return formatPhtTimeMs(parsePhtInstant(iso).getTime(), hour12)
}

/**
 * Formats a Unix-seconds timestamp as a PHT relative-time string.
 * Returns "just now", "Nm ago", "Nh ago", "yesterday", "Nd ago", or "Nw ago".
 *
 * `nowSec` is REQUIRED (no `= Math.floor(Date.now() / 1000)` default) — this
 * is client-reachable, and a clock-reading default is exactly what
 * `npm run lint:clock-render` blocks. Callers pass a value they already have
 * (a server prop, a post-mount effect read, or an event-handler read).
 */
export function formatPhtRelative(ts: number, nowSec: number): string {
  const deltaSec = nowSec - ts
  if (deltaSec < 60) return 'just now'
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m ago`
  if (deltaSec < 24 * 3600) return `${Math.floor(deltaSec / 3600)}h ago`
  if (deltaSec < 48 * 3600) return 'yesterday'
  if (deltaSec < 7 * 86400) return `${Math.floor(deltaSec / 86400)}d ago`
  return `${Math.floor(deltaSec / (7 * 86400))}w ago`
}

/**
 * Format a YYYY-MM-DD date string as a long PHT calendar date.
 * Uses noon-UTC anchor (invariant #5) so the calendar day is stable
 * regardless of host timezone.
 * Example: "2026-06-06" → "June 6, 2026"
 */
export function formatDatePHT(iso: string): string {
  const d = parsePhtInstant(iso + 'T12:00:00Z')
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

/**
 * Compact PHT calendar date from a YYYY-MM-DD string, noon-UTC anchored like
 * formatDatePHT. Example: "2026-10-09" → "Oct 9"; with { year: true } → "Oct 9, 2026".
 */
export function formatShortDatePHT(iso: string, opts?: { year?: boolean }): string {
  const d = new Date(iso + 'T12:00:00Z')
  return d.toLocaleDateString('en-PH', {
    ...(opts?.year ? { year: 'numeric' as const } : {}),
    month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

/** Format an ISO timestamptz string as a PHT calendar date (e.g. "June 24, 2026").
 *  Pass `{ month: 'short' }` for the compact form (e.g. "Jun 24, 2026") used in
 *  dense worklist rows — defaults to `'long'` so every existing caller's
 *  output stays byte-identical. */
export function formatTimestampDatePHT(iso: string, opts?: { month?: 'short' | 'long' }): string {
  return parsePhtInstant(iso).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: opts?.month ?? 'long', day: 'numeric',
  })
}

/**
 * Format an arbitrary timestamp-like value as a PHT wall-clock string
 * ("MM/DD/YYYY, HH:MM:SS") for a CSV export cell. Non-string input or an
 * unparsable string returns ''. Shared by app/api/export/uir-stats/route.ts
 * and app/api/export/ci-stats/route.ts — was a byte-for-byte copy in both
 * before this move.
 */
export function phtIso(v: unknown): string {
  if (typeof v !== 'string') return ''
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : formatPhtDateTime(d, 'numeric', { hour12: false })
}
