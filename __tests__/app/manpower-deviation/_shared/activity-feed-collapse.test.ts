// __tests__/app/manpower-deviation/_shared/activity-feed-collapse.test.ts
//
// Note on input ordering: collapseActivityFeed expects audit_log rows in
// newest-first order (matching `ORDER BY created_at DESC` from the SELECT).
// All test data below is structured newest-first so the timestamps decrease
// as you read down the array.

import { describe, it, expect } from 'vitest'
import {
  collapseActivityFeed,
  type RawActivityRow,
} from '@/app/dashboard/admin/manhour/manpower-deviation/_shared/activity-feed-collapse'

function mk(id: string, actor: string, action: string, t: string): RawActivityRow {
  return {
    id, actorId: actor, action,
    resourceType: 'duty_extensions', resourceId: `target-${id}`,
    createdAt: t, actorName: actor, targetLabel: `T${id}`,
  }
}

describe('collapseActivityFeed', () => {
  it('emits individual rows when actions are spaced far apart (>5s)', () => {
    // Newest-first: row "a" is more recent than row "b".
    const rows = [
      mk('a', 'A', 'deviation.extension.review', '2026-05-21T10:00:30Z'),
      mk('b', 'A', 'deviation.extension.review', '2026-05-21T10:00:00Z'),  // 30s earlier
    ]
    const collapsed = collapseActivityFeed(rows)
    expect(collapsed).toHaveLength(2)
    expect(collapsed.every((e) => e.count === 1)).toBe(true)
  })

  it('collapses 5 consecutive same-actor same-action rows within 5s into one', () => {
    // 5 bulk actions at 1s intervals, newest first.
    const rows = [
      mk('5', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:04Z'),
      mk('4', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:03Z'),
      mk('3', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:02Z'),
      mk('2', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:01Z'),
      mk('1', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:00Z'),
    ]
    const collapsed = collapseActivityFeed(rows)
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0].count).toBe(5)
    // The group's createdAt becomes the OLDEST entry it absorbed.
    expect(collapsed[0].createdAt).toBe('2026-05-21T10:00:00Z')
    // For collapsed groups (count > 1) the per-row target label is cleared —
    // the group no longer points to a single target.
    expect(collapsed[0].targetLabel).toBeUndefined()
  })

  it('breaks the group when the same actor switches actions', () => {
    const rows = [
      mk('b', 'A', 'deviation.extension.review',      '2026-05-21T10:00:01Z'),
      mk('a', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:00Z'),
    ]
    const collapsed = collapseActivityFeed(rows)
    expect(collapsed).toHaveLength(2)
  })

  it('breaks the group when a different actor interleaves', () => {
    const rows = [
      mk('b', 'B', 'deviation.extension.bulk_review', '2026-05-21T10:00:01Z'),
      mk('a', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:00Z'),
    ]
    const collapsed = collapseActivityFeed(rows)
    expect(collapsed).toHaveLength(2)
  })

  it('breaks when gap exceeds 5s (sliding window — gap measured from previous row)', () => {
    // Newest-first: c (10:00:10) → b (10:00:04) → a (10:00:00).
    // b-to-a gap is 4s (within window). c-to-b gap is 6s (out of window).
    // So a + b collapse to one group; c stays separate.
    const rows = [
      mk('c', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:10Z'),
      mk('b', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:04Z'),
      mk('a', 'A', 'deviation.extension.bulk_review', '2026-05-21T10:00:00Z'),
    ]
    const collapsed = collapseActivityFeed(rows)
    expect(collapsed).toHaveLength(2)
    expect(collapsed[0].count).toBe(1)   // c stands alone
    expect(collapsed[1].count).toBe(2)   // a + b collapsed
  })

  it('preserves targetLabel for single-row entries', () => {
    const rows = [mk('a', 'A', 'deviation.extension.review', '2026-05-21T10:00:00Z')]
    const collapsed = collapseActivityFeed(rows)
    expect(collapsed[0].count).toBe(1)
    expect(collapsed[0].targetLabel).toBe('Ta')
  })
})
