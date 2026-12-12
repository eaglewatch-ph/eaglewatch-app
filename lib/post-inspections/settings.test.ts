import { describe, it, expect } from 'vitest'
import {
  postMatchesShift,
  coveredPostIds,
  suggestedRequiredChecks,
  validateRoundWindows,
} from './settings'
import type { InspectionQuadrantPost, PoolPost } from './types'

const post = (over: Partial<PoolPost>): PoolPost => ({
  id: 'p1', post_code: 'P1', post_name: 'Post 1',
  shift_filter: 'BOTH', command_role: null, post_type: 'permanent',
  is_active: true, display_order: 10, ...over,
})

describe('postMatchesShift', () => {
  it('matches BOTH and null to either shift', () => {
    expect(postMatchesShift('BOTH', 'DS')).toBe(true)
    expect(postMatchesShift(null, 'NS')).toBe(true)
  })
  it('matches exact shift only', () => {
    expect(postMatchesShift('DS', 'DS')).toBe(true)
    expect(postMatchesShift('DS', 'NS')).toBe(false)
  })
})

describe('coveredPostIds', () => {
  const posts: PoolPost[] = [
    post({ id: 'a', shift_filter: 'DS' }),
    post({ id: 'b', shift_filter: 'NS' }),
    post({ id: 'c', shift_filter: 'BOTH' }),
    post({ id: 'd', shift_filter: 'DS', is_active: false }),
    post({ id: 'e', shift_filter: 'DS' }), // not in any quadrant
  ]
  const membership: InspectionQuadrantPost[] = [
    { quadrant_id: 'q1', post_id: 'a' },
    { quadrant_id: 'q1', post_id: 'b' },
    { quadrant_id: 'q2', post_id: 'c' },
    { quadrant_id: 'q2', post_id: 'd' },
  ]
  it('covers_all = union of quadrant members, filtered by shift + active', () => {
    expect(coveredPostIds({ coversAll: true, quadrantIds: [], shift: 'DS' }, posts, membership).sort())
      .toEqual(['a', 'c'])
  })
  it('specific quadrants only', () => {
    expect(coveredPostIds({ coversAll: false, quadrantIds: ['q1'], shift: 'DS' }, posts, membership))
      .toEqual(['a'])
    expect(coveredPostIds({ coversAll: false, quadrantIds: ['q1'], shift: 'NS' }, posts, membership).sort())
      .toEqual(['b'])
  })
  it('unassigned posts are never covered', () => {
    expect(coveredPostIds({ coversAll: true, quadrantIds: [], shift: 'DS' }, posts, membership))
      .not.toContain('e')
  })
})

describe('suggestedRequiredChecks', () => {
  const posts: PoolPost[] = [
    post({ id: 'sup', shift_filter: 'DS' }), // the supervisory post itself
    post({ id: 'a', shift_filter: 'DS' }),
    post({ id: 'b', shift_filter: 'BOTH' }),
  ]
  const membership: InspectionQuadrantPost[] = [
    { quadrant_id: 'q1', post_id: 'sup' },
    { quadrant_id: 'q1', post_id: 'a' },
    { quadrant_id: 'q1', post_id: 'b' },
  ]
  it('covered posts × rounds, excluding the supervisory post itself', () => {
    expect(suggestedRequiredChecks(
      { coversAll: true, quadrantIds: [], shift: 'DS', supervisoryPostId: 'sup', roundsPerShift: 4 },
      posts, membership,
    )).toBe(8) // (a, b) × 4
  })
  it('zero rounds-safe lower bound', () => {
    expect(suggestedRequiredChecks(
      { coversAll: false, quadrantIds: [], shift: 'DS', supervisoryPostId: 'sup', roundsPerShift: 4 },
      posts, membership,
    )).toBe(0)
  })
})

describe('validateRoundWindows', () => {
  it('accepts non-overlapping same-shift windows', () => {
    expect(validateRoundWindows([
      { shift: 'DS', round_no: 1, start_time: '07:00', end_time: '10:00' },
      { shift: 'DS', round_no: 2, start_time: '10:00', end_time: '13:00' },
    ])).toEqual([])
  })
  it('flags duplicate round numbers per shift', () => {
    const w = validateRoundWindows([
      { shift: 'DS', round_no: 1, start_time: '07:00', end_time: '10:00' },
      { shift: 'DS', round_no: 1, start_time: '10:00', end_time: '13:00' },
    ])
    expect(w.some((m) => m.includes('Round 1'))).toBe(true)
  })
  it('flags overlapping windows in the same shift', () => {
    const w = validateRoundWindows([
      { shift: 'NS', round_no: 1, start_time: '19:00', end_time: '23:00' },
      { shift: 'NS', round_no: 2, start_time: '22:00', end_time: '01:00' },
    ])
    expect(w.length).toBeGreaterThan(0)
  })
  it('handles midnight-crossing windows without false positives', () => {
    expect(validateRoundWindows([
      { shift: 'NS', round_no: 1, start_time: '19:00', end_time: '23:00' },
      { shift: 'NS', round_no: 2, start_time: '23:00', end_time: '03:00' },
      { shift: 'NS', round_no: 3, start_time: '03:00', end_time: '07:00' },
    ])).toEqual([])
  })
  it('flags start == end (zero-length)', () => {
    const w = validateRoundWindows([
      { shift: 'DS', round_no: 1, start_time: '07:00', end_time: '07:00' },
    ])
    expect(w.length).toBeGreaterThan(0)
  })
  it('different shifts never overlap each other', () => {
    expect(validateRoundWindows([
      { shift: 'DS', round_no: 1, start_time: '07:00', end_time: '19:00' },
      { shift: 'NS', round_no: 1, start_time: '07:00', end_time: '19:00' },
    ])).toEqual([])
  })
})
