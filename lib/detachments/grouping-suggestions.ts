// Loader for the "Suggested main / sub groupings" card: the matcher's candidate pairs (parent-matcher.ts) minus the
// ones an admin marked "Not a pair". A dismissal hides a pair only while BOTH current names equal the stored ones
// (the same rule as the duplicate-stores card's splitPairs), so a rename re-surfaces it. Throws on any read error;
// the caller decides how to degrade (the list page hides the card).

import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { findParentPairs, type ParentCandidate, type SuggestedPair } from './parent-matcher'

export type GroupingDismissalRow = {
  main_id: string
  sub_id: string
  main_name: string
  sub_name: string
  note: string | null
  dismissed_at: string
}

export type DismissedPair = SuggestedPair & { dismissedAt: string; note: string | null }
export type GroupingSuggestions = { pairs: SuggestedPair[]; dismissed: DismissedPair[] }

/** PURE: split the matcher's pairs into open vs dismissed (names unchanged). A dismissal for a pair the matcher no
 *  longer suggests (linked meanwhile, terminated, renamed out of the pattern) is dropped. */
export function splitSuggestions(pairs: readonly SuggestedPair[], dismissals: readonly GroupingDismissalRow[]): GroupingSuggestions {
  const byKey = new Map(dismissals.map((d) => [`${d.main_id}|${d.sub_id}`, d]))
  const open: SuggestedPair[] = []
  const dismissed: DismissedPair[] = []
  for (const p of pairs) {
    const d = byKey.get(`${p.mainId}|${p.subId}`)
    if (d && d.main_name === p.mainName && d.sub_name === p.subName) {
      dismissed.push({ ...p, dismissedAt: d.dismissed_at, note: d.note })
    } else {
      open.push(p)
    }
  }
  return { pairs: open, dismissed }
}

/** PURE: the sub ids the matcher (findParentPairs) pairs with `main` among `candidates`, minus pairs an admin
 *  dismissed (same rule as the Suggested groupings card, so the tag and the card never disagree). */
export function suggestedSubIds(
  main: ParentCandidate, candidates: readonly ParentCandidate[], dismissals: readonly GroupingDismissalRow[], today: string,
): Set<string> {
  const pairs = findParentPairs([main, ...candidates], today).filter((p) => p.mainId === main.id)
  return new Set(splitSuggestions(pairs, dismissals).pairs.map((p) => p.subId))
}

export async function loadGroupingSuggestions(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  today: string,
): Promise<GroupingSuggestions> {
  // Paged (fetchAllRows, unique id tiebreak): one read is capped at 1,000 rows and the fleet is ~640 detachments today.
  // Only live statuses are read: the matcher drops everything else, and `today` then drops the expired ones.
  const [rows, dismissals] = await Promise.all([
    fetchAllRows<ParentCandidate>(() =>
      supabase.from('detachments')
        .select('id, name, client_id, area, status, end_date, parent_detachment_id, is_main_office')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES]),
    ),
    fetchAllRows<GroupingDismissalRow>(
      () => supabase.from('detachment_grouping_dismissals')
        .select('main_id, sub_id, main_name, sub_name, note, dismissed_at'),
      1000,
      { tiebreak: ['main_id', 'sub_id'] },
    ),
  ])
  return splitSuggestions(findParentPairs(rows, today), dismissals)
}
