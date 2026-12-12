// lib/doc201/month-list-rebuild.ts
// What the "Rebuild the list" button reports (#2048). The result names are the database function's (doc201_rebuild_expired_items); the sentences are fixed
// text, never an error's own words.

export type MonthListRebuildResult = 'rebuilt' | 'not_unavailable' | 'still_mismatch' | 'busy'

export type MonthListRebuildOutcome =
  | { ok: true; result: MonthListRebuildResult }
  | { ok: false; error: string }

export function monthListRebuildText(result: MonthListRebuildResult, monthLabel: string): string {
  switch (result) {
    case 'rebuilt':
      return `The list for ${monthLabel} was rebuilt.`
    case 'not_unavailable':
      return `The list for ${monthLabel} is already saved; nothing was changed.`
    case 'still_mismatch':
      return `The list for ${monthLabel} still does not match the saved totals, so nothing was changed.`
    case 'busy':
      return 'The month-end save is running right now, so nothing was changed. Try again in a few minutes.'
  }
}
