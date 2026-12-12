// lib/experience/reason-filter.ts
// Shared `?reason=` handling for the Lost drill-down: clicking a bar on the
// "Lost by exit reason" chart narrows the Lost table (and its CSV) to that
// reason. Pure + dependency-light so the page and the export route resolve the
// param identically — a drift here would hand the admin a CSV that doesn't match
// the table they exported it from.
import { EXIT_REASON_LABELS } from './constants'

/**
 * Canonicalise a `?reason=` param, or null when absent/unrecognised.
 *
 * Validating against the label map (rather than trusting the string) means a
 * stale or hand-typed param degrades to "no filter" instead of silently
 * rendering an empty table — the same posture as the page's stale
 * `?detachment=` handling.
 */
export function resolveReasonFilter(reason: string | null | undefined): string | null {
  if (!reason) return null
  return Object.prototype.hasOwnProperty.call(EXIT_REASON_LABELS, reason) ? reason : null
}

/** Narrow already-window-scoped lost rows to one exit reason. */
export function filterByReason<T extends { reason: string }>(rows: T[], reason: string | null): T[] {
  return reason ? rows.filter(r => r.reason === reason) : rows
}
