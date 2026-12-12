// lib/dar/pht-time.ts
// Helpers for formatting Postgres timestamptz values as PHT (Asia/Manila)
// HH:MM strings and reconstructing timestamptz values from HH:MM + an
// anchor date. All formatting / parsing is timezone-explicit so the
// result is identical on a PHT browser, a UTC Vercel server, and a
// laptop set to any other timezone.

import type { Weekday } from './md-bdo';
import { addDaysPHT } from '@/lib/datetime/pht';
import { MAX_STORABLE_HOURS } from '@/lib/soundoff/hours-range';

const PHT = 'Asia/Manila';

/**
 * Format an ISO timestamp string as the PHT 24-hour HH:MM the user expects.
 * Returns '' for null/undefined input so JSX can render directly.
 */
export function formatPhtTime(iso: string | null | undefined): string {
  if (!iso) return '';
  // A bare time-of-day (scheduled pre-fill, not yet a timestamp) is already in
  // the display format the <input type="time"> wants — pass it through as HH:MM.
  // Postgres `time` columns (detachment duty windows / per-post hours) serialize
  // as 'HH:MM:SS', so accept the optional seconds and truncate.
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(iso)) return iso.slice(0, 5);
  const d = new Date(iso);
  return d.toLocaleTimeString('en-GB', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: PHT,
  });
}

/**
 * Returns the PHT hour (0-23) of an ISO timestamp. Used by the hourly grid
 * to decide which column cells to shade. Independent of the runner's TZ.
 */
export function phtHour(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const hh = new Date(iso).toLocaleString('en-GB', {
    hour: '2-digit', hour12: false, timeZone: PHT,
  });
  // Some locales render this as 'HH', some as 'HH:00'. Parse defensively.
  const n = parseInt(hh.slice(0, 2), 10);
  return Number.isNaN(n) ? null : n;
}

/**
 * Build a PHT timestamptz string from an HH:MM input and a YYYY-MM-DD anchor.
 * Used by the matrix / hourly grid time inputs and the relief-coverage
 * datetime-local input. Anchor is the DAR page's workDate prop — never
 * the prior timestamp (which would drift if the prior was already UTC-misread).
 *
 * Examples:
 *   buildPhtTimestamp('07:30', '2026-05-20') → '2026-05-20T07:30:00+08:00'
 *   buildPhtTimestamp('',      '2026-05-20') → null
 */
export function buildPhtTimestamp(hhmm: string, workDate: string): string | null {
  if (!hhmm) return null;
  return `${workDate}T${hhmm}:00+08:00`;
}

/**
 * Normalize a roster cell's time value for persistence. A scheduled pre-fill
 * is a bare 'HH:MM' string; convert it to a PHT timestamptz anchored on the
 * work date. An already-ISO value (a saved or user-edited time) passes
 * through unchanged. null/'' -> null.
 */
export function normalizeTimeForSave(value: string | null, workDate: string): string | null {
  if (!value) return null;
  // Bare time-of-day (a scheduled pre-fill). Accept both 'HH:MM' and the
  // 'HH:MM:SS' that Postgres `time` columns serialize to, and anchor to the
  // work date as a PHT timestamptz. Already-ISO values pass through unchanged.
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(value)) return buildPhtTimestamp(value.slice(0, 5), workDate);
  return value;
}

const ISO_STRICT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/

/**
 * The canonical UTC ISO string of a strict ISO-8601 timestamp WITH an explicit offset/Z, else null. The WRITTEN calendar value must be
 * real: `new Date()` rolls 2026-02-29 forward to 1 March, which would store a day nobody wrote.
 */
export function canonicalIsoTimestamp(value: string): string | null {
  const m = ISO_STRICT_RE.exec(value)
  if (!m) return null
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number)
  const second = m[6] === undefined ? 0 : Number(m[6])
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return null
  // Day 0 of the next month is the last day of this one (leap years included).
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

/** A bare time-of-day, i.e. a schedule pre-fill rather than a chosen instant. */
const BARE_TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/

/**
 * Normalize a roster cell's time PAIR for persistence.
 *
 * `normalizeTimeForSave` anchors each end to the work date independently, which
 * is right for a day shift and wrong for a night one: the NS window 19:00→07:00
 * then produces `time_out < time_in` on the same calendar date, and
 * `upsert_dtr_from_dar` writes `hours_worked = -12.00` into payroll. Proven live
 * on 2026-09-08 at Inoza Tower — 4 of 11 rows, flagged `is_undertime`, with no
 * `hours_worked` CHECK to catch it. The shift crosses midnight, so a pre-filled
 * end at or before the start belongs to the NEXT calendar day.
 *
 * Only a bare 'HH:MM' end is rolled — that is a schedule pre-fill, which names
 * a time and not a date. A value the supervisor actually picked carries its own
 * date and is left exactly as they set it; `performDarSubmit` refuses a
 * user-entered pair that still ends before it starts rather than guessing.
 */
