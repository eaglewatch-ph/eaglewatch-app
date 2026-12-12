// lib/dar/effective-posts.ts
//
// A detachment_post has no effective-dating — only `is_active`. Temporary
// posts get deactivated the moment an augmentation ends, and every DAR
// reader used to fetch posts with `.eq('is_active', true)`: the moment that
// happens, every PAST date that has dar_entries filed against the post loses
// the row on screen and in print. The dar_entries / dtr_entries rows survive
// in the DB — they just become unrenderable and unamendable.
//
// This is the ONE place that decides which inactive posts still belong in a
// given detachment+date's roster: only ones with at least one dar_entries
// row on that date ("historical" rows). An inactive post with nothing filed
// for the date stays hidden — there is nothing to preserve, and offering it
// would let someone start a brand-new entry against a post that no longer
// exists operationally.
//
// Every DAR reader must fetch the FULL post list (no `is_active` filter,
// but keep `is_active` in the select) and run it through
// `effectivePostsForDate` before handing it to buildRoster or a print
// builder — never re-derive this filter inline.

export type PostActiveFlag = { id: string; is_active: boolean };
export type EntryPostShiftRef = { post_id: string; shift?: 'DS' | 'NS' | string };

/** The id set of INACTIVE posts that must still render for `entriesForDate`
 *  — each has at least one dar_entries row on that date. Active posts are
 *  always effective; this only answers the historical-row question. */
export function historicalPostIds(
  posts: readonly PostActiveFlag[],
  entriesForDate: readonly EntryPostShiftRef[],
): Set<string> {
  const postIdsWithEntries = new Set(entriesForDate.map((e) => e.post_id));
  const historical = new Set<string>();
  for (const p of posts) {
    if (!p.is_active && postIdsWithEntries.has(p.id)) historical.add(p.id);
  }
  return historical;
}

/** Filters a full posts list (active + inactive) down to the "effective" set
 *  for a detachment+date: every active post, plus any inactive post that has
 *  a dar_entries row on that date. Pass the result to `buildRoster` — it
 *  reads each row's `is_active` to decide shift-generation and
 *  mismatch-counting rules for historical rows. */
export function effectivePostsForDate<T extends PostActiveFlag>(
  posts: readonly T[],
  entriesForDate: readonly EntryPostShiftRef[],
): T[] {
  const historical = historicalPostIds(posts, entriesForDate);
  return posts.filter((p) => p.is_active || historical.has(p.id));
}

/** True when a historical (inactive) post has a dar_entries row for this
 *  exact (post, shift) — used by print builders that lay out DS/NS as
 *  separate write-in rows (the physical sign-in sheet) so a historical post
 *  never offers a blank write-in line for a shift it never actually filed. */
export function hasHistoricalEntryForShift(
  entriesForDate: readonly EntryPostShiftRef[],
  postId: string,
  shift: 'DS' | 'NS',
): boolean {
  return entriesForDate.some((e) => e.post_id === postId && e.shift === shift);
}

/** Whether a post belongs on THIS shift's roster for this date.
 *
 *  Active post: gated by its CURRENT `shift_filter`, as always.
 *
 *  Historical (inactive) post: gated ONLY by whether it actually has a
 *  dar_entries row for this exact shift — its current `shift_filter` is
 *  NEVER consulted. A post's shift_filter can be edited (or the post
 *  deactivated) after the shift it was filed under — e.g. a post filed an NS
 *  entry, was later reconfigured to shift_filter='DS', then deactivated —
 *  and the historical NS row must still render. Gating a historical row by
 *  the current shift_filter would silently drop it exactly like the
 *  is_active filter this module replaced (see the module doc above).
 *
 *  The single source of truth for both buildRoster (lib/dar/build-roster.ts)
 *  and the two physical-print routes — they must never diverge. */
export function postBelongsOnShift(
  post: { id: string; is_active?: boolean; shift_filter: 'DS' | 'NS' | 'BOTH' | null },
  shift: 'DS' | 'NS',
  entriesForDate: readonly EntryPostShiftRef[],
): boolean {
  if (post.is_active === false) {
    return hasHistoricalEntryForShift(entriesForDate, post.id, shift);
  }
  return post.shift_filter === shift || post.shift_filter === 'BOTH' || post.shift_filter === null;
}

/** All shifts a historical (inactive) post has a dar_entries row for on this
 *  date — `postBelongsOnShift` run over both shifts. Used by buildRoster to
 *  decide which shift rows to emit for a historical post without
 *  re-deriving the "current shift_filter never gates a historical row"
 *  rule inline. */
export function historicalShiftsForDate(
  entriesForDate: readonly EntryPostShiftRef[],
  postId: string,
): Array<'DS' | 'NS'> {
  return (['DS', 'NS'] as const).filter((shift) => hasHistoricalEntryForShift(entriesForDate, postId, shift));
}
