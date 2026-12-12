import { describe, it, expect } from 'vitest'
import { partitionEligible, isActiveDetachmentStatus } from '../reassign-eligibility'

describe('partitionEligible', () => {
  it('keeps only submitted ids that are in the eligible set, dedups, preserves submitted order', () => {
    const r = partitionEligible(['b', 'a', 'b', 'x'], new Set(['a', 'b', 'c']))
    expect(r.eligible).toEqual(['b', 'a'])
    expect(r.dropped).toEqual(['x'])
  })

  it('drops everything when nothing overlaps', () => {
    const r = partitionEligible(['x', 'y'], new Set(['a']))
    expect(r.eligible).toEqual([])
    expect(r.dropped).toEqual(['x', 'y'])
  })

  it('handles an empty submission', () => {
    const r = partitionEligible([], new Set(['a']))
    expect(r.eligible).toEqual([])
    expect(r.dropped).toEqual([])
  })
})

describe('isActiveDetachmentStatus', () => {
  it('accepts operational + single_post, rejects terminated/unknown', () => {
    expect(isActiveDetachmentStatus('operational')).toBe(true)
    expect(isActiveDetachmentStatus('single_post')).toBe(true)
    expect(isActiveDetachmentStatus('terminated')).toBe(false)
    expect(isActiveDetachmentStatus(null)).toBe(false)
    expect(isActiveDetachmentStatus('whatever')).toBe(false)
  })
})
