// CI-only formatting on top of lib/uir-stats/format (re-exported so callers import one module).
export { NBSP, fmtInt, fmtPct, fmtHours, fmtDelta, type Delta, type DeltaTone } from '@/lib/uir-stats/format'
import { NBSP, fmtInt } from '@/lib/uir-stats/format'
import type { CritBand, CctvFilter, Stage, Blocker } from './types'

/** Whole-number percent from an already-computed 0–1 ratio (a share, a cumulative
 *  share, a bullet value) — as opposed to fmtPct, which takes a raw num/den pair.
 *  One source for "round(ratio·100) + %" so a card doesn't reimplement it locally. */
export function fmtPctRound(ratio: number): string {
  return `${Math.round(ratio * 100)}${NBSP}%`
}
/** "1 case" / "2 cases". insights.ts already pluralises inline; this is the same
 *  rule for the summary, whose text has a "Copy summary" button and travels. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmtInt(n)} ${n === 1 ? one : many}`
}
export function fmtDays(d: number | null | undefined, decimals = 1): string {
  if (d === null || d === undefined || !Number.isFinite(d)) return '—'
  return `${d.toFixed(decimals)}${NBSP}d`
}
export function fmtMins(m: number | null | undefined): string {
  if (m === null || m === undefined) return '—'
  return m >= 60 ? `${(m / 60).toFixed(1)}${NBSP}h` : `${m}${NBSP}min`
}
/** Single source of truth for the four bands' 1–10 boundaries — critBand() and
 *  any card that needs to sum a per-value histogram into bands (RatingHistogram)
 *  both derive from this, so a boundary change can't update one and miss the other. */
export const BAND_RANGE: Record<CritBand, [number, number]> = { minor: [1, 3], moderate: [4, 6], serious: [7, 8], severe: [9, 10] }
export function critBand(c: number | null | undefined): CritBand | null {
  if (c === null || c === undefined) return null
  return c <= BAND_RANGE.minor[1] ? 'minor' : c <= BAND_RANGE.moderate[1] ? 'moderate' : c <= BAND_RANGE.serious[1] ? 'serious' : 'severe'
}
const BAND_NAME: Record<CritBand, string> = { minor: 'Minor', moderate: 'Moderate', serious: 'Serious', severe: 'Severe' }
/** Derived from BAND_RANGE so a boundary change cannot leave the LABEL stale — the
 *  numbers in the text are the same numbers the histogram slices on. */
export const BAND_LABEL: Record<CritBand, string> = Object.fromEntries(
  (Object.keys(BAND_NAME) as CritBand[]).map((k) => [k, `${BAND_NAME[k]} ${BAND_RANGE[k][0]}–${BAND_RANGE[k][1]}`]),
) as Record<CritBand, string>
export function critBandLabel(b: CritBand): string { return BAND_LABEL[b] }

/**
 * Bucket labels for the three histograms, owned here because each set was written
 * TWICE — once on the chart, once in the drill list behind it — and the two wordings
 * had already diverged ("< 7 days" on the bar, "Under 7 days" in the drawer).
 *
 * They also state which end of each range is OPEN, which neither wording did. That is
 * not cosmetic here, because the two families disagree and always have:
 *
 *   ttr_buckets / age_buckets   `>= 1 and < 3`   half-open on the RIGHT
 *   filing_lag_hist             `> 24 and <= 72` half-open on the LEFT
 *
 * So "1–3 d" meant two different things on two cards of the same dashboard. The labels
 * below are written from the SQL each set is computed by (20260911170000 for TTR and
 * filing lag, ci_stats_now for age) — if a boundary moves, move the label with it.
 */
export const TTR_BUCKET_LABEL = { lt1: '< 1 d', d1_3: '1–<3 d', d3_7: '3–<7 d', d7_14: '7–<14 d', d14_30: '14–<30 d', gt30: '≥ 30 d' } as const
export const AGE_BUCKET_LABEL = { lt7: '< 7 days', d7_14: '7–<14 days', d14_30: '14–<30 days', gt30: '≥ 30 days' } as const
/** Left-open, so every boundary hour belongs to the bucket BELOW it. */
export const FILING_LAG_LABEL = { lt2h: '< 2 h', h2_24: '2–24 h', d1_3: '>1–3 d', d3_7: '>3–7 d', gt7: '> 7 d' } as const


const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** 'D Mon YYYY' from a date-only string, anchored at noon UTC (lint:tz-sanctioned). */
export function shortDate(iso: string, withYear = true): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`)
  return `${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]}${withYear ? ` ${d.getUTCFullYear()}` : ''}`
}
/** Stage pill classes — amber open, emerald resolved, blue emailed (never reused for age). */
export const STAGE_LABEL = { open: 'Open', resolved: 'Resolved, awaiting email', emailed: 'Emailed' } as const
/** The four CCTV filter states, base-cased for a control. The active-filter chip
 *  lowercases it into a phrase ("CCTV form on file"); keep ONE source so a
 *  wording change cannot leave the chip and the dropdown disagreeing. */
export const CCTV_LABEL: Record<CctvFilter, string> = { requested: 'Requested', form: 'Form on file', given: 'Given to police', outstanding: 'Outstanding', no_form: 'Requested, no form' }
/** Case-board / digest blocker copy — moved here (D18c) so a server-context
 *  cron route (`lib/critical-incidents/ops-digest.ts`) can read it without
 *  importing a runtime value out of `CaseBoard.tsx` ('use client'). CaseBoard
 *  re-exports it for its own JSX call sites. */
export const BLOCKER_LABEL: Record<Blocker, string> = {
  no_photos: 'No photos', no_time_spent: 'Time spent missing', time_spent_suspicious: 'Time spent 0–1 min', cctv_form_missing: 'CCTV form missing',
  cctv_not_given: 'CCTV not given', cctv_given_no_form: 'CCTV given, no form', no_site: 'No site',
}
export const STAGE_PILL = { open: 'bg-amber-100 text-amber-900 ring-amber-300', resolved: 'bg-emerald-100 text-emerald-900 ring-emerald-300', emailed: 'bg-blue-100 text-blue-900 ring-blue-300' } as const
export const STAGE_HEX = { open: '#b45309', resolved: '#047857', emailed: '#1d4ed8' } as const
/** Solid, bar-weight stage colours for StatusStack (a stacked bar, not a pill) —
 *  same three stages as STAGE_PILL/STAGE_HEX, just a heavier shade for a filled
 *  segment rather than a pale badge background. */
export const STAGE_BG: Record<Stage, string> = { open: 'bg-amber-600', resolved: 'bg-emerald-700', emailed: 'bg-blue-700' }
/** Age ramp — grey → amber, distinct from the stage colours.
 *
 *  `pastTarget` is REQUIRED rather than derived from `days > target`, and required
 *  rather than optional so a new call site cannot inherit the bug by omission:
 *  `age_days` is rounded to whole days by ci_stats_now and is a DISPLAY value, while
 *  `CiCase.past_target` is computed in SQL from the exact age against the same
 *  `v_resolve_days` the "past target" tile counts. A 14.25-day case rounds to 14, fails
 *  `> 14` and rendered on-target in the row while the tile above it counted it overdue.
 *  `days > 30` stays a real age band (there is no server-side flag for it) — but it can
 *  only fire ABOVE any sane target, so it cannot contradict `pastTarget`. */
export function ageTone(days: number, target: number, pastTarget: boolean): string {
  if (days > 30) return 'text-amber-800 font-semibold'
  if (pastTarget) return 'text-amber-700 font-medium'
  if (days > 7) return 'text-gray-700'
  return 'text-gray-500'
}
