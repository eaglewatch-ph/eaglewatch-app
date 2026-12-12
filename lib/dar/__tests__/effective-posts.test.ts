import { describe, it, expect } from 'vitest';
import {
  historicalPostIds,
  effectivePostsForDate,
  hasHistoricalEntryForShift,
  postBelongsOnShift,
  historicalShiftsForDate,
} from '../effective-posts';

describe('historicalPostIds', () => {
  it('includes an inactive post that has an entry for the date', () => {
    const posts = [{ id: 'p1', is_active: false }];
    const entries = [{ post_id: 'p1', shift: 'DS' }];
    expect(historicalPostIds(posts, entries)).toEqual(new Set(['p1']));
  });

  it('excludes an inactive post with no entry for the date', () => {
    const posts = [{ id: 'p1', is_active: false }];
    expect(historicalPostIds(posts, [])).toEqual(new Set());
  });

  it('never includes an active post, even with no entry', () => {
    const posts = [{ id: 'p1', is_active: true }];
    expect(historicalPostIds(posts, [])).toEqual(new Set());
  });
});

describe('effectivePostsForDate', () => {
  const active = { id: 'active-1', is_active: true };
  const historicalWithEntry = { id: 'hist-1', is_active: false };
  const historicalNoEntry = { id: 'hist-2', is_active: false };

  it('keeps every active post plus only the inactive posts with an entry', () => {
    const result = effectivePostsForDate(
      [active, historicalWithEntry, historicalNoEntry],
      [{ post_id: 'hist-1', shift: 'DS' }],
    );
    expect(result.map((p) => p.id).sort()).toEqual(['active-1', 'hist-1']);
  });

  it('returns just the active posts when nothing was filed', () => {
    const result = effectivePostsForDate([active, historicalNoEntry], []);
    expect(result).toEqual([active]);
  });
});

describe('hasHistoricalEntryForShift', () => {
  const entries = [{ post_id: 'p1', shift: 'DS' }];

  it('true for the exact (post, shift) that has an entry', () => {
    expect(hasHistoricalEntryForShift(entries, 'p1', 'DS')).toBe(true);
  });

  it('false for the other shift of the same post', () => {
    expect(hasHistoricalEntryForShift(entries, 'p1', 'NS')).toBe(false);
  });

  it('false for a post with no entry at all', () => {
    expect(hasHistoricalEntryForShift(entries, 'p2', 'DS')).toBe(false);
  });
});

describe('postBelongsOnShift', () => {
  it('active post: gated by its current shift_filter, as always', () => {
    const post = { id: 'p1', is_active: true, shift_filter: 'DS' as const };
    expect(postBelongsOnShift(post, 'DS', [])).toBe(true);
    expect(postBelongsOnShift(post, 'NS', [])).toBe(false);
  });

  it('active BOTH/null post belongs on both shifts', () => {
    expect(postBelongsOnShift({ id: 'p1', is_active: true, shift_filter: 'BOTH' }, 'NS', [])).toBe(true);
    expect(postBelongsOnShift({ id: 'p1', is_active: true, shift_filter: null }, 'NS', [])).toBe(true);
  });

  // The bug this guards: a historical post's CURRENT shift_filter must never
  // gate its historical row — it was reconfigured (or deactivated) AFTER the
  // shift it actually filed under.
  it('historical post: the current shift_filter is ignored — only the filed entry matters', () => {
    const post = { id: 'p1', is_active: false, shift_filter: 'DS' as const };
    const entries = [{ post_id: 'p1', shift: 'NS' as const }];
    expect(postBelongsOnShift(post, 'NS', entries)).toBe(true);
    expect(postBelongsOnShift(post, 'DS', entries)).toBe(false);
  });

  it('historical post with no entry for either shift belongs on neither', () => {
    const post = { id: 'p1', is_active: false, shift_filter: 'BOTH' as const };
    expect(postBelongsOnShift(post, 'DS', [])).toBe(false);
    expect(postBelongsOnShift(post, 'NS', [])).toBe(false);
  });
});

describe('historicalShiftsForDate', () => {
  it('returns only the shift(s) with a filed entry, regardless of shift_filter', () => {
    const entries = [{ post_id: 'p1', shift: 'NS' as const }];
    expect(historicalShiftsForDate(entries, 'p1')).toEqual(['NS']);
  });

  it('returns both shifts when both were filed', () => {
    const entries = [{ post_id: 'p1', shift: 'DS' as const }, { post_id: 'p1', shift: 'NS' as const }];
    expect(historicalShiftsForDate(entries, 'p1')).toEqual(['DS', 'NS']);
  });

  it('returns empty for a post with nothing filed', () => {
    expect(historicalShiftsForDate([], 'p1')).toEqual([]);
  });
});
