import { describe, expect, it } from 'vitest'
import { resolveSubReasonFilter, filterBySubReason } from './subreason-filter'

describe('resolveSubReasonFilter', () => {
  it('passes through canonical taxonomy values', () => {
    expect(resolveSubReasonFilter('pay')).toBe('pay')
    expect(resolveSubReasonFilter('client_request')).toBe('client_request')
    expect(resolveSubReasonFilter('other')).toBe('other')
  })

  it('degrades unknown / stale / absent values to null (no filter), never an empty table', () => {
    expect(resolveSubReasonFilter('salary')).toBeNull()       // not a canonical key
    expect(resolveSubReasonFilter('Pay / benefits')).toBeNull() // label, not key
    expect(resolveSubReasonFilter('')).toBeNull()
    expect(resolveSubReasonFilter(null)).toBeNull()
    expect(resolveSubReasonFilter(undefined)).toBeNull()
  })

  it('rejects prototype-chain keys (hasOwnProperty guard)', () => {
    expect(resolveSubReasonFilter('toString')).toBeNull()
    expect(resolveSubReasonFilter('constructor')).toBeNull()
  })
})

describe('filterBySubReason', () => {
  const rows = [
    { id: 'a', subReason: 'pay' },
    { id: 'b', subReason: 'distance' },
    { id: 'c', subReason: null },      // not captured
    { id: 'd' },                       // field absent entirely (structural consumers)
  ]

  it('narrows to one sub-reason; uncaptured rows never match', () => {
    expect(filterBySubReason(rows, 'pay').map(r => r.id)).toEqual(['a'])
    expect(filterBySubReason(rows, 'distance').map(r => r.id)).toEqual(['b'])
  })

  it('null filter returns rows unchanged (same array semantics as filterByReason)', () => {
    expect(filterBySubReason(rows, null)).toEqual(rows)
  })

  it('a sub-reason nobody has yields an empty list, not a crash', () => {
    expect(filterBySubReason(rows, 'abroad')).toEqual([])
  })
})
