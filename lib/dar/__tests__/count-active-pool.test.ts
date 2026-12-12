import { describe, it, expect } from 'vitest'
import { countActivePool } from '../count-active-pool'
import type { RosterPost } from '../build-roster'

const mkPost = (overrides: Partial<RosterPost> = {}): RosterPost => ({
  id: 'p1',
  post_code: 'P1',
  post_name: 'Post 1',
  shift_filter: 'BOTH',
  command_role: null,
  days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
  post_type: 'permanent',
  area_id: null,
  area_name: null,
  area_sort: null,
  area_color: null,
  ds_start: null,
  ds_end: null,
  ns_start: null,
  ns_end: null,
  ...overrides,
})

describe('countActivePool', () => {
  it('counts permanent + temporary for matching DOW and shift', () => {
    const posts = [
      mkPost({ id: 'p1' }),
      mkPost({ id: 'p2', post_type: 'temporary' }),
    ]
    expect(countActivePool(posts, 'monday', 'DS')).toEqual({ permanent: 1, temporary: 1 })
  })

  it('excludes posts inactive on the requested DOW', () => {
    const posts = [mkPost({ days_active: ['saturday', 'sunday'] })]
    expect(countActivePool(posts, 'monday', 'DS')).toEqual({ permanent: 0, temporary: 0 })
  })

  it('honors shift_filter DS — only counts on day shift', () => {
    const posts = [mkPost({ shift_filter: 'DS' })]
    expect(countActivePool(posts, 'monday', 'NS')).toEqual({ permanent: 0, temporary: 0 })
    expect(countActivePool(posts, 'monday', 'DS')).toEqual({ permanent: 1, temporary: 0 })
  })

  it('honors shift_filter NS — only counts on night shift', () => {
    const posts = [mkPost({ shift_filter: 'NS' })]
    expect(countActivePool(posts, 'monday', 'DS')).toEqual({ permanent: 0, temporary: 0 })
    expect(countActivePool(posts, 'monday', 'NS')).toEqual({ permanent: 1, temporary: 0 })
  })

  it('treats null shift_filter same as BOTH', () => {
    const posts = [mkPost({ shift_filter: null })]
    expect(countActivePool(posts, 'monday', 'DS')).toEqual({ permanent: 1, temporary: 0 })
    expect(countActivePool(posts, 'monday', 'NS')).toEqual({ permanent: 1, temporary: 0 })
  })

  it('handles empty pool', () => {
    expect(countActivePool([], 'monday', 'DS')).toEqual({ permanent: 0, temporary: 0 })
  })

  it('handles posts with empty days_active', () => {
    const posts = [mkPost({ days_active: [] })]
    expect(countActivePool(posts, 'monday', 'DS')).toEqual({ permanent: 0, temporary: 0 })
  })
})
