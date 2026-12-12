// lib/experience/reason-filter.test.ts
import { describe, expect, it } from 'vitest'
import { resolveReasonFilter, filterByReason } from './reason-filter'

describe('resolveReasonFilter', () => {
  it('accepts every canonical exit reason', () => {
    for (const r of ['resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased']) {
      expect(resolveReasonFilter(r)).toBe(r)
    }
  })
  it('treats absent params as no filter', () => {
    expect(resolveReasonFilter(null)).toBeNull()
    expect(resolveReasonFilter(undefined)).toBeNull()
    expect(resolveReasonFilter('')).toBeNull()
  })
  it('degrades an unrecognised reason to no filter rather than an empty table', () => {
    expect(resolveReasonFilter('retired')).toBeNull()
    expect(resolveReasonFilter('Resigned')).toBeNull() // labels are display-only; keys are lower-case
  })
  it('is not fooled by inherited Object properties', () => {
    // A bare `EXIT_REASON_LABELS[reason]` truthiness check would accept these.
    expect(resolveReasonFilter('constructor')).toBeNull()
    expect(resolveReasonFilter('toString')).toBeNull()
  })
})

describe('filterByReason', () => {
  const rows = [
    { reason: 'resigned', id: 'a' },
    { reason: 'dismissed', id: 'b' },
    { reason: 'resigned', id: 'c' },
  ]
  it('returns every row when unfiltered', () => {
    expect(filterByReason(rows, null)).toHaveLength(3)
  })
  it('keeps only the matching reason', () => {
    expect(filterByReason(rows, 'resigned').map(r => r.id)).toEqual(['a', 'c'])
  })
  it('returns nothing for a reason with no rows', () => {
    expect(filterByReason(rows, 'deceased')).toEqual([])
  })
})
