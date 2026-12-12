import { describe, it, expect } from 'vitest'
import {
  isSinglePostDominant,
  singlePostDominantClientIds,
  SINGLE_POST_MIN_COUNT,
} from './single-post-clients'

describe('isSinglePostDominant', () => {
  it('flags a large all-single-post fleet (Planet Sports: 61 sp / 0 op)', () => {
    expect(isSinglePostDominant({ single_post: 61, operational: 0 })).toBe(true)
  })

  it('flags a fleet with a stray operational store (McDonald\'s: 117 sp / 1 op)', () => {
    expect(isSinglePostDominant({ single_post: 117, operational: 1 })).toBe(true)
  })

  it('does NOT flag a mixed client below the dominance threshold (Megaworld: 4 sp / 7 op)', () => {
    expect(isSinglePostDominant({ single_post: 4, operational: 7 })).toBe(false)
  })

  it('does NOT flag a tiny client under the minimum count (British Council: 1 sp / 0 op)', () => {
    expect(isSinglePostDominant({ single_post: 1, operational: 0 })).toBe(false)
  })

  it('does NOT flag a client with no active detachments', () => {
    expect(isSinglePostDominant({ single_post: 0, operational: 0 })).toBe(false)
  })

  it('is exactly at the dominance boundary (80% with the minimum count)', () => {
    // 8 single_post + 2 operational = 80% and >= min count → dominant.
    expect(isSinglePostDominant({ single_post: 8, operational: 2 })).toBe(true)
    // 4 single_post + 1 operational = 80% but below the min count → not dominant.
    expect(isSinglePostDominant({ single_post: 4, operational: 1 })).toBe(false)
    expect(SINGLE_POST_MIN_COUNT).toBe(5)
  })
})

describe('singlePostDominantClientIds', () => {
  it('reduces raw rows to the dominant client IDs and ignores null clients', () => {
    const rows = [
      // Client A — dominant (6 sp / 0 op)
      ...Array.from({ length: 6 }, () => ({ client_id: 'A', status: 'single_post' })),
      // Client B — mixed, not dominant (2 sp / 5 op)
      ...Array.from({ length: 2 }, () => ({ client_id: 'B', status: 'single_post' })),
      ...Array.from({ length: 5 }, () => ({ client_id: 'B', status: 'operational' })),
      // Unassigned rows are skipped
      { client_id: null, status: 'single_post' },
    ]
    expect(singlePostDominantClientIds(rows)).toEqual(['A'])
  })

  it('returns an empty array when nothing qualifies', () => {
    expect(singlePostDominantClientIds([])).toEqual([])
  })
})
