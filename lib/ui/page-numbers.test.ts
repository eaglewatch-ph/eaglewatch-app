import { describe, expect, it } from 'vitest'
import { pageNumberItems } from './page-numbers'

describe('pageNumberItems', () => {
  it('lists every page up to seven', () => {
    expect(pageNumberItems(1, 1)).toEqual([1])
    expect(pageNumberItems(3, 7)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(pageNumberItems(1, 0)).toEqual([])
  })
  it('ellipsis at the end near the start, at the start near the end, both in the middle (always 7 slots)', () => {
    expect(pageNumberItems(1, 12)).toEqual([1, 2, 3, 4, 5, 'ellipsis-end', 12])
    expect(pageNumberItems(4, 12)).toEqual([1, 2, 3, 4, 5, 'ellipsis-end', 12])
    expect(pageNumberItems(5, 12)).toEqual([1, 'ellipsis-start', 4, 5, 6, 'ellipsis-end', 12])
    expect(pageNumberItems(8, 12)).toEqual([1, 'ellipsis-start', 7, 8, 9, 'ellipsis-end', 12])
    expect(pageNumberItems(9, 12)).toEqual([1, 'ellipsis-start', 8, 9, 10, 11, 12])
    expect(pageNumberItems(12, 12)).toEqual([1, 'ellipsis-start', 8, 9, 10, 11, 12])
  })
  it('clamps an out-of-range page', () => {
    expect(pageNumberItems(99, 12)).toEqual(pageNumberItems(12, 12))
    expect(pageNumberItems(0, 12)).toEqual(pageNumberItems(1, 12))
  })
})
