// lib/awol/tab-counts.ts
//
// Backlog sizes for the AWOL Notices tab bar, so "how much is waiting on me"
// is answerable without opening each tab.
//
// `head: true` + `count: 'exact'` — these are COUNT queries, not reads. The
// Review tab alone is ~180 rows with four embeds; fetching them a second time
// just to call `.length` would double the section's cost on every navigation
// within it, and the tab bar renders on all six tabs.
//
// Only the two tabs that represent a queue are counted. Addresses / Batch /
// Resolved are worklists you go to deliberately, not backlogs that accumulate
// against you, and a number beside them would read as "6 things to do".

export type AwolTabCounts = {
  /** Unconfirmed candidates — the Review triage queue. `null` = count failed. */
  review: number | null
  /** Confirmed, still-open cases — notices in flight. `null` = count failed. */
  active: number | null
}

export async function getAwolTabCounts(sb: any): Promise<AwolTabCounts> {
  // Both counts are the same two predicates the tabs themselves filter on
  // (see review page.tsx / active/page.tsx) — kept literal rather than shared,
  // because a helper that drifts from the page's own filter would show a
  // number the tab can't reproduce, which is worse than no number.
  const [review, active] = await Promise.all([
    sb.from('awol_cases').select('id', { count: 'exact', head: true })
      .is('closed_at', null).is('confirmed_at', null),
    sb.from('awol_cases').select('id', { count: 'exact', head: true })
      .is('closed_at', null).not('confirmed_at', 'is', null),
  ])

  // A failed count must NOT become a confident "0" over a queue that is
  // actually full — that is the same silent-failure shape as a read whose
  // `.error` nobody checks. `null` means "we don't know", and the tab bar
  // renders no badge at all rather than a wrong one.
  if (review.error) console.error('[awol/tab-counts] review count failed', { error: review.error })
  if (active.error) console.error('[awol/tab-counts] active count failed', { error: active.error })

  return {
    review: review.error ? null : (review.count ?? 0),
    active: active.error ? null : (active.count ?? 0),
  }
}
