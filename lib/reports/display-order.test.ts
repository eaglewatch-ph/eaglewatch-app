import { describe, it, expect } from 'vitest'
import { displayOrder } from './display-order'

describe('displayOrder', () => {
  it('follows the reported order', () => {
    expect(displayOrder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['c', 'a', 'b'])
  })
  it('no report yet → the ids as given', () => {
    expect(displayOrder(['a', 'b'], [])).toEqual(['a', 'b'])
  })
  it('drops ids that left (filter / refresh) and appends new ones in their own order', () => {
    expect(displayOrder(['a', 'c', 'd', 'e'], ['c', 'b', 'a'])).toEqual(['c', 'a', 'd', 'e'])
  })
  it('never duplicates', () => {
    expect(displayOrder(['a', 'b'], ['b', 'b', 'a'])).toEqual(['b', 'a'])
  })
})
