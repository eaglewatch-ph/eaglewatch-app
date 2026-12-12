// lib/accessibility/travel-capture.ts
//
// Capture-side half of the travel-grade feature: the option tables the
// duration picker renders and the canonicalisation applied on every write.
//
// `travel-bands.ts` owns READING a claim (the band table + `parseTravelMinutes`
// over a decade of free text). This module owns WRITING one: from PR2 onward
// every form posts `"NN mins"`, which `parseTravelMinutes` reads back exactly.
// Same columns, no schema change — the legacy parser stays for historical rows.
//
// Pure. No server deps — the picker (`'use client'`) and the server actions
// both import it.

import { parseTravelMinutes, formatMinutes } from './travel-bands'

/**
 * Hours offered by the picker. 12 h caps the control well under the parser's
 * 24 h `MAX_CLAIM_MINUTES` ceiling — anything past 4 h is already grade F, so
 * the extra range exists only so a genuine outlier can still answer honestly.
 */
export const MAX_TRAVEL_HOURS = 12
export const TRAVEL_HOUR_OPTIONS: number[] =
  Array.from({ length: MAX_TRAVEL_HOURS + 1 }, (_, i) => i)

/** Minute granularity. Guards estimate to the nearest 5; finer is false precision. */
export const TRAVEL_MINUTE_STEP = 5
export const TRAVEL_MINUTE_OPTIONS: number[] =
  Array.from({ length: 60 / TRAVEL_MINUTE_STEP }, (_, i) => i * TRAVEL_MINUTE_STEP)

/**
 * One-tap answers covering the overwhelming majority of real claims. Ordered
 * ascending; each maps to a band (15/30 -> A, 45/60 -> B, 90 -> C, 120 -> D,
 * 180/240 -> E) but the picker deliberately never SAYS so — see the component.
 */
export const TRAVEL_QUICK_PICKS: number[] = [15, 30, 45, 60, 90, 120, 180, 240]

/** Total minutes -> the two select positions. Negative/non-finite -> 0h 0m. */
export function splitMinutes(total: number | null | undefined): { hours: number; minutes: number } {
  if (total === null || total === undefined || !Number.isFinite(total) || total <= 0) {
    return { hours: 0, minutes: 0 }
  }
  const whole = Math.round(total)
  return { hours: Math.floor(whole / 60), minutes: whole % 60 }
}

/** The two select positions -> total minutes. Inverse of `splitMinutes`. */
export function joinMinutes(hours: number, minutes: number): number {
  const h = Number.isFinite(hours) && hours > 0 ? Math.floor(hours) : 0
  const m = Number.isFinite(minutes) && minutes > 0 ? Math.floor(minutes) : 0
  return h * 60 + m
}

/**
 * The canonical stored form (spec §Pulled-in scope #2): `"NN mins"`.
 * Empty string for "no answer" so a `required` hidden input blocks the submit.
 */
export function formatCanonicalTravelTime(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return ''
  if (!Number.isFinite(minutes) || minutes <= 0) return ''
  return `${Math.round(minutes)} mins`
}

/**
 * Normalise an arbitrary claim string to the canonical form.
 *
 * Returns null when the text is unparseable — callers keep the raw text in
 * that case (`canonicalizeTravelTime(raw) ?? raw`) rather than destroying a
 * claim they cannot read. Idempotent: canonical input returns itself.
 */
export function canonicalizeTravelTime(raw: string | null | undefined): string | null {
  const minutes = parseTravelMinutes(raw)
  if (minutes === null) return null
  return formatCanonicalTravelTime(minutes) || null
}

/**
 * Human-facing echo of a picked duration ("1h 30m"). Thin alias over
 * `formatMinutes` so the picker doesn't reach across into the band module for
 * one call; keeps the display string identical to the admin table's.
 */
export function describeTravelMinutes(minutes: number | null | undefined): string {
  return formatMinutes(minutes)
}

/**
 * How a STORED claim should read on a display surface (employee profile,
 * accessibility report detail).
 *
 * The columns hold what was typed — `"90 mins"` from the picker, `"0.6"` or
 * `"1:30"` from a decade of free text. Readers want the duration, not the
 * keystrokes, so the parsed value leads. `raw` is echoed back only when it
 * isn't already saying the same thing, which keeps the evidence visible for
 * legacy rows (and for anything the parser can't read at all) without adding
 * noise to the canonical ones.
 */
export function formatTravelClaim(
  raw: string | null | undefined,
): { display: string; original: string | null } {
  const text = (raw ?? '').trim()
  if (text === '') return { display: '', original: null }

  const minutes = parseTravelMinutes(text)
  if (minutes === null) return { display: text, original: null }

  const display = formatMinutes(minutes)
  const canonical = formatCanonicalTravelTime(minutes)
  // "90 mins" -> "1h 30m" needs no footnote; "0.6" -> "36m" does.
  const original = text.toLowerCase() === canonical.toLowerCase() ? null : text
  return { display, original }
}
