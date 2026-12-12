import { describe, it, expect } from 'vitest'
import { rangeBetween } from './row-selection'

const ids = ['a', 'b', 'c', 'd', 'e']

describe('rangeBetween', () => {
  it('returns the inclusive slice (anchor before target)', () => {
    expect(rangeBetween(ids, 'b', 'd')).toEqual(['b', 'c', 'd'])
  })
  it('is order-independent (anchor after target)', () => {
    expect(rangeBetween(ids, 'd', 'b')).toEqual(['b', 'c', 'd'])
  })
  it('single element when anchor === target', () => {
    expect(rangeBetween(ids, 'c', 'c')).toEqual(['c'])
  })
  it('falls back to just the target when the anchor is gone', () => {
    expect(rangeBetween(ids, 'z', 'c')).toEqual(['c'])
  })
  it('empty when the target is gone', () => {
    expect(rangeBetween(ids, 'b', 'z')).toEqual([])
  })
})
