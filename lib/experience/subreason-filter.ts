// lib/experience/subreason-filter.ts
// Shared `?subreason=` handling for the Lost drill-down: clicking a row in the
// "Why they left" sub-reason breakdown narrows the Lost table (and its CSV) to
// that sub-reason. Same posture and shape as reason-filter.ts — pure +
// dependency-light so the page and the export route resolve identically.
import { EXIT_SUB_REASON_LABEL } from '@/lib/movements/labels'

/**
 * Canonicalise a `?subreason=` param, or null when absent/unrecognised.
 * Validated against the taxonomy so a stale or hand-typed param degrades to
 * "no filter" instead of silently rendering an empty table.
 */
export function resolveSubReasonFilter(subreason: string | null | undefined): string | null {
  if (!subreason) return null
  return Object.prototype.hasOwnProperty.call(EXIT_SUB_REASON_LABEL, subreason) ? subreason : null
}

/**
 * Narrow already-window-scoped lost rows to one exit sub-reason. Rows whose
 * sub-reason was never captured (null) never match a filter — the drill comes
 * from a breakdown of CAPTURED exits, so "not captured" is not a bucket here.
 */
export function filterBySubReason<T extends { subReason?: string | null }>(
  rows: T[], subReason: string | null,
): T[] {
  return subReason ? rows.filter(r => r.subReason === subReason) : rows
}
