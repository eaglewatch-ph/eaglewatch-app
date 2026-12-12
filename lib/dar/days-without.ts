// Pure display rules for the "Days without DAR" dashboard column (and the hero tile that counts
// the red ones). The number itself comes from SQL (dar_days_without); this file only decides how
// to show it. Severity thresholds live here and nowhere else.

/** Amber from this many days without a DAR. */
export const DAYS_WITHOUT_AMBER = 2
/** Red from this many days without a DAR; the hero tile counts sites at or above it. */
export const DAYS_WITHOUT_RED = 3

/**
 * not_counted: no verdict (out of scope, future date, before the site was enrolled, sub-detachment).
 * cannot_file: the site has no active post yet.
 * counted: the RPC produced a verdict (days_without may still be null for a legacy never-filed site).
 * unavailable: the RPC failed — shown as "?", never as a quiet 0.
 */
export type DaysWithoutState = 'not_counted' | 'cannot_file' | 'counted' | 'unavailable'

export type DaysWithoutFields = {
  days_without: number | null
  days_without_state: DaysWithoutState
  never_filed: boolean
}

export type DaysWithoutTone = 'none' | 'plain' | 'amber' | 'red'

function isCounted(row: DaysWithoutFields): row is DaysWithoutFields & { days_without: number } {
  return row.days_without_state === 'counted' && row.days_without !== null
}

export function daysWithoutTone(row: DaysWithoutFields): DaysWithoutTone {
  if (!isCounted(row)) return 'none'
  if (row.days_without >= DAYS_WITHOUT_RED) return 'red'
  if (row.days_without >= DAYS_WITHOUT_AMBER) return 'amber'
  return 'plain'
}

function dayCount(n: number): string {
  return n === 0 ? '0' : n === 1 ? '1 day' : `${n} days`
}

export function daysWithoutLabel(row: DaysWithoutFields): string {
  switch (row.days_without_state) {
    case 'unavailable':
      return '?'
    case 'cannot_file':
      return "can't file"
    case 'not_counted':
      return '—'
    case 'counted':
      if (row.days_without !== null) {
        return row.never_filed ? `never filed · ${dayCount(row.days_without)}` : dayCount(row.days_without)
      }
      return row.never_filed ? 'never filed' : '—'
  }
}

/** Does this row belong in a "N or more days without a DAR" filter or count? Counted rows only. */
export function meetsDaysWithoutFilter(row: DaysWithoutFields, min: number): boolean {
  return isCounted(row) && row.days_without >= min
}

/** CSV "Days without DAR" cell: the number for a counted row with one, blank otherwise
 *  (the status column says why — "—", "?", "can't file", "never filed"). */
export function daysWithoutCsvNumber(row: DaysWithoutFields): number | '' {
  return row.days_without_state === 'counted' && row.days_without !== null ? row.days_without : ''
}

/** The user-facing warning shown whenever any row's days-without data could not be loaded. */
export const DAYS_WITHOUT_UNAVAILABLE_WARNING = "Days without DAR couldn't be loaded — refresh to try again."
