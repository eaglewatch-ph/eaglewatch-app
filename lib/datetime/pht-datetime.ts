// A date AND a time in ONE string, printed identically by Node (the server render) and
// every browser. Safari (WebKit) joins the date and time halves of a single Intl call with
// " at " ("Oct 4, 2026 at 8:05 PM") where Node prints ", " ("Oct 4, 2026, 8:05 PM"), so a
// client component that formats both in one toLocaleString / Intl.DateTimeFormat call
// renders different text on the server and on an iPhone → React hydration error 418 on
// iOS only. Formatting the two halves separately is identical in every engine; the joiner
// is ours, equal to what Node printed for that shape, so server output is unchanged.
//
// Use: formatPhtDateTime(value, '<preset>'[, { hour12, timeZone, fallback }]). null /
// undefined / '' print `fallback` (default '—'). Enforced by
// `npm run lint:datetime-join`; Safari parity: `npm run test:webkit-datetime`.
// Spec: docs/superpowers/specs/2026-10-05-webkit-datetime-join-design.md
//
// ZERO IMPORTS — scripts/webkit-datetime-parity.mjs loads this file standalone into a
// browser page (lib/datetime/__tests__/pht-datetime.test.ts enforces it).
// lib/datetime/pht.ts may import this file; never the reverse.
//
// The split calls below carry `datetime-join-ok` because they ARE the fix: each is
// date-only or time-only by construction (PHT_DATETIME_PRESETS keeps the fields apart).

export type PhtDateTimePreset =
  | 'medium' | 'mediumSeconds' | 'mediumZone' | 'monthDay' | 'weekdayMedium'
  | 'short' | 'long' | 'weekdayLong' | 'numeric'

export type PhtDateTimeOptions = {
  hour12?: boolean
  timeZone?: 'Asia/Manila' | 'UTC'
  /** Printed for null / undefined / '' (default '—'). Not for an invalid date ("Invalid Date"). */
  fallback?: string
}

type PresetParts = {
  /** date fields only (or { dateStyle }) */
  date: Intl.DateTimeFormatOptions
  /** time fields only (or { timeStyle }), incl. timeZoneName where needed */
  time: Intl.DateTimeFormatOptions
  joiner: ', ' | ' at '
}

/** Example outputs for Sun 2026-10-04 20:05:09 PHT in the comments. */
export const PHT_DATETIME_PRESETS: Readonly<Record<PhtDateTimePreset, Readonly<PresetParts>>> = {
  // Oct 4, 2026, 8:05 PM
  medium: { date: { year: 'numeric', month: 'short', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit' }, joiner: ', ' },
  // Oct 4, 2026, 8:05:09 PM
  mediumSeconds: { date: { year: 'numeric', month: 'short', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit', second: '2-digit' }, joiner: ', ' },
  // Oct 4, 2026, 8:05 PM GMT+8
  mediumZone: { date: { year: 'numeric', month: 'short', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }, joiner: ', ' },
  // Oct 4, 8:05 PM
  monthDay: { date: { month: 'short', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit' }, joiner: ', ' },
  // Sun, Oct 4, 2026, 8:05 PM
  weekdayMedium: { date: { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit' }, joiner: ', ' },
  // 10/4/26, 8:05 PM
  short: { date: { dateStyle: 'short' }, time: { timeStyle: 'short' }, joiner: ', ' },
  // October 4, 2026 at 8:05 PM  (Node itself prints " at " for long/full)
  long: { date: { year: 'numeric', month: 'long', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit' }, joiner: ' at ' },
  // Sun, October 4, 2026 at 8:05 PM
  weekdayLong: { date: { weekday: 'short', year: 'numeric', month: 'long', day: 'numeric' }, time: { hour: 'numeric', minute: '2-digit' }, joiner: ' at ' },
  // 10/4/2026, 8:05:09 PM  (the default toLocaleString output)
  numeric: { date: {}, time: {}, joiner: ', ' },
}
// (Not Object.freeze: it widens the option literals to `string` and breaks the
// Intl.DateTimeFormatOptions typing. Readonly is enforced at the type level.)

/**
 * `new Date(value)`, except that a string whose leading YYYY-MM-DD names a day that does not exist (2026-02-30,
 * 2025-02-29, 2026-04-31, month 13…) is Invalid Date. V8 (Node, Chrome) rolls such a day over to the next month;
 * JavaScriptCore (every iPhone) returns Invalid Date — so the server and a phone would print different text
 * (hydration error 418, or a wrong date). Every other string is parsed exactly as `new Date(value)` does today; a Date or
 * number is passed through. Zero imports on purpose (this file is transpiled into a browser script by the parity job).
 */
export function parsePhtInstant(value: Date | number | string): Date {
  if (typeof value === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
    if (m) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
      // setUTCFullYear (not Date.UTC): Date.UTC maps years 0–99 to 1900–1999.
      const t = new Date(0)
      t.setUTCFullYear(y, mo - 1, d)
      if (mo < 1 || mo > 12 || t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return new Date(Number.NaN)
    }
  }
  return new Date(value)
}

const LOCALE = 'en-PH'
const ODD_SPACES = /[\u202f\u00a0]/g
const norm = (s: string) => s.replace(ODD_SPACES, ' ')

/**
 * `value`: a Date, an epoch-ms number, or an OFFSET-BEARING ISO instant ("…Z" / "…+08:00").
 * null / undefined / '' print `fallback` (default '—'); epoch 0 is a real instant.
 * Any other invalid value prints "Invalid Date" (once).
 */
export function formatPhtDateTime(
  value: Date | number | string | null | undefined,
  preset: PhtDateTimePreset,
  opts?: PhtDateTimeOptions,
): string {
  if (value === null || value === undefined || value === '') return opts?.fallback ?? '—'
  const d = value instanceof Date ? value : parsePhtInstant(value)
  if (Number.isNaN(d.getTime())) return 'Invalid Date'
  const p = PHT_DATETIME_PRESETS[preset]
  const timeZone = opts?.timeZone ?? 'Asia/Manila'
  const hour12 = opts?.hour12 ?? true
  // datetime-join-ok: date-only half of a preset (the fix itself)
  const datePart = d.toLocaleDateString(LOCALE, { ...p.date, timeZone })
  // datetime-join-ok: time-only half of a preset (the fix itself)
  const timePart = d.toLocaleTimeString(LOCALE, { ...p.time, timeZone, hour12 })
  return norm(datePart) + p.joiner + norm(timePart)
}