export function normalizeShiftTimesForSave(
  timeIn: string | null,
  timeOut: string | null,
  workDate: string,
): { timeIn: string | null; timeOut: string | null } {
  const inIso = normalizeTimeForSave(timeIn, workDate)
  let outIso = normalizeTimeForSave(timeOut, workDate)
  if (
    timeOut && BARE_TIME_RE.test(timeOut) && inIso && outIso
    && new Date(outIso).getTime() <= new Date(inIso).getTime()
  ) {
    // `<=` and not `<`: a window whose ends are equal (07:00→07:00) is a
    // 24-hour post, never a zero-hour one.
    outIso = buildPhtTimestamp(timeOut.slice(0, 5), addDaysPHT(workDate, 1))
  }
  return { timeIn: inIso, timeOut: outIso }
}

/**
 * True when a NORMALISED pair still ends at or before it starts — i.e. a pair
 * the user typed dates into themselves, since `normalizeShiftTimesForSave` has
 * already rolled a bare night-shift pre-fill to the next day.
 *
 * `upsert_dtr_from_dar` would turn one into a negative `hours_worked`. Since
 * 20260911180000 the column has a CHECK that refuses it, so leaving this
 * unchecked no longer corrupts payroll — it fails the write with a SQLSTATE
 * instead. Both write paths call this first so the user gets a sentence naming
 * the post rather than a mapped 23514.
 */
export function endsBeforeStart(timeIn: string | null, timeOut: string | null): boolean {
  if (!timeIn || !timeOut) return false
  const a = new Date(timeIn).getTime()
  const b = new Date(timeOut).getTime()
  if (Number.isNaN(a) || Number.isNaN(b)) return false
  return b <= a
}

/**
 * True when a pair cannot be stored: it spans more hours than dtr_entries.hours_worked / hours_rendered (numeric(5,2)) can hold, or a
 * time it carries is not a strict ISO-8601 instant with an offset (a hand-posted value would otherwise skip the span check, or be read
 * differently by PostgreSQL). A time-out typed a month or two off is the
 * usual cause; refuse it by name rather than let the DTR derive hours from it (#2450).
 */
export function exceedsStorableHours(timeIn: string | null, timeOut: string | null): boolean {
  // A bare 'HH:MM' is a schedule pre-fill the server anchors itself; every other value must be a strict ISO instant.
  const ms = (v: string | null): number | null => {
    if (!v || BARE_TIME_RE.test(v)) return null
    const iso = canonicalIsoTimestamp(v)
    return iso === null ? NaN : new Date(iso).getTime()
  }
  const a = ms(timeIn)
  const b = ms(timeOut)
  if ((a !== null && Number.isNaN(a)) || (b !== null && Number.isNaN(b))) return true
  if (a === null || b === null) return false
  return Math.round(((b - a) / 3_600_000) * 100) / 100 > MAX_STORABLE_HOURS
}

/**
 * Build a PHT timestamptz from a <input type="datetime-local"> value
 * (`YYYY-MM-DDTHH:MM`). The browser interprets datetime-local in the user's
 * local TZ, but we always want PHT semantics for the relief-arrival input.
 *
 * Thin alias for the canonical `phtLocalToIso` in `lib/datetime/pht.ts` — kept
 * under its DAR-local name so existing callers keep working. Prefer importing
 * `phtLocalToIso` directly in new code.
 */
export { phtLocalToIso as buildPhtTimestampFromLocal } from '@/lib/datetime/pht';

/**
 * The PHT calendar date today, formatted as YYYY-MM-DD. Used to build
 * "today's DAR" URLs server-side — Vercel servers are UTC so a naive
 * .toISOString().slice(0, 10) is wrong from 16:00 UTC onward (which is
 * 00:00 PHT next day).
 */
export function todayInPht(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: PHT });
}

/**
 * Returns the PHT weekday for an ISO date string ('YYYY-MM-DD'). Anchors on
 * PHT-noon so the answer is identical on a UTC runner, a PHT runner, or any
 * other timezone — mirrors the pattern from md-bdo.ts:weekdayInPHT.
 */
export function phtDow(dateStr: string): Weekday {
  const WEEKDAYS: Weekday[] = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  // Anchor on PHT noon: 12:00 +08:00 = 04:00 UTC same calendar day.
  const d = new Date(`${dateStr}T12:00:00+08:00`);
  return WEEKDAYS[d.getUTCDay()];
}
